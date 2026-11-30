'use strict';


const { Client } = require('pg');
const { run } = require('../../migrations/postgres');
const { PreviewConfigError } = require('./preview-config-error');
const domains = () => require('../../data/tenant-projection-evaluator').domains;
const clinicalReadiness = require('../../storage/postgres-clinical-readiness');
const quote = name => '"' + name + '"'; // config validated namespaces before calling

async function screen (client, config, { lifecycle } = {}) {
  const checkpoint = config.namespaces.checkpoint + '.tenant_consumer_checkpoint';
  const completed = !!config.completedOutput;
  const clinical = [...(completed ? [] : domains().map(d => config.namespaces[d] + '.' + d)), config.namespaces.clock + '.tenant_write_clock'];
  const catalogues = cataloguesFor(config);
  const sealed = require('../../storage/devicestatus-sealing').selected(catalogues.devicestatus);
  const allowed = [...clinical, checkpoint, ...Object.keys(catalogues).map(kind => config.namespaces[kind] + '.schema_migrations')];
  const leanTables = new Set();
  if (catalogues.storageKeys) {
    const keys = config.namespaces.storageKeys;
    allowed.push(keys + '.storage_tenant_keys', keys + '.storage_labels');
    for (const domain of ['entries','treatments']) {
      const table = config.namespaces[domain] + '.' + domain;
      leanTables.add(table);
      allowed.push(table + '_rows');
    }
  }
  if (sealed) allowed.push(...['devicestatus_rows','devicestatus_days'].map(name => config.namespaces.devicestatus+'.'+name));
  // The reviewed registry grant includes its migration ledger. This is the
  // only extra table read by the registry background-role identity; tenant
  // rows/keys and every unrelated table remain outside this clinical scope.
  if (config.registry) allowed.push(config.registry.namespace + '.schema_migrations');
  if (config.trustedWorker) allowed.push(...require('../../trusted-worker/postgres').relations(config.trustedWorker).map(row => row.name.replaceAll('"', '')));
  if(config.completedOutput)allowed.push(config.completedOutput.namespace+'.tenant_consumer_checkpoint');
  // Realtime (completed output) is a reader (decision D23): it holds no
  // UPDATE right on any column of its checkpoint table, and none is admitted.
  const bookkeepingColumns = completed ? [] :
    ['checkpoint', 'projection', 'contract_digest', ...(config.pgstream ? require('../../pgstream/checkpoint').WORK_COLUMNS : [])];
  const writable=completed?[]:[checkpoint];
  if (lifecycle) allowed.push(...await lifecycle.controlReads(client));
  // pg_use_reserved_connections (PostgreSQL 16) only lets a role use the
  // reserved_connections slots a deployment keeps for clinical work; it grants
  // no data, signal or administration right. Every other pg_* role is refused.
  const role = (await client.query(`SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication,
    EXISTS(SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user,r.oid,'MEMBER') AND
      ((r.rolname ~ '^pg_' AND r.rolname <> 'pg_use_reserved_connections') OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)) AS operator
    FROM pg_roles WHERE rolname=current_user`)).rows[0];
  if (!role || Object.values(role).some(Boolean)) throw new Error('unsafe evaluator identity');
  const global = (await client.query(`WITH identities AS
    (SELECT oid FROM pg_roles WHERE pg_has_role(current_user,oid,'MEMBER')) SELECT
    EXISTS(SELECT 1 FROM pg_namespace n CROSS JOIN identities i WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
      AND has_schema_privilege(i.oid,n.oid,'CREATE')) AS creates,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN identities i
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f')
      AND ((pg_has_role(current_user,c.relowner,'MEMBER')) OR
        (NOT ((n.nspname||'.'||c.relname)=ANY($1::text[])) AND
          (has_table_privilege(i.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
           has_any_column_privilege(i.oid,c.oid,'INSERT,UPDATE,REFERENCES'))) OR
        (NOT ((n.nspname||'.'||c.relname)=ANY($2::text[])) AND
          (has_table_privilege(i.oid,c.oid,'SELECT') OR has_any_column_privilege(i.oid,c.oid,'SELECT'))))) AS unrelated
    `, [writable, allowed])).rows[0];
  if (!global || global.creates || global.unrelated) throw new Error('unsafe evaluator scope');
  for (const [domain,catalogue] of Object.entries(catalogues)) {
    if (clinicalReadiness.selected(catalogue,domain)) await clinicalReadiness.metadata(client, { namespace: config.namespaces[domain], domain, mode: 'reader', catalogue, storageKeysNamespace: config.namespaces.storageKeys });
  }
  for (const table of [...new Set([...clinical, checkpoint, ...(completed ? [config.completedOutput.namespace + '.tenant_consumer_checkpoint'] : [])])]) {
    if (leanTables.has(table)) continue; // The clinical screen admitted the logical view and physical table.
    if (sealed && table === config.namespaces.devicestatus+'.devicestatus') continue;
    const row = (await client.query(`SELECT c.relrowsecurity AND c.relforcerowsecurity AS secured,
      has_table_privilege(c.oid,'SELECT') AS reads,
      EXISTS(SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user,r.oid,'MEMBER') AND
        (has_table_privilege(r.oid,c.oid,'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
         has_any_column_privilege(r.oid,c.oid,'INSERT,REFERENCES'))) AS forbidden,
      EXISTS(SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user,r.oid,'MEMBER') AND
        has_any_column_privilege(r.oid,c.oid,'UPDATE')) AS updates,
      CASE WHEN c.oid=to_regclass($3) THEN NOT EXISTS
        (SELECT 1 FROM unnest($2::text[]) required(column_name)
          WHERE NOT has_column_privilege(c.oid,required.column_name,'UPDATE')) ELSE false END AS bookkeeping,
      EXISTS(SELECT 1 FROM pg_attribute a CROSS JOIN pg_roles r WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        AND pg_has_role(current_user,r.oid,'MEMBER') AND a.attname<>ALL($2::text[])
        AND has_column_privilege(r.oid,c.oid,a.attname,'UPDATE')) AS extra
      FROM pg_class c WHERE c.oid=to_regclass($1)`, [table, table === checkpoint ? bookkeepingColumns : [], checkpoint])).rows[0];
    if (!row || !row.secured || !row.reads || row.forbidden || row.extra ||
        (table === checkpoint && !completed ? !row.bookkeeping : row.updates)) throw new Error('unsafe evaluator table privileges');
  }
}

