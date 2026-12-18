'use strict';

// Tenant provisioning as a versioned REST resource on the admin listener
// (decisions provisioning-split and operator-rest-api). Described by
// ./openapi.json. Core does not authenticate callers: the admin listener is the
// platform operator's private plane, and the deployment controls who reaches
// it (as with Ory's admin APIs).
//
//   POST /v1/tenants          one tenant; 201 created, 200 existing
//   POST /v1/tenants/batch    at most 100; 200 with one result per tenant
//   GET  /v1/tenants/{id}     the registry's view of one tenant
//   GET  /v1/tenants/{id}/provisioning
//                             operator inspection: what the registry, the
//                             provisioning records and Vault hold for the id
//                             (presence only), classified, and the safe next
//                             action; 200 for any canonical id, known or not
//   POST /v1/tenants/{id}/deletions
//                             request the tenant's deletion (decision
//                             tenant-deletion-irreversible): records the request and
//                             pauses the site. `Idempotency-Key` (a UUID, required) is
//                             the request id. 201 requested, 200 the same key again, 404
//                             unknown tenant, 409 TENANT_DELETION_PENDING |
//                             TENANT_DELETION_EXECUTED | TENANT_DELETION_KEY_REUSED,
//                             422 TENANT_DELETION_INVALID. No body.
//   GET  /v1/tenants/{id}/deletions/{request}
//                             the request's state; 200, 404 TENANT_DELETION_NOT_FOUND
//   POST /v1/tenants/{id}/deletions/{request}/cancel
//                             until confirmation; restores the earlier pause state.
//                             200 (idempotent), 409 TENANT_DELETION_CONFIRMED
//   POST /v1/tenants/{id}/deletions/{request}/confirm
//                             irreversible: suspends, drains, erases, destroys the
//                             tenant's Vault key. 202 executing (Location: the status
//                             resource; again to resume a stopped step), 200 already
//                             executed, 409 TENANT_DELETION_CANCELLED
//   DELETE /v1/tenants/{id}   removal after the tenant's deletion has executed;
//                             200 removed (or already removed), 409
//                             TENANT_REMOVAL_REQUIRES_DELETION otherwise
//   POST /v1/tenants/{id}/signing-version
//                             rotate the tenant's signing version (decision
//                             deployment-signing-secret); 200 rotated, 404
//                             unknown, 409 not active or busy. No body.
//   PUT  /v1/tenants/{id}/secrets/{ref}
//                             write-only entry of one tenant connector secret (decision
//                             connector-secret-entry-admin): body { value }; 201 created, 409
//                             TENANT_SECRET_EXISTS (never replaced), 404 unknown, 409 not active.
//                             The value is never returned or logged.
//   POST /v1/tenants/{id}/credential-import
//                             legacy move (decision legacy-move-credentials): body { rootSecret, roles, subjects };
//                             200 with a receipt when imported, 409 with the receipt when refused. No secret is returned or logged.
//   GET  /v1/tenants/{id}/environment
//                             the tenant's environment document: names and kinds
//                             (plain or secret) and anonymous roles, never a value
//   PUT  /v1/tenants/{id}/environment/{clinical|delivery}
//                             replace one part of the environment document (roadmap
//                             section 4.8): body { values, anonymousRoles? }; 200 applied.
//                             Secret values go to the secrets component, never returned.
//   DELETE /v1/tenants/{id}/environment/{clinical|delivery}
//                             remove one part; 200 applied
//   PUT  /v1/tenants/{id}/restore-authority/{role}
//                             revoke ({"active": false}) or restore ({"active": true}) one
//                             tenant's restore authority for one operator role (C6(3) admin
//                             bullet, C6(5)); 200 { id, role, active }, idempotent; 404
//                             unknown tenant; 422 TENANT_RESTORE_AUTHORITY_ROLE_REFUSED when
//                             {role} is not an operator role (unknown, serving, owner).
//   GET  /v1/tenants/{id}/activity
//                             the tenant's activity (decision activity-is-pause-suspend):
//                             200 { id, state, version, paused, suspended }; 404 TENANT_NOT_FOUND
//   POST /v1/tenants/{id}/activity/{pause|unpause|suspend|unsuspend}
//                             the operator's verbs (decision owner-may-pause: only the operator
//                             suspends): body {} or { expectedVersion }; 200 the activity after
//                             the verb (a verb that changes nothing answers the same state, so a
//                             retry is safe without expectedVersion); 404 TENANT_NOT_FOUND, 409
//                             ACTIVITY_VERSION_CONFLICT | ACTIVITY_TENANT_DELETED (unsuspend after a
//                             confirmed deletion), 422 ACTIVITY_VERB_INVALID. Audited with
//                             this process's actor as authority operator.
//   GET  /v1/openapi.json     this description
//
// The idempotency key is the tenant id. An `Idempotency-Key` header, when sent,
// must equal it. A retried request is answered from the registry ('existing').
// Errors are RFC 9457 problem documents with a stable `code`.
// A root secret appears in a response only on 'created' when the request set
// issueRootSecret, and is never logged. A tenant's bootstrap result carries the
// subject ids and a data JWT (jwt, jwtExpiresAt) on 'created' and 'existing';
// its accessToken appears only on 'created'. No token is ever logged.
// A retry answers 'existing' with the same ids (TENANT_PROVISION_BOOTSTRAP_CONFLICT
// when the tenant holds no matching bootstrap).
const MAX_BATCH = require('./provision').MAX_BATCH;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUS = Object.freeze({
  TENANT_PROVISION_INVALID: 422, TENANT_PROVISION_HOST_INVALID: 422, TENANT_PROVISION_IDEMPOTENCY_KEY_MISMATCH: 422,
  TENANT_PROVISION_BATCH_INVALID: 422, TENANT_PROVISION_BATCH_DUPLICATE: 422,
  TENANT_PROVISION_BOOTSTRAP_INVALID: 422, TENANT_PROVISION_BOOTSTRAP_FORBIDDEN: 422, TENANT_PROVISION_BOOTSTRAP_CONFLICT: 409,
  TENANT_PROVISION_BUSY: 409, TENANT_PROVISION_CONFLICT: 409, TENANT_PROVISION_INCOMPLETE: 409, TENANT_PROVISION_REMOVED: 409, TENANT_PROVISION_LOCK_COLLISION: 409,
  TENANT_PROVISION_VAULT_KEY_MISMATCH: 409, TENANT_REMOVAL_REQUIRES_DELETION: 409, TENANT_SIGNING_ROTATION_REQUIRES_ACTIVE: 409,
  TENANT_SECRET_INVALID: 422, TENANT_SECRET_EXISTS: 409, TENANT_SECRET_REQUIRES_ACTIVE: 409,
  TENANT_ENVIRONMENT_INVALID: 422, TENANT_ENVIRONMENT_REQUIRES_ACTIVE: 409,
  TENANT_RESTORE_AUTHORITY_INVALID: 422, TENANT_RESTORE_AUTHORITY_ROLE_REFUSED: 422,
  ACTIVITY_VERB_INVALID: 422, ACTIVITY_VERSION_CONFLICT: 409, ACTIVITY_TENANT_DELETED: 409, ACTIVITY_UNAVAILABLE: 503,
  TENANT_DELETION_INVALID: 422, TENANT_DELETION_NOT_FOUND: 404, TENANT_DELETION_PENDING: 409, TENANT_DELETION_EXECUTED: 409,
  TENANT_DELETION_KEY_REUSED: 409, TENANT_DELETION_CONFIRMED: 409, TENANT_DELETION_CANCELLED: 409,
  TENANT_NOT_FOUND: 404, ROUTE_NOT_FOUND: 404, METHOD_NOT_ALLOWED: 405, UNSUPPORTED_MEDIA_TYPE: 415, PAYLOAD_TOO_LARGE: 413, BODY_INVALID: 400,
  // The schema or the login's group role is not prepared: not retryable (no Retry-After).
  TENANT_PROVISION_STORE_UNPREPARED: 500,
  TENANT_PROVISION_VAULT_REFUSED: 502, TENANT_PROVISION_VAULT_UNAVAILABLE: 503, TENANT_PROVISION_FAILED: 503, TENANT_PROVISION_POSTCONDITION_FAILED: 503, SERVICE_CLOSED: 503
});
const TITLES = Object.freeze({ 400: 'Bad Request', 404: 'Not Found', 405: 'Method Not Allowed', 409: 'Conflict', 413: 'Content Too Large', 415: 'Unsupported Media Type',
  422: 'Unprocessable Content', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable' });

function send (res, status, body, headers = {}) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json', 'content-length': bytes.length,
    'cache-control': 'no-store', ...headers });
  res.end(bytes);
}
function problem (res, code, extra = {}) {
  const status = STATUS[code] || 503;
  send(res, status, { type: 'urn:nightscout:problem:' + code.toLowerCase().replace(/_/g, '-'), title: TITLES[status] || 'Error', status, code, ...extra },
    status === 503 ? { 'retry-after': '5' } : {});
}
const fail = code => Object.assign(new Error(code), { code });

