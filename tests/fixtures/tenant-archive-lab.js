'use strict';

// Lab for the tenant archive (lib/tenant-archive): a commissioned lean
// multitenant layout with a restore-mode identity, MongoDB source databases
// with a per-tenant user and a cluster read role, and synthetic history.
// Synthetic data only.
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { MongoClient, ObjectId, Int32, Double, Long, Decimal128, Binary, Timestamp } = require('mongodb');
const { run } = require('../../lib/migrations/postgres');
const keys = require('../../lib/storage/lean-storage-keys');
const { insertionGrants } = require('../../lib/server/ordinary-deployment-grants');
const days = require('../../lib/storage/devicestatus-days');
const { encodeDocument } = require('../../lib/storage/postgres-identity');

const CATALOGUES = {
  entries: () => keys.domainCatalogue('entries'),
  treatments: () => keys.domainCatalogue('treatments'),
  devicestatus: () => require('../../migrations/candidates/postgres-devicestatus-socket-order-v1.json'),
  profile: () => require('../../migrations/candidates/postgres-profile-socket-order-v1.json'),
  food: () => require('../../migrations/candidates/postgres-food-v1.json'),
  activity: () => require('../../migrations/candidates/postgres-activity-v1.json')
};
const DOMAINS = Object.keys(CATALOGUES);
const LEAN = new Set(['entries', 'treatments', 'devicestatus']);

// commission(adminUri, tenants, { mode }) -> { namespaces, roleUri, drop() }
// mode: the identity's insertion grant mode, 'restore' (default) or 'load'.
async function commission (adminUri, tenants, { mode = 'restore' } = {}) {
  const prefix = 'ta_' + randomBytes(4).toString('hex');
  const namespaces = Object.fromEntries([...DOMAINS, 'storageKeys', 'clock'].map(kind => [kind, prefix + '_' + kind.toLowerCase()]));
  const role = prefix + '_restore';
  const password = randomBytes(18).toString('hex');
  const admin = new Client({ connectionString: adminUri });
  await admin.connect();
  try {
    await run('up', { namespace: namespaces.storageKeys, catalogue: keys.catalogue, connectionString: adminUri, direct: true });
    await run('up', { namespace: namespaces.clock, catalogue: require('../../migrations/candidates/postgres-write-clock-v1.json'), connectionString: adminUri, direct: true });
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    for (const domain of DOMAINS) {
      const catalogue = CATALOGUES[domain]();
      const lean = ['entries', 'treatments', 'devicestatus'].includes(domain);
      await run('up', { namespace: namespaces[domain], catalogue, ...(lean ? { storageKeysNamespace: namespaces.storageKeys } : {}), connectionString: adminUri, direct: true });
      await admin.query(`GRANT USAGE ON SCHEMA ${namespaces[domain]} TO ${role}`);
      for (const sql of insertionGrants({ namespace: namespaces[domain], domain, role, mode, catalogue, ...(lean ? { storageKeysNamespace: namespaces.storageKeys } : {}) })) await admin.query(sql);
    }
    await admin.query(`GRANT USAGE ON SCHEMA ${namespaces.clock} TO ${role}`);
    await admin.query(`GRANT SELECT${mode === 'load' ? '(tenant_id,last_stamp)' : ''}, UPDATE(last_stamp) ON ${namespaces.clock}.tenant_write_clock TO ${role}`);
    for (const tenant of tenants) await admin.query(`INSERT INTO ${namespaces.clock}.tenant_write_clock (tenant_id, last_stamp) VALUES ($1, 1000)`, [tenant]);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUri);
  url.username = role; url.password = password;
  async function drop () {
    const c = new Client({ connectionString: adminUri });
    await c.connect();
    try {
      for (const ns of Object.values(namespaces)) await c.query(`DROP SCHEMA IF EXISTS ${ns} CASCADE`);
      await c.query(`DROP OWNED BY ${role}`).catch(() => {});
      await c.query(`DROP ROLE IF EXISTS ${role}`);
    } finally { await c.end(); }
  }
  return { prefix, namespaces, role, roleUri: url.toString(), drop };
}

// Read one tenant back as the product stores it: lean views, document tables,
// hot device status and sealed days decoded with core's codec.
async function readBack (adminUri, namespaces, tenant, roleUri) {
  const c = new Client({ connectionString: roleUri || adminUri });
  await c.connect();
  try {
    await c.query('BEGIN READ ONLY');
    await c.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
    const out = {};
    for (const domain of ['entries', 'treatments', 'profile', 'food', 'activity']) {
      const { rows } = await c.query(`SELECT id_kind, doc FROM ${namespaces[domain]}.${domain} WHERE tenant_id=$1`, [tenant]);
      out[domain] = rows;
    }
    // Round-3 hot rows: integer tenant key, ObjectId only (no tenant_id, no id_kind column).
    const hot = (await c.query(`SELECT 'objectid' AS id_kind, doc FROM ${namespaces.devicestatus}.devicestatus_rows WHERE tenant=${namespaces.storageKeys}.storage_tenant_key()`)).rows;
    const sealed = (await c.query(`SELECT day::text, body FROM ${namespaces.devicestatus}.devicestatus_days WHERE tenant=${namespaces.storageKeys}.storage_tenant_key()`)).rows;
    out.devicestatus = [...hot, ...sealed.flatMap(r => days.decode(r.body).map(m => ({ id_kind: m.id_kind, doc: JSON.parse(m.text) })))];
    out.sealedDays = sealed.length;
    out.hot = hot.length;
    await c.query('COMMIT');
    return out;
  } finally { await c.end(); }
}

