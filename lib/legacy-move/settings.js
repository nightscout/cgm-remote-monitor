'use strict';

// The legacy move's settings port (lane LM-S; roadmap sections 4.7 and 4.8),
// as the controller calls it (lib/legacy-move/controller.js):
//   applyClinical(tenant, { legacy, hostname })   at enroll
//   applyDelivery(tenant, { legacy, hostname })   the delivery-on step
//   removeDelivery(tenant)                        the delivery-off step
// Delivery is notification and vendor-source settings (CONNECT_*, BRIDGE_*,
// MMCONNECT_*): the connector pool runs a vendor source from them
// (lib/tenant-connector/environment-source.js), so delivery-on starts polling.
// The controller never holds a setting. This adapter reads the legacy site's
// environment through a reader and writes the tenant's environment document
// through the admin listener's provisioning REST:
//   PUT    /v1/tenants/{id}/environment/clinical  { values, anonymousRoles }
//   PUT    /v1/tenants/{id}/environment/delivery  { values }
//   DELETE /v1/tenants/{id}/environment/delivery
// Which part a setting belongs to is lib/tenant-environment/names.js. Nothing
// refuses a tenant for what it uses (section 4.8: the census signals filter
// cohorts). A setting that is not carried is reported in the receipt by name;
// no value, secret or reference leaves this module.
const names = require('../tenant-environment/names');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (code, detail) => Object.assign(new Error(code), { code, ...(detail === undefined ? {} : { detail }) });

// The legacy environment split into the parts of a tenant's environment.
// review: names not carried (deployment-level, the root secret, which the
// credential import carries, and access values outside the D22 floor).
function split (input) {
  const env = names.normalize(input);
  const out = { clinical: {}, delivery: {}, review: [] };
  for (const [name, value] of Object.entries(env)) {
    const kind = names.classOf(name);
    if (kind === 'clinical' || kind === 'delivery') out[kind][name] = value;
    else if (kind !== 'access' && kind !== 'root') out.review.push(name);
  }
  const access = names.anonymousRoles(env);
  out.anonymousRoles = access.roles;
  out.review.push(...access.review);
  out.review.sort();
  return out;
}

async function call (fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'manual' });
    let body = null; try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  } finally { clearTimeout(timer); }
}

function create ({ adminUrl, reader, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  if (typeof adminUrl !== 'string' || typeof reader?.read !== 'function') throw new TypeError('settings port requires adminUrl and a legacy environment reader');
  const admin = path => new URL(path, adminUrl).href;
  async function legacy (tenant, source) {
    if (!UUID.test(tenant || '')) throw fail('MIGRATION_INPUT_INVALID');
    let env;
    try { env = await reader.read(tenant, source); } catch (error) { throw fail('MIGRATION_SETTINGS_SOURCE', error?.code || 'legacy environment unreadable'); }
    return split(env);
  }
  async function write (tenant, part, init) {
    let answer;
    try { answer = await call(fetchImpl, admin('/v1/tenants/' + tenant + '/environment/' + part), init, timeoutMs); }
    catch { throw fail('MIGRATION_SETTINGS_UNAVAILABLE', 'admin listener unreachable'); }
    if (answer.status !== 200 || answer.body?.outcome !== 'applied') throw fail('MIGRATION_SETTINGS_REFUSED', answer.body?.code || 'HTTP ' + answer.status);
    return answer.body;
  }
  const json = { 'content-type': 'application/json', accept: 'application/json' };
  const counts = (written, part) => Object.keys(written.names).filter(name => names.classOf(name) === part).length;
  return Object.freeze({
    // Clinical settings and the anonymous roles; returns names and counts only.
    async applyClinical (tenant, source) {
      const parts = await legacy(tenant, source);
      const written = await write(tenant, 'clinical', { method: 'PUT', headers: json,
        body: JSON.stringify({ values: parts.clinical, anonymousRoles: parts.anonymousRoles }) });
      return { version: written.version, clinical: counts(written, 'clinical'), anonymousRoles: parts.anonymousRoles, review: parts.review };
    },
    async applyDelivery (tenant, source) {
      const parts = await legacy(tenant, source);
      const written = await write(tenant, 'delivery', { method: 'PUT', headers: json, body: JSON.stringify({ values: parts.delivery }) });
      return { version: written.version, delivery: counts(written, 'delivery') };
    },
    async removeDelivery (tenant) {
      if (!UUID.test(tenant || '')) throw fail('MIGRATION_INPUT_INVALID');
      const written = await write(tenant, 'delivery', { method: 'DELETE', headers: { accept: 'application/json' } });
      return { version: written.version, delivery: counts(written, 'delivery') };
    }
  });
}

// Readers: read(tenant, { legacy, hostname }) -> { NAME: "value" }.
// The reference reader: one file per tenant in a directory, `<tenant>.json`
// (an object of strings, or a ConfigMap with `data`) or `<tenant>.env`
// (NAME=value lines). Provider readers (a tenant ConfigMap, for example) are
// private to the provider and plug in here.
function fileReader (dir) {
  const fs = require('node:fs'), path = require('node:path');
  return Object.freeze({
    async read (tenant) {
      if (!UUID.test(tenant || '')) throw fail('MIGRATION_INPUT_INVALID');
      const json = path.join(dir, tenant + '.json'), env = path.join(dir, tenant + '.env');
      if (fs.existsSync(json)) {
        const doc = JSON.parse(fs.readFileSync(json, 'utf8'));
        const data = doc && typeof doc === 'object' && doc.data && typeof doc.data === 'object' ? doc.data : doc;
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail('MIGRATION_SETTINGS_SOURCE', 'not an object');
        return data;
      }
      if (fs.existsSync(env)) {
        const out = {};
        for (const line of fs.readFileSync(env, 'utf8').split(/\r?\n/)) {
          const found = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
          if (!found || line.trim().startsWith('#')) continue;
          out[found[1]] = found[2].replace(/^(['"])(.*)\1$/, '$2');
        }
        return out;
      }
      throw fail('MIGRATION_SETTINGS_SOURCE', 'no environment file');
    }
  });
}

// A fixed map per tenant, for tests and rehearsals.
function memoryReader (byTenant) {
  return Object.freeze({
    async read (tenant) {
      const found = byTenant instanceof Map ? byTenant.get(tenant) : byTenant[tenant];
      if (!found) throw fail('MIGRATION_SETTINGS_SOURCE', 'no environment');
      return { ...found };
    }
  });
}

module.exports = { create, split, fileReader, memoryReader };
