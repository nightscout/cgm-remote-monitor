'use strict';

// The device-status seal job (decision devicestatus-tenant-day-seal; C1(3) as
// amended 2026-11-30). It runs on a schedule (hourly, off :00) and does the
// routine work the write path no longer does:
//
//   1. premake: the owner keeps a partition for every day from the hot
//      horizon to about a week ahead. A missing day's child is built empty
//      outside any parent lock (LIKE ... with a CHECK on its bounds), then
//      attached alone under a short lock_timeout. Rows the DEFAULT partition
//      already holds for that day move into the unattached child first
//      (repair only). A day that does not attach is retried on the next run.
//   2. tenants: every tenant with hot rows before the horizon whose phase
//      hour is this run's, or whose oldest such day missed its run, is sealed
//      in its own transaction under the tenant's seal lock and, when a
//      lifecycle namespace is given, the generation fence. Tenants run one
//      after another over one reused connection; a suspended tenant (a
//      restore) is skipped and reported.
//   3. drop: a day partition before the horizon is detached once it is empty
//      (checked again in the transaction that holds the lock), then dropped,
//      each under the same short lock_timeout; a busy day is retried next run.
//
// Each step can be stopped and run again: a stopped tenant transaction rolls
// back, and every document stays readable exactly once (hot or sealed).
const crypto = require('node:crypto');
const { Client, Pool } = require('pg');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const generation = require('../lib/tenant-lifecycle/generation-scope');
const days = require('../lib/storage/devicestatus-days');
const { HOT_MS } = require('../lib/storage/devicestatus-sealing');
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const CHILD = /^devicestatus_rows_(\d{4})(\d{2})(\d{2})$/;
const DAY = 86400000;
// Premake about a week ahead (R6-LOCK ruling, C1(3)): a day that fails to
// attach leaves six days of cushion; an empty future partition costs about
// 0.1 page per insert (measured, R6-LOCK).
const AHEAD_DAYS = 7;
// Partition DDL waits at most this long for its locks per attempt (C1(3)).
const LOCK_TIMEOUT_MS = 200;
// A few attempts per run with capped, jittered backoff (C7(9)); the next
// hourly run is the long retry.
const ATTEMPTS = 3;
const PHASES = 24;
const dayText = ms => new Date(ms).toISOString().slice(0, 10);
const partition = day => 'devicestatus_rows_' + day.replace(/-/g, '');
const dayOf = name => { const m = CHILD.exec(name); return m ? m[1] + '-' + m[2] + '-' + m[3] : null; };
const HORIZON = "((statement_timestamp() AT TIME ZONE 'UTC') - interval '" + HOT_MS / 1000 + " seconds')::date";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Equal jitter: half the capped backoff plus a random half.
const backoff = attempt => { const cap = Math.min(1000, 50 * 2 ** attempt); return cap / 2 + Math.random() * cap / 2; };
// A tenant's seal hour from its id, stable across runs (in-tree prior art:
// lib/tenant-connector/runtime.js phaseOf).
const phaseOf = tenant => crypto.createHash('sha256').update(String(tenant)).digest().readUInt32BE(0) % PHASES;

function checkNamespace (namespace) {
  if (typeof namespace !== 'string' || !NAME.test(namespace)) throw new TypeError('A device-status namespace is required');
  return '"' + namespace + '"';
}

// One tenant-bound connection (and, under the fence, one lifecycle pool)
// reused for every tenant of a run.
async function openSealer ({ connectionString, namespace, lifecycleNamespace }) {
  checkNamespace(namespace);
  if (!connectionString) throw new TypeError('An operator connection is required');
  const pool = lifecycleNamespace ? new Pool({ connectionString, max: 1 }) : null;
  const window = pool ? generation.create({ namespace: lifecycleNamespace, lockRule: 'tenant-id-sha256-v1', pool }) : null;
  let connection;
  const close = async () => {
    if (connection) await connection.end();
    if (window) await window.close();
    if (pool) await pool.end();
  };
  try {
    if (window) await window.ready();
    connection = await connect({ connectionString, ...(window ? { operationWindow: window } : {}), max: 1, direct: true });
  } catch (error) { await close(); throw error; }
  const store = days.create({ connection, namespace });
  // { days, documents } sealed for the tenant, in one transaction.
  const seal = tenant => {
    const run = () => connection.transaction(() => store.sealDue());
    return scope.withTenant(tenant, () => window ? window.run(tenant, run) : run());
  };
  return { seal, close };
}