function canonical (value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value === undefined ? null : value);
}
// { domain: Map(id_kind:_id -> canonical doc) }
function keyed (byDomain) {
  return Object.fromEntries(DOMAINS.map(domain => [domain, new Map((byDomain[domain] || []).map(r => [r.id_kind + ':' + r.doc._id, canonical(r.doc)]))]));
}
function expectedFrom (sourceDocs, transform) {
  const out = {};
  for (const domain of DOMAINS) {
    out[domain] = [];
    for (const doc of sourceDocs[domain] || []) {
      const t = transform(doc, { collection: domain });
      if (t.refused) continue;
      // C4(1), C3(3): the lean clinical writer stores ObjectId ids only and refuses any other in the receipt.
      if (LEAN.has(domain) && !(t.doc._id && t.doc._id._bsontype === 'ObjectId')) continue;
      const stored = encodeDocument(t.doc);
      out[domain].push({ id_kind: stored.id_kind, doc: stored.doc });
    }
  }
  return out;
}
// Differences per domain: missing, extra, changed (ids only).
function diff (expected, actual) {
  const a = keyed(expected), b = keyed(actual), out = {};
  for (const domain of DOMAINS) {
    const missing = [...a[domain].keys()].filter(k => !b[domain].has(k));
    const extra = [...b[domain].keys()].filter(k => !a[domain].has(k));
    const changed = [...a[domain].keys()].filter(k => b[domain].has(k) && a[domain].get(k) !== b[domain].get(k));
    if (missing.length || extra.length || changed.length) out[domain] = { missing, extra, changed };
  }
  return out;
}

const DAY = 86400000, STEP = 300000;
const iso = ms => new Date(ms).toISOString();
// Deterministic synthetic history ending at `end` (ms), `span` days long.
// Ids are fixed by seed so two servers hold identical documents.
function history ({ seed = 1, span = 10, end = Date.now(), cadenceMs = STEP }) {
  let n = seed * 1000003;
  const rnd = () => { n = (n * 1103515245 + 12345) % 2147483648; return n / 2147483648; };
  let idn = 0;
  const oid = () => { idn++; return new ObjectId((seed.toString(16).padStart(8, '0') + idn.toString(16).padStart(16, '0')).slice(0, 24)); };
  const start = Math.floor((end - span * DAY) / STEP) * STEP;
  const out = { entries: [], treatments: [], devicestatus: [], profile: [], food: [], activity: [] };
  for (let t = start; t < end; t += cadenceMs) {
    const sgv = 70 + Math.floor(rnd() * 180);
    out.entries.push({ _id: oid(), type: 'sgv', sgv, direction: ['Flat', 'FortyFiveUp', 'FortyFiveDown'][Math.floor(rnd() * 3)], device: 'xDrip-DexcomG6',
      date: t, dateString: iso(t), sysTime: iso(t), utcOffset: 0, noise: 1, filtered: sgv * 1000, unfiltered: sgv * 1000 + 300, rssi: 100 });
    const predicted = Array.from({ length: 48 }, (_, i) => sgv + Math.round((rnd() - 0.5) * i * 2));
    out.devicestatus.push({ _id: oid(), device: 'loop://iPhone', created_at: iso(t), utcOffset: 0,
      loop: { name: 'Loop', version: '3.4.1', timestamp: iso(t), iob: { iob: Math.round(rnd() * 400) / 100, timestamp: iso(t) },
        cob: { cob: Math.round(rnd() * 40), timestamp: iso(t) }, predicted: { startDate: iso(t), values: predicted },
        enacted: { rate: Math.round(rnd() * 200) / 100, duration: 30, timestamp: iso(t), received: true }, recommendedBolus: 0 },
      pump: { clock: iso(t), pumpID: '123456', reservoir: Math.round(rnd() * 2000) / 10, battery: { percent: 80 }, suspended: false, bolusing: false },
      uploader: { battery: 70, name: 'iPhone' } });
    if (rnd() < 24 * STEP / DAY) {
      const bolus = rnd() < 0.5;
      out.treatments.push({ _id: oid(), eventType: bolus ? 'Correction Bolus' : 'Temp Basal', created_at: iso(t), enteredBy: 'loop://iPhone', utcOffset: 0,
        ...(bolus ? { insulin: Math.round(rnd() * 300) / 100 } : { rate: Math.round(rnd() * 200) / 100, absolute: Math.round(rnd() * 200) / 100, duration: 30 }),
        timestamp: iso(t) });
    }
    if (rnd() < 2 * STEP / DAY) out.activity.push({ _id: oid(), created_at: iso(t), steps: Math.floor(rnd() * 2000), heartrate: 60 + Math.floor(rnd() * 60) });
  }
  out.profile.push({ _id: oid(), defaultProfile: 'Default', startDate: iso(start), created_at: iso(start), units: 'mg/dl',
    store: { Default: { dia: 6, carbratio: [{ time: '00:00', value: 10 }], sens: [{ time: '00:00', value: 45 }], basal: [{ time: '00:00', value: 0.8 }],
      target_low: [{ time: '00:00', value: 100 }], target_high: [{ time: '00:00', value: 110 }], timezone: 'UTC', units: 'mg/dl' } } });
  for (let i = 0; i < 3; i++) out.food.push({ _id: oid(), type: 'food', name: 'synthetic food ' + i, category: 'test', carbs: 10 + i, unit: 'g', portion: 100, created_at: iso(start) });
  return out;
}