async function provision (client, config) {
  for (const tenant of config.tenants.keys()) {
    const rows = (await client.query('SELECT c.checkpoint,w.last_stamp FROM ' + quote(config.namespaces.checkpoint) +
      '.tenant_consumer_checkpoint c JOIN ' + quote(config.namespaces.clock) +
      '.tenant_write_clock w USING(tenant_id) WHERE c.tenant_id=$1 AND c.consumer=$2', [tenant, config.consumer])).rows;
    if (rows.length !== 1) throw new Error('missing evaluator tenant provisioning');

  }
}

function cataloguesFor (config) {
  if (config.completedOutput) return {
    clock: require('../../../migrations/candidates/postgres-write-clock-v1.json'),
    checkpoint: require('../../../migrations/candidates/postgres-realtime-output-v2.json')
  };
  const selected = config.socketOrderDomains === undefined ? [] : config.socketOrderDomains;
  const socket = require('../tenant-socket-order-port');
  if (!Array.isArray(selected) || new Set(selected).size !== selected.length || selected.some(domain => !socket.DOMAINS.includes(domain))) {
    throw new TypeError('Explicit reviewed socket order domain selection required');
  }
  const catalogues = Object.fromEntries(domains().map(domain => [domain, selected.includes(domain) && socket.catalogues[domain]
    ? socket.catalogues[domain] : require('./postgres-domains').get(domain).catalogue]));
  if (!config.namespaces?.storageKeys) {
    throw Object.assign(new PreviewConfigError('DEPLOYMENT_STORAGE_KEYS_REQUIRED: clinical domains require a storage-keys namespace'), { code: 'DEPLOYMENT_STORAGE_KEYS_REQUIRED' });
  }
  catalogues.storageKeys = require('../../storage/lean-storage-keys').catalogue;
  catalogues.clock = require('../../../migrations/candidates/postgres-write-clock-v1.json');
  catalogues.checkpoint = config.pgstream
    ? require('../../../migrations/candidates/postgres-evaluator-work-v2.json')
    : config.completedOutput ? require('../../../migrations/candidates/postgres-realtime-output-v2.json')
      : require('../../../migrations/candidates/postgres-consumer-checkpoint-v1.json');
  return catalogues;
}

// Structural screen and ledger check for an evaluator or realtime
// configuration. Serving roles run lib/server/serve/role-readiness.js at start.
module.exports = async function readiness (config, options = {}) {
  const catalogues = cataloguesFor(config);
  const client = new Client({ connectionString: config.connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  try {
    await client.connect(); await client.query('BEGIN READ ONLY');
    // Shared metadata is unconditional. Tenant provisioning uses the registered
    // lower connection after this screen, inside its real operation window.
    await screen(client, config, options);
    await client.query('ROLLBACK');
  } finally { await client.end(); }
  for (const [kind, catalogue] of Object.entries(catalogues)) await run('check', {
    direct: true, connectionString: config.connectionString, namespace: config.namespaces[kind], storageKeysNamespace: config.namespaces.storageKeys, catalogue, statementTimeoutMs: 5000
  });
};
module.exports.screen = screen;
module.exports.cataloguesFor = cataloguesFor;

// Deferred tenants repeat the exact provisioning checks through their registered,
// gated lower connection when initialization is eventually admitted.
module.exports.provisionTenant = (connection, config, tenant) => connection.withTenant(tenant,
  () => provision(connection, { ...config, tenants: new Map([[tenant, true]]) }));
