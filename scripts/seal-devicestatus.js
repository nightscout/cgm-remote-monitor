'use strict';

// The device-status seal job (decision devicestatus-tenant-day-seal).
//
//   1. partitions: the owner creates the daily partitions from the hot
//      horizon to a few days ahead, moving any rows the default partition
//      already holds for a new day;
//   2. tenants: every tenant with hot rows before the horizon is sealed in
//      its own transaction under the tenant's seal lock and, when a lifecycle
//      namespace is given, the generation fence (a restore suspends it),
//      writing and verifying each tenant-day row and deleting that tenant's
//      hot rows of the day;
//   3. drop: a day partition before the horizon is detached and dropped only
//      when it is empty, i.e. after every tenant's day was published.
//
// Each step can be stopped and run again: a stopped tenant transaction rolls
// back, and every document stays readable exactly once (hot or sealed).
const { Client, Pool } = require('pg');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const generation = require('../lib/tenant-lifecycle/generation-scope');
const days = require('../lib/storage/devicestatus-days');
const { HOT_MS } = require('../lib/storage/devicestatus-sealing');
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const DAY = 86400000;
const dayText = ms => new Date(ms).toISOString().slice(0, 10);
const partition = day => 'devicestatus_rows_' + day.replace(/-/g, '');
const HORIZON = "((statement_timestamp() AT TIME ZONE 'UTC') - interval '" + HOT_MS / 1000 + " seconds')::date";

function checkNamespace (namespace) {
  if (typeof namespace !== 'string' || !NAME.test(namespace)) throw new TypeError('A device-status namespace is required');
  return '"' + namespace + '"';
}

// Tenant-bound: one transaction per tenant.
async function sealTenant ({ connectionString, namespace, lifecycleNamespace, tenant }) {
  checkNamespace(namespace);
  if (!connectionString) throw new TypeError('An operator connection is required');
  const pool = lifecycleNamespace ? new Pool({ connectionString, max: 1 }) : null;
  const window = pool ? generation.create({ namespace: lifecycleNamespace, lockRule: 'tenant-id-sha256-v1', pool }) : null;
  let connection;
  try {
    if (window) await window.ready();
    connection = await connect({ connectionString, ...(window ? { operationWindow: window } : {}), max: 1, direct: true });
    const seal = () => connection.transaction(() => days.create({ connection, namespace }).sealTenant());
    return await scope.withTenant(tenant, () => window ? window.run(tenant, seal) : seal());
  } finally {
    if (connection) await connection.end();
    if (window) await window.close();
    if (pool) await pool.end();
  }
}

// The owner connection: the migration role, or the table owner with BYPASSRLS.
async function withOwner (ownerConnectionString, fn) {
  const owner = new Client({ connectionString: ownerConnectionString });
  await owner.connect();
  try { return await fn(owner); } finally { await owner.end(); }
}

async function partitions (owner, namespace) {
  const { rows } = await owner.query(`SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid WHERE i.inhparent=to_regclass($1)`, [checkNamespace(namespace) + '.devicestatus_rows']);
  return rows;
}

async function inTransaction (owner, fn) {
  await owner.query('BEGIN');
  try {
    await owner.query("SET LOCAL lock_timeout = '5s'");
    await owner.query('SET LOCAL row_security = off');
    const result = await fn();
    await owner.query('COMMIT');
    return result;
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
}

async function ensurePartitions (owner, { namespace, now = Date.now(), aheadDays = 3 }) {
  const ns = checkNamespace(namespace);
  const have = new Set((await partitions(owner, namespace)).map(p => p.name));
  const created = [];
  for (let ms = Date.parse(dayText(now - HOT_MS)); ms <= Date.parse(dayText(now + aheadDays * DAY)); ms += DAY) {
    const day = dayText(ms), name = partition(day);
    if (have.has(name)) continue;
    await inTransaction(owner, async () => {
      await owner.query('CREATE TEMP TABLE devicestatus_moving ON COMMIT DROP AS WITH moved AS (DELETE FROM ' + ns +
        ".devicestatus_rows_default WHERE day='" + day + "'::date RETURNING tenant,doc,day,resend_order) SELECT * FROM moved");
      await owner.query('CREATE TABLE ' + ns + '.' + name + ' PARTITION OF ' + ns + ".devicestatus_rows FOR VALUES FROM ('" + day + "') TO ('" + dayText(ms + DAY) + "')");
      await owner.query('INSERT INTO ' + ns + '.devicestatus_rows (tenant,doc,day,resend_order) SELECT tenant,doc,day,resend_order FROM devicestatus_moving');
    });
    created.push(day);
  }
  return created;
}

async function dropSealedPartitions (owner, { namespace, now = Date.now() }) {
  const ns = checkNamespace(namespace);
  const horizon = dayText(now - HOT_MS);
  const dropped = [], kept = [];
  for (const { name, bound } of await partitions(owner, namespace)) {
    const m = /TO \('(\d{4}-\d{2}-\d{2})'\)/.exec(bound || '');
    if (!m || m[1] > horizon) continue;
    await inTransaction(owner, async () => {
      const left = (await owner.query('SELECT count(*)::int AS n FROM ' + ns + '.' + name)).rows[0].n;
      if (left) return kept.push({ name, rows: left });
      await owner.query('ALTER TABLE ' + ns + '.devicestatus_rows DETACH PARTITION ' + ns + '.' + name);
      await owner.query('DROP TABLE ' + ns + '.' + name);
      dropped.push(name);
    });
  }
  return { dropped, kept };
}

async function sealAll ({ ownerConnectionString, connectionString, namespace, lifecycleNamespace, now = Date.now(), aheadDays = 3 }) {
  const ns = checkNamespace(namespace);
  return withOwner(ownerConnectionString, async owner => {
    const created = await ensurePartitions(owner, { namespace, now, aheadDays });
    // The tenant uuid set_config binds comes from the key the rows carry.
    const keys = (await owner.query(`SELECT n.nspname FROM pg_constraint c JOIN pg_class t ON t.oid=c.confrelid
      JOIN pg_namespace n ON n.oid=t.relnamespace WHERE c.conrelid=to_regclass($1) AND c.contype='f' AND t.relname='storage_tenant_keys'`,
    [ns + '.devicestatus_rows'])).rows;
    if (keys.length !== 1) throw new Error('DEVICE_STATUS_SEAL_KEYS_UNBOUND');
    const tenants = await inTransaction(owner, async () => (await owner.query('SELECT DISTINCT k.tenant_id::text AS tenant FROM ' + ns +
      '.devicestatus_rows r JOIN "' + keys[0].nspname + '".storage_tenant_keys k ON k.tenant_key=r.tenant WHERE r.day < ' + HORIZON + ' ORDER BY 1')).rows.map(r => r.tenant));
    let sealed = 0;
    for (const tenant of tenants) sealed += await sealTenant({ connectionString, namespace, lifecycleNamespace, tenant });
    const { dropped, kept } = await dropSealedPartitions(owner, { namespace, now });
    return { created, tenants: tenants.length, sealed, dropped, kept };
  });
}

if (require.main === module) {
  const [namespace, lifecycleNamespace] = process.argv.slice(2);
  scope.setTenancyMode('multi');
  sealAll({ namespace, lifecycleNamespace: lifecycleNamespace || undefined, connectionString: process.env.NS_DEVICESTATUS_SEAL_URI,
    ownerConnectionString: process.env.NS_DEVICESTATUS_SEAL_OWNER_URI })
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error('Device-status sealing failed', error.code || error.message); process.exitCode = 1; });
}
module.exports = { sealTenant, sealAll, ensurePartitions, dropSealedPartitions };
