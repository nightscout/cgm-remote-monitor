'use strict';

// A read-only API v1 client for one Nightscout site, as the comparator uses it
// (lane LM-D). It reads with the site's own credential, as any follower does:
//
//   api-secret       the plain secret; sent as `api-secret: sha1(secret)`
//   api-secret-sha1  the sha1 form a client stores; sent as given
//   token            an access token; sent as `?token=`
//
// `host`, when given, is sent as the Host header: the controller reaches the
// multitenant api by its service address and names the tenant by its public
// hostname, as the edge does. The credential never appears in an error, a
// receipt or a log line. Every request is a GET; this module has no write.
const crypto = require('node:crypto');

const KINDS = Object.freeze(['api-secret', 'api-secret-sha1', 'token']);
// A Host value: a hostname with an optional port, nothing a URL would rewrite.
function validHost (host) {
  if (typeof host !== 'string' || !/^[A-Za-z0-9.:-]{1,260}$/.test(host)) return false;
  try { return new URL('http://' + host).host === host.toLowerCase(); } catch { return false; }
}
const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

// v1 query parameters from a storage-interface query's `find`: one level of
// operators, as clients send them (conformance/client-corpus: `find[field]`
// and `find[field][$op]`).
function findParams (find, params = new URLSearchParams()) {
  for (const [field, value] of Object.entries(find || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [op, operand] of Object.entries(value)) params.append('find[' + field + '][' + op + ']', String(operand));
    } else params.append('find[' + field + ']', String(value));
  }
  return params;
}

// GET over node:http(s), which sends the Host header as given.
function nodeTransport (url, { headers, timeoutMs }) {
  const lib = url.protocol === 'https:' ? require('node:https') : require('node:http');
  return new Promise((resolve, reject) => {
    const request = lib.request(url, { method: 'GET', headers, agent: false, signal: AbortSignal.timeout(timeoutMs) }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

function create ({ url, credential, kind = 'api-secret', host, transport = nodeTransport, timeoutMs = 30000 } = {}) {
  let base;
  try { base = new URL(url); } catch { throw failure('COMPARE_SITE_URL'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw failure('COMPARE_SITE_URL');
  if (host !== undefined && !validHost(host)) throw failure('COMPARE_HOST');
  if (!KINDS.includes(kind)) throw failure('COMPARE_CREDENTIAL_KIND');
  if (typeof credential !== 'string' || !credential) throw failure('COMPARE_CREDENTIAL');
  const headers = { accept: 'application/json', ...(host ? { host } : {}) };
  if (kind === 'api-secret') headers['api-secret'] = crypto.createHash('sha1').update(credential).digest('hex');
  if (kind === 'api-secret-sha1') headers['api-secret'] = credential;
  const prefix = base.pathname.replace(/\/$/, '');

  async function get (resource, params = new URLSearchParams()) {
    const target = new URL(base.href);
    target.pathname = prefix + resource;
    const query = new URLSearchParams(params);
    if (kind === 'token') query.set('token', credential);
    target.search = query.toString();
    let response;
    try {
      response = await transport(target, { headers, timeoutMs });
    } catch {
      throw failure('COMPARE_SITE_UNAVAILABLE', { resource });
    }
    if (response.status !== 200) throw failure(response.status === 401 || response.status === 403 ? 'COMPARE_SITE_REFUSED' : 'COMPARE_SITE_STATUS', { resource, status: response.status });
    try { return JSON.parse(response.text); } catch { throw failure('COMPARE_SITE_NOT_JSON', { resource }); }
  }

  // A list read: refuse anything that is not an array, so a site that answers
  // an object (an error body with status 200) is never read as zero records.
  async function list (resource, find, count) {
    const params = findParams(find);
    params.set('count', String(count));
    const rows = await get(resource, params);
    if (!Array.isArray(rows)) throw failure('COMPARE_SITE_NOT_LIST', { resource });
    return rows;
  }

  return { get, list, origin: base.origin + prefix };
}

module.exports = { create, findParams, nodeTransport, KINDS };
