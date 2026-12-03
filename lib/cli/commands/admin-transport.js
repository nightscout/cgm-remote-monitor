'use strict';

// The admin listener's address and one JSON request, shared by the
// `nightscout admin` clients (admin.js, admin-migrate.js).
const http = require('node:http');

const usageError = message => Object.assign(new Error(message), { usage: true });

function endpoint (options, env) {
  if (options.socket) return { socketPath: options.socket };
  const raw = options.url || 'http://' + (env.ADMIN_HOSTNAME || '127.0.0.1') + ':' + (env.ADMIN_PORT || '');
  let url; try { url = new URL(raw); } catch { throw usageError('admin listener address is invalid; give --url or set ADMIN_HOSTNAME/ADMIN_PORT'); }
  if (url.protocol !== 'http:' || !url.port || url.pathname !== '/' || url.search || url.username) throw usageError('admin listener address must be http://<host>:<port>');
  return { hostname: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) };
}

function call (target, method, route, body, timeout) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ ...target, method, path: route, agent: false, timeout,
      headers: { accept: 'application/json', ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) } }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 16777216) req.destroy(); else chunks.push(chunk); });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { reject(new Error('admin listener answered with an unreadable body')); }
      });
      res.on('error', () => reject(new Error('admin listener connection failed')));
    });
    req.on('timeout', () => req.destroy(new Error('admin listener timed out')));
    req.on('error', error => reject(new Error(error.message === 'admin listener timed out' ? error.message : 'admin listener unavailable')));
    req.end(bytes || undefined);
  });
}

module.exports = { endpoint, call };
