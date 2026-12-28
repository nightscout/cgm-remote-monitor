'use strict';

// Shared by the server's timestamps and the pages' number fields.

// A decimal digit of any script but ASCII: Persian, Bengali, Devanagari, Burmese ...
const LOCALIZED_DIGITS = /[^\P{Nd}0-9]/u;

// The code point of the script's zero. Unicode encodes each script's digits as
// ten code points in order, zero first; where such tens adjoin, a whole number
// of them comes before this one.
function zeroOf (code) {
  let first = code;
  while (LOCALIZED_DIGITS.test(String.fromCodePoint(first - 1))) first--;
  return code - (code - first) % 10;
}

// Digits of one script beside ASCII ones are read: a phone may write the offset
// in ASCII. Digits of two such scripts are left as sent, which no reader accepts.
function asciiDigits (value) {
  let zero;
  let mixed = false;
  const ascii = Array.from(value, digit => {
    if (!LOCALIZED_DIGITS.test(digit)) return digit;
    const code = digit.codePointAt(0);
    mixed = mixed || (zero !== undefined && zero !== zeroOf(code));
    zero = zeroOf(code);
    return code - zero;
  }).join('');
  return mixed ? value : ascii;
}

module.exports = { asciiDigits, LOCALIZED_DIGITS };
