'use strict';

const { trustFor } = require('./client-ip');

// A browser sends a serialized origin, never a URL with credentials or a
// path. Reject ambiguous input before URL normalizes it (e.g. backslashes).
const HTTP_ORIGIN = /^https?:\/\/[a-z0-9._[\]:-]+$/i;
function originOf (value) {
  if (typeof value !== 'string' || !HTTP_ORIGIN.test(value) || value.endsWith(':')) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function siteOrigin (req, trust) {
  const { headers, socket } = req;
  const proxied = socket.remoteAddress && trust(socket.remoteAddress, 0);
  let host = headers.host;
  let protocol = socket.encrypted ? 'https' : 'http';
  if (proxied) {
    // As in Express, use the external host and protocol supplied by the edge.
    host = headers['x-forwarded-host']?.split(',')[0].trim() ?? host;
    protocol = headers['x-forwarded-proto']?.split(',')[0].trim() ?? protocol;
  }
  if (!host) return null;
  return originOf(protocol + '://' + host);
}

// An HTTPS edge can replace both Host and X-Forwarded-Host with its
// regional name. Only a browser-confirmed same-origin polling request
// through a trusted, unambiguous HTTPS hop can use this fallback.
function pollingSite (req, trust) {
  const { headers, socket } = req;
  if (req._query?.transport !== 'polling' ||
      headers['sec-fetch-site'] !== 'same-origin' || headers['sec-fetch-mode'] !== 'cors' ||
      headers['x-forwarded-proto'] !== 'https' || !headers['x-forwarded-host'] ||
      !socket.remoteAddress || !trust(socket.remoteAddress, 0)) return null;
  return originOf('https://' + headers['x-forwarded-host']);
}

module.exports = function socketOriginPolicy (env, handshakeFor = () => undefined) {
  // Key by the original Engine.IO request so this expires with the session.
  const pollingSessions = new WeakMap();
  const trust = trustFor(env);
  const extra = new Set();
  for (const value of (env.socketAllowedOrigins || '').split(',')) {
    if (!value.trim()) continue;
    const origin = originOf(value.trim());
    if (!origin) throw new Error('SOCKET_ALLOWED_ORIGINS must contain comma-separated HTTP(S) origins without paths or wildcards');
    extra.add(origin);
  }

  function allowed (req) {
    const raw = req.headers.origin;
    if (raw === undefined) {
      // Native clients and same-origin polling GETs can omit Origin. Do not
      // treat a browser identifying a different site as an originless client.
      const site = req.headers['sec-fetch-site'];
      if (req.method === 'GET' && !req._query?.sid) {
        const proxy = pollingSite(req, trust);
        if (proxy) pollingSessions.set(req, { proxy });
      }
      return site !== 'cross-site' && site !== 'same-site';
    }
    const origin = originOf(raw);
    if (!origin) return false;
    if (extra.has(origin) || origin === siteOrigin(req, trust)) return true;

    // Never admit a new connection or upgrade this way. The POST must
    // belong to a matching originless GET and only the hostname may differ.
    if (req.method !== 'POST' || !req._query?.sid || !origin.startsWith('https://')) return false;
    const session = pollingSessions.get(handshakeFor(req._query.sid));
    if (!session || session.proxy !== pollingSite(req, trust)) return false;
    if (session.origin) return origin === session.origin;
    if (new URL(origin).port !== new URL(session.proxy).port) return false;
    session.origin = origin;
    return true;
  }

  return {
    // Enable browser polling only for explicit exceptions. HTTP API CORS
    // settings have no bearing on who can open a live connection.
    cors: extra.size ? { origin: [...extra], methods: ['GET', 'POST'] } : false,
    check (req, res, next) {
      next(allowed(req) ? undefined : new Error('Origin not allowed'));
    }
  };
};
