'use strict';

// The request-input rules that need no database: reserved names are dropped
// from parsed input and refused in paths, a v1 sort is fields and
// directions, a record's fields never start with $, and a v3 filter or
// projection names stored fields. Synthetic data only.

const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const reservedNames = require('../lib/middleware/reserved-names');
const reads = require('../lib/server/storage-reads');
const writePayload = require('../lib/api/shared/write-payload');
const FieldsProjector = require('../lib/api3/shared/fieldsProjector');
const searchInput = require('../lib/api3/generic/search/input');

const RESERVED = ['__proto__', 'constructor', 'prototype'];

function ownKeysEverywhere (value, out = []) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      out.push(key);
      ownKeysEverywhere(value[key], out);
    }
  }
  return out;
}

function appWithRequestSetup () {
  const app = express();
  require('../lib/middleware/configure-request')(app);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.all('/{*rest}', (req, res) => res.json({ query: req.query, body: req.body }));
  return app;
}

describe('request shapes', function () {
  describe('reserved names', function () {
    it('drops reserved keys at any depth and keeps every other key', function () {
      const parsed = JSON.parse('{"a":1,"__proto__":{"x":1},"constructor":{"prototype":{"y":1}},'
        + '"list":[{"prototype":1,"b":2}],"nested":{"c":{"__proto__":{"z":1},"d":3}}}');
      reservedNames.dropReservedKeys(parsed);
      assert.deepEqual(ownKeysEverywhere(parsed).filter(key => RESERVED.includes(key)), []);
      assert.equal(parsed.a, 1);
      assert.equal(parsed.list[0].b, 2);
      assert.equal(parsed.nested.c.d, 3);
      assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
    });

    it('finds a reserved path segment, encoded or not', function () {
      for (const name of RESERVED) {
        assert.equal(reservedNames.hasReservedSegment('/api/v1/echo/' + name + '/sgv'), true, name);
        assert.equal(reservedNames.hasReservedSegment('/api/v1/x/' + encodeURIComponent(name)), true, name);
      }
      assert.equal(reservedNames.hasReservedSegment('/api/v1/entries/sgv.json'), false);
      assert.equal(reservedNames.hasReservedSegment('/api/v1/%E0%A4%A'), false);
    });

    it('answers a reserved path segment with 400', async function () {
      const app = appWithRequestSetup();
      for (const name of RESERVED) {
        const res = await request(app).get('/api/v1/echo/' + name + '/entries').expect(400);
        assert.equal(res.body.message, 'Invalid path');
      }
      await request(app).get('/api/v1/entries/sgv').expect(200);
    });

    it('drops reserved keys from JSON and form bodies and from queries', async function () {
      const app = appWithRequestSetup();
      const json = await request(app).post('/x').set('Content-Type', 'application/json')
        .send('{"notes":"kept","__proto__":{"p":1},"constructor":{"prototype":{"p":1}},"inner":{"prototype":1,"k":1}}')
        .expect(200);
      assert.deepEqual(json.body.body, { notes: 'kept', inner: { k: 1 } });
      const form = await request(app).post('/x').type('form')
        .send('notes=kept&constructor[prototype][p]=1&inner[prototype]=1&inner[k]=1').expect(200);
      assert.deepEqual(form.body.body, { notes: 'kept', inner: { k: '1' } });
      const query = await request(app).get('/x?constructor[prototype][p]=1&find[sgv][$gte]=80&find[prototype]=1').expect(200);
      assert.deepEqual(query.body.query, { find: { sgv: { $gte: '80' } } });
      assert.equal({}.p, undefined);
    });
  });

  describe('v1 sort', function () {
    it('passes fields with directions', function () {
      for (const sort of [{ date: -1 }, { created_at: 1, _id: -1 }, { date: '-1' }, { 'a.b': 'asc' }, undefined]) {
        assert.deepEqual(reads.toSort(sort), sort);
      }
    });

    it('refuses anything else with 400', function () {
      for (const sort of ['date', ['date'], { $natural: 1 }, { 'a.$b': 1 }, { '': 1 }, { date: 'sideways' },
        { date: { $meta: 'textScore' } }, { date: 2 }]) {
        assert.throws(() => reads.toSort(sort), (err) => err.name === 'MongoQueryValidationError' && err.status === 400,
          JSON.stringify(sort));
      }
    });
  });

  describe('record fields', function () {
    it('refuses a record with a field that starts with $', function () {
      assert.equal(writePayload.normalize({ name: 'x', $set: { a: 1 } }).error, 'shape');
      assert.equal(writePayload.normalize([{ name: 'x' }, { $inc: { a: 1 } }]).invalidIndex, 1);
      assert.equal(writePayload.normalize({ name: 'x', nested: { $note: 'kept as data' } }).documents.length, 1);
    });
  });

  describe('API v3 field names', function () {
    function response () {
      return { status (code) { this.code = code; return this; }, json (body) { this.body = body; return this; } };
    }

    it('refuses a filter on a field that starts with $', function () {
      for (const query of [{ $where$eq: '1' }, { 'a.$b$gt': '1' }]) {
        const res = response();
        assert.equal(searchInput.parseFilter({ query }, res), null);
        assert.equal(res.code, 400);
        assert.match(res.body.message, /Unsupported filter field/);
      }
      const res = response();
      assert.deepEqual(searchInput.parseFilter({ query: { sgv$gte: '80' } }, res), [{ field: 'sgv', operator: 'gte', value: 80 }]);
    });

    it('leaves names with a $-part out of a projection', function () {
      const projection = new FieldsProjector('sgv,$where,a.$b').storageProjection();
      assert.equal(projection.sgv, 1);
      assert.equal(Object.keys(projection).some(key => key.includes('$')), false);
    });
  });
});
