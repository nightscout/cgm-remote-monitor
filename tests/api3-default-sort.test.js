'use strict';

// Contract C4(7), MT-R4-V3-DEFAULT-SORT (multitenant half): a v3 search that
// names no sort orders by the collection's date field, then identifier, then
// _id; settings keeps the shared chain. Single site keeps the shared chain
// until its upstream proposal lands.
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const catalogue = require('../lib/server/tenant-app/domain-catalogue');
const { parseSort } = require('../lib/api3/generic/search/input');
const Collection = require('../lib/api3/generic/collection');
const { selectRows } = require('../lib/storage/projection-memory-read');
const { encodeDocument } = require('../lib/storage/postgres-identity');
const { fromMongo } = require('../lib/storage/filter');

const SHARED = { identifier: 1, created_at: 1, date: 1, _id: 1 };
const unsent = () => { throw new Error('no response expected'); };
const res = { status: unsent, json: unsent, send: unsent };

describe('v3 search order without a sort (C4(7))', function () {
  it('declares the date field, then identifier, then _id for every multitenant collection with a date field', function () {
    for (const name of catalogue.names.filter(n => catalogue.get(n).v3)) {
      const domain = catalogue.get(name);
      if (name === 'settings') assert.equal(domain.defaultSort, undefined);
      else assert.deepEqual(domain.defaultSort, { [domain.fallbackDateField]: 1, identifier: 1, _id: 1 }, name);
    }
    assert.deepEqual(catalogue.get('entries').defaultSort, { date: 1, identifier: 1, _id: 1 });
  });

  it('uses the declared order only when the request names no sort; otherwise and on single site the shared chain', function () {
    const declared = catalogue.get('treatments').defaultSort;
    assert.deepEqual(parseSort({ query: {} }, res, declared), { created_at: 1, identifier: 1, _id: 1 });
    assert.notEqual(parseSort({ query: {} }, res, declared), declared);
    assert.deepEqual(parseSort({ query: {} }, res), SHARED);
    assert.deepEqual(parseSort({ query: {} }, res, catalogue.get('settings').defaultSort), SHARED);
    assert.deepEqual(parseSort({ query: { sort: 'eventType' } }, res, declared), { eventType: 1, ...SHARED });
    assert.deepEqual(parseSort({ query: { sort$desc: 'created_at' } }, res, declared), { created_at: -1, identifier: -1, date: -1, _id: -1 });
  });

  it('carries the declaration on the multitenant collection, and none on a single-site one', function () {
    const app = { get: () => false, setENVTruthy: () => false };
    const storage = {};
    const tenant = new Collection({ ctx: {}, env: {}, app, colName: 'food', storage, intentFactory: () => ({}), ...catalogue.get('food') });
    assert.deepEqual(tenant.defaultSort, { created_at: 1, identifier: 1, _id: 1 });
    const site = new Collection({ ctx: {}, env: {}, app, colName: 'food', storage, intentFactory: () => ({}), fallbackDateField: 'created_at' });
    assert.equal(site.defaultSort, undefined);
  });

  // AndroidAPS reads client-control documents that share one date in
  // identifier order within a 100/500 window (decision v3-default-sort-date-field).
  it('pages documents that share one date in identifier order (control: identifier after _id loses the window)', function () {
    const at = '2026-01-01T00:00:00.000Z';
    const docs = [];
    for (let i = 0; i < 12; i++) {
      // _id order is the reverse of identifier order.
      docs.push(encodeDocument({ _id: new ObjectId((0xff - i).toString(16).padStart(2, '0') + '0'.repeat(22)),
        identifier: 'aaps-' + String(i).padStart(2, '0'), created_at: at, date: 1767225600000 }));
    }
    docs.push(encodeDocument({ _id: new ObjectId('00' + '1'.repeat(22)), identifier: 'zz-earlier', created_at: '2025-12-31T00:00:00.000Z' }));
    const page = sort => selectRows(docs, fromMongo({}), { sort, limit: 5, skip: 1 }).map(r => r.doc.identifier);
    const declared = parseSort({ query: {} }, res, catalogue.get('food').defaultSort);
    assert.deepEqual(page(declared), ['aaps-00', 'aaps-01', 'aaps-02', 'aaps-03', 'aaps-04']);
    assert.notDeepEqual(page({ created_at: 1, _id: 1, identifier: 1 }), page(declared));
  });
});
