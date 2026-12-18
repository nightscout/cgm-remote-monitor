'use strict';
// covers: lib/server/entry-date.js

// entries-date-always-present, the write-path half (Q-S10a ratified 2026-11-28,
// Q-S10b strict dates): the date a multitenant entry is stored and keyed by.
const assert = require('node:assert/strict');
const { entryDate } = require('../lib/server/entry-date');

describe('multitenant entry date', function () {
  const t = Date.UTC(2026, 0, 1, 10, 0, 0, 123), iso = new Date(t).toISOString();
  it('keeps a finite number, a fractional one included', function () {
    assert.equal(entryDate({ date: t }), t);
    assert.equal(entryDate({ date: t + 0.5, sysTime: iso }), t + 0.5);
  });
  it('converts a numeric string (strict dates)', function () {
    assert.equal(entryDate({ date: String(t) }), t);
    assert.equal(entryDate({ date: ' ' + t + '.25 ' }), t + 0.25);
  });
  it('derives an absent date from sysTime, else dateString', function () {
    assert.equal(entryDate({ sysTime: iso, dateString: new Date(t + 5).toISOString() }), t);
    assert.equal(entryDate({ date: null, dateString: '2026-01-01T12:00:00.123+02:00' }), t);
  });
  it('dates an entry with no time at all at the server receive time', function () {
    const before = Date.now(), at = entryDate({ sgv: 100 }), after = Date.now();
    assert(at >= before && at <= after);
    assert(entryDate({ sysTime: 'not a time' }) >= before);
  });
  it('leaves any other date as sent, for storage to refuse', function () {
    assert.equal(entryDate({ date: 'yesterday' }), 'yesterday');
    assert.deepEqual(entryDate({ date: { $gt: 1 } }), { $gt: 1 });
  });
});
