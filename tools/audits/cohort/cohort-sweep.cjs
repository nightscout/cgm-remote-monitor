'use strict';
// Synthetic cohort sweep (S4 phase 0, cohort-independent-statements).
//
// For each N, a fresh database gets the freeze's lean catalogues (storage keys,
// entries, treatments), N unrelated tenants with 14 dictionary labels each
// (and, with --clinical, a fixed small clinical depth each), then one target
// tenant whose rows never change. The target's serving statements run under
// the api role (FORCE ROW LEVEL SECURITY, NOBYPASSRLS) through the product's
// own storage ports, and every statement is measured with
// EXPLAIN (ANALYZE, BUFFERS) inside a savepoint before it executes (the
// operation's COMMIT is sent as ROLLBACK). The warm (second) run is reported.
//
//   NS_COHORT_ADMIN_URI=postgres://.../<db with "test"> node tools/audits/cohort/cohort-sweep.cjs \
//     --n=0,250,1000,3000,10000 [--clinical] [--probe=<name>] [--devicestatus] --out=<dir>
//
// --devicestatus (S4a step 2, C1(7)) adds the sealed device-status layout: every unrelated tenant holds the last
// 2 h of device status (24 rows, packed or interleaved as --clinical), the target 2 days at 5 minutes (576 rows),
// and the target's window reads are measured with the rows each examines.
//
// Pages are shared hit + read blocks at the plan root (signals, not gates).
// Each statement also reports its plan nodes' exclusive pages, so the node
// that grows with N is named.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const R = path.resolve(__dirname, '../../..');
const app = name => require(path.join(R, name));
const pg = require('pg');
const { ObjectId } = require('mongodb');
const { run } = app('lib/migrations/postgres');
const storageKeys = app('lib/storage/lean-storage-keys');
const connect = app('lib/storage/postgres-connection');
const scope = app('lib/storage/tenant-scope');
const { fromMongo } = app('lib/storage/filter');
const createWrite = app('lib/storage/postgres-entries-write');
const createRead = app('lib/storage/postgres-entries-read');
const { followerEntries } = app('lib/storage/postgres-follower-entries');
const { grant } = app('tests/fixtures/tenant-insertion-grants');
const probes = require('./probes.cjs');

const ADMIN = process.env.NS_COHORT_ADMIN_URI;
if (!ADMIN || !/test/.test(new URL(ADMIN).pathname)) throw new Error('NS_COHORT_ADMIN_URI to a disposable *test* database required');
const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v === undefined ? true : v]));
const NS_LIST = String(args.n || '0,250,1000,3000,10000').split(',').map(Number);
// --clinical: other tenants also hold 2 h of sgv (24 rows) and 8 treatments each. 'packed' (default) writes them
// before the target; 'interleaved' writes each 5-minute slot of the last 2 h for every tenant just before the
// target's own row for that slot, so the target's recent rows share heap pages with other tenants' rows.
const CLINICAL = args.clinical ? (args.clinical === true ? 'packed' : String(args.clinical)) : false;
if (CLINICAL && !['packed', 'interleaved'].includes(CLINICAL)) throw new Error('--clinical=packed|interleaved');
const PROBE = args.probe || 'freeze';
const DEVICESTATUS = !!args.devicestatus;
const OUT = args.out || process.cwd();
const KEEP = !!args.keep;

// The KL audit's namespace names, so statement shas compare with KL's results.json.
const NS = { keys: 'nsdemo_storagekeys', entries: 'nsdemo_entries', treatments: 'nsdemo_treatments', devicestatus: 'nsdemo_devicestatus' };
const ROLE = 's4p0_api';
const TARGET = 'a0000000-0000-4000-8000-000000000002';
const OTHER = 'a0000000-0000-4000-8000-000000000003'; // cross-tenant control: provisioned, rows of its own
const TARGET_ONLY = 'target-only-device-s4p0';
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const NOW = Date.UTC(2026, 10, 29, 4, 7, 0);
const sha1 = v => crypto.createHash('sha1').update(v).digest('hex');
const iso = ms => new Date(ms).toISOString();
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);

// The cohort dictionary: 14 labels a tenant typically holds (KL's 3k fixture: 41,391 labels / 3,022 keys).
const LABELS = [
  ['device', 'CGMBLEKit Dexcom G6 21.0'], ['device', 'xDrip-DexcomG6'], ['device', 'loop://iPhone'],
  ['type', 'sgv'], ['type', 'mbg'], ['type', 'cal'],
  ['direction', 'Flat'], ['direction', 'FortyFiveUp'], ['direction', 'FortyFiveDown'],
  ['enteredBy', 'loop://iPhone'], ['enteredBy', 'careportal'],
  ['eventType', 'Temp Basal'], ['eventType', 'Correction Bolus'], ['eventType', 'Profile Switch']
];

