'use strict';

var asciiDigits = require('../../utils/ascii-digits').asciiDigits;
var typedNumber = require('../typed-number');

var UNIT_MSECS = {
  ns: 1 / 1e6,
  nanosecond: 1 / 1e6,
  us: 1 / 1e3,
  microsecond: 1 / 1e3,
  ms: 1,
  millisecond: 1,
  s: 1000,
  sec: 1000,
  second: 1000,
  m: 60 * 1000,
  min: 60 * 1000,
  minute: 60 * 1000,
  h: 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  hour: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
  wk: 7 * 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  b: 365.25 / 12 * 24 * 60 * 60 * 1000,
  month: 365.25 / 12 * 24 * 60 * 60 * 1000,
  y: 365.25 * 24 * 60 * 60 * 1000,
  yr: 365.25 * 24 * 60 * 60 * 1000,
  year: 365.25 * 24 * 60 * 60 * 1000
};

function getUnitMsecs(unit) {
  var normalized = unit.toLowerCase();
  return UNIT_MSECS[normalized] || UNIT_MSECS[normalized.replace(/s$/, '')] || NaN;
}

// Milliseconds in a typed duration such as '1h 30m' or '1,5 hours'. A number
// alone counts as milliseconds. NaN when a number is not clear (lib/client-core/
// typed-number.js) or has no known unit; 0 when there is no number.
function parseDurationMsecs(value) {
  var text = asciiDigits(String(value ?? '')).replace(/([a-z]),/gi, '$1 ');
  var result = 0;
  text.replace(/(-?[\d.,\u066b]*\d)[ \t]*([a-z]*)/gi, function (part, number, unit) {
    result += typedNumber(number) * getUnitMsecs(unit);
  });
  return isNaN(result) ? typedNumber(text) ?? 0 : result;
}

module.exports = parseDurationMsecs;
