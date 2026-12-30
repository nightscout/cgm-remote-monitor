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
  return UNIT_MSECS[normalized] || UNIT_MSECS[normalized.replace(/s$/, '')];
}

// Unitless input is already in milliseconds. Careportal uses minutes for its
// unitless field and only calls this parser when the user includes a unit.
function parseDurationMsecs(value) {
  var text = asciiDigits(String(value ?? '').trim());
  var number = typedNumber(text, true);
  if (number === null) return 0;
  if (!Number.isNaN(number)) return number;

  // A comma after a unit can separate terms, as in "1h, 30m".
  text = text.replace(/([a-z]),(?=\s*[+-]?[\d.,\u066b])/gi, '$1 ');
  var term = /([+-]?[\d.,\u066b]+)\s*([a-z]+)\s*/iy;
  var result = 0;
  while (term.lastIndex < text.length) {
    var match = term.exec(text);
    if (!match) return NaN;
    result += typedNumber(match[1], true) * getUnitMsecs(match[2]);
    if (!Number.isFinite(result)) return NaN;
  }
  return result;
}

module.exports = parseDurationMsecs;
