'use strict';

// Credential continuity for `enroll` (decision legacy-move-credentials): the
// site's root secret, its subjects with their original ids and its roles are
// carried unchanged. carry() is idempotent, so a re-run enroll repeats it:
//   1. read the legacy site's roles and subjects through its own API v2
//      authorization resources, with the root secret (the only adapter that
//      needs no database access; roadmap section 4.1);
//   2. provision the tenant with the legacy root secret
//      (POST /v1/tenants { id, hosts, rootSecret }; existing answers 200);
//   3. import (POST /v1/tenants/{id}/credential-import { rootSecret, roles,
//      subjects }; lane LM-C's contract: 200 receipt imported, 409 refused),
//      with the tenant's connector subject added (lib/tenant-connector/connector-subject.js);
//   4. enter that subject's token as the connector secret `connector-writer`.
// The controller talks to provisioning by its REST contract on the admin
// listener; it never writes the registry or the secrets itself. No secret
// or subject leaves this module in a receipt: only counts and codes.
const crypto = require('node:crypto');
const connectorSubject = require('../tenant-connector/connector-subject');

const failure = detail => ({ ok: false, checked: [{ name: 'credentials', ok: false, detail }] });

async function call (fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'manual' });
    let body = null; try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  } finally { clearTimeout(timer); }
}

// Shipping subjects and roles -> the import's input shape.
function mapLegacy (roles, subjects) {
  if (!Array.isArray(roles) || !Array.isArray(subjects)) return null;
  return {
    roles: roles.filter(role => role && typeof role.name === 'string').map(role => ({ name: role.name, permissions: Array.isArray(role.permissions) ? role.permissions : [] })),
    subjects: subjects.filter(subject => subject && subject._id).map(subject => ({ id: String(subject._id), name: subject.name,
      roles: Array.isArray(subject.roles) ? subject.roles : [], ...(typeof subject.notes === 'string' ? { notes: subject.notes } : {}) }))
  };
}

function create ({ adminUrl, rootSecret, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  if (typeof rootSecret !== 'function' || typeof adminUrl !== 'string') throw new TypeError('credential carry requires adminUrl and rootSecret');
  const admin = path => new URL(path, adminUrl).href;
  return Object.freeze({
    async carry ({ tenant, hostname, legacy }) {
      let root;
      try { root = String(await rootSecret(tenant)).trim(); } catch (error) { return failure(error.code || 'MIGRATION_CREDENTIAL_MISSING'); }
      const headers = { 'api-secret': crypto.createHash('sha1').update(root).digest('hex'), accept: 'application/json' };
      let legacyRoles, legacySubjects;
      try {
        legacyRoles = await call(fetchImpl, legacy + '/api/v2/authorization/roles', { headers }, timeoutMs);
        legacySubjects = await call(fetchImpl, legacy + '/api/v2/authorization/subjects', { headers }, timeoutMs);
      } catch { return failure('legacy authorization unreachable'); }
      if (legacyRoles.status !== 200 || legacySubjects.status !== 200) return failure('legacy authorization answered ' + legacyRoles.status + '/' + legacySubjects.status);
      const legacyMapped = mapLegacy(legacyRoles.body, legacySubjects.body);
      if (!legacyMapped) return failure('legacy authorization answered an unexpected shape');
      // The tenant's connector subject joins the import (lib/tenant-connector/connector-subject.js).
      const mapped = connectorSubject.withSubject(legacyMapped);
      const checked = [{ name: 'legacy authorization', ok: true, detail: mapped.subjects.length + ' subjects, ' + mapped.roles.length + ' roles' }];
      const json = { 'content-type': 'application/json' };
      let provisioned;
      try { provisioned = await call(fetchImpl, admin('/v1/tenants'), { method: 'POST', headers: json, body: JSON.stringify({ id: tenant, hosts: [hostname], rootSecret: root }) }, timeoutMs); }
      catch { return { ok: false, checked: [...checked, { name: 'provision', ok: false, detail: 'admin listener unreachable' }] }; }
      const provisionedOk = [200, 201].includes(provisioned.status);
      checked.push({ name: 'provision', ok: provisionedOk, detail: provisionedOk ? provisioned.body?.outcome || 'ok' : (provisioned.body?.code || 'HTTP ' + provisioned.status) });
      if (!provisionedOk) return { ok: false, checked };
      let imported;
      try { imported = await call(fetchImpl, admin('/v1/tenants/' + tenant + '/credential-import'), { method: 'POST', headers: json, body: JSON.stringify({ rootSecret: root, ...mapped }) }, timeoutMs); }
      catch { return { ok: false, checked: [...checked, { name: 'credential import', ok: false, detail: 'admin listener unreachable' }] }; }
      const importOk = imported.status === 200 && imported.body?.ok === true;
      const failed = Array.isArray(imported.body?.checked) ? imported.body.checked.filter(row => !row.ok).map(row => row.name + (row.detail ? ': ' + row.detail : '')).join('; ') : '';
      checked.push({ name: 'credential import', ok: importOk, detail: importOk ? (imported.body.after || 'imported') : failed || imported.body?.code || 'HTTP ' + imported.status });
      if (!importOk) return { ok: false, checked };
      // The connector subject's token, entered once; a reference is never replaced.
      let entered;
      try { entered = await call(fetchImpl, admin('/v1/tenants/' + tenant + '/secrets/' + connectorSubject.WRITE_REF), { method: 'PUT', headers: json, body: JSON.stringify({ value: connectorSubject.token(root) }) }, timeoutMs); }
      catch { return { ok: false, checked: [...checked, { name: 'connector subject', ok: false, detail: 'admin listener unreachable' }] }; }
      const enteredOk = entered.status === 201 || (entered.status === 409 && entered.body?.code === 'TENANT_SECRET_EXISTS');
      checked.push({ name: 'connector subject', ok: enteredOk, detail: enteredOk ? connectorSubject.SUBJECT.name + ' (' + connectorSubject.ROLE.permissions.join(', ') + ')' : entered.body?.code || 'HTTP ' + entered.status });
      return { ok: enteredOk, checked };
    }
  });
}

// The product root-secret source: one file per tenant, named by the tenant id,
// holding the site's root secret (a mounted Kubernetes Secret in a deployment).
function fileSecrets (dir) {
  const fs = require('node:fs'), path = require('node:path');
  return async tenant => {
    if (!/^[0-9a-f-]{36}$/.test(tenant)) throw Object.assign(new Error('MIGRATION_INPUT_INVALID'), { code: 'MIGRATION_INPUT_INVALID' });
    try { return fs.readFileSync(path.join(dir, tenant), 'utf8').trim(); } catch { throw Object.assign(new Error('MIGRATION_CREDENTIAL_MISSING'), { code: 'MIGRATION_CREDENTIAL_MISSING' }); }
  };
}

module.exports = { create, mapLegacy, fileSecrets };
