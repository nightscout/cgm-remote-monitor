'use strict';

require('should');

var parseDuration = require('../../lib/client-core/careportal/duration');
var times = require('../../lib/times');

function toCareportalDuration(value) {
  var durationParsed = times.msecs(parseDuration(value)).mins;
  return durationParsed < 1 ? value : durationParsed;
}

describe('client-core/careportal/duration', function () {

  it('parses blank and invalid values as zero milliseconds', function () {
    parseDuration('').should.equal(0);
    parseDuration('not a duration').should.equal(0);
  });

  it('preserves the legacy unitless numeric behavior', function () {
    parseDuration('30').should.equal(30);
    toCareportalDuration('30').should.equal('30');
  });

  it('parses minute values', function () {
    parseDuration('30m').should.equal(times.mins(30).msecs);
    toCareportalDuration('30m').should.equal(30);
  });

  it('parses whole-hour values', function () {
    parseDuration('1h').should.equal(times.hour().msecs);
    toCareportalDuration('1h').should.equal(60);
  });

  it('parses fractional-hour values', function () {
    parseDuration('1.5h').should.equal(times.mins(90).msecs);
    toCareportalDuration('1.5h').should.equal(90);
  });

  // Values recorded from the parser before it read decimal commas.
  it('reads the durations it understood before the same way', function () {
    [['90', 90], ['1.5', 1.5], ['1h 30m', 5400000], ['1h30m', 5400000], ['1h, 30m', 5400000], ['1h,30m', 5400000], ['1.5 hours', 5400000],
      ['1 hour 30 minutes', 5400000], ['1 hour and 30 minutes', 5400000], ['.5h', 1800000], ['0.5 hr', 1800000], ['45 min.', 2700000], ['45 MINS', 2700000],
      [' 2 hrs ', 7200000], ['90 sec', 90000], ['1d', 86400000], ['1 day 2 hours', 93600000], ['1 wk', 604800000], ['1000ms', 1000], ['-30m', -1800000], ['0', 0], ['0m', 0]
    ].forEach(function (row) { parseDuration(row[0]).should.equal(row[1], row[0]); });
  });

  it('reads a decimal comma like a decimal point, in the digits of any script', function () {
    ['1,5 hours', '1,5h', '1h, 30m', '0,5h 1,0h', '\u0661\u066b\u0665h'].forEach(function (text) {
      parseDuration(text).should.equal(5400000, text);
    });
  });

  it('does not guess at a number or unit that is not clear', function () {
    ['1,000 min', '1.000 min', '1,000', '1,5,h', '2e3s', '1h 30', '30 foo', '1:30'].forEach(function (text) {
      parseDuration(text).should.be.NaN();
    });
  });

});