// ---------------------------------------------------------------- statement capture (api role only)
const orig = pg.Client.prototype.query;
const EXPLAINABLE = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|VALUES)\b/i;
let capture = null;
const fullTexts = new Map();   // sha -> full statement text (input to leakproof-lint.cjs)
const walk = (node, parent) => [{ node, parent }, ...(node.Plans || []).flatMap(c => walk(c, node))];
const pages = n => (n['Shared Hit Blocks'] || 0) + (n['Shared Read Blocks'] || 0);
function summarise (plan) {
  const top = plan[0];
  const nodes = walk(top.Plan).map(({ node }) => {
    const own = pages(node) - (node.Plans || []).reduce((s, c) => s + pages(c), 0);
    return { node: [node['Parent Relationship'] === 'InitPlan' || node['Parent Relationship'] === 'SubPlan' ? node['Parent Relationship'] : '',
      node['Node Type'], node['Relation Name'] || '', node['Index Name'] || ''].filter(Boolean).join(' '), own,
    loops: node['Actual Loops'], rows: node['Actual Rows'], removed: node['Rows Removed by Filter'] || 0 };
  });
  return { pages: pages(top.Plan), ms: top['Execution Time'], nodes: nodes.filter(n => n.own > 0) };
}
pg.Client.prototype.query = function (config, values, callback) {
  const text = typeof config === 'string' ? config : config && config.text;
  if (!capture || typeof text !== 'string' || typeof callback === 'function' || this.connectionParameters.user !== ROLE) return orig.apply(this, arguments);
  const client = this, params = Array.isArray(values) ? values : (config && config.values) || undefined;
  const job = async () => {
    const kw = (/^\s*([A-Za-z]+)/.exec(text) || [])[1]?.toUpperCase();
    if (kw === 'COMMIT') { const r = await orig.call(client, 'ROLLBACK'); r.command = 'COMMIT'; return r; }
    const flat = text.replace(/\s+/g, ' ').trim();
    const record = { sha: sha1(flat).slice(0, 10), kw, text: flat.slice(0, 400) };
    fullTexts.set(record.sha, flat);
    if (EXPLAINABLE.test(text) && !/set_config\(/.test(text)) {
      await orig.call(client, 'SAVEPOINT s4p0_sp');
      try {
        const plan = (await orig.call(client, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + text, params)).rows[0]['QUERY PLAN'];
        Object.assign(record, summarise(plan));
      } catch (e) { record.explainError = String(e.message).slice(0, 200); }
      await orig.call(client, 'ROLLBACK TO SAVEPOINT s4p0_sp');
      await orig.call(client, 'RELEASE SAVEPOINT s4p0_sp');
      capture.push(record);
    }
    try { const r = await orig.call(client, config, values); record.rows = r.rows?.length; return r; }
    catch (e) { record.error = String(e.code || '') + ' ' + String(e.message).slice(0, 200); throw e; }
  };
  const chained = (client.__chain || Promise.resolve()).then(job, job);
  client.__chain = chained.catch(() => {});
  return chained;
};

// ---------------------------------------------------------------- data
let counter = 0;
const oid = (ms, ordinal, domain) => Math.floor(ms / 1000).toString(16).padStart(8, '0') + ordinal.toString(16).padStart(4, '0') +
  domain.toString(16).padStart(2, '0') + (++counter).toString(16).padStart(10, '0');
const entryDoc = (ms, ordinal, i) => ({ _id: new ObjectId(oid(ms, ordinal, 1)), type: 'sgv', sgv: 100 + Math.round(40 * Math.sin(i / 20)), direction: 'Flat',
  device: 'CGMBLEKit Dexcom G6 21.0', date: ms, dateString: iso(ms), sysTime: iso(ms), utcOffset: 0, srvModified: ms + 30000, srvCreated: ms + 30000 });
function treatmentsOfDay (dayStart, ordinal, dayIndex) {
  const out = [];
  const push = (ms, doc) => { if (ms <= NOW) out.push({ _id: new ObjectId(oid(ms, ordinal, 2)), created_at: iso(ms), utcOffset: 0, srvModified: ms + 3000, srvCreated: ms + 3000, ...doc }); };
  for (let h = 0; h < 24; h++) push(dayStart + h * HOUR + 2 * MIN, { eventType: 'Temp Basal', enteredBy: 'loop://iPhone', duration: 30, rate: 0.85, absolute: 0.85, syncIdentifier: sha1('tb' + ordinal + dayIndex + ':' + h) });
  for (let k = 0; k < 8; k++) push(dayStart + (k * 3 + 1) * HOUR + 7 * MIN, { eventType: 'Correction Bolus', enteredBy: 'loop://iPhone', insulin: 0.35, syncIdentifier: sha1('cb' + ordinal + dayIndex + ':' + k) });
  if (dayIndex % 7 === 0) push(dayStart + 9 * HOUR + 17 * MIN, { eventType: 'Profile Switch', enteredBy: 'loop://iPhone', profile: 'Default', duration: 0, syncIdentifier: sha1('ps' + ordinal + dayIndex) });
  if (dayIndex % 3 === 1) push(dayStart + 20 * HOUR + 23 * MIN, { eventType: 'Site Change', enteredBy: 'careportal' });
  return out;
}

// ---------------------------------------------------------------- one database per N
async function database (n) {
  const base = new URL(ADMIN);
  const name = 's4p0_n' + n + (CLINICAL ? CLINICAL[0] : '') + '_' + PROBE.replace(/[^a-z0-9]/g, '') + '_test';
  const admin0 = new pg.Client({ connectionString: ADMIN });
  await admin0.connect();
  await admin0.query('DROP DATABASE IF EXISTS ' + name);
  await admin0.query('CREATE DATABASE ' + name);
  const exists = (await admin0.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [ROLE])).rowCount;
  const secret = crypto.randomBytes(12).toString('hex');
  if (!exists) await admin0.query(`CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${secret}'`);
  else await admin0.query(`ALTER ROLE ${ROLE} PASSWORD '${secret}'`);
  await admin0.end();
  base.pathname = '/' + name;
  const api = new URL(base); api.username = ROLE; api.password = secret;
  return { name, adminUri: base.toString(), apiUri: api.toString() };
}

