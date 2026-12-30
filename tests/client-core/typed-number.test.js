'use strict';

const assert = require('node:assert/strict');
const typedNumber = require('../../lib/client-core/typed-number');

describe('client-core/typed-number', function () {
  it('reads a decimal comma like a decimal point', function () {
    for (const [text, value] of [['7,5', 7.5], ['7.5', 7.5], ['0,85', 0.85], [',5', 0.5], ['.5', 0.5], ['1,125', 1.125], ['1.025', 1.025], ['1,500', 1.5], ['1.500', 1.5], ['0,025', 0.025], ['-0,5', -0.5], [' 7,5 ', 7.5]]) {
      assert.equal(typedNumber(text), value, text);
    }
  });
  it('reads the other forms the fields held before, typed or stored', function () {
    for (const [text, value] of [['0.60', 0.6], ['100', 100], ['0', 0], ['0.000', 0], ['+20', 20], [1000, 1000], [0.1, 0.1]]) {
      assert.equal(typedNumber(text), value, String(text));
    }
  });
  it('reads the digits of any script and the Arabic decimal separator', function () {
    for (const text of ['\u06f7\u066b\u06f5', '\u0667\u066b\u0665', '\u0667,\u0665', '\u09ed.\u09eb', '\u096d,\u096b', '\u1047.\u1045']) {
      assert.equal(typedNumber(text), 7.5, text);
    }
  });
  it('answers null for an empty field', function () {
    for (const text of ['', '  ', null, undefined]) assert.equal(typedNumber(text), null);
  });
  it('refuses three digits after the mark where a thousand is an ordinary value', function () {
    for (const text of ['1,440', '1.440', '1,500', '-1,440', '1,000']) assert.ok(Number.isNaN(typedNumber(text, true)), text);
    for (const [text, value] of [['1440', 1440], ['1,5', 1.5], ['1,44', 1.44], ['', null]]) assert.equal(typedNumber(text, true), value, text);
  });
  it('does not guess when the text is not clearly one number', function () {
    assert.ok(Number.isNaN(typedNumber('9'.repeat(400))));
    for (const text of ['1,000', '1.000', '12,000', '12.000', '1,000.5', '1.000,5', '1,2,3', '7,5,', '7,', '5.', '7 5', '7,5 U', '5 x', '20%', 'abc', ',', '.', '-', '1e', '1e3', '1.5e-7',
      'NaN', 'Infinity', '0x10', '\u0661\u066c\u0660\u0660\u0660', '\u0667\u066b\u06f5']) {
      assert.ok(Number.isNaN(typedNumber(text)), text);
    }
  });
});
