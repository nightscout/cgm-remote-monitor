'use strict';


// Explicit PostgreSQL preview composition. Domain metadata has no backend imports.
const { Client } = require('pg');
const { run } = require('../../migrations/postgres');
const { PreviewConfigError } = require('./preview-config-error');
const domains = require('../tenant-app/domain-catalogue');
const clinical = require('../../storage/postgres-clinical-readiness');
const loaders = Object.freeze({
  entries: () => [require('../tenant-app/entries'), require('../../storage/lean-storage-keys').domainCatalogue('entries')],
  treatments: () => [require('../tenant-app/treatments'), require('../../storage/lean-storage-keys').domainCatalogue('treatments')],
  devicestatus: () => [require('../tenant-app/devicestatus'), require('../../../migrations/candidates/postgres-devicestatus-socket-order-v1.json')],
  profile: () => [require('../tenant-app/profile'), require('../../../migrations/candidates/postgres-profile-v1.json')],
  food: () => [require('../tenant-app/food'), require('../../../migrations/candidates/postgres-food-v1.json')],
  activity: () => [require('../tenant-app/activity'), require('../../../migrations/candidates/postgres-activity-v1.json')],
  settings: () => [require('../tenant-app/settings'), require('../../../migrations/candidates/postgres-settings-v1.json')]
});

function get (logical) {
  domains.get(logical);
  const [factory, catalogue] = loaders[logical]();
  return { factory, catalogue };
}

const CATALOGUES = {
  authorization: require('../../tenant-authorization/postgres-candidate.json'),
  secrets: require('../../secrets/postgres-candidate.json'),
  legacy: require('../../secrets/legacy-credentials-candidate.json')
};

const DEPLOYMENT_STORAGE_KEYS_REQUIRED = 'DEPLOYMENT_STORAGE_KEYS_REQUIRED';
const KEYED = ['entries', 'treatments', 'devicestatus'];

function cataloguesFor (config) {
  const catalogues = { ...CATALOGUES };
  if (config.writeClock) catalogues.clock = require('../../../migrations/candidates/postgres-write-clock-v1.json');
  if (config.accessTokens) catalogues.access = require('../../tenant-authorization/access-candidate.json');
  const socket = require('../tenant-socket-order-port');
  for (const logical of config.domains) {
    catalogues[logical] = config.socketForwarding && Object.hasOwn(socket.catalogues, logical) ? socket.catalogues[logical] : get(logical).catalogue;
  }
  if (config.domains.some(logical => KEYED.includes(logical)) && !config.namespaces?.storageKeys) {
    throw Object.assign(new PreviewConfigError(DEPLOYMENT_STORAGE_KEYS_REQUIRED + ': clinical domains require a storage-keys namespace'), { code: DEPLOYMENT_STORAGE_KEYS_REQUIRED });
  }
  if (config.namespaces?.storageKeys) catalogues.storageKeys = require('../../storage/lean-storage-keys').catalogue;
  return catalogues;
}

// Structural screens of an api configuration. Serving roles run
// lib/server/serve/role-readiness.js at start instead.
async function readiness (config) {
  const client = new Client({
    connectionString: config.readinessConnectionString,
    connectionTimeoutMillis: 5000, statement_timeout: 5000,
    application_name: 'nightscout-preview-readiness'
  });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const role = (await client.query(`SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
      FROM pg_roles WHERE rolname = current_user`)).rows[0];
    if (!role || Object.values(role).some(Boolean)) throw new Error('unsafe readiness identity');
    for (const namespace of Object.values(config.namespaces)) {
      const state = await client.query(`SELECT
        has_schema_privilege($1, 'CREATE') AS creates,
        EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND
          (pg_has_role(current_user, c.relowner, 'MEMBER') OR
           has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
           has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES'))) AS mutates`, [namespace]);
      if (state.rows[0].creates || state.rows[0].mutates) throw new Error('unsafe readiness privileges');
    }
    await client.query('ROLLBACK');
  } finally { await client.end(); }
  const catalogues = cataloguesFor(config);
  for (const [kind, catalogue] of Object.entries(catalogues)) {
    await run('check', {
      direct: true, connectionString: config.readinessConnectionString,
      namespace: config.namespaces[kind], storageKeysNamespace: config.namespaces.storageKeys, catalogue, statementTimeoutMs: 5000
    });
  }
}

