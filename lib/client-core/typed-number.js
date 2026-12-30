'use strict';

/*
 * lib/client-core/typed-number.js
 *
 * Reads a number a person typed: a dose, carbs, glucose, a target or a profile
 * value. The fields are text inputs, because a number input drops a comma in
 * some browser languages and 7,5 became 75.
 *
 * Returns the number, null for an empty field, or NaN when the text is not
 * clearly one number; the page then names the field (lib/client/unclear-number.js).
 *
 * - Point and comma both mark the decimal, in the digits of any script. The
 *   browser language is not used: it does not say which mark a person types.
 * - 1.000 and 1,000 are refused: a thousand to some and one to others.
 * - Other three-digit decimals are read, so 1,500 is 1.5: pumps step by 0.025
 *   and 1.125 is a real basal rate. With `large`, for a field where a thousand
 *   is an ordinary value (minutes, kJ), they are refused too: 1,440 is one day.
 * - Exponents (1e3) are refused: nobody types a dose that way.
 */

var asciiDigits = require('../utils/ascii-digits').asciiDigits;

module.exports = function typedNumber (value, large) {
  var text = asciiDigits(String(value ?? '').trim()).replace(/[,\u066b]/, '.'); // U+066B: Arabic decimal separator
  if (text === '') return null;
  if (/^[+-]?[1-9]\d{0,2}\.000$/.test(text) || (large && /\.\d{3}$/.test(text))) return NaN;
  if (!/^[+-]?(?:\d+|\d*\.\d+)$/.test(text)) return NaN;
  var number = Number(text);
  return Number.isFinite(number) ? number : NaN;
};
