'use strict';

require('should');

const instance = require('./fixtures/api3/instance');
const authSubject = require('./fixtures/api3/authSubject');

describe('API3 simultaneous AAPS meal treatments', function () {
  this.timeout(30000);

  let server;
  let jwt;
  const identifiers = new Set();
  const url = '/api/v3/treatments';

  before(async function () {
    server = await instance.create({ useHttps: false });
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

  after(function () {
    if (server) {
      server.ctx.bus.teardown();
      server.server.close();
    }
  });

  async function post (doc, status) {
    const res = await server.post(url, jwt).send(doc);
    if (res.body.identifier) identifiers.add(res.body.identifier);
    res.status.should.equal(status);
    if (status === 200) res.body.isDeduplication.should.equal(true);
    return res.body.identifier;
  }

  // Fixed IDs from POST /api/v3/treatments on 15.0.9. Do not derive them
  // from the implementation under test.
  const meal = { app: 'AAPS', eventType: 'Meal Bolus', utcOffset: 60, isValid: true };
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