async function screenServing (config, connection) {
  const catalogues = cataloguesFor(config);
  await connection.withTenant('00000000-0000-0000-0000-000000000000', async () => {
    const roles = await connection.query(`SELECT rolcreaterole, rolcreatedb, rolreplication
      FROM pg_roles WHERE rolname = current_user`);
    if (!roles.rows[0] || Object.values(roles.rows[0]).some(Boolean)) throw new Error('unsafe serving identity');
    for (const namespace of Object.values(config.namespaces)) {
      const privilege = await connection.query("SELECT has_schema_privilege($1, 'CREATE') AS creates", [namespace]);
      if (privilege.rows[0].creates) throw new Error('unsafe serving schema privileges');
    }
    for (const logical of config.domains) {
      if (clinical.selected(catalogues[logical], logical)) {
        await clinical.metadata(connection, { namespace: config.namespaces[logical], domain: logical, catalogue: catalogues[logical], storageKeysNamespace: config.namespaces.storageKeys });
        continue;
      }
      const result = await connection.query(`SELECT
        c.relrowsecurity AND c.relforcerowsecurity AS secured,
        pg_has_role(current_user, c.relowner, 'MEMBER') AS owns,
        has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT') AND
          has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE') AS serves,
        has_table_privilege(c.oid, 'TRUNCATE,REFERENCES,TRIGGER') AS extra
        FROM pg_class c WHERE c.oid = to_regclass($1)`, [config.namespaces[logical] + '.' + logical]);
      if (result.rows.length !== 1 || !result.rows[0].secured || result.rows[0].owns ||
          !result.rows[0].serves || result.rows[0].extra) throw new Error('unsafe domain privileges');
    }
    if (config.writeClock) {
      const clock = await connection.query(`SELECT
        c.relrowsecurity AND c.relforcerowsecurity AS secured,
        pg_has_role(current_user, c.relowner, 'MEMBER') AS owns,
        has_table_privilege(c.oid, 'SELECT') AND has_column_privilege(c.oid, 'last_stamp', 'UPDATE') AND
          has_column_privilege(c.oid, 'last_delete_stamp', 'UPDATE') AS serves,
        has_table_privilege(c.oid, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
          has_any_column_privilege(c.oid, 'INSERT,REFERENCES') OR
          has_column_privilege(c.oid, 'tenant_id', 'UPDATE') AS extra
        FROM pg_class c WHERE c.oid = to_regclass($1)`, [config.namespaces.clock + '.tenant_write_clock']);
      if (clock.rows.length !== 1 || !clock.rows[0].secured || clock.rows[0].owns ||
          !clock.rows[0].serves || clock.rows[0].extra) throw new Error('unsafe write clock privileges');
    }
  });
}

// The floor postconditions that provisioning, restore and migration establish
// in their own transactions. Serving never scans tenant DATA for them.
async function checkTenantFloors (config, connection, tenant) {
  if (config.writeClock) {
    await connection.withTenant(tenant, async () => {
        // One statement snapshot: a concurrent compliant commit cannot make
        // the floor look older than its data by landing between two reads.
        // Every admitted catalogue stores doc JSONB; only some provide a
        // generated srvModified column. Keep the numeric-only semantics of
        // those columns without assuming that optional physical projection.
        // CASE guards the cast even if PostgreSQL rearranges the range filter.
        const numericStamp = "CASE WHEN jsonb_typeof(doc -> 'srvModified') = 'number' " +
          "THEN (doc ->> 'srvModified')::numeric END";
        const maxima = config.domains.map(logical => 'SELECT MAX(value) AS value FROM (SELECT ' +
          numericStamp + ' AS value FROM "' + config.namespaces[logical] + '"."' + logical +
          '") stamps WHERE value >= 0 AND value < 8640000000000000');
        const result = await connection.query('SELECT last_stamp, (SELECT CEIL(MAX(value)) FROM (' +
          maxima.join(' UNION ALL ') + ') domain_maxima) AS stored_max FROM "' + config.namespaces.clock +
          '".tenant_write_clock WHERE tenant_id = $1', [tenant]);
        const row = result.rows[0];
        if (result.rows.length !== 1 || !Number.isSafeInteger(Number(row.last_stamp)) || Number(row.last_stamp) < 0 ||
            Number(row.last_stamp) >= 8640000000000000 ||
            (row.stored_max !== null && Number(row.last_stamp) < Number(row.stored_max))) {
          throw new Error('missing or stale tenant write clock floor');
        }
      });
    }

}

module.exports = { get, readiness, screenServing, checkTenantFloors, cataloguesFor };
