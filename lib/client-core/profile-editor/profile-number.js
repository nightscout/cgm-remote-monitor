'use strict';

/*
 * lib/client-core/profile-editor/profile-number.js
 *
 * Reads what was typed in a rate, ratio, target or DIA field of the profile
 * editor. parseFloat read '0,85' as 0 and '5 x' as 5.
 *
 * Returns the number ('0,85' -> 0.85), null for an empty field, or the text as
 * typed when it is not clearly one number, so the field keeps showing it and
 * the save can name it. '1,000' stays text: it is a thousand to some and one
 * to others.
 */
function profileNumber (value) {
  if (value === null || value === undefined) return null;
  var text = String(value).trim();
  if (text === '') return null;
  if (/^[+-]?[1-9]\d{0,2},000$/.test(text)) return text;
  if (!/^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(text)) return text;
  var number = Number(text.replace(',', '.'));
  return Number.isFinite(number) ? number : text;
}

module.exports = profileNumber;