async function body (req, maxBytes) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw fail('UNSUPPORTED_MEDIA_TYPE');
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > maxBytes) throw fail('PAYLOAD_TOO_LARGE'); chunks.push(chunk); }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw fail('BODY_INVALID'); }
}

// A per-tenant result as the API states it (code only on refused).
function result (row) {
  return { id: row.id, ...(row.ref ? { ref: row.ref } : {}), outcome: row.outcome, ...(row.code ? { code: row.code } : {}),
    ...(row.rootSecret ? { rootSecret: row.rootSecret } : {}),
    ...(row.bootstrap ? { bootstrap: { ownerSubject: row.bootstrap.ownerSubject, subject: row.bootstrap.subject,
      ...(row.bootstrap.accessToken ? { accessToken: row.bootstrap.accessToken } : {}),
      ...(row.bootstrap.jwt ? { jwt: row.bootstrap.jwt, jwtExpiresAt: row.bootstrap.jwtExpiresAt } : {}) } } : {}) };
}

function createProvisioningApi ({ provisioning, maxBytes = 1048576, admitted = () => true, log = () => {}, extraOpenapi }) {
  if (!provisioning || typeof provisioning.provision !== 'function' || typeof provisioning.provisionBatch !== 'function' || typeof provisioning.get !== 'function' ||
      typeof provisioning.remove !== 'function') {
    throw new TypeError('Provisioning API requires the provisioning library');
  }
  const baseOpenapi = require('./openapi.json');
  const openapi = extraOpenapi ? { ...baseOpenapi, paths: { ...baseOpenapi.paths, ...extraOpenapi.paths } } : baseOpenapi;
  async function handle (req, res) {
    const url = new URL(req.url, 'http://admin.invalid');
    const path = url.pathname;
    if (admitted(req) !== true) return problem(res, 'SERVICE_CLOSED');
    if (url.search) return problem(res, 'ROUTE_NOT_FOUND');
    if (path === '/v1/openapi.json') {
      if (req.method !== 'GET') return problem(res, 'METHOD_NOT_ALLOWED');
      return send(res, 200, openapi);
    }
    if (path === '/v1/tenants') {
      if (req.method !== 'POST') return problem(res, 'METHOD_NOT_ALLOWED');
      const input = await body(req, maxBytes);
      const key = req.headers['idempotency-key'];
      if (key !== undefined && key !== input.id) return problem(res, 'TENANT_PROVISION_IDEMPOTENCY_KEY_MISMATCH');
      const row = await provisioning.provision(input);
      log({ operation: 'provision', outcome: row.outcome, ...(row.code ? { code: row.code } : {}) });
      if (row.outcome === 'refused') return problem(res, row.code, { id: row.id, ...(row.ref ? { ref: row.ref } : {}) });
      return send(res, row.outcome === 'created' ? 201 : 200, result(row), { location: '/v1/tenants/' + row.id });
    }
    if (path === '/v1/tenants/batch') {
      if (req.method !== 'POST') return problem(res, 'METHOD_NOT_ALLOWED');
      const input = await body(req, maxBytes);
      if (Object.keys(input).length !== 1 || !Array.isArray(input.tenants) || !input.tenants.length || input.tenants.length > MAX_BATCH) {
        return problem(res, 'TENANT_PROVISION_BATCH_INVALID', { detail: 'tenants: 1..' + MAX_BATCH });
      }
      const rows = await provisioning.provisionBatch(input.tenants);
      const counts = {};
      for (const row of rows) counts[row.outcome] = (counts[row.outcome] || 0) + 1;
      log({ operation: 'provision-batch', ...counts });
      return send(res, 200, { results: rows.map(result) });
    }
    const inspected = /^\/v1\/tenants\/([^/]+)\/provisioning$/.exec(path);
    if (inspected && typeof provisioning.inspect === 'function') {
      if (req.method !== 'GET') return problem(res, 'METHOD_NOT_ALLOWED');
      if (!UUID.test(inspected[1])) return problem(res, 'TENANT_PROVISION_INVALID');
      const report = await provisioning.inspect(inspected[1]);
      log({ operation: 'inspect', provisioning: report.provisioning, action: report.action });
      return send(res, 200, report);
    }
    const rotated = /^\/v1\/tenants\/([^/]+)\/signing-version$/.exec(path);
    if (rotated && typeof provisioning.rotateSigning === 'function') {
      if (req.method !== 'POST') return problem(res, 'METHOD_NOT_ALLOWED');
      if (!UUID.test(rotated[1])) return problem(res, 'TENANT_PROVISION_INVALID');
      const row = await provisioning.rotateSigning(rotated[1]);
      log({ operation: 'rotate-signing', outcome: row.outcome, ...(row.code ? { code: row.code } : { signingVersion: row.signingVersion }) });
      if (row.outcome === 'refused') return problem(res, row.code, { id: row.id });
      return send(res, 200, { id: row.id, outcome: row.outcome, signingVersion: row.signingVersion });
    }
    const imported = /^\/v1\/tenants\/([^/]+)\/credential-import$/.exec(path);
    if (imported && typeof provisioning.importCredentials === 'function') {
      if (req.method !== 'POST') return problem(res, 'METHOD_NOT_ALLOWED');
      if (!UUID.test(imported[1])) return problem(res, 'TENANT_PROVISION_INVALID');
      const receipt = await provisioning.importCredentials(imported[1], await body(req, maxBytes));
      log({ operation: 'credential-import', ok: receipt.ok, checked: receipt.checked.length });
      return send(res, receipt.ok ? 200 : 409, receipt);
    }
    const secret = /^\/v1\/tenants\/([^/]+)\/secrets\/([^/]+)$/.exec(path);
    if (secret && typeof provisioning.enterSecret === 'function') {
      if (req.method !== 'PUT') return problem(res, 'METHOD_NOT_ALLOWED');
      const input = await body(req, Math.min(maxBytes, 16384));
      if (Object.keys(input).length !== 1 || typeof input.value !== 'string') return problem(res, 'TENANT_SECRET_INVALID');
      const row = await provisioning.enterSecret(secret[1], secret[2], input.value);
      log({ operation: 'secret-entry', outcome: row.outcome, ...(row.code ? { code: row.code } : {}) });
      if (row.outcome === 'refused') return problem(res, row.code);
      return send(res, 201, { id: row.id, ref: row.ref, outcome: row.outcome });
    }
    const environment = /^\/v1\/tenants\/([^/]+)\/environment(?:\/(clinical|delivery))?$/.exec(path);
    if (environment && typeof provisioning.writeEnvironment === 'function') {
      if (!UUID.test(environment[1])) return problem(res, 'TENANT_ENVIRONMENT_INVALID');
      if (!environment[2]) {
        if (req.method !== 'GET') return problem(res, 'METHOD_NOT_ALLOWED');
        const found = await provisioning.readEnvironment(environment[1]);
        return found ? send(res, 200, found) : problem(res, 'TENANT_NOT_FOUND');
      }
      if (req.method !== 'PUT' && req.method !== 'DELETE') return problem(res, 'METHOD_NOT_ALLOWED');
      let values = null, options = {};
      if (req.method === 'PUT') {
        const input = await body(req, maxBytes);
        if (!Object.hasOwn(input, 'values') || Object.keys(input).some(key => !['values', 'anonymousRoles'].includes(key))) return problem(res, 'TENANT_ENVIRONMENT_INVALID');
        values = input.values; options = { anonymousRoles: input.anonymousRoles };
      }
      const row = await provisioning.writeEnvironment(environment[1], environment[2], values, options);
      log({ operation: 'environment-' + (values === null ? 'remove' : 'write'), part: environment[2], outcome: row.outcome, ...(row.code ? { code: row.code } : {}) });
      if (row.outcome === 'refused') return problem(res, row.code);
      return send(res, 200, { id: row.id, outcome: row.outcome, version: row.version, names: row.names });
    }
    const authority = /^\/v1\/tenants\/([^/]+)\/restore-authority\/([^/]+)$/.exec(path);
    if (authority && typeof provisioning.restoreAuthority === 'function') {
      if (req.method !== 'PUT') return problem(res, 'METHOD_NOT_ALLOWED');
      const input = await body(req, Math.min(maxBytes, 1024));
      if (Object.keys(input).length !== 1 || typeof input.active !== 'boolean') return problem(res, 'TENANT_RESTORE_AUTHORITY_INVALID');
      const row = await provisioning.restoreAuthority(authority[1], authority[2], input.active);
      log({ operation: 'restore-authority', outcome: row.outcome, ...(row.code ? { code: row.code } : { active: row.active }) });
      if (row.outcome === 'refused') return problem(res, row.code);
      return send(res, 200, { id: row.id, role: row.role, active: row.active });
    }
    const activity = /^\/v1\/tenants\/([^/]+)\/activity$/.exec(path) || /^\/v1\/tenants\/([^/]+)\/activity\/([^/]+)$/.exec(path);
    if (activity && provisioning.activity) {
      const [, id, verb] = activity;
      if (req.method !== (verb ? 'POST' : 'GET')) return problem(res, 'METHOD_NOT_ALLOWED');
      if (!UUID.test(id)) return problem(res, 'ACTIVITY_VERB_INVALID');
      if (!verb) {
        const found = await provisioning.activity.read(id);
        return found ? send(res, 200, found) : problem(res, 'TENANT_NOT_FOUND');
      }
      const input = await body(req, Math.min(maxBytes, 1024));
      if (Object.keys(input).some(key => key !== 'expectedVersion') ||
          (Object.hasOwn(input, 'expectedVersion') && (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1))) return problem(res, 'ACTIVITY_VERB_INVALID');
      let row;
      try { row = await provisioning.activity.transition(id, verb, input.expectedVersion); } catch (error) {
        const code = error?.code === 'ACTIVITY_NOT_PROVISIONED' ? 'TENANT_NOT_FOUND' : error?.code;
        log({ operation: 'activity-' + verb, outcome: 'refused', code: typeof code === 'string' ? code : 'TENANT_PROVISION_FAILED' });
        throw Object.assign(new Error(code), { code });
      }
      log({ operation: 'activity-' + verb, outcome: 'applied', state: row.state, version: row.version });
      return send(res, 200, row);
    }
    const deletions = /^\/v1\/tenants\/([^/]+)\/deletions(?:\/([^/]+)(?:\/(cancel|confirm))?)?$/.exec(path);
    if (deletions && provisioning.deletion) {
      const [, id, request, verb] = deletions;
      if (req.method !== (request && !verb ? 'GET' : 'POST')) return problem(res, 'METHOD_NOT_ALLOWED');
      const key = request || req.headers['idempotency-key'];
      if (!UUID.test(id) || !UUID.test(key || '')) return problem(res, 'TENANT_DELETION_INVALID');
      const operation = !request ? 'request' : verb || 'status';
      const row = await provisioning.deletion[operation](id, key);
      if (operation !== 'status') log({ operation: 'deletion-' + operation, outcome: row.outcome, ...(row.code ? { code: row.code } : {}) });
      if (row.outcome === 'refused') return problem(res, row.code, { id });
      const { outcome, ...state } = row, location = '/v1/tenants/' + id + '/deletions/' + key;
      return send(res, outcome === 'created' ? 201 : outcome === 'accepted' ? 202 : 200, state, operation === 'status' ? {} : { location });
    }
    const match = /^\/v1\/tenants\/([^/]+)$/.exec(path);
    if (match) {
      if (req.method !== 'GET' && req.method !== 'DELETE') return problem(res, 'METHOD_NOT_ALLOWED');
      if (!UUID.test(match[1])) return problem(res, 'TENANT_PROVISION_INVALID');
      if (req.method === 'DELETE') {
        const key = req.headers['idempotency-key'];
        if (key !== undefined && key !== match[1]) return problem(res, 'TENANT_PROVISION_IDEMPOTENCY_KEY_MISMATCH');
        const row = await provisioning.remove(match[1]);
        log({ operation: 'remove', outcome: row.outcome, ...(row.code ? { code: row.code } : {}) });
        if (row.outcome === 'refused') return problem(res, row.code, { id: row.id });
        return send(res, 200, { id: row.id, outcome: row.outcome, state: 'removed' });
      }
      const tenant = await provisioning.get(match[1]);
      if (!tenant) return problem(res, 'TENANT_NOT_FOUND');
      return send(res, 200, tenant);
    }
    return problem(res, 'ROUTE_NOT_FOUND');
  }
  return Object.assign(async (req, res) => {
    try { await handle(req, res); } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const code = typeof error?.code === 'string' && Object.hasOwn(STATUS, error.code) ? error.code : 'TENANT_PROVISION_FAILED';
      problem(res, code);
    }
  }, { prefix: '/v1/' });
}

module.exports = { createProvisioningApi, STATUS };
