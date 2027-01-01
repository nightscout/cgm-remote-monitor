'use strict';

// Everything that works out a visitor's address, or needs the TRUST_PROXY
// policy itself, goes through this module and nothing else:
//   clientIPFor(env)  the function that turns a request into its client address
//   trustFor(env)     the compiled policy (app.js hands it to Express)
// Both are compiled once per env from env.trustProxy, so no two parts of
// Nightscout can resolve a request's address differently. Nothing else is
// exported, so there is no second way to build a policy.

const proxyaddr = require('proxy-addr');
const { isIP } = require('node:net');
const forwarded = require('forwarded-for');

// Compatibility mode retains the pre-15.0.9 edge-managed trust boundary.
// The marker reaches every consumer through trustFor(env) below.
const compatibilityTrust = Object.freeze(Object.assign(() => true, { legacyForwardedHeaders: true }));

// TRUST_PROXY=true is Express's `true`: every hop is trusted, so the client
// address is the left-most X-Forwarded-For entry. It is resolved through
// proxy-addr like the other explicit settings, never through the legacy path.
const trustEveryHop = Object.freeze(Object.assign(() => true, { trustsEveryHop: true }));

// TRUST_PROXY=false: no peer is a proxy; the address is the peer.
const trustNoHop = Object.freeze(Object.assign(() => false, { trustsNoHop: true }));

// A whole number n is Express's numeric `trust proxy`: the n closest hops are
// trusted, and the address is the one the n-th closest proxy saw.
function trustHops (hops) {
  return Object.freeze(Object.assign((addr, i) => i < hops, { trustedHops: hops }));
}

const SUBNET_ALIASES = ['loopback', 'linklocal', 'uniquelocal'];

// TRUST_PROXY=private trusts peers on every range the internet does not route
// to Nightscout: loopback, the private ranges (IPv4 RFC 1918, IPv6 unique-local
// fc00::/7), link-local (169.254.0.0/16, fe80::/10; Azure App Service's front
// end) and carrier-grade NAT (100.64.0.0/10; Railway, Tailscale). It walks
// X-Forwarded-For right to left past them, as the address-list mode does, and
// may be listed with addresses.
const PRIVATE = 'private';
const PRIVATE_RANGES = ['loopback', 'uniquelocal', 'linklocal', '100.64.0.0/10'];
const trustPrivate = proxyaddr.compile(PRIVATE_RANGES);

const INVALID = 'TRUST_PROXY must be false, true, a whole number of proxy hops (1 or more), '
  + 'or a comma-separated list of proxy IP addresses or CIDRs, which may include private';

function compileTrust (value) {
  if (value === true || typeof value === 'number') value = String(value);
  if (typeof value === 'string') value = value.trim();
  if (value === undefined || value === null || value === '') return compatibilityTrust;
  if (value === false || value === 'false') return trustNoHop;
  if (typeof value !== 'string') throw new Error(INVALID);
  if (value.toLowerCase() === 'true') return trustEveryHop;
  if (/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) return trustHops(Number(value));
  const addresses = value.split(',').map(value => value.trim());
  const named = addresses.filter(value => value.toLowerCase() === PRIVATE);
  const listed = addresses.filter(value => value.toLowerCase() !== PRIVATE);
  // Express's subnet aliases are refused on their own path, so that decision
  // can be changed without touching the address check below.
  if (addresses.some(value => SUBNET_ALIASES.includes(value))) {
    throw new Error(INVALID + '; the subnet aliases ' + SUBNET_ALIASES.join(', ') + ' are not accepted');
  }
  if (listed.some(value => !isIP(value.split('/')[0]))) {
    throw new Error(INVALID + '; each list entry must be an IP address or CIDR, and a hop count cannot be combined with addresses');
  }
  if (!named.length) return proxyaddr.compile(listed);
  return Object.freeze(Object.assign(proxyaddr.compile(PRIVATE_RANGES.concat(listed)), { trustsPrivate: true }));
}

// TRUST_PROXY_CLIENT_HEADER names one header a platform sets to the client
// address (an HTTP token, compared case-insensitively). It is read only when
// the request's immediate peer is trusted by TRUST_PROXY, and only when it
// holds exactly one valid address; otherwise the normal resolution applies.
// Setting it with TRUST_PROXY unset implies TRUST_PROXY=private: the legacy
// mode trusts every caller, so the header is never read under it. A setting
// that cannot work (an invalid name, or TRUST_PROXY=false, which trusts no
// peer) is ignored with a warning, logged once per process.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_INVALID = 'TRUST_PROXY_CLIENT_HEADER is ignored: it must be the name of one HTTP header.';
const HEADER_NEVER_READ = 'TRUST_PROXY_CLIENT_HEADER is ignored: TRUST_PROXY=false trusts no proxy, so the header '
  + 'would never be read. Set TRUST_PROXY to the proxy that sets it (private, a hop count, or its addresses).';
const warned = new Set();

function warnOnce (message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(message);
}

function clientHeaderName (value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) return null;
  if (!HEADER_NAME.test(name)) { warnOnce(HEADER_INVALID); return null; }
  return name.toLowerCase();
}