async function install (db, admin) {
  await run('up', { direct: true, connectionString: db.adminUri, namespace: NS.keys, catalogue: storageKeys.catalogue });
  for (const d of ['entries', 'treatments']) {
    const catalogue = app('migrations/candidates/postgres-' + d + '-lean-v1.json');
    await run('up', { direct: true, connectionString: db.adminUri, namespace: NS[d], catalogue, storageKeysNamespace: NS.keys });
    await admin.query(`GRANT USAGE ON SCHEMA "${NS[d]}" TO ${ROLE}`);
    await grant(admin, { namespace: NS[d], role: ROLE, domain: d, catalogue, storageKeysNamespace: NS.keys });
  }
  if (DEVICESTATUS) {
    const catalogue = app('migrations/candidates/postgres-devicestatus-socket-order-v1.json');
    await run('up', { direct: true, connectionString: db.adminUri, namespace: NS.devicestatus, catalogue, storageKeysNamespace: NS.keys });
    await admin.query(`GRANT USAGE ON SCHEMA "${NS.devicestatus}" TO ${ROLE}`);
    await grant(admin, { namespace: NS.devicestatus, role: ROLE, domain: 'devicestatus', catalogue, storageKeysNamespace: NS.keys });
  }
  await probes.apply(PROBE, admin, NS, ROLE);
}

// One 5-minute device-status slot (NOW - i*5 min) for every cohort tenant, straight into the hot rows.
async function cohortStatusSlot (admin, i) {
  await admin.query(`INSERT INTO ${NS.devicestatus}.devicestatus_rows (tenant, doc, day)
    SELECT k.tenant_key, jsonb_build_object('_id', lpad(to_hex(k.tenant_key),12,'0')||lpad(to_hex(s.i),12,'0'), 'created_at', t.iso,
      'device', 'loop://iPhone', 'utcOffset', 0, 'srvModified', $1::bigint - s.i*300000 + 3000,
      'loop', jsonb_build_object('iob', jsonb_build_object('iob', 0.5), 'cob', jsonb_build_object('cob', 0), 'predicted', jsonb_build_object('values', to_jsonb(array_fill(110, ARRAY[48]))))),
      substr(t.iso,1,10)::date
    FROM ${NS.keys}.storage_tenant_keys k CROSS JOIN (SELECT $2::int AS i) s
    CROSS JOIN LATERAL (SELECT to_char(to_timestamp(($1::bigint - s.i*300000)/1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS iso) t
    WHERE k.tenant_id::text LIKE 'c0000000-%' ORDER BY k.tenant_key`, [NOW, i]);
}
const statusDoc = (ms, ordinal) => ({ _id: new ObjectId(oid(ms, ordinal, 3)).toHexString(), created_at: iso(ms), device: 'loop://iPhone', utcOffset: 0,
  srvModified: ms + 3000, loop: { iob: { iob: 0.5 }, cob: { cob: 0 }, predicted: { values: Array(48).fill(110) } } });

