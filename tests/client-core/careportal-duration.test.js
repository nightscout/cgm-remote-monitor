'use strict';

var assert = require('node:assert/strict');
var parseDuration = require('../../lib/client-core/careportal/duration');
var times = require('../../lib/times');

describe('client-core/careportal/duration', function () {
  it('parses blank, unitless and explicit zero durations', function () {
    assert.equal(parseDuration(''), 0);
    assert.equal(parseDuration('30'), 30);
    assert.equal(parseDuration('0 min'), 0);
  });

  it('parses a decimal comma like a decimal point in a duration', function () {
    for (var text of ['1,5 hours', '1.5h', '١٫٥ hours', '1h 30m', '1h, 30m']) {
      assert.equal(parseDuration(text), times.mins(90).msecs, text);
    }
    assert.equal(parseDuration('30m'), times.mins(30).msecs);
    assert.equal(parseDuration('1h'), times.hour().msecs);
  });

  it('rejects ambiguous numbers and incomplete or unrecognized durations', function () {
    for (var text of ['not a duration', '2e3s', '1,000ms', '1,440 min', '1h 30', 'about 2h', '1h!', '2 foo']) {
      assert.ok(Number.isNaN(parseDuration(text)), text);
    }
  });
});