// One tenant, one transaction (tests, repair): the documents sealed.
async function sealTenant (options) {
  const sealer = await openSealer(options);
  try { return (await sealer.seal(options.tenant)).documents; } finally { await sealer.close(); }
}

// The owner connection: the seal owner login (a BYPASSRLS member of the device-status owner role, C6(3)).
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

// Day tables of the namespace that are not attached: a premade child that
// has not attached yet, or a detached day whose drop has not run yet.
async function unattached (owner, namespace) {
  const { rows } = await owner.query(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relkind='r' AND NOT c.relispartition AND c.relname ~ '^devicestatus_rows_[0-9]{8}$'`, [namespace]);
  return rows.map(r => r.name);
}

async function inTransaction (owner, fn, lockTimeoutMs = LOCK_TIMEOUT_MS) {
  await owner.query('BEGIN');
  try {
    await owner.query("SET LOCAL lock_timeout = '" + Math.trunc(lockTimeoutMs) + "ms'");
    await owner.query('SET LOCAL row_security = off');
    const result = await fn();
    await owner.query('COMMIT');
    return result;
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
}

// A lock timeout (55P03) or a deadlock victim (40P01) is retried a few
// times; then undefined (busy, retried next run). Anything else throws.
async function withRetry (owner, fn, stats, attempts = ATTEMPTS) {
  for (let attempt = 1; ; attempt++) {
    stats.attempts++;
    try { return await inTransaction(owner, fn); } catch (error) {
      if (!['55P03', '40P01'].includes(error.code)) throw error;
      stats.timeouts++;
      if (attempt >= attempts) return undefined;
      await sleep(backoff(attempt));
    }
  }
}

async function ensurePartitions (owner, { namespace, now = Date.now(), aheadDays = AHEAD_DAYS, attempts = ATTEMPTS }) {
  const ns = checkNamespace(namespace), parent = ns + '.devicestatus_rows';
  const have = new Set((await partitions(owner, namespace)).map(p => p.name));
  const waiting = new Set(await unattached(owner, namespace));
  // A child is built as this connection's role (the seal owner login: ATTACH's foreign-key validation against the
  // forced-RLS key table needs its BYPASSRLS) and handed to the parent's owner before it attaches, so every day
  // partition belongs to the device-status owner role (C6(3)); the login holds SET on that role for ALTER ... OWNER.
  const parentOwner = (await owner.query(`SELECT pg_get_userbyid(relowner) AS name, pg_get_userbyid(relowner)=current_user AS self
    FROM pg_class WHERE oid=to_regclass($1)`, [parent])).rows[0];
  if (!parentOwner) throw new Error('DEVICE_STATUS_PARENT_MISSING');
  const handOver = parentOwner.self ? null : ' OWNER TO "' + parentOwner.name.replace(/"/g, '""') + '"';
  const created = [], pending = [], stats = { attempts: 0, timeouts: 0 };
  for (let ms = Date.parse(dayText(now - HOT_MS)); ms <= Date.parse(dayText(now + aheadDays * DAY)); ms += DAY) {
    const day = dayText(ms), next = dayText(ms + DAY), name = partition(day), child = ns + '.' + name;
    if (have.has(name)) continue;
    // Built empty with the parent's columns, defaults, generated columns,
    // CHECKs, indexes and storage, and a valid bound CHECK so ATTACH skips
    // the child's scan. Only ACCESS SHARE on the parent.
    const built = waiting.has(name) || await withRetry(owner, async () => {
      await owner.query('CREATE TABLE ' + child + ' (LIKE ' + parent +
        ' INCLUDING DEFAULTS INCLUDING GENERATED INCLUDING CONSTRAINTS INCLUDING INDEXES INCLUDING STORAGE, CONSTRAINT ' + name +
        "_bound CHECK (day >= '" + day + "'::date AND day < '" + next + "'::date))");
      return true;
    }, stats, attempts);
    // The attach alone takes the parent's SHARE UPDATE EXCLUSIVE, the DEFAULT
    // partition's ACCESS EXCLUSIVE and the key table's SHARE ROW EXCLUSIVE
    // (foreign-key clone; R6-LOCK); rows the DEFAULT holds for the day move first.
    const attached = built && await withRetry(owner, async () => {
      if (handOver) await owner.query('ALTER TABLE ' + child + handOver);
      await owner.query('WITH moved AS (DELETE FROM ' + ns + ".devicestatus_rows_default WHERE day='" + day +
        "'::date RETURNING tenant,doc,day,resend_order) INSERT INTO " + child + ' (tenant,doc,day,resend_order) SELECT tenant,doc,day,resend_order FROM moved');
      await owner.query('ALTER TABLE ' + parent + ' ATTACH PARTITION ' + child + " FOR VALUES FROM ('" + day + "') TO ('" + next + "')");
      return true;
    }, stats, attempts);
    (attached ? created : pending).push(day);
  }
  return { created, pending, attempts: stats.attempts, timeouts: stats.timeouts };
}

// Detach, then drop in a separate transaction: the detach holds the key
// table's SHARE ROW EXCLUSIVE and the drop needs its ACCESS EXCLUSIVE, so
// one transaction holding the first while it waits for the second queues
// key reads behind it (R6-LOCK confirmation, drop step). A non-empty day
// stays (a tenant not sealed yet, or suspended for a restore).
async function dropSealedPartitions (owner, { namespace, now = Date.now(), attempts = ATTEMPTS }) {
  const ns = checkNamespace(namespace), parent = ns + '.devicestatus_rows';
  const horizon = dayText(now - HOT_MS);
  const dropped = [], kept = [], busy = [], detached = [], stats = { attempts: 0, timeouts: 0 };
  const rowsIn = async child => (await owner.query('SELECT count(*)::int AS n FROM ' + child)).rows[0].n;
  const NOT_EMPTY = 'DEVICE_STATUS_PARTITION_NOT_EMPTY';
  for (const { name, bound } of await partitions(owner, namespace)) {
    const m = /TO \('(\d{4}-\d{2}-\d{2})'\)/.exec(bound || '');
    if (!m || m[1] > horizon) continue;
    const child = ns + '.' + name;
    const left = await rowsIn(child);
    if (left) { kept.push({ name, rows: left }); continue; }
    // The emptiness check is repeated under the lock DETACH holds; rows found
    // there roll the detach back.
    const outcome = await withRetry(owner, async () => {
      await owner.query('ALTER TABLE ' + parent + ' DETACH PARTITION ' + child);
      const late = await rowsIn(child);
      if (late) throw Object.assign(new Error(NOT_EMPTY), { rows: late });
      return true;
    }, stats, attempts).catch(error => {
      if (error.message !== NOT_EMPTY) throw error;
      kept.push({ name, rows: error.rows });
      return false;
    });
    if (outcome) detached.push(name);
    else if (outcome === undefined) busy.push(name);
  }
  // Detached days, from this run or an earlier one whose drop did not get its
  // lock, and stale premade children before the horizon. A detached table is
  // out of every write's reach; its emptiness is checked again under the lock.
  const stale = (await unattached(owner, namespace)).filter(name => dayOf(name) < horizon);
  for (const name of new Set([...detached, ...stale])) {
    const child = ns + '.' + name;
    const outcome = await withRetry(owner, async () => {
      await owner.query('LOCK TABLE ' + child + ' IN ACCESS EXCLUSIVE MODE');
      const left = await rowsIn(child);
      if (!left) await owner.query('DROP TABLE ' + child);
      return { left };
    }, stats, attempts);
    if (outcome === undefined) busy.push(name);
    else if (outcome.left) kept.push({ name, rows: outcome.left, detached: true });
    else dropped.push(name);
  }
  return { dropped, kept, busy, attempts: stats.attempts, timeouts: stats.timeouts };
}

// Tenants with hot rows before the horizon: due when this run is their phase
// hour (C7(9): daily work split across runs by tenant phase), or overdue when
// a day more than one day past the horizon is still hot (a missed run).
// all: every such tenant (repair).
async function dueTenants (owner, { namespace, now = Date.now(), all = false }) {
  const ns = checkNamespace(namespace);
  // The tenant uuid set_config binds comes from the key the rows carry.
  const keys = (await owner.query(`SELECT n.nspname FROM pg_constraint c JOIN pg_class t ON t.oid=c.confrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace WHERE c.conrelid=to_regclass($1) AND c.contype='f' AND t.relname='storage_tenant_keys'`,
  [ns + '.devicestatus_rows'])).rows;
  if (keys.length !== 1) throw new Error('DEVICE_STATUS_SEAL_KEYS_UNBOUND');
  const rows = await inTransaction(owner, async () => (await owner.query('SELECT k.tenant_id::text AS tenant, bool_or(r.day < ' + HORIZON +
    ' - 1) AS overdue FROM ' + ns + '.devicestatus_rows r JOIN "' + keys[0].nspname + '".storage_tenant_keys k ON k.tenant_key=r.tenant WHERE r.day < ' +
    HORIZON + ' GROUP BY 1 ORDER BY 1')).rows, 0);
  const hour = new Date(now).getUTCHours();
  return { pending: rows.length, due: rows.filter(r => all || r.overdue || phaseOf(r.tenant) === hour).map(r => r.tenant) };
}

async function sealAll ({ ownerConnectionString, connectionString, namespace, lifecycleNamespace, now = Date.now(), aheadDays = AHEAD_DAYS, all = false }) {
  checkNamespace(namespace);
  const started = Date.now();
  return withOwner(ownerConnectionString, async owner => {
    const premake = await ensurePartitions(owner, { namespace, now, aheadDays });
    const { pending, due } = await dueTenants(owner, { namespace, now, all });
    const result = { tenantsPending: pending, tenants: due.length, sealed: 0, sealedTenantDays: 0, suspended: [], failed: [] };
    const sealStarted = Date.now();
    if (due.length) {
      const sealer = await openSealer({ connectionString, namespace, lifecycleNamespace });
      try {
        for (const tenant of due) {
          try {
            const done = await sealer.seal(tenant);
            result.sealed += done.documents;
            result.sealedTenantDays += done.days;
          } catch (error) {
            if (error && error.code === 'LIFECYCLE_WINDOW_SUSPENDED') result.suspended.push(tenant);
            else result.failed.push({ tenant, code: (error && (error.code || error.message)) || 'unknown' });
          }
        }
      } finally { await sealer.close(); }
    }
    const sealMs = Date.now() - sealStarted;
    const drop = await dropSealedPartitions(owner, { namespace, now });
    const attached = (await partitions(owner, namespace)).map(p => p.name);
    return {
      created: premake.created, pendingAttach: premake.pending, attachAttempts: premake.attempts, attachTimeouts: premake.timeouts,
      ...result, sealMs, dropped: drop.dropped, kept: drop.kept, busy: drop.busy, dropAttempts: drop.attempts, dropTimeouts: drop.timeouts,
      partitions: attached.length, nextDayPartition: attached.includes(partition(dayText(now + DAY))), durationMs: Date.now() - started
    };
  });
}

if (require.main === module) {
  const [namespace, lifecycleNamespace] = process.argv.slice(2);
  scope.setTenancyMode('multi');
  sealAll({ namespace, lifecycleNamespace: lifecycleNamespace || undefined, connectionString: process.env.NS_DEVICESTATUS_SEAL_URI,
    ownerConnectionString: process.env.NS_DEVICESTATUS_SEAL_OWNER_URI })
    .then(result => {
      console.log(JSON.stringify(result));
      // A failed tenant, or no partition for tomorrow, fails the run; a
      // suspended tenant, a kept day and a busy lock are reported only.
      if (result.failed.length || !result.nextDayPartition) process.exitCode = 1;
    })
    .catch(error => { console.error('Device-status sealing failed', error.code || error.message); process.exitCode = 1; });
}
module.exports = { sealTenant, sealAll, openSealer, ensurePartitions, dropSealedPartitions, dueTenants, phaseOf, AHEAD_DAYS, LOCK_TIMEOUT_MS };