async function seedCohort (admin, n) {
  if (!n) return;
  const K = NS.keys;
  await admin.query(`INSERT INTO ${K}.storage_tenant_keys(tenant_id) SELECT ('c0000000-0000-4000-8000-'||lpad(g::text,12,'0'))::uuid FROM generate_series(1,$1) g`, [n]);
  await admin.query(`INSERT INTO ${K}.storage_labels(tenant_id,kind,value)
    SELECT ('c0000000-0000-4000-8000-'||lpad(g::text,12,'0'))::uuid, l.kind, l.value
    FROM generate_series(1,$1) g CROSS JOIN unnest($2::text[], $3::text[]) WITH ORDINALITY l(kind, value, ord) ORDER BY g, l.ord`,
  [n, LABELS.map(l => l[0]), LABELS.map(l => l[1])]);
  if (DEVICESTATUS && CLINICAL !== 'interleaved') for (let i = 24; i >= 1; i--) await cohortStatusSlot(admin, i);
  if (!CLINICAL) return;
  if (CLINICAL === 'packed') for (let i = 24; i >= 1; i--) await cohortEntrySlot(admin, i);
  await admin.query(`INSERT INTO ${NS.treatments}.treatments_rows (tenant, object_id, srv_modified, srv_created, utc_offset, entered_by, event_type, insulin, created_ms, flags, extras)
    SELECT k.tenant_key, decode(lpad(to_hex(k.tenant_key),12,'0')||lpad(to_hex(i),12,'0'),'hex'), c+3000, c+3000, 0, lb.label_key, le.label_key, 0.35, c, 1,
      jsonb_build_object('syncIdentifier', md5(k.tenant_key::text||':'||i))
    FROM ${K}.storage_tenant_keys k
    JOIN ${K}.storage_labels lb ON lb.tenant_id=k.tenant_id AND lb.kind='enteredBy' AND lb.value='loop://iPhone'
    JOIN ${K}.storage_labels le ON le.tenant_id=k.tenant_id AND le.kind='eventType' AND le.value='Correction Bolus'
    CROSS JOIN generate_series(1,8) i CROSS JOIN LATERAL (SELECT $1::bigint - i*900000 AS c) x
    ORDER BY k.tenant_key, i`, [NOW]);
}

// One 5-minute sgv slot (NOW - i*5 min) for every cohort tenant, keyed through each tenant's own labels.
async function cohortEntrySlot (admin, i) {
  const K = NS.keys;
  await admin.query(`INSERT INTO ${NS.entries}.entries_rows (tenant, object_id, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, flags)
    SELECT k.tenant_key, decode(lpad(to_hex(k.tenant_key),12,'0')||lpad(to_hex(s.i),12,'0'),'hex'), d+30000, d+30000, 0, d, 110, lt.label_key, ld.label_key, lv.label_key, 3
    FROM ${K}.storage_tenant_keys k
    JOIN ${K}.storage_labels lt ON lt.tenant_id=k.tenant_id AND lt.kind='type' AND lt.value='sgv'
    JOIN ${K}.storage_labels ld ON ld.tenant_id=k.tenant_id AND ld.kind='direction' AND ld.value='Flat'
    JOIN ${K}.storage_labels lv ON lv.tenant_id=k.tenant_id AND lv.kind='device' AND lv.value='CGMBLEKit Dexcom G6 21.0'
    CROSS JOIN (SELECT $2::int AS i) s CROSS JOIN LATERAL (SELECT ($1::bigint - s.i*300000)::double precision AS d) x
    WHERE k.tenant_id::text LIKE 'c0000000-%'
    ORDER BY k.tenant_key`, [NOW, i]);
}

// ---------------------------------------------------------------- the target's operations
function ports (conn) {
  const lean = d => ({ domain: d, namespace: NS[d], storageKeysNamespace: NS.keys });
  const write = d => createWrite({ connection: conn, table: NS[d] + '.' + d, lean: lean(d), windowDomain: d, naturalReplace: true, keyOrder: d === 'treatments', dottedDomain: d, legacyPatterns: true });
  const v1read = d => createRead({ connection: conn, table: NS[d] + '.' + d, lean: lean(d), dottedDomain: d, legacyPatterns: true, latestTimeDomain: d });
  const v3read = d => createRead({ connection: conn, table: NS[d] + '.' + d, lean: lean(d) });
  const status = () => require(path.join(R, 'lib/storage/postgres-collection-intent'))({ connection: conn, logical: 'devicestatus', source: 'v3',
    table: NS.devicestatus + '.devicestatus', catalogue: app('migrations/candidates/postgres-devicestatus-socket-order-v1.json'), storageKeysNamespace: NS.keys }).storage;
  return { write, v1read, v3read, status, follower: followerEntries(conn, NS.entries + '.entries', lean('entries')) };
}

