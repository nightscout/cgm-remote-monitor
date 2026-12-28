'use strict';

/*
 * lib/client-core/careportal/decimal-input.js
 *
 * Reads what was typed in a decimal field. A number input drops a comma in
 * some browser languages (7,5 became 75), so the dose fields are text inputs
 * and are read here.
 *
 * Returns plain decimal text ('7,5' -> '7.5'), '' for an empty field, or null
 * when the text is not clearly one number. '1,000' is null: it is a thousand
 * to some and one to others.
 */
function decimalInput (text) {
  text = String(text ?? '').trim()
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, function (digit) { return digit.charCodeAt(0) & 15; })
    .replace('\u066b', ',');
  if (text === '') return '';
  if (/^[+-]?[1-9]\d{0,2},000$/.test(text)) return null;
  text = text.replace(',', '.');
  return /^[\d.e+-]+$/i.test(text) && isFinite(Number(text)) ? text : null;
}

module.exports = decimalInput;
