'use strict';

// Numbers in the reports follow the Nightscout display language, so the decimal
// separator is a comma for German and a point for English (7,5 vs 7.5).
// Only use this for text shown to the user; SVG coordinates and CSS values need
// Number#toFixed, which always uses a point.
const localeOf = require('./date-format').localeOf;
const cache = new Map();

function formatter (locale, digits, minDigits) {
  minDigits = minDigits === undefined ? digits : minDigits;
  const key = locale + '|' + digits + '|' + minDigits;
  let instance = cache.get(key);
  if (!instance) {
    instance = new Intl.NumberFormat(locale, {minimumFractionDigits: minDigits, maximumFractionDigits: digits, useGrouping: false});
    cache.set(key, instance);
  }
  return instance;
}

function init (client) {
  // Same contract as Number#toFixed(digits), but with the locale's decimal separator
  const fixed = (value, digits) => {
    const number = Number(value);
    digits = digits || 0;
    return Number.isFinite(number) ? formatter(localeOf(client), digits).format(number) : String(number);
  };
  // Like Math.round(value * 10^digits) / 10^digits shown as text: at most `digits`
  const rounded = (value, digits) => {
    const number = Number(value);
    return value !== '' && value !== null && Number.isFinite(number) ? formatter(localeOf(client), digits, 0).format(number) : String(value);
  };
  return {fixed: fixed, rounded: rounded};
}

module.exports = init;