async function seedTenant (conn, tenant, ordinal, { only = false, admin = null } = {}) {
  const p = ports(conn);
  const tx = work => scope.withTenant(tenant, () => conn.transaction(work));
  // The cross-tenant control tenant holds one entry 30 days back: nothing in the target's window is its own.
  if (only) { await tx(() => p.write('entries').insertMany([entryDoc(NOW - 30 * DAY, ordinal, 0)])); return { entries: 1, treatments: 0 }; }
  const entries = [];
  for (let t = NOW - 2 * DAY, i = 0; t <= NOW - 5 * MIN; t += 5 * MIN, i++) entries.push(entryDoc(t, ordinal, i));
  const last = CLINICAL === 'interleaved' && admin ? 24 : 0;
  const older = entries.slice(0, entries.length - last);
  for (let i = 0; i < older.length; i += 100) await tx(() => p.write('entries').insertMany(older.slice(i, i + 100)));
  for (let k = last; k >= 1; k--) {   // slot NOW - k*5 min: the cohort's rows, then the target's
    await cohortEntrySlot(admin, k);
    await tx(() => p.write('entries').insertMany([entries[entries.length - k]]));
  }
  if (DEVICESTATUS) {
    const statuses = [];
    for (let t = NOW - 2 * DAY, i = 0; t <= NOW - 5 * MIN; t += 5 * MIN, i++) statuses.push(statusDoc(t, ordinal));
    const recent = CLINICAL === 'interleaved' && admin ? 24 : 0;
    const head = statuses.slice(0, statuses.length - recent);
    for (let i = 0; i < head.length; i += 100) await tx(() => p.status().insertMany(head.slice(i, i + 100)));
    for (let k = recent; k >= 1; k--) {
      await cohortStatusSlot(admin, k);
      await tx(() => p.status().insertMany([statuses[statuses.length - k]]));
    }
  }
  // One row 3 days back carries a label only the target holds (the label-visibility control).
  if (tenant === TARGET) await tx(() => p.write('entries').insertMany([{ ...entryDoc(NOW - 3 * DAY, ordinal, 0), device: TARGET_ONLY }]));
  const treatments = [];
  for (let d = 2; d >= 0; d--) treatments.push(...treatmentsOfDay(NOW - (NOW % DAY) - d * DAY, ordinal, 7 - d));
  await tx(() => p.write('treatments').insertMany(treatments));
  return { entries: entries.length, treatments: treatments.length };
}

// A KL statement with a complete text, run as is (fixed params).
const KL_SEEK = 'SELECT lean_object_id AS "_id", lean_identifier AS "identifier", lean_srv_modified AS "srv_modified", lean_srv_created AS "srv_created", lean_utc_offset AS "utc_offset", lean_date AS "date", lean_sgv AS "sgv", lean_type AS "type", lean_direction AS "direction", lean_device AS "device", lean_date_string_offset AS "date_string_offset", lean_sys_time_offset AS "sys_time_offset", lean_flags AS "flags", lean_extras AS "extras" FROM "nsdemo_entries"."entries" WHERE ((lean_date = $1::double precision AND lean_type_key = (SELECT label_key FROM "nsdemo_storagekeys".storage_labels WHERE tenant_id=NULLIF(current_setting(\'app.current_tenant_id\',true),\'\')::uuid AND kind=\'type\' AND value = $2::text)) AND COALESCE(CASE WHEN jsonb_typeof((coalesce(lean_extras,\'{}\'::jsonb) -> $3::text)) = \'boolean\' THEN ((coalesce(lean_extras,\'{}\'::jsonb) -> $3::text))::boolean = $4::boolean ELSE false END, false)) ORDER BY lean_object_id ASC';
const KL_RESEND_SEEK = 'SELECT lean_object_id AS "_id", lean_identifier AS "identifier", lean_srv_modified AS "srv_modified", lean_srv_created AS "srv_created", lean_utc_offset AS "utc_offset", lean_date AS "date", lean_sgv AS "sgv", lean_type AS "type", lean_direction AS "direction", lean_device AS "device", lean_date_string_offset AS "date_string_offset", lean_sys_time_offset AS "sys_time_offset", lean_flags AS "flags", lean_extras AS "extras" FROM "nsdemo_entries"."entries" WHERE ((lean_date = $1::double precision AND lean_type_key = (SELECT label_key FROM "nsdemo_storagekeys".storage_labels WHERE tenant_id=NULLIF(current_setting(\'app.current_tenant_id\',true),\'\')::uuid AND kind=\'type\' AND value = $2::text))) ORDER BY lean_object_id ASC';
const KL_INTERN = 'WITH binding AS MATERIALIZED (SELECT "nsdemo_storagekeys".ensure_storage_tenant_key() AS tenant) SELECT binding.tenant, x.v->>0 AS kind, x.v->>1 AS label, CASE WHEN x.v IS NOT NULL THEN "nsdemo_storagekeys".intern_storage_label(x.v->>0,x.v->>1) END AS id FROM binding LEFT JOIN jsonb_array_elements($1::jsonb) x(v) ON true ORDER BY x.v';
// The function bodies' own statements (storage keys catalogue 0001), measured on their own: EXPLAIN does not descend into SQL functions.
const K = NS.keys, BOUND = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";
const INNER = {
  'inner: storage_tenant_key() body': [`SELECT tenant_key FROM ${K}.storage_tenant_keys WHERE tenant_id=${BOUND}`, []],
  'inner: intern NOT EXISTS probe': [`SELECT NOT EXISTS (SELECT FROM ${K}.storage_labels WHERE tenant_id=${BOUND} AND kind=$1 AND value=$2)`, ['type', 'sgv']],
  'inner: intern final SELECT': [`SELECT label_key FROM ${K}.storage_labels WHERE tenant_id=${BOUND} AND kind=$1 AND value=$2`, ['type', 'sgv']],
  'inner: label key lookup (tenant_id, kind, value)': [`SELECT label_key FROM ${K}.storage_labels WHERE tenant_id=${BOUND} AND kind='type' AND value=$1::text`, ['sgv']],
  'inner: storage_label(kind, key) body': [`SELECT value FROM ${K}.storage_labels WHERE label_key=$1::integer AND tenant_id=${BOUND} AND kind='type'`, ['TARGET_SGV_KEY']]
};

