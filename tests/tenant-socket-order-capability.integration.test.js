'use strict';

// Socket dbAdd selects the earliest document of a domain after a row edit, through the tenant clock.
const assert = require('node:assert/strict');
const createOrderPort = require('../lib/server/tenant-socket-order-port');
const createPort = require('../lib/storage/postgres-collection-intent');
const reads = require('../lib/server/storage-reads');
const { optInSuite } = require('./support/opt-in');
const A = '11111111-1111-4111-8111-111111111111';

optInSuite(process.env.NS_SOCKET_ORDER_CAPABILITY_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_SOCKET_ORDER_CAPABILITY_TEST=1 with disposable PostgreSQL')('socket order on the baseline', function () {
  this.timeout(30000);

  describe('socket writes through the tenant clock', () => {
    const lab = require('./fixtures/tenant-commit-clock-port')({ replicas: 1 });
    before(() => lab.open());
    beforeEach(() => lab.reset());
    after(() => lab.close());

    for (const logical of ['profile', 'devicestatus']) {
      it('selects the earliest ' + logical + ' for socket dbAdd after a row edit', async () => {
        const table = 'nightscout.' + logical;
        const input = { created_at: '2026-11-06T00:00:00.000Z' };
        if (logical === 'profile') Object.assign(input, { NSCLIENT_ID: 'synthetic', startDate: input.created_at });
        const scope = require('../lib/storage/tenant-scope');
        await scope.withTenant(A, async () => {
          const port = await createOrderPort({ logical, connection: lab.clocks[0] });
          const step = port.intentFactory ? port.intentFactory() : port;
          // record-identity-parity: a device-status _id is an ObjectId; the first written still sorts last.
          const { ObjectId } = require('mongodb');
          const sealed = logical === 'devicestatus';
          const [zFirst, aSecond] = sealed ? ['ff' + '0'.repeat(22), '00' + '0'.repeat(22)] : ['z-first', 'a-second'];
          for (const [id, dia] of [[zFirst, 3], [aSecond, 9]]) {
            await lab.clocks[0].transaction(() => port.storage.insertOne({ ...input, _id: sealed ? new ObjectId(id) : id, store: { Synthetic: { dia } } }));
          }
          // A device status of a closed day stays hot until the seal job folds it
          // into its tenant-day row (round-6 D2, C1(3) as amended 2026-11-30), where
          // SQL on the view no longer reaches it: seal, then edit it through the
          // port, which rewrites that row.
          if (logical === 'devicestatus') {
            assert.equal(await require('./fixtures/tenant-insertion-grants').withTenant(lab.admin, A,
              () => require('../lib/storage/devicestatus-days').create({ connection: lab.admin }).sealTenant()), 2);
            await lab.clocks[0].transaction(() => port.storage.updateOne(zFirst, { notes: 'edited' }));
          }
          else await lab.admin.query('UPDATE '+table+' SET doc=doc || $1 WHERE "_id"=$2', [{ notes: 'edited' }, zFirst]);
          const ordinary = await reads.list(port.storage, {}, { count: 2 });
          assert.deepEqual(ordinary.map(doc => String(doc._id)), [aSecond, zFirst]);
          const full = await reads.findOne(port.storage, input);
          assert.equal(full.store.Synthetic.dia, 3);
          const days = require('../lib/storage/devicestatus-days');
          const sealedDay = () => require('./fixtures/tenant-insertion-grants').withTenant(lab.admin, A,
            () => days.create({ connection: lab.admin }).candidates(null));
          if (logical === 'devicestatus') {
            // Both members are sealed in the tenant-day row; the seal job finds nothing hot.
            assert.deepEqual((await sealedDay()).map(m => m.doc._id).sort(), [aSecond, zFirst]);
            assert.equal((await sealedDay()).find(m => m.doc._id === zFirst).doc.notes, 'edited');
            const members = await require('./fixtures/tenant-insertion-grants').withTenant(lab.admin, A,
              () => days.create({ connection: lab.admin }).sealTenant());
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
          const base = createPort({ connection: lab.clocks[0], logical, source: 'socket' });
          await assert.rejects(reads.findOne(base.storage, input), /without a sort/);
        });
      });
    }
  });
});
