'use strict';

// Optional successor experiment only. Not transparent mixed-version admission.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const createOrderPort = require('../lib/server/tenant-socket-order-port');
const createPort = require('../lib/storage/postgres-collection-intent');
const reads = require('../lib/server/storage-reads');
const { optInSuite } = require('./support/opt-in');
const A = '11111111-1111-4111-8111-111111111111';
const old = { treatments: require('../migrations/candidates/postgres-treatments-v1.json'),
  devicestatus: require('../migrations/candidates/postgres-devicestatus-v1.json') };

optInSuite(process.env.NS_SOCKET_ORDER_CAPABILITY_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_SOCKET_ORDER_CAPABILITY_TEST=1 with disposable PostgreSQL')('optional socket order catalogue characterization', function () {
  this.timeout(30000);
  let admin;
  const namespaces = [];
  const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
  const options = (logical, successor = false) => {
    const namespace = 'socket_order_test_' + crypto.randomBytes(8).toString('hex');
    namespaces.push(namespace);
    return { direct: true, connectionString: uri, namespace,
      catalogue: successor ? createOrderPort.catalogues[logical] : old[logical] };
  };
  // Tenant-day sealing (devicestatus 0103) binds the installation's storage keys.
  const bind = async (o, logical) => {
    if (logical !== 'devicestatus') return {};
    const keys = o.namespace + '_keys';
    if (!namespaces.includes(keys)) {
      namespaces.unshift(keys);
      await run('up', { direct: true, connectionString: uri, namespace: keys, catalogue: require('../lib/storage/lean-storage-keys').catalogue });
    }
    return { storageKeysNamespace: keys };
  };
  const connection = { query: (...args) => admin.query(...args), transaction: fn => fn() };
  const selected = (o, logical) => createOrderPort({ namespace: o.namespace, logical, connection });
  const insert = (o, logical, id) => require('./fixtures/tenant-insertion-grants').withTenant(admin, A, () => admin.query(`INSERT INTO "${o.namespace}"."${logical}"(tenant_id,id_kind,doc) VALUES($1,'string',$2::jsonb)`,
    [A, JSON.stringify({ _id: id, eventType: 'Note', created_at: '2026-11-06T00:00:00.000Z' })]));
  before(async () => {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri }); await admin.connect();
  });
  after(async () => {
    try { for (const namespace of namespaces) await admin.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); }
    finally { if (admin) await admin.end(); }
  });

  it('measures the old/new startup matrix and refuses selected capability before binding on an old ledger', async () => {
    for (const logical of Object.keys(old)) {
      const o = options(logical); await run('up', o);
      assert.equal((await run('check', o)).current, true);
      const successor = { ...o, ...(await bind(o, logical)), catalogue: createOrderPort.catalogues[logical] };
      await assert.rejects(run('check', successor), { code: 'MIG_STALE' });
      // Admin's catalogue check above refuses the stale platform; the port
      // constructor consumes that verified selection without repeating it.
      await run('up', successor);
      assert.equal((await run('check', successor)).current, true);
      await selected(o, logical);
      // Existing exact-prefix inspector deliberately refuses an unknown upgrade.
      await assert.rejects(run('check', o), { code: 'MIG_UNKNOWN' });
    }
  });

  it('refuses populated upgrade atomically without assigning past order or changing rows, columns or ledger', async () => {
    for (const logical of Object.keys(old)) {
      const o = options(logical); await run('up', o); await insert(o, logical, 'existing');
      const before = await admin.query(`SELECT id_kind,doc FROM "${o.namespace}"."${logical}"`);
      await assert.rejects(run('up', { ...o, ...(await bind(o, logical)), catalogue: createOrderPort.catalogues[logical] }), error => {
        for (let cause = error; cause; cause = cause.cause) if (cause.code === '23514') return true;
        return false;
      });
      assert.deepEqual((await admin.query(`SELECT id_kind,doc FROM "${o.namespace}"."${logical}"`)).rows, before.rows);
      assert.equal((await run('check', o)).current, true);
      const columns = await admin.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND column_name=$2',
        [o.namespace, 'resend_order']);
      assert.deepEqual(columns.rows, []);
      const guard = await admin.query('SELECT 1 FROM pg_constraint WHERE connamespace=$1::regnamespace AND conname=$2',
        [o.namespace, 'socket_order_requires_empty']);
      assert.deepEqual(guard.rows, []);
    }
  });

  it('retains treatment winners when a page splits a tie, including after an edit', async () => {
    const o = options('treatments', true);
    await run('up', o);
    const table = o.namespace + '.treatments';
    const treatments = require('../lib/server/tenant-app/treatments');
    const v1 = treatments({ connection, table, catalogue: o.catalogue, source: 'v1/internal', naturalOrder: true }).storage;
    const v3 = treatments({ connection, table, catalogue: o.catalogue }).storage;
    const withTenant = require('./fixtures/tenant-insertion-grants').withTenant;
    await withTenant(admin, A, async () => {
      for (const id of ['z-first', 'a-second', 'm-third']) {
        const doc = { _id: id, id: 'same-event', eventType: 'Note', created_at: '2026-11-06T00:00:00.000Z',
          srvModified: 12345, notes: id };
        await admin.query(`INSERT INTO ${table}(tenant_id,id_kind,doc) VALUES($1,'string',$2)`, [A, doc]);
      }
      await admin.query(`UPDATE ${table} SET doc = doc || '{"notes":"edited first"}'::jsonb WHERE "_id"='z-first'`);
      // The cache loads oldest first and then stably presents newest first. A direct
      // v1 list traverses created_at in the opposite direction. History pages advance
      // by srvModified and must select the same records through a physical rewrite.
      const listing = await reads.list(v1, {}, { sort: { created_at: -1 }, count: 2 });
      const loading = await reads.list(v1, {}, { sort: { created_at: 1 }, count: 2 });
      const history = await v3.findMany({ filter: [], sort: { srvModified: 1 }, skip: 0, limit: 2,
        options: { normalize: false } });
      assert.deepEqual(listing.map(row => row.notes), ['a-second', 'm-third']);
      assert.deepEqual(loading.map(row => row.notes), ['a-second', 'm-third']);
      assert.deepEqual(history.map(row => row.notes), ['a-second', 'm-third']);
    });
  });

  describe('socket writes through the tenant clock', () => {
    const lab = require('./fixtures/tenant-commit-clock-port')({ replicas: 1 });
    Object.assign(lab.catalogues, createOrderPort.catalogues);
    before(() => lab.open());
    beforeEach(() => lab.reset());
    after(() => lab.close());

    it('acknowledges the treatment on the single-site fallback key in identifier, date and insertion order', async () => {
      const namespace = lab.namespaces.treatments;
      const scope = require('../lib/storage/tenant-scope');
      await scope.withTenant(A, async () => {
        const port = await createOrderPort({ namespace, logical: 'treatments', connection: lab.clocks[0] });
        const cases = [
          [{ identifier: 'z', date: 1000 }, { identifier: 'a', date: 2000 }],
          [{ date: 2000 }, { date: 1000 }],
          [{ date: 1000 }, { date: 1000 }]
        ];
        for (const [index, fields] of cases.entries()) {
          for (const reverse of [false, true]) {
            const input = { eventType: 'Note', created_at: '2026-11-06T00:00:00.000Z',
              syncIdentifier: 'synthetic-' + index + '-' + reverse };
            const docs = fields.map((field, n) => ({ ...input, ...field,
              ...(field.identifier ? { identifier: input.syncIdentifier + field.identifier } : {}),
              _id: input.syncIdentifier + (n ? '-a' : '-z') }));
            const order = reverse ? [docs[1], docs[0]] : docs;
            await lab.clocks[0].transaction(async () => {
              for (const doc of order) await port.storage.insertOne({ ...doc });
            });
            const stored = () => reads.list(port.storage, { syncIdentifier: input.syncIdentifier }, { count: 2 });
            const before = await stored();
            assert.equal(before.length, 2);
            const { items } = await port.write({ op: 'create', docs: [{ ...input }] });
            assert.equal(items[0].outcome, 'unchanged');
            assert.equal(items[0].record._id, (index === 2 ? order[0] : docs[0])._id);
            assert.deepEqual(await stored(), before);
          }
        }
      });
    });

    for (const logical of ['profile', 'treatments', 'devicestatus']) {
      it('selects the earliest ' + logical + ' for socket dbAdd after a row edit', async () => {
        const namespace = lab.namespaces[logical], table = namespace + '.' + logical;
        const input = { created_at: '2026-11-06T00:00:00.000Z' };
        if (logical === 'profile') Object.assign(input, { NSCLIENT_ID: 'synthetic', startDate: input.created_at });
        if (logical === 'treatments') input.eventType = 'Note';
        const scope = require('../lib/storage/tenant-scope');
        await scope.withTenant(A, async () => {
          const port = await createOrderPort({ namespace, logical, connection: lab.clocks[0] });
          const step = port.intentFactory ? port.intentFactory() : port;
          // record-identity-parity: a device-status _id is an ObjectId; the first written still sorts last.
          const { ObjectId } = require('mongodb');
          const sealed = logical === 'devicestatus';
          const [zFirst, aSecond] = sealed ? ['ff' + '0'.repeat(22), '00' + '0'.repeat(22)] : ['z-first', 'a-second'];
          for (const [id, dia] of [[zFirst, 3], [aSecond, 9]]) {
            await lab.clocks[0].transaction(() => port.storage.insertOne({ ...input, _id: sealed ? new ObjectId(id) : id, store: { Synthetic: { dia } } }));
          }
          // A device status of a closed day is folded into its tenant-day row on
          // arrival, where SQL on the view no longer reaches it: edit it through
          // the port, which rewrites that row.
          if (logical === 'devicestatus') await lab.clocks[0].transaction(() => port.storage.updateOne(zFirst, { notes: 'edited' }));
          else await lab.admin.query('UPDATE '+table+' SET doc=doc || $1 WHERE "_id"=$2', [{ notes: 'edited' }, zFirst]);
          const ordinary = await reads.list(port.storage, {}, { count: 2 });
          assert.deepEqual(ordinary.map(doc => String(doc._id)), [aSecond, zFirst]);
          const full = await reads.findOne(port.storage, input);
          assert.equal(full.store.Synthetic.dia, 3);
          const days = require('../lib/storage/devicestatus-days');
          const sealedDay = () => require('./fixtures/tenant-insertion-grants').withTenant(lab.admin, A,
            () => days.create({ connection: lab.admin, namespace }).candidates(null));
          if (logical === 'devicestatus') {
            // Both members are sealed in the tenant-day row; the seal job finds nothing hot.
            assert.deepEqual((await sealedDay()).map(m => m.doc._id).sort(), [aSecond, zFirst]);
            assert.equal((await sealedDay()).find(m => m.doc._id === zFirst).doc.notes, 'edited');
            const members = await require('./fixtures/tenant-insertion-grants').withTenant(lab.admin, A,
              () => days.create({ connection: lab.admin, namespace }).sealTenant());
            assert.equal(members, 0);
          }
          const { items } = await step.write({ op: 'create', docs: [{ ...input }] });
          assert.equal(String(items[0].record._id), zFirst);
          if (logical === 'devicestatus') assert.equal(items[0].record.store.Synthetic.dia, 3);
          // Hot rows and sealed members, in resend order.
          const hot = (await lab.admin.query('SELECT doc, resend_order::text AS resend_order FROM '+table)).rows;
          const all = logical === 'devicestatus' ? [...hot, ...await sealedDay()] : hot;
          const stored = all.sort((a, b) => { const x = BigInt(a.resend_order), y = BigInt(b.resend_order); return x < y ? -1 : x > y ? 1 : 0; }).map(r => r.doc);
          assert.deepEqual(stored.map(doc => doc._id), [zFirst, aSecond]);
          assert.deepEqual(stored[1], { ...input, _id: aSecond, store: { Synthetic: { dia: 9 } } });
          const base = createPort({ connection: lab.clocks[0], table, logical, source: 'socket' });
          await assert.rejects(reads.findOne(base.storage, input), /without a sort/);
        });
      });
    }
  });
});
