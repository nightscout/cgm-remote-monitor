'use strict';
// covers: lib/storage/lean-clinical-write.js, lib/storage/postgres-entries-write.js

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const createWrite = require('../lib/storage/postgres-entries-write');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const keys = require('../lib/storage/lean-storage-keys');
const layout = require('../lib/storage/lean-clinical-layout');
const { fromMongo } = require('../lib/storage/filter');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('lean clinical mutations', function () {
  this.timeout(30000);
  const ns = 'lean_write_' + randomBytes(6).toString('hex');
  const kn = ns + '_keys';
  const role = ns + '_app';
  const lean = { namespace: ns, storageKeysNamespace: kn };
  const clockNs = ns + '_clock';
  let admin, conn, previousMode;
  const write = domain => createWrite({ connection: conn, table: ns + '.' + domain, lean, windowDomain: domain, naturalReplace: true });
  const tx = (tenant, work) => scope.withTenant(tenant, () => conn.transaction(work));

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await run('up', { namespace: clockNs, catalogue: require('../migrations/candidates/postgres-write-clock-v1.json'), direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    const pw = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ',' + clockNs + ' TO ' + role);
    await admin.query('GRANT SELECT,UPDATE(last_stamp,last_delete_stamp) ON ' + clockNs + '.tenant_write_clock TO ' + role);
    for (const tenant of [A, B]) await admin.query('INSERT INTO ' + clockNs + '.tenant_write_clock (tenant_id,last_stamp) VALUES($1,$2)', [tenant, Date.now()]);

    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build({ domain, ...lean })) await admin.query(sql);
      const cols = require('../lib/storage/lean-clinical-codec').columns[domain].filter(c => c !== '_id');
      await admin.query('GRANT SELECT ON ' + ns + '.' + domain + ' TO ' + role);
      await admin.query(`GRANT SELECT, DELETE, INSERT(tenant,tagged_id,${cols}), UPDATE(${cols}) ON ${ns}.${domain}_rows TO ${role}`);
    }
    // The lean helpers are not executable by PUBLIC; this suite's writer is granted them.
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role);
    const u = new URL(uri);
    u.username = role;
    u.password = pw;
    conn = await connect({ connectionString: u.toString(), max: 3 });
  });
  after(async function () {
    if (conn) await conn.end();
    if (admin) {
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + ns + ' CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS ' + kn + ' CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS ' + clockNs + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally { await admin.end(); }
    }
    scope.setTenancyMode(previousMode);
  });
  for (const domain of ['entries', 'treatments']) it('preserves scoped identity, rank and original extra precision across ' + domain + ' edits', async function () {
    const port = write(domain);
    const hex = '123456789012345678901234';
    const doc = domain === 'entries' ? { date: 1000, type: 'sgv', device: 'synthetic', sgv: 123 } :
      { created_at: '2020-01-01T00:00:00.000Z', eventType: 'Note', insulin: 0.125 };
    // Treatments keep a resend rank; lean entries are identified by their tagged id alone.
    const [rank, physical] = domain === 'treatments' ? ['resend_order', 'resend_order'] : ['lean_tagged_id', 'tagged_id'];
    const rows = tenant => tx(tenant, async () => (await conn.query('SELECT id_kind,doc,' + rank + ' AS rank FROM ' + ns + '.' + domain + ' ORDER BY id_kind')).rows);
    await tx(A, () => port.insertMany([{ ...doc, _id: new ObjectId(hex) }, { ...doc, _id: hex }]));
    await tx(B, () => port.insertOne({ ...doc, _id: hex, marker: 'B' }));
    const before = await rows(A);
    assert.equal(before.length, 2);
    assert.equal(before[0].id_kind, 'objectid');
    await admin.query('UPDATE ' + ns + '.' + domain + '_rows SET extras=\'{"unseen":{"raw":9007199254740993.12345}}\'::jsonb WHERE ' + physical + '=$1', [before[0].rank]);
    const changed = await tx(A, () => port.updateMany(fromMongo({ _id: new ObjectId(hex) }), { set: { note: 'edited' } }));
    assert.equal(changed.modifiedCount, 1);
    assert.equal((await admin.query('SELECT extras#>>\'{unseen,raw}\' AS n FROM ' + ns + '.' + domain + '_rows WHERE ' + physical + '=$1', [before[0].rank])).rows[0].n, '9007199254740993.12345');
    await tx(A, () => port.replaceFiltered(fromMongo({ _id: hex }), { ...doc, _id: hex, revision: 1 }));
    const after = await rows(A);
    assert.deepEqual(after.map(r => [r.id_kind, r.rank]), before.map(r => [r.id_kind, r.rank]));
    assert.equal(after[1].doc.revision, 1);
    assert.equal(after[0].doc.note, 'edited');
    assert.equal((await tx(A, () => port.deleteMany(fromMongo({ _id: hex })))).deletedCount, 1);
    assert.equal((await rows(A))[0].id_kind, 'objectid');
    assert.equal((await rows(B))[0].doc.marker, 'B');
  });
  it('publishes a separate v3 history cursor for each deleted typed twin', async function () {
    const hex = 'abcd56789012345678901234';
    const doc = { date: 1000, type: 'sgv', sgv: 132 };
    const writer = write('entries');
    await tx(A, () => writer.insertMany([{ ...doc, _id: hex }, { ...doc, _id: new ObjectId(hex) }]));
    await tx(B, () => writer.insertOne({ ...doc, _id: hex }));
    const clock = require('../lib/storage/postgres-write-clock')(conn, clockNs);
    const intent = require('../lib/storage/postgres-entries-intent')({
      connection: clock, table: ns + '.entries', lean: { ...lean, domain: 'entries' }
    });
    await scope.withTenant(A, () => intent.write({ op: 'delete', form: 'mark', target: { identifier: hex } }));
    const twins = tenant => tx(tenant, async () => (await conn.query(
      'SELECT doc FROM ' + ns + '.entries WHERE "_id"=$1 ORDER BY "srvModified"', [hex])).rows.map(r => r.doc));
    const deleted = await twins(A);
    assert.equal(deleted.length, 2);
    assert(deleted.every(d => d.isValid === false));
    assert.equal(deleted[1].srvModified, deleted[0].srvModified + 1);
    const floor = (await admin.query('SELECT last_stamp FROM ' + clockNs +
      '.tenant_write_clock WHERE tenant_id=$1', [A])).rows[0].last_stamp;
    assert.equal(Number(floor), deleted[1].srvModified);
    assert.equal((await twins(B))[0].isValid, undefined);
  });

  it('returns the existing socket treatment winner and preserves its sibling', async function () {
    const clock = require('../lib/storage/postgres-write-clock')(conn, clockNs);
    const socket = await require('../lib/server/tenant-socket-order-port')({
      namespace: ns, connection: clock, logical: 'treatments', lean: { ...lean, domain: 'treatments' },
      catalogue: keys.domainCatalogue('treatments')
    });
    const input = { eventType: 'Note', created_at: '2026-11-06T00:00:00.000Z', carbs: 12 };
    const sibling = { ...input, _id: 'socket-early', date: 1000, notes: 'original' };
    const winner = { ...input, _id: 'socket-late', date: 2000, notes: 'winner' };
    await tx(A, () => write('treatments').insertMany([sibling, winner]));
    await tx(B, () => write('treatments').insertOne({ ...winner, notes: 'other tenant' }));
    const { items } = await scope.withTenant(A, () => socket.write({ op: 'create', docs: [{ ...input }] }));
    assert.equal(items[0].record._id, winner._id);
    const stored = tenant => tx(tenant, async () => (await conn.query('SELECT doc FROM ' + ns +
      ".treatments WHERE doc->>'created_at'=$1 ORDER BY resend_order", [input.created_at])).rows.map(r => r.doc));
    assert.deepEqual((await stored(A))[0], sibling);
    assert.equal((await stored(A)).length, 2);
    assert.equal((await stored(B))[0].notes, 'other tenant');
  });

});
