'use strict';

const assert = require('node:assert/strict');
const replicas = require('./multitenant-preview-replicas');
const { layout } = require('../../lib/server/serve/deployment-settings');

module.exports = function clientReplayHTTP () {
  const lab = replicas();
  const [A, B] = lab.tenants;
  const domains = ['entries', 'treatments', 'devicestatus', 'profile'];
  const permissions = domains.flatMap(domain => ['read', 'create', 'update', 'delete'].map(action => 'api:' + domain + ':' + action));
  let namespaces;

  async function open () {
    await lab.setup();
    namespaces = layout({ NS_PG_PREFIX: lab.platform.prefix, NS_STORAGE_KEYS_NAMESPACE: lab.platform.storageKeys }).namespaces;
  }
  async function rows (domain, tenant = A) {
    assert.ok(domains.includes(domain));
    // The device-status view's tenant_id is the bound tenant (NULL for this
    // unbound admin); its hot rows are read by the tenant's storage key.
    const text = domain === 'devicestatus'
      ? `SELECT r.doc FROM ${namespaces.devicestatus}.devicestatus_rows r JOIN ${namespaces.storageKeys}.storage_tenant_keys k
        ON k.tenant_key=r.tenant WHERE k.tenant_id=$1 ORDER BY r.object_id`
      : `SELECT doc FROM ${namespaces[domain]}.${domain} WHERE tenant_id=$1 ORDER BY "_id",id_kind`;
    return (await lab.admin.query(text, [tenant])).rows.map(row => row.doc);
  }
  async function grants (permissions, tenant = A) {
    const result = await lab.admin.query(`UPDATE ${namespaces.authorization}.tenant_authorization_roles
      SET permissions=$1 WHERE tenant_id=$2 AND name='viewer'`, [permissions, tenant]);
    assert.equal(result.rowCount, 1, 'changed the registered synthetic subject role');
  }
  async function reset () {
    // Lean entries and treatments keep their rows in <domain>_rows behind a read view.
    for (const domain of domains) await lab.admin.query(`DELETE FROM ${namespaces[domain]}.${domain}${['entries', 'treatments'].includes(domain) ? '_rows' : ''}`);
    for (const tenant of lab.tenants) await grants(permissions, tenant);
  }
  return { A, B, open, close: lab.cleanup, start: lab.start, ready: lab.ready, stop: lab.stop, http: lab.http, exchange: lab.exchange,
    rows, reset, grants, credential: lab.subjectCredential, rootCredential: lab.rootCredential, permissions };
};