function operations (conn, targetSgvKey) {
  const p = ports(conn);
  const recent = NOW - 10 * MIN - (NOW % (5 * MIN));
  const keyedOp = (date, fields) => ({ filter: fromMongo({ date: { $eq: date }, type: { $eq: 'sgv' } }), doc: { date, type: 'sgv', ...fields },
    setOnInsert: { _id: new ObjectId(), srvCreated: NOW }, unset: { isValid: '' } });
  const q = (text, params) => () => conn.query(text, params);
  const ops = {
    'KL 0229d9edd5 lean seek (entries POST new)': q(KL_SEEK, [NOW + 60000, 'sgv', 'isValid', false]),
    'KL 1739396dbf ensure + intern 3 labels (held)': q(KL_INTERN, [JSON.stringify([['device', 'CGMBLEKit Dexcom G6 21.0'], ['direction', 'Flat'], ['type', 'sgv']])]),
    'KL 1739396dbf ensure + intern 2 labels (treatments)': q(KL_INTERN, [JSON.stringify([['enteredBy', 'loop://iPhone'], ['eventType', 'Correction Bolus']])]),
    'port: entries keyed merge, new (v1/socket POST new)': () => p.write('entries').bulkUpsert([keyedOp(NOW + 60000, { sgv: 120, device: 'CGMBLEKit Dexcom G6 21.0', direction: 'Flat' })], { mode: 'merge' }),
    'port: entries keyed merge, resend recent': () => p.write('entries').bulkUpsert([keyedOp(recent, { sgv: 121 })], { mode: 'merge' }),
    'port: entries insertOne (v3 POST new)': () => p.write('entries').insertOne({ _id: new ObjectId(), date: NOW + 120000, type: 'sgv', sgv: 99, device: 'CGMBLEKit Dexcom G6 21.0', direction: 'Flat' }),
    'port: entries find date $in (xDrip4iOS delete probe)': () => p.v1read('entries').findFiltered(fromMongo({ date: { $in: [recent, recent - 5 * MIN] }, type: 'sgv' }), { sort: { _id: 1 }, limit: 1000 }),
    'port: entries find date $gte now-1h, sort date desc, 24': () => p.v1read('entries').findFiltered(fromMongo({ date: { $gte: NOW - HOUR } }), { sort: { date: -1 }, limit: 24 }),
    'port: entries follower sgv count=288': () => p.follower({ from: NOW - 2 * DAY, to: NOW, type: 'sgv', count: 288 }),
    'port: entries follower all count=10 (+header)': () => p.follower({ from: NOW - 2 * DAY, to: NOW, type: null, count: 10, includeHeader: true }),
    'port: treatments latest Profile Switch (v1)': () => p.v1read('treatments').findFiltered(fromMongo({ eventType: 'Profile Switch' }), { sort: { created_at: -1 }, limit: 1 }),
    'port: treatments latest Profile Switch (v3)': () => p.v3read('treatments').findFiltered(fromMongo({ eventType: 'Profile Switch' }), { sort: { created_at: -1 }, limit: 1 }),
    'port: treatments insertOne syncIdentifier (POST new)': () => p.write('treatments').insertOne({ _id: new ObjectId(), created_at: iso(NOW + 60000), eventType: 'Correction Bolus', enteredBy: 'loop://iPhone', insulin: 0.4, syncIdentifier: sha1('new' + NOW) }),
    'port: treatments find by created_at+eventType (resend probe)': () => p.v1read('treatments').findFiltered(fromMongo({ created_at: iso(NOW - (NOW % DAY) + 9 * HOUR + 17 * MIN), eventType: 'Profile Switch' }), { sort: { _id: 1 }, limit: 2 })
  };
  // Probe statements (repair shapes, run in every arm so each is measured on the freeze catalogue too).
  ops['probe P2: batch label lookup, 3 labels, one statement'] = q(`SELECT kind, value, label_key FROM ${K}.storage_labels WHERE tenant_id=${BOUND} AND (kind, value) IN (('device','CGMBLEKit Dexcom G6 21.0'),('direction','Flat'),('type','sgv'))`, []);
  ops['probe P3: the tenant label map, one statement'] = q(`SELECT label_key, kind, value FROM ${K}.storage_labels WHERE tenant_id=${BOUND}`, []);
  ops['probe P3: lean seek on entries_rows, bound key, label key from the map'] = q(`SELECT object_id, identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras FROM ${NS.entries}.entries_rows WHERE tenant = ${K}.storage_tenant_key() AND date = $1::double precision AND type = $2::integer ORDER BY object_id`, [NOW - 5 * MIN, targetSgvKey]);
  ops['probe P3: sgv window 288 on entries_rows, bound key (Node decodes labels)'] = q(`SELECT object_id, identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras FROM ${NS.entries}.entries_rows WHERE tenant = ${K}.storage_tenant_key() AND date BETWEEN $1::double precision AND $2::double precision AND type = $3::integer ORDER BY date DESC LIMIT 289`, [NOW - 2 * DAY, NOW, targetSgvKey]);
  if (DEVICESTATUS) {
    // The evaluator's and display's device-status window (dataloader rawQuery: created_at $gte, 1 day, newest first),
    // the newest one, and the v3 history page (srvModified $gt, oldest first).
    ops['port: devicestatus window 24 h, newest first'] = () => p.status().findFiltered(fromMongo({ created_at: { $gte: iso(NOW - DAY) } }), { sort: { created_at: -1 }, limit: 1000 });
    ops['port: devicestatus newest 1'] = () => p.status().findFiltered(fromMongo({}), { sort: { created_at: -1 }, limit: 1 });
    ops['port: devicestatus v3 history page (srvModified $gt, 100)'] = () => p.status().findFiltered(fromMongo({ srvModified: { $gt: NOW - 3 * HOUR } }), { sort: { srvModified: 1 }, limit: 100 });
  }
  if (PROBE === 'shared-labels') ops['probe P4: shared dictionary lookup (kind, value)'] = q(`SELECT label_key FROM ${K}.s4p0_shared_labels WHERE kind='type' AND value=$1`, ['sgv']);
  for (const [name, [text, params]] of Object.entries(INNER)) ops[name] = q(text, params.map(v => v === 'TARGET_SGV_KEY' ? targetSgvKey : v));
  return ops;
}