// BSON variety a real legacy database holds: promoted numerics, safe and unsafe
// Long, Decimal128, Binary, Timestamp, nested ObjectId and Date, string _id.
function bsonVariety (end = Date.now()) {
  const t = end - 9 * DAY;
  return {
    entries: [
      { _id: new ObjectId('5aa000000000000000000001'), type: 'sgv', sgv: new Int32(123), date: Long.fromNumber(t), dateString: iso(t), device: 'variety', noise: new Double(1.5) },
      { _id: 'client-string-id-1', type: 'mbg', mbg: 140, date: t + STEP, dateString: iso(t + STEP), device: 'variety' },
      { _id: new ObjectId('5aa000000000000000000002'), type: 'sgv', sgv: 99, date: t + 2 * STEP, device: 'variety', big: Long.fromString('9007199254740993') },
      { _id: new ObjectId('5aa000000000000000000003'), type: 'sgv', sgv: 98, date: t + 3 * STEP, device: 'variety', amount: Decimal128.fromString('1.10') }
    ],
    treatments: [
      { _id: new ObjectId('5aa000000000000000000004'), eventType: 'Note', created_at: iso(t), notes: 'variety', ref: new ObjectId('5aa0000000000000000000ff'), when: new Date(t) },
      { _id: new ObjectId('5aa000000000000000000005'), eventType: 'Note', created_at: iso(t + STEP), blob: new Binary(Buffer.from([1, 2, 3])) }
    ],
    devicestatus: [
      { _id: new ObjectId('5aa000000000000000000006'), device: 'variety', created_at: iso(t), stamp: new Timestamp({ t: 1, i: 2 }) },
      { _id: new ObjectId('5aa000000000000000000007'), device: 'variety', created_at: iso(t + STEP), openaps: { iob: { iob: new Double(0.5), time: new Date(t) } }, identifier: 'variety-ds-1' }
    ],
    profile: [], food: [], activity: []
  };
}

// seedMongo(adminUri, database, docs, { tenantUser }) -> { tenantCredential, clusterCredential }
async function seedMongo (adminUri, database, docs) {
  const client = new MongoClient(adminUri);
  await client.connect();
  try {
    const db = client.db(database);
    await db.dropDatabase();
    for (const domain of DOMAINS) {
      const list = docs[domain] || [];
      for (let i = 0; i < list.length; i += 5000) await db.collection(domain).insertMany(list.slice(i, i + 5000), { ordered: true });
      await db.collection(domain).createIndex({ created_at: 1 }).catch(() => {});
    }
    await db.collection('entries').createIndex({ date: 1 });
    const password = randomBytes(12).toString('hex');
    await db.command({ dropAllUsersFromDatabase: 1 });
    await db.command({ createUser: 'tenant_reader', pwd: password, roles: [{ role: 'read', db: database }] });
    const admin = client.db('admin');
    const cluster = randomBytes(12).toString('hex');
    // One cluster-wide read user per seeded database, so seeding another database keeps it.
    const clusterUser = 'cluster_reader_' + database;
    await admin.command({ dropUser: clusterUser }).catch(() => {});
    await admin.command({ createUser: clusterUser, pwd: cluster, roles: [{ role: 'readAnyDatabase', db: 'admin' }] });
    return { tenantCredential: 'tenant_reader:' + password, clusterCredential: clusterUser + ':' + cluster, clusterUser };
  } finally { await client.close(); }
}

function merge (...sets) {
  const out = {};
  for (const domain of DOMAINS) out[domain] = sets.flatMap(s => s[domain] || []);
  return out;
}

module.exports = { commission, readBack, history, bsonVariety, seedMongo, expectedFrom, diff, canonical, merge, DOMAINS, DAY, STEP };