function isUnset (value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function fromClientHeader (req, trust, header) {
  const socket = req.socket || req.connection || {};
  const peer = socket.remoteAddress;
  if (!peer || !trust(peer, 0)) return undefined;
  const value = (req.headers || {})[header];
  // Node joins a repeated header with commas; a list is not one address.
  if (typeof value !== 'string' || value.includes(',')) return undefined;
  const address = stripPort(value);
  return isIP(address) ? address : undefined;
}

function getClientIP (req, trust, header) {
  // BACKPORT DIFFERENCE -- bf2/auth-hardening only, NOT the code on
  // chore/nightscout-modernization (395f3207). With TRUST_PROXY unset this
  // branch resolves the client address with the exact call every consumer on
  // dev makes today, forwarded-for, instead of 395f3207's fixed-precedence
  // reimplementation of it. The maintainer's rule for this setting is that the
  // default is TODAY's behaviour, and the reimplementation, though tidier, is
  // not. Measured against dev 74fc6619 it differs in four ways:
  //   - an IPv6 entry after the first in a comma-and-space chain: dev rejects
  //     the whole chain and uses the socket peer; 395f3207 keeps entry one;
  //   - an IPv4 entry with a non-numeric port suffix: dev strips the suffix;
  //     395f3207 uses the socket peer;
  //   - no socket remote address: dev falls back to headers, then 127.0.0.1;
  //     395f3207 returns undefined;
  //   - more than one forwarding header family on one request: dev's winner
  //     depends on which families EARLIER requests carried; 395f3207's is fixed.
  // tests/client-ip.test.js ("dev behaviour with TRUST_PROXY unset") pins dev's
  // answers. Dropping this block reverts to 395f3207 and fails those pins.
  if (trust.legacyForwardedHeaders) {
    return forwarded(req, req.headers || {}).ip;
  }
  if (header) {
    const address = fromClientHeader(req, trust, header);
    if (address) return address;
  }
  // Raw Socket.IO requests do not have Express getters or an app reference.
  const socket = req.socket || req.connection || {};
  const peer = socket.remoteAddress;
  if (!peer) return undefined;
  const headers = withoutPorts(req.headers || {});
  const address = proxyaddr({ socket, headers }, trust);
  // Malformed forwarding values are not accepted; fall back to the peer.
  return isIP(address) ? address : peer;
}

// Some edges write each X-Forwarded-For entry with the port it saw:
// Azure App Service sends `203.0.113.5:51234`. Without this, every explicit
// setting fell back to the peer on Azure, so all visitors shared one address.
// Only a numeric port on an otherwise valid address is removed
// (`a.b.c.d:port`, `[v6]:port`, `[v6]`); anything else is left as it is and
// still falls back to the peer. Only the explicit modes read this; the
// compatibility path above never sees it.
const IPV4_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;
const IPV6_BRACKETED = /^\[([0-9A-Fa-f:.]+)\](?::\d{1,5})?$/;

function stripPort (entry) {
  const value = entry.trim();
  const match = IPV4_PORT.exec(value) || IPV6_BRACKETED.exec(value);
  return match && isIP(match[1]) ? match[1] : value;
}

function withoutPorts (headers) {
  const chain = headers['x-forwarded-for'];
  if (typeof chain !== 'string' || !/[:\]]/.test(chain)) return headers;
  return Object.assign({}, headers, {
    'x-forwarded-for': chain.split(',').map(stripPort).join(', ')
  });
}

// One entry per env, recompiled only if env.trustProxy changes.
const policies = new WeakMap();

function policyFor (env) {
  const value = env ? env.trustProxy : undefined;
  const clientHeader = env ? env.trustProxyClientHeader : undefined;
  const cached = env ? policies.get(env) : undefined;
  if (cached && cached.value === value && cached.clientHeader === clientHeader) return cached;
  let header = clientHeaderName(clientHeader);
  const trust = compileTrust(header && isUnset(value) ? PRIVATE : value);
  if (header && trust.trustsNoHop) { warnOnce(HEADER_NEVER_READ); header = null; }
  const observe = trust.legacyForwardedHeaders ? observer() : null;
  const resolve = observe
    ? req => observe(req, getClientIP(req, trust))
    : req => getClientIP(req, trust, header);
  const policy = { value, clientHeader, trust, resolve };
  if (env) policies.set(env, policy);
  return policy;
}

// With TRUST_PROXY unset, say once per kind (so at most twice per process)
// that the legacy answer differs from what TRUST_PROXY=private would resolve.
// The line names the setting and the kind of difference, never an address.
const OBSERVED = {
  public: 'TRUST_PROXY is not set: a request arrived from a peer outside loopback and private networks '
    + 'and its client address was taken from a forwarding header. With TRUST_PROXY=private that request '
    + 'would resolve to the peer itself (if it is your proxy, every client would share its address).',
  private: 'TRUST_PROXY is not set: a request from a peer on a loopback or private network resolved to a '
    + 'different client address than TRUST_PROXY=private would resolve (a forwarding header other than '
    + 'X-Forwarded-For, or an entry to the left of the first public one, was used).'
};

function observer () {
  const seen = new Set();
  return function observe (req, legacy) {
    if (seen.size === 2) return legacy;
    const kind = differs(req, legacy);
    if (kind && !seen.has(kind)) {
      seen.add(kind);
      console.info(OBSERVED[kind]);
    }
    return legacy;
  };
}

function differs (req, legacy) {
  const socket = req.socket || req.connection || {};
  const peer = socket.remoteAddress;
  if (!peer) return null;
  const candidate = getClientIP(req, trustPrivate);
  if (candidate === legacy) return null;
  return trustPrivate(peer, 0) ? 'private' : 'public';
}

function trustFor (env) {
  return policyFor(env).trust;
}

// Call it where the consumer is created, so an invalid TRUST_PROXY fails at
// boot rather than on the first request.
function clientIPFor (env) {
  return policyFor(env).resolve;
}

module.exports = { trustFor, clientIPFor };