async function measure (conn, tenant, op) {
  const out = [];
  for (let pass = 0; pass < 2; pass++) {
    capture = [];
    try { await scope.withTenant(tenant, () => conn.transaction(async () => { await op(); })); }
    catch (e) { capture.push({ error: String(e.code || '') + ' ' + String(e.message).slice(0, 200) }); }
    out[pass] = capture; capture = null;
  }
  return out[1];
}

async function controls (conn, apiUri) {
  // Cross-tenant and unbound controls, under FORCE ROW LEVEL SECURITY: the target's rows and labels are invisible.
  const T = NS.entries + '.entries', L = NS.keys + '.storage_labels';
  const seen = async tenant => {
    const body = async () => ({
      entries: Number((await conn.query(`SELECT count(*) FROM ${T} WHERE lean_date >= $1`, [NOW - 2 * DAY])).rows[0].count),
      labels: Number((await conn.query(`SELECT count(*) FROM ${L}`)).rows[0].count),
      seek: (await conn.query(KL_RESEND_SEEK, [NOW - 5 * MIN, 'sgv'])).rows.length,
      targetLabel: Number((await conn.query(`SELECT count(*) FROM ${L} WHERE value=$1`, [TARGET_ONLY])).rows[0].count) +
        (PROBE === 'shared-labels' ? Number((await conn.query(`SELECT count(*) FROM ${NS.keys}.s4p0_shared_labels WHERE value=$1`, [TARGET_ONLY])).rows[0].count) : 0)
    });
    return tenant ? scope.withTenant(tenant, () => conn.transaction(body)) : conn.transaction(body);
  };
  const r = { target: await seen(TARGET), cross: await seen(OTHER) };
  // Unbound: a raw api-role session with no app.current_tenant_id (the product connection refuses this before SQL).
  const raw = new pg.Client({ connectionString: apiUri });
  await raw.connect();
  try {
    r.unbound = {
      entries: Number((await raw.query(`SELECT count(*) FROM ${T}`)).rows[0].count),
      labels: Number((await raw.query(`SELECT count(*) FROM ${L}`)).rows[0].count),
      seek: (await raw.query(KL_RESEND_SEEK, [NOW - 5 * MIN, 'sgv'])).rows.length,
      targetLabel: Number((await raw.query(`SELECT count(*) FROM ${L} WHERE value=$1`, [TARGET_ONLY])).rows[0].count) +
        (PROBE === 'shared-labels' ? Number((await raw.query(`SELECT count(*) FROM ${NS.keys}.s4p0_shared_labels WHERE value=$1`, [TARGET_ONLY])).rows[0].count) : 0)
    };
  } finally { await raw.end(); }
  r.pass = r.target.entries > 0 && r.target.seek === 1 && r.cross.entries === 0 && r.cross.seek === 0 &&
    r.unbound.entries === 0 && r.unbound.labels === 0 && r.unbound.seek === 0 &&
    r.target.targetLabel > 0 && r.cross.targetLabel === 0 && r.unbound.targetLabel === 0;
  return r;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  scope.setTenancyMode('multi');
  const results = { meta: { started: new Date().toISOString(), probe: PROBE, clinical: CLINICAL, now: NOW, labelsPerTenant: LABELS.length }, points: [] };
  for (const n of NS_LIST) {
    const db = await database(n);
    const admin = new pg.Client({ connectionString: db.adminUri });
    await admin.connect();
    results.meta.server = results.meta.server || (await admin.query('SHOW server_version')).rows[0].server_version;
    const t0 = Date.now();
    await install(db, admin);
    await seedCohort(admin, n);
    const conn = await connect({ connectionString: db.apiUri, max: 2 });
    // Target (and the cross-tenant control tenant) are provisioned after the cohort, as KL's audit tenants were.
    const seeded = await seedTenant(conn, TARGET, 2, { admin });
    await seedTenant(conn, OTHER, 3, { only: true });
    await probes.fill(PROBE, admin, NS);
    const seqBefore = Number((await admin.query(`SELECT coalesce(last_value,0) AS v FROM pg_sequences WHERE schemaname=$1 AND sequencename LIKE 'storage_labels_label_key%'`, [NS.keys])).rows[0].v);
    const lastHeader = (await admin.query(`SELECT count(*) AS labels, pg_relation_size('${NS.keys}.storage_labels')/8192 AS label_pages,
      pg_relation_size('${NS.keys}.storage_tenant_keys')/8192 AS key_pages, (SELECT count(*) FROM ${NS.keys}.storage_tenant_keys) AS keys,
      pg_relation_size('${NS.entries}.entries_rows')/8192 AS entries_pages, pg_relation_size('${NS.treatments}.treatments_rows')/8192 AS treatments_pages
      FROM ${NS.keys}.storage_labels`)).rows[0];
    for (const t of [NS.keys + '.storage_tenant_keys', NS.keys + '.storage_labels', NS.entries + '.entries_rows', NS.treatments + '.treatments_rows',
      ...(DEVICESTATUS ? [NS.devicestatus + '.devicestatus_rows'] : []),
      ...(PROBE === 'shared-labels' ? [NS.keys + '.s4p0_shared_labels'] : [])]) await admin.query('VACUUM ANALYZE ' + t);
    const point = { n, db: db.name, seedSeconds: (Date.now() - t0) / 1000, seeded, sizes: lastHeader, ops: {} };
    const targetSgvKey = (await admin.query(`SELECT label_key FROM ${NS.keys}.storage_labels WHERE tenant_id=$1 AND kind='type' AND value='sgv'`, [TARGET])).rows[0].label_key;
    for (const [name, op] of Object.entries(operations(conn, targetSgvKey))) {
      point.ops[name] = await measure(conn, TARGET, op);
      const s = point.ops[name];
      log('N=' + n, PROBE, name, '->', s.map(x => x.error ? 'ERR ' + x.error : x.pages).join(' + '));
    }
    point.controls = await controls(conn, db.apiUri);
    // Label keys used up by the operations (all rolled back): sequence advance minus labels kept.
    point.labelKeysConsumed = Number((await admin.query(`SELECT coalesce(last_value,0) AS v FROM pg_sequences WHERE schemaname=$1 AND sequencename LIKE 'storage_labels_label_key%'`, [NS.keys])).rows[0].v) - seqBefore;
    log('N=' + n, 'controls', JSON.stringify(point.controls));
    results.points.push(point);
    await conn.end();
    await admin.end();
    if (!KEEP) { const a = new pg.Client({ connectionString: ADMIN }); await a.connect(); await a.query('DROP DATABASE ' + db.name + ' WITH (FORCE)'); await a.end(); }
  }
  const file = path.join(OUT, 'sweep-' + PROBE + (CLINICAL ? '-clinical-' + CLINICAL : '') + (DEVICESTATUS ? '-devicestatus' : '') + '.json');
  fs.writeFileSync(file, JSON.stringify(results, null, 1));
  fs.writeFileSync(path.join(OUT, 'statements-' + PROBE + '.json'), JSON.stringify([...fullTexts].map(([sha, text]) => ({ sha, text })), null, 1));
  log('wrote', file);
})().catch(e => { console.error(e); process.exit(1); });
