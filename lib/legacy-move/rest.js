'use strict';

// The legacy move controller's internal HTTP operations on the admin role's
// listener (roadmap section 4.4a: every verb is an internal HTTP operation
// first; `nightscout admin migrate` is a thin client over these).
//
//   POST /v1/migration/tenants/{tenant}/{verb}   one step on one tenant; JSON body optional
//        enroll { hostname, legacyUpstream, cohort?, source?, activity? }
//        load { source?, window? }   compare { window? }   others {}
//        verbs: lib/legacy-move/controller.js VERBS (roadmap 4.10)
//   GET  /v1/migration/tenants/{tenant}          status of one tenant
//   POST /v1/migration/cohort/{verb}             { tenants: [uuid] } | { cohort } (+ verb input)
//   GET  /v1/migration/status[?cohort=<label>]   status of a cohort, or of every enrolled tenant
//   GET  /v1/migration/routes                    route desired state (shared contract 2):
//        { generation, routes: [{ hostname, active, legacy_upstream, tenant }] }
//
// Every operation answers one receipt; 200 when ok, 409 when refused or not
// ok. Errors outside the controller answer 503 with a problem body.
const PREFIX = '/v1/migration/';
const TENANT = /^\/v1\/migration\/tenants\/([^/]+)(?:\/([a-z-]+))?$/;
const COHORT = /^\/v1\/migration\/cohort\/([a-z-]+)$/;

function send (res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function problem (res, status, code) {
  send(res, status, { type: 'urn:nightscout:problem:' + code.toLowerCase().replaceAll('_', '-'), title: 'Migration operation refused', status, code });
}
async function body (req, maxBytes) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > maxBytes) throw Object.assign(new Error(), { status: 413, code: 'PAYLOAD_TOO_LARGE' }); chunks.push(chunk); }
  if (!bytes) return {};
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error(), { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' });
  let value; try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { value = null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error(), { status: 400, code: 'MIGRATION_INPUT_INVALID' });
  return value;
}

function create ({ controller, maxBytes = 1048576, admitted = () => true, log = () => {} }) {
  const verbs = controller.VERBS;
  return Object.freeze({
    prefix: PREFIX,
    matches: url => typeof url === 'string' && url.startsWith(PREFIX),
    async handle (req, res) {
      try {
        if (!admitted()) return problem(res, 503, 'SERVICE_CLOSED');
        const url = new URL(req.url, 'http://operator.invalid');
        let result;
        if (url.pathname === '/v1/migration/routes') {
          if (req.method !== 'GET' || url.search) return problem(res, 405, 'METHOD_NOT_ALLOWED');
          return send(res, 200, await controller.routes());
        }
        if (url.pathname === '/v1/migration/status') {
          if (req.method !== 'GET') return problem(res, 405, 'METHOD_NOT_ALLOWED');
          const label = url.searchParams.get('cohort');
          result = await controller.cohort('status', label === null ? { all: true } : { cohort: label });
        } else if (TENANT.test(url.pathname)) {
          const [, tenant, verb] = TENANT.exec(url.pathname);
          if (url.search) return problem(res, 404, 'ROUTE_NOT_FOUND');
          if (!verb) {
            if (req.method !== 'GET') return problem(res, 405, 'METHOD_NOT_ALLOWED');
            result = await controller.apply('status', tenant);
          } else {
            if (!verbs.includes(verb)) return problem(res, 404, 'ROUTE_NOT_FOUND');
            if (req.method !== 'POST') return problem(res, 405, 'METHOD_NOT_ALLOWED');
            result = await controller.apply(verb, tenant, await body(req, maxBytes));
          }
        } else if (COHORT.test(url.pathname)) {
          const [, verb] = COHORT.exec(url.pathname);
          if (!verbs.includes(verb) || verb === 'enroll' || url.search) return problem(res, 404, 'ROUTE_NOT_FOUND');
          if (req.method !== 'POST') return problem(res, 405, 'METHOD_NOT_ALLOWED');
          result = await controller.cohort(verb, await body(req, maxBytes));
        } else return problem(res, 404, 'ROUTE_NOT_FOUND');
        // Counts and codes only: the receipt's details may name hostnames.
        log({ operation: 'migration-' + result.verb, ok: result.ok, before: result.before, after: result.after });
        return send(res, result.ok ? 200 : 409, result);
      } catch (error) {
        if (res.headersSent) { res.destroy(); return; }
        if (error.status && error.code) return problem(res, error.status, error.code);
        problem(res, 503, 'MIGRATION_UNAVAILABLE');
      }
    }
  });
}

module.exports = { create, PREFIX };
