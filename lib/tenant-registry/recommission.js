'use strict';

// Registry-owned same-ID recommission port. Host configuration comes
// from the current declared operator configuration, never the tenant artifact.
const rules = require('./rules');
const maintenance = require('../tenant-lifecycle/maintenance-window');
const { refuse } = require('../tenant-lifecycle/artifact');
const { SCHEMA } = require('../migrations/postgres-check');
const q = table => SCHEMA + '.' + table;
function create () {
  return Object.freeze({ async register (connection, { tenant, maintenanceClaim, artifactDigest, configuration }) {
    rules.tenant(tenant);
    const claim = { connection, tenant, artifactDigest };
    await maintenance.assertHeld(maintenanceClaim, claim);
    if (!configuration || !Array.isArray(configuration.hosts)) throw refuse('LIFECYCLE_RECOMMISSION_CURRENT_HOSTS_REQUIRED');
    const spec = require('./provision').parseSpec({ id: tenant, hosts: configuration.hosts,
      ...(configuration.internalHost ? { internalHost: configuration.internalHost } : {}) }, { mode: configuration.mode || 'direct-alias' });
    const current = (await connection.query('SELECT /* recommission-current-registry */ tenant_id::text AS tenant,state,signing_version FROM ' + q('tenant_registry') + ' WHERE tenant_id=$1 FOR UPDATE', [tenant])).rows;
    if (current.length !== 1 || current[0].tenant !== tenant || !['active', 'removed'].includes(current[0].state)) throw refuse('LIFECYCLE_RECOMMISSION_REGISTRY_REQUIRED');
    const wanted = [...spec.aliases.map(host => ({ host, kind: 'alias' })), ...(spec.internal ? [{ host: spec.internal, kind: 'internal' }] : [])].sort((a, b) => a.host.localeCompare(b.host));
    const existing = (await connection.query('SELECT host,kind FROM ' + q('tenant_registry_hosts') + ' WHERE tenant_id=$1 ORDER BY host', [tenant])).rows;
    if (existing.length && JSON.stringify(existing.map(row => ({ host: row.host, kind: row.kind }))) !== JSON.stringify(wanted)) throw refuse('LIFECYCLE_RECOMMISSION_CURRENT_HOSTS_CONFLICT');
    if (!existing.length) for (const row of wanted) {
      const inserted = await connection.query('INSERT INTO ' + q('tenant_registry_hosts') + ' (host,tenant_id,kind) VALUES ($1,$2,$3)', [row.host, tenant, row.kind]);
      if (inserted.rowCount !== 1) throw refuse('LIFECYCLE_RECOMMISSION_REGISTRY_CHANGED');
    }
    if (current[0].state === 'removed') {
      const restored = await connection.query('UPDATE ' + q('tenant_registry') + " SET state='active',updated_at=clock_timestamp() WHERE tenant_id=$1 AND state='removed'", [tenant]);
      if (restored.rowCount !== 1) throw refuse('LIFECYCLE_RECOMMISSION_REGISTRY_CHANGED');
    }
    const keys = (await connection.query('SELECT tenant_id::text AS tenant,purpose,kid,public_key FROM ' + q('tenant_registry_keys') + ' WHERE tenant_id=$1 ORDER BY purpose,kid', [tenant])).rows;
    if (!keys.length || keys.some(row => row.tenant !== tenant)) throw refuse('LIFECYCLE_RECOMMISSION_REGISTRY_KEYS_REQUIRED');
    await maintenance.assertHeld(maintenanceClaim, claim);
    return Object.freeze({ signingVersion: current[0].signing_version, keys: Object.freeze(keys.map(row => Object.freeze({ ...row }))) });
  } });
}
module.exports = { create };
