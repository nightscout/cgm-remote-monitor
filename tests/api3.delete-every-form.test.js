/* eslint require-atomic-updates: 0 */
'use strict';

// An API v3 DELETE removes every stored form of the record it names.
//
// A record can be stored twice under one 24-hex id: once with the string
// `_id` (v1 stored it that way up to 15.0.6) and once with the ObjectId (a v1
// edit on 15.0.8 or earlier added it beside the first). v1 DELETE and the
// websocket dbRemove remove both (BF-110). A v3 DELETE marked or removed only
// one, so the other stayed valid and a deleted treatment kept showing in v1
// and v3 reads (BF-117).

require('should');

describe('API3: DELETE across stored identifier forms', function () {
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , utils = require('./fixtures/api3/utils')
    , ObjectID = require('mongodb').ObjectId
    ;

  self.timeout(15000);

  const HEX = {
    soft: '5f2500000000000000000c01'
    , permanent: '5f2500000000000000000c02'
    , other: '5f2500000000000000000c03'
    , read: '5f2500000000000000000c04'
    , readReversed: '5f2500000000000000000c06'
    , patch: '5f2500000000000000000c05'
    , patchReversed: '5f2500000000000000000c07'
  };

  // Synthetic values only.
  function sample (n, extra) {
    return Object.assign({
      created_at: new Date(Date.UTC(2021, 5, 1, 0, n)).toISOString()
      , eventType: 'Note'
      , notes: 'delete-every-form ' + n
      , enteredBy: 'delete-every-form-test'
    }, extra || {});
  }

  function col () {
    return self.instance.ctx.store.collection(self.env.treatments_collection);
  }

  function storedFor (hex) {
    return col().find({ _id: { $in: [new ObjectID(hex), hex] } }).toArray();
  }

  // The ObjectId copy is the one an edit on 15.0.8 or earlier added beside
  // the string copy, so it holds the edit. Which copy an unsorted read meets
  // first depends on the order they were stored in, so tests that pick one
  // copy run in both orders.
  // The cache announcements (data-update) a request makes for treatments.
  async function announced (send) {
    const heard = [];
    const listen = function (e) { if (e.type === 'treatments') heard.push(e); };
    self.instance.ctx.bus.on('data-update', listen);
    try {
      await send();
    } finally {
      self.instance.ctx.bus.removeListener('data-update', listen);
    }
    return heard;
  }

  async function seedTwin (hex, n, objectIdFirst) {
    const stringCopy = sample(n, { _id: hex, notes: 'string copy' });
    const objectIdCopy = sample(n, { _id: new ObjectID(hex), notes: 'edited copy' });
    for (const doc of objectIdFirst ? [objectIdCopy, stringCopy] : [stringCopy, objectIdCopy]) {
      await col().insertOne(doc);
    }
  }

  before(async () => {
    self.instance = await instance.create({});
    self.app = self.instance.app;
    self.env = self.instance.env;

    let authResult = await authSubject(self.instance.ctx.authorization.storage, ['all'], self.instance.app);
    self.jwt = authResult.jwt;
    // Twins and identifier arrays are stored as before the unique index
    // (ID-UNIQUE-INDEX).
    await require('./fixtures/identifier-index').dropIdentifierIndex(self.instance.ctx.store, self.env);
  });

  // Stored the way POST /api/v1/<colName> stores it: through API v1's storage
  // module, which that route hands the body to.
  function v1Create (colName, docs) {
    return new Promise((resolve, reject) => {
      self.instance.v1[colName].create(docs, (err) => err ? reject(err) : resolve());
    });
  }

  after(async () => {
    await col().deleteMany({ enteredBy: 'delete-every-form-test' });
    await utils.storageClear(self.instance.ctx);
    self.instance.ctx.bus.teardown();
  });

  [false, true].forEach(function (objectIdFirst) {
    const order = objectIdFirst ? ' (ObjectId copy stored first)' : ' (string copy stored first)';

    it('GET returns the ObjectId copy, which holds the edit' + order, async () => {
      const hex = objectIdFirst ? HEX.readReversed : HEX.read;
      await seedTwin(hex, 4, objectIdFirst);
      const res = await self.instance.get('/api/v3/treatments/' + hex, self.jwt.all).expect(200);
      res.body.result.notes.should.equal('edited copy');
    });

    it('PATCH writes the ObjectId copy' + order, async () => {
      const hex = objectIdFirst ? HEX.patchReversed : HEX.patch;
      await seedTwin(hex, 5, objectIdFirst);
      await self.instance.patch('/api/v3/treatments/' + hex, self.jwt.all)
        .send({ notes: 'patched' }).expect(200);
      const objectIdCopy = await col().findOne({ _id: new ObjectID(hex) });
      objectIdCopy.notes.should.equal('patched');
      const stringCopy = await col().findOne({ _id: hex });
      stringCopy.notes.should.equal('string copy');
    });
  });

  it('DELETE marks both copies deleted, and GET answers 410', async () => {
    await seedTwin(HEX.soft, 1);
    await col().insertOne(sample(3, { _id: new ObjectID(HEX.other) }));

    const heard = await announced(() => self.instance.delete('/api/v3/treatments/' + HEX.soft, self.jwt.all).expect(200));
    // Write-contract Q-A (release 2): both copies named, not a reload of
    // the whole treatments cache (a remove with no changes).
    heard.map((e) => e.op).should.eql(['remove']);
    heard[0].changes.should.eql([HEX.soft, HEX.soft], 'both copies named');

    const stored = await storedFor(HEX.soft);
    stored.length.should.equal(2);
    stored.forEach(function (doc) {
      doc.isValid.should.equal(false, 'copy with a ' + typeof doc._id + ' _id is marked deleted');
    });
    await self.instance.get('/api/v3/treatments/' + HEX.soft, self.jwt.all).expect(410);

    // control: a record with another id is not touched
    const other = await col().findOne({ _id: new ObjectID(HEX.other) });
    (other.isValid === undefined).should.equal(true, 'the other record was written');
  });

  it('keeps a permanent API v3 delete on a later v1 import', async function replayAfterDelete () {
    const crypto = require('node:crypto');
    const identifier = 'import-note-' + crypto.randomBytes(32).toString('hex');
    const key = crypto.createHash('sha256').update(identifier).digest('hex');
    const receipts = self.instance.ctx.store.collection(self.env.treatments_collection + '_import_receipts');
    try {
      await v1Create('treatments', [sample(9, {identifier})]);
      await self.instance.delete('/api/v3/treatments/' + identifier + '?permanent=true', self.jwt.all).expect(200);
      await v1Create('treatments', [sample(9, {identifier})]);
      (await col().countDocuments({identifier})).should.equal(0);
      (await receipts.countDocuments({_id: key})).should.equal(1);
    } finally {
      await receipts.deleteOne({_id: key});
    }
  });

  it('DELETE ?permanent=true removes both copies', async () => {
    await seedTwin(HEX.permanent, 2);

    const heard = await announced(() => self.instance.delete('/api/v3/treatments/' + HEX.permanent + '?permanent=true', self.jwt.all).expect(200));
    heard.map((e) => e.op).should.eql(['remove']);
    heard[0].changes.should.eql([HEX.permanent, HEX.permanent], 'both copies named');

    (await storedFor(HEX.permanent)).length.should.equal(0, 'copies left after the DELETE');
    (await col().countDocuments({ _id: new ObjectID(HEX.other) })).should.equal(1, 'the other record');
  });

  // v1 accepts null and empty identifiers. v3 exposes the record's _id for
  // both, just as it does when identifier is absent, so that public identifier
  // must also work for both kinds of DELETE.
  [false, true].forEach(function (permanent) {
    const suffix = permanent ? '?permanent=true' : '';

    async function deleteAndVerify (id, storedIds) {
      const url = '/api/v3/treatments/' + id;
      const read = await self.instance.get(url, self.jwt.all).expect(200);
      read.body.result.identifier.should.equal(id);

      await self.instance.delete(url + suffix, self.jwt.all).expect(200);

      const stored = await col().find({ _id: { $in: storedIds } }).toArray();
      stored.length.should.equal(permanent ? 0 : storedIds.length);
      stored.forEach(function (doc) { doc.isValid.should.equal(false); });
      await self.instance.get(url, self.jwt.all).expect(permanent ? 404 : 410);
    }

    [
      { label: 'absent', fields: {} }
      , { label: 'null', fields: { identifier: null } }
      , { label: 'empty', fields: { identifier: '' } }
    ].forEach(function (shape) {
      // CHANGED EXPECTATION (ID-FIRST-MATCH slice 2, ID-Q6): API v1 now treats a
      // null or empty identifier as absent and does not store it, so the null and
      // empty forms are records v1 stored before slice 2, seeded as stored.
      it('DELETE' + suffix + ' removes a v1-created treatment with identifier ' + shape.label, async () => {
        const id = new ObjectID();
        if (shape.label === 'absent') {
          await v1Create('treatments', [sample(10, Object.assign({ _id: id.toHexString() }, shape.fields))]);
        } else {
          await col().insertOne(sample(10, Object.assign({ _id: id }, shape.fields)));
        }

        const stored = await col().findOne({ _id: id });
        if (shape.label === 'absent') stored.should.not.have.property('identifier');
        else stored.should.have.property('identifier', shape.fields.identifier);

        await deleteAndVerify(id.toHexString(), [id]);
      });
    });

    // Upgraded sites can also hold hex strings or custom strings as _id.
    [null, ''].forEach(function (identifier) {
      ['hex', 'custom'].forEach(function (form) {
        it('DELETE' + suffix + ' removes a legacy ' + form + ' string _id with identifier ' + JSON.stringify(identifier), async () => {
          const id = (form === 'custom' ? 'legacy-' : '') + new ObjectID().toHexString();
          await col().insertOne(sample(11, { _id: id, identifier }));
          await deleteAndVerify(id, [id]);
        });
      });
    });

    it('DELETE' + suffix + ' removes both ObjectId and string copies with empty identifiers', async () => {
      const id = new ObjectID();
      await col().insertMany([
        sample(12, { _id: id, identifier: null })
        , sample(12, { _id: id.toHexString(), identifier: '' })
      ]);
      await deleteAndVerify(id.toHexString(), [id, id.toHexString()]);
    });
  });

  // A document with an identifier of its own is addressed by it, even when
  // its _id is the identifier another document is deleted by.
  [false, true].forEach(function (permanent) {
    ['hex', 'custom'].forEach(function (form) {
      ['string', 'array'].forEach(function (shape) {
        it('DELETE' + (permanent ? ' ?permanent=true' : '') + ' leaves a matching ' + form + ' _id with its own ' + shape + ' identifier', async () => {
          const objectId = new ObjectID();
          const id = (form === 'custom' ? 'legacy-' : '') + objectId.toHexString();
          const unrelatedId = form === 'custom' ? id : objectId;
          const identifier = shape === 'array' ? [null, '', 'another-record-' + id] : 'another-record-' + id;
          const addressedId = new ObjectID();
          await col().insertOne(sample(6, { _id: addressedId, identifier: id, notes: 'addressed' }));
          await col().insertOne(sample(7, { _id: unrelatedId, identifier, notes: 'unrelated' }));

          const heard = await announced(() => self.instance.delete('/api/v3/treatments/' + id + (permanent ? '?permanent=true' : ''), self.jwt.all).expect(200));
          // Write-contract Q-A (release 2): the cache is told exactly the
          // records the write reached. Naming the unrelated record would drop
          // it from the cache while it is still stored.
          heard.map((e) => e.op).should.eql(['remove']);
          heard[0].changes.should.eql([addressedId.toHexString()], 'only the deleted record named');

          const unrelated = await col().findOne({ _id: unrelatedId });
          unrelated.should.be.ok();
          unrelated.identifier.should.eql(identifier);
          (unrelated.isValid === undefined).should.equal(true, 'the unrelated record was written');
          const addressed = await col().find({ identifier: id }).toArray();
          if (permanent) addressed.length.should.equal(0);
          else addressed[0].isValid.should.equal(false);
        });
      });
    });
  });

  // BF-142: normalizeDoc (`!doc.identifier`) exposes the _id for every falsy
  // stored identifier, 0 and false included, so a DELETE by that _id must find
  // the record, as GET does. Since ID-Q6, API v1 stores no non-string
  // identifier, so such records come from before it and are seeded directly.
  const FALSY = [
    { label: '0', value: 0 }
    , { label: '-0', value: -0, direct: true } // JSON cannot carry -0 or NaN
    , { label: 'false', value: false }
    , { label: 'NaN', value: NaN, direct: true }
  ];

  function colFor (colName) {
    return self.instance.ctx.store.collection(self.env[colName + '_collection']);
  }

  const V1_WRITE = {
    entries: (n, identifier) => [{ type: 'sgv', sgv: 100 + n, date: Date.UTC(2021, 5, 2, 0, n)
      , dateString: new Date(Date.UTC(2021, 5, 2, 0, n)).toISOString(), device: 'delete-every-form-test', identifier }]
    , devicestatus: (n, identifier) => ({ device: 'delete-every-form-test'
      , created_at: new Date(Date.UTC(2021, 5, 3, 0, n)).toISOString(), identifier })
  };

  // CHANGED EXPECTATION (ID-FIRST-MATCH slice 2, ID-Q6, BF-215): API v1 now
  // treats a non-string identifier as absent and does not store it, so 0 and
  // false on entries and device status are records v1 stored before slice 2,
  // seeded as stored.
  async function seedFalsy (colName, n, value) {
    if (colName === 'treatments') {
      const _id = new ObjectID();
      await col().insertOne(sample(n, { _id, identifier: value }));
      return _id;
    }
    if (typeof value !== 'string' && value !== null) {
      const _id = new ObjectID();
      await colFor(colName).insertOne(Object.assign({ _id }, [].concat(V1_WRITE[colName](n, value))[0]));
      return _id;
    }
    await v1Create(colName, [].concat(V1_WRITE[colName](n, value)));
    const stored = await colFor(colName).find({ device: 'delete-every-form-test' })
      .sort({ _id: -1 }).limit(1).toArray();
    return stored[0]._id;
  }

  [false, true].forEach(function (permanent) {
    const suffix = permanent ? '?permanent=true' : '';
    ['treatments', 'entries', 'devicestatus'].forEach(function (colName) {
      FALSY.forEach(function (shape, i) {
        if (shape.direct && colName !== 'treatments') return;
        it('DELETE' + suffix + ' removes a ' + colName + ' record with identifier ' + shape.label + ', by the _id GET shows', async () => {
          const _id = await seedFalsy(colName, 20 + i + (permanent ? 10 : 0), shape.value);
          const stored = await colFor(colName).findOne({ _id });
          stored.should.have.property('identifier');
          Object.is(stored.identifier, shape.value).should.equal(true, 'stored as sent: ' + stored.identifier);

          const url = '/api/v3/' + colName + '/' + _id.toHexString();
          const read = await self.instance.get(url, self.jwt.all).expect(200);
          read.body.result.identifier.should.equal(_id.toHexString());

          await self.instance.delete(url + suffix, self.jwt.all).expect(200);

          const after = await colFor(colName).findOne({ _id });
          if (permanent) (after === null).should.equal(true, 'record left after a permanent DELETE');
          else after.isValid.should.equal(false);
          await self.instance.get(url, self.jwt.all).expect(permanent ? 404 : 410);
        });
      });
    });
  });

  // Values normalizeDoc keeps are the record's own identifier, which GET
  // shows, so the _id does not address the record for a DELETE (BF-117).
  const KEPT = [
    { label: '[null]', value: [null] }
    , { label: '[""]', value: [''] }
    , { label: '["","other"]', value: ['', 'other'] }
    , { label: '[0]', value: [0] }
    , { label: 'Decimal128 0', value: require('mongodb').Decimal128.fromString('0') }
    , { label: '"own-string"', value: 'own-string' }
  ];

  [false, true].forEach(function (permanent) {
    const suffix = permanent ? '?permanent=true' : '';
    KEPT.forEach(function (shape, i) {
      it('DELETE' + suffix + ' by _id leaves a treatment whose own identifier is ' + shape.label, async () => {
        const _id = new ObjectID();
        await col().insertOne(sample(40 + i, { _id, identifier: shape.value }));
        const url = '/api/v3/treatments/' + _id.toHexString();
        const read = await self.instance.get(url, self.jwt.all).expect(200);
        read.body.result.identifier.should.not.equal(_id.toHexString());

        await self.instance.delete(url + suffix, self.jwt.all).expect(404);

        const after = await col().findOne({ _id });
        after.should.be.ok();
        (after.isValid === undefined).should.equal(true, 'the record was written');
      });
    });
  });

  // Every clause still needs the _id to be a form of the requested id: a
  // DELETE of one record leaves records with falsy or array identifiers that
  // hold null, "" or 0, under other _ids.
  [false, true].forEach(function (permanent) {
    it('DELETE' + (permanent ? '?permanent=true' : '') + ' of one record leaves unrelated records with empty or falsy identifiers', async () => {
      const target = new ObjectID();
      await col().insertOne(sample(50, { _id: target, identifier: 0 }));
      const bystanders = [null, '', 0, false, NaN, [null], [''], ['', 'other'], [0]].map(function (value, i) {
        return sample(51 + i, { _id: i % 2 ? new ObjectID() : new ObjectID().toHexString(), identifier: value });
      });
      bystanders.push(sample(60, { _id: new ObjectID() }));
      await col().insertMany(bystanders);

      await self.instance.delete('/api/v3/treatments/' + target.toHexString() + (permanent ? '?permanent=true' : ''), self.jwt.all).expect(200);

      (await col().countDocuments({ _id: target })).should.equal(permanent ? 0 : 1);
      for (const doc of bystanders) {
        const after = await col().findOne({ _id: doc._id });
        after.should.be.ok();
        (after.isValid === undefined).should.equal(true, 'bystander ' + JSON.stringify(doc.identifier) + ' was written');
      }
    });
  });

  it('DELETE of an id with no record answers 404', async () => {
    await self.instance.delete('/api/v3/treatments/5f2500000000000000000cff', self.jwt.all).expect(404);
  });
});
