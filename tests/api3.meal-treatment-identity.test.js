'use strict';

require('should');

const instance = require('./fixtures/api3/instance');
const authSubject = require('./fixtures/api3/authSubject');
const { onlyIn } = require('./fixtures/api3/role');
const { on } = require('node:events');

describe('API3 simultaneous AAPS meal treatments', function () {
  this.timeout(30000);

  let server;
  let jwt;
  const identifiers = new Set();
  const prefix = 'meal_notifications_' + require('node:crypto').randomUUID();
  const treatmentsCollection = prefix + '_treatments';
  const entriesCollection = prefix + '_entries';
  const url = '/api/v3/treatments';

  before(async function () {
    // The plugin processes the newest treatment and manual glucose readings.
    // Isolate both so a previous suite cannot hide a meal or add a calibration push.
    server = await instance.create({
      useHttps: false, enable: ['careportal', 'api', 'treatmentnotify'],
      entriesCollection, treatmentsCollection
    });
    const auth = await authSubject(server.ctx.authorization.storage, ['all'], server.app);
    jwt = auth.jwt.all;
    if (server.role === 'single') {
      server.app.use('/api/v1', require('../lib/api')(server.env, server.ctx));
    }
  });

  afterEach(async function () {
    for (const identifier of identifiers) {
      await server.delete(`${url}/${identifier}?permanent=true`, jwt).expect(200);
    }
    identifiers.clear();
    server.cacheMonitor.clear();
  });

  after(async function () {
    if (server) {
      server.ctx.bus.teardown();
      server.server.close();
      await server.ctx.store.collection(treatmentsCollection).drop();
      await server.ctx.store.collection(entriesCollection).drop();
    }
  });

  async function post (doc, status) {
    const res = await server.post(url, jwt).send(doc);
    if (res.body.identifier) identifiers.add(res.body.identifier);
    res.status.should.equal(status);
    if (status === 200) res.body.isDeduplication.should.equal(true);
    return res.body.identifier;
  }

  const meal = { app: 'AAPS', eventType: 'Meal Bolus', utcOffset: 60, isValid: true };

  onlyIn('single', 'requires the data loader and push notifications').it(
    'processes API v3 meal retries without creating another treatment or sending another push'
    , async function checkMealNotifications () {
      const { ctx } = server;
      const original = ctx.pushover;
      const sent = [];
      const created = [];
      const updated = [];
      function onCreate (event) { if (event.colName === 'treatments') created.push(event.doc.identifier); }
      function onUpdate (event) { if (event.colName === 'treatments') updated.push(event.doc.identifier); }
      ctx.bus.on('storage-socket-create', onCreate);
      ctx.bus.on('storage-socket-update', onUpdate);
      // Keep the real plugin and delivery cache. Only replace the external transport.
      ctx.pushover = {
        send (notification, done) {
          if (notification.plugin.name === 'treatmentnotify') sent.push(notification.message);
          done(null, '{}');
        }
      };

      async function uploadAndProcess (doc, status) {
        // The first reload can be the server's startup load. Wait for the
        // snapshot containing this write, including the retry's new revision.
        const snapshots = on(ctx.bus, 'data-processed', { signal: AbortSignal.timeout(10000) });
        try {
          const res = await server.post(url, jwt).send(doc).expect(status);
          const { identifier, lastModified } = res.body;
          identifiers.add(identifier);
          for await (const [sbx] of snapshots) {
            if (sbx.data.treatments.some(function isRevision (row) {
              return row.identifier === identifier && row.srvModified === lastModified;
            })) return identifier;
          }
        } finally {
          await snapshots.return();
        }
      }

      try {
        const doc = { ...meal, date: Date.now() - 2000, insulin: 2 };
        const id = await uploadAndProcess(doc, 201);
        sent.should.have.length(1);
        sent[0].should.match(/Insulin/);
        (await uploadAndProcess(doc, 200)).should.equal(id);
        (await uploadAndProcess(doc, 200)).should.equal(id);
        created.should.eql([id]);
        updated.should.eql([id, id]);
        sent.should.have.length(1);

        const second = { ...meal, date: doc.date + 1000, carbs: 30 };
        const other = await uploadAndProcess(second, 201);
        (await uploadAndProcess(second, 200)).should.equal(other);
        sent.should.have.length(2);
        sent[1].should.match(/Carbs/);

        // Positive control: the provider still receives a distinct timestamped meal.
        const date = doc.date + 1500;
        await uploadAndProcess({ ...meal, date, timestamp: new Date(date).toISOString(), carbs: 30 }, 201);
        sent.should.have.length(3);
        sent[2].should.match(/Carbs/);
      } finally {
        ctx.pushover = original;
        ctx.bus.removeListener('storage-socket-create', onCreate);
        ctx.bus.removeListener('storage-socket-update', onUpdate);
      }
    });

  for (const [change, from, to] of [['adding', {}, { insulin: 2 }], ['removing', { insulin: 2 }, { insulin: 0 }]]) {
    for (const replay of ['original', 'edited']) {
      it(`protects an edit ${change} insulin on an ID-less replay of the ${replay} meal`, async function replayAfterEdit () {
        const common = { ...meal, date: Date.now(), carbs: 30 };
        const original = { ...common, ...from };
        const edited = { ...common, ...to };
        const identifier = await post(original, 201);
        await post({ ...edited, identifier }, 200);
        const rows = () => server.ctx.store.collection(server.env.treatments_collection).find({ date: common.date }).toArray();
        const before = await rows();
        before.should.have.length(1);
        if (replay === 'original') {
          const refused = await server.post(url, jwt).send(original).expect(400);
          refused.body.should.not.have.property('identifier');
        } else {
          (await post(edited, 200)).should.equal(identifier);
          await server.post(url, jwt).send({ ...edited, carbs: 31 }).expect(400);
        }
        (await rows()).should.eql(before);
        // The client that knows the ID can still correct the record.
        (await post({ ...edited, identifier, carbs: 32 }, 200)).should.equal(identifier);
        (await rows())[0].carbs.should.equal(32);
      });
    }

    it(`treats ${change} insulin as a separate meal unless the client supplies the ID`, async function changeComponents () {
      const common = { ...meal, date: Date.now(), carbs: 30 };
      const first = await post({ ...common, ...from }, 201);
      const changed = { ...common, ...to };
      const second = await post(changed, 201);
      second.should.not.equal(first);
      (await post(changed, 200)).should.equal(second);
      const saved = await server.get(`${url}/${first}`, jwt).expect(200);
      if (from.insulin) saved.body.result.insulin.should.equal(from.insulin);
      else saved.body.result.should.not.have.property('insulin');

      const another = { ...common, date: common.date - 60000 };
      const identifier = await post({ ...another, ...from }, 201);
      (await post({ ...another, ...to, identifier }, 200)).should.equal(identifier);
      const result = await server.get(url, jwt).query({ 'date$eq': another.date }).expect(200);
      result.body.result.should.have.length(1);
      result.body.result[0].insulin.should.equal(to.insulin);
    });
  }

  it('does not pick between two edited meals that now have the same components', async function tiedEdits () {
    const common = { ...meal, date: Date.now() };
    const carbs = await post({ ...common, carbs: 30 }, 201);
    const insulin = await post({ ...common, insulin: 2 }, 201);
    const combined = { ...common, insulin: 2, carbs: 30 };
    for (const identifier of [carbs, insulin]) {
      await post({ ...combined, identifier }, 200);
    }
    const rows = () => server.ctx.store.collection(server.env.treatments_collection).find({ date: common.date }).sort({ _id: 1 }).toArray();
    const before = await rows();
    before.should.have.length(2);
    await server.post(url, jwt).send(combined).expect(400);
    (await rows()).should.eql(before);
  });

  // Fixed IDs from POST /api/v3/treatments on 15.0.9. Do not derive them
  // from the implementation under test.
  const legacy = [
    [1770651232123, 'cf206255-2bb6-55b8-8e9a-05278102cfd0', { insulin: 2 }, { insulin: 3 }, { carbs: 30 }],
    [1770651292123, 'fc2530f9-4efd-57e3-9bc1-91aafb762472', { carbs: 30 }, { carbs: 35 }, { insulin: 2 }],
    [1770651352123, 'b90f1a96-2920-5c56-b739-c827ae62aea5', { insulin: 2, carbs: 30 }, { insulin: 3, carbs: 30 }, { insulin: 2 }]
  ];

  for (const [date, identifier, original, edited, other] of legacy) {
    it(`keeps the v15 ${Object.keys(original).join('+')} ID through sibling uploads, edits and concurrent retries`, async function () {
      const common = { ...meal, date };
      await post({ ...common, ...original, identifier }, 201);
      const sibling = await post({ ...common, ...other }, 201);
      sibling.should.not.equal(identifier);
      (await post({ ...common, ...original }, 200)).should.equal(identifier);
      const retries = await Promise.all([edited, other, edited, other].map(doc => post({ ...common, ...doc }, 200)));
      retries.should.eql([identifier, sibling, identifier, sibling]);
      const records = await server.get(url, jwt).query({ 'date$eq': date }).expect(200);
      records.body.result.length.should.equal(2);
      records.body.result.find(row => row.identifier === identifier).should.containEql(edited);
      records.body.result.find(row => row.identifier === sibling).should.containEql(other);
    });
  }

  it('applies the existing computed-ID revival rule only to the deleted v15 component', async function () {
    const [date, identifier, original, , other] = legacy[0];
    const common = { ...meal, date };
    await post({ ...common, ...original, identifier }, 201);
    await server.delete(`${url}/${identifier}`, jwt).expect(200);
    await post({ ...common, ...other }, 201);
    await server.get(`${url}/${identifier}`, jwt).expect(410);
    (await post({ ...common, ...original }, 200)).should.equal(identifier);
    await server.get(`${url}/${identifier}`, jwt).expect(200);
  });

  it('treats zero filler and an omitted amount alike, including simultaneous first uploads', async function () {
    const common = { ...meal, date: Date.now() };
    const [insulin, carbs] = await Promise.all([
      post({ ...common, insulin: 2, carbs: 0 }, 201),
      post({ ...common, insulin: 0, carbs: 30 }, 201)
    ]);
    insulin.should.not.equal(carbs);
    (await post({ ...common, insulin: 3 }, 200)).should.equal(insulin);
    (await post({ ...common, carbs: 35 }, 200)).should.equal(carbs);
    identifiers.size.should.equal(2);
  });

  it('keeps explicit IDs authoritative and respects deletion when a client retries by ID', async function () {
    const doc = { ...meal, date: Date.now(), insulin: 2, identifier: 'client-meal-1' };
    await post(doc, 201);
    await post({ ...doc, identifier: 'client-meal-2' }, 201);
    await server.delete(`${url}/${doc.identifier}`, jwt).expect(200);
    (await post(doc, 200)).should.equal(doc.identifier);
    await server.get(`${url}/${doc.identifier}`, jwt).expect(410);
  });

  for (const order of [['insulin', 'carbs'], ['carbs', 'insulin']]) {
    it(`preserves same-millisecond meal records when ${order[0]} arrives first`, async function () {
      const date = Date.now();
      const common = {
        date,
        eventType: 'Meal Bolus',
        app: 'meal-identity-test',
        utcOffset: 60,
        isValid: true
      };
      // AAPS can send these without a device or a client-generated identifier.
      const documents = {
        insulin: Object.assign({}, common, { insulin: 2 }),
        carbs: Object.assign({}, common, { carbs: 30 }),
        combined: Object.assign({}, common, { insulin: 1, carbs: 10 })
      };
      const received = {};

      for (const component of [...order, 'combined']) {
        const res = await server.post(url, jwt).send(documents[component]).expect(201);
        received[component] = res.body.identifier;
        identifiers.add(res.body.identifier);
      }
      identifiers.size.should.equal(3);

      // Retrying a request must update the same record, without adding duplicates.
      for (const component of ['insulin', 'carbs', 'combined']) {
        const res = await server.post(url, jwt).send(documents[component]).expect(200);
        res.body.identifier.should.equal(received[component]);
      }

      // An edited amount must keep its identity and leave the other entry intact.
      const edited = Object.assign({}, documents.insulin, { insulin: 3 });
      const update = await server.post(url, jwt).send(edited).expect(200);
      update.body.identifier.should.equal(received.insulin);

      const bolus = await server.get(`${url}/${received.insulin}`, jwt).expect(200);
      bolus.body.result.insulin.should.equal(3);
      bolus.body.result.should.not.have.property('carbs');

      const carbs = await server.get(`${url}/${received.carbs}`, jwt).expect(200);
      carbs.body.result.carbs.should.equal(30);
      carbs.body.result.should.not.have.property('insulin');

      const combined = await server.get(`${url}/${received.combined}`, jwt).expect(200);
      combined.body.result.insulin.should.equal(1);
      combined.body.result.carbs.should.equal(10);

      const records = await server.get(url, jwt).query({ 'date$eq': date }).expect(200);
      records.body.result.length.should.equal(3);

      // xDrip reads API v1, which is available in the single-process role.
      if (server.role === 'single') {
        const legacy = await server.get('/api/v1/treatments.json', jwt)
          .query({
            'find[created_at][$gte]': new Date(date).toISOString(),
            'find[created_at][$lte]': new Date(date).toISOString()
          }).expect(200);
        legacy.body.length.should.equal(3);
        legacy.body.find(doc => doc.identifier === received.insulin).insulin.should.equal(3);
        legacy.body.find(doc => doc.identifier === received.carbs).carbs.should.equal(30);
      }
    });
  }
});
