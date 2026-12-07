'use strict';
// covers: lib/server/devicestatus-created-at.js, lib/api3/generic/collection.js

// devicestatus-created-at-canonical (and Q-S9a): multitenant device status is
// stored with v1's canonical created_at on the socket and API v3.
const assert = require('node:assert/strict');
const { prepareCreatedAt } = require('../lib/server/devicestatus-created-at');
const scope = require('../lib/storage/tenant-scope');
const Collection = require('../lib/api3/generic/collection');

describe('multitenant device-status created_at', function () {
  it('makes a socket created_at canonical and keeps a canonical one as sent', function () {
    assert.deepEqual(prepareCreatedAt({ created_at: '2026-01-01T00:00:00.5Z' }), { created_at: '2026-01-01T00:00:00.500Z', utcOffset: 0 });
    assert.deepEqual(prepareCreatedAt({ created_at: '2026-01-01T02:00:00+02:00' }), { created_at: '2026-01-01T00:00:00.000Z', utcOffset: 120 });
    assert.deepEqual(prepareCreatedAt({ created_at: '2026-01-01T00:00:00.000Z' }), { created_at: '2026-01-01T00:00:00.000Z' });
  });

  it('stores created_at on API v3 multitenant device status even with the created_at fallback off', function () {
    const app = { get: name => name === 'API3_CREATED_AT_FALLBACK_ENABLED' ? false : undefined, setENVTruthy: () => false };
    // The rule follows the backend: `rules` are the storage ports' (MongoDB's when not given).
    const make = (colName, rules) => new Collection({ ctx: { bus: { on () {} } }, env: {}, app, colName, storageColName: colName, fallbackGetDate: () => null, storage: {}, intentFactory: () => ({}), ...(rules ? { rules } : {}) });
    const postgresRules = require('../lib/storage/postgres-write-rules');
    const previous = scope.getTenancyMode();
    try {
      scope.setTenancyMode('multi');
      const ds = { date: Date.UTC(2026, 0, 1), created_at: 'ignored' };
      make('devicestatus', postgresRules).parseDate(ds);
      assert.equal(ds.created_at, '2026-01-01T00:00:00.000Z');
      // Control: another collection keeps the setting's rule (created_at removed).
      const food = { date: Date.UTC(2026, 0, 1), created_at: 'x' };
      make('food', postgresRules).parseDate(food);
      assert.equal(food.created_at, undefined);
      scope.setTenancyMode('single');
      const single = { date: Date.UTC(2026, 0, 1), created_at: 'x' };
      make('devicestatus').parseDate(single);
      assert.equal(single.created_at, undefined, 'single site keeps the setting');
    } finally { scope.setTenancyMode(previous); }
  });
});
