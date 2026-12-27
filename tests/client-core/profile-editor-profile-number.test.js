'use strict';

const assert = require('node:assert/strict');
const profileNumber = require('../../lib/client-core').profileEditor.profileNumber;

describe('client-core/profile-editor/profile-number', function () {
  it('reads a decimal comma as the decimal, not as the end of the number', function () {
    for (const [text, value] of [['0,85', 0.85], ['2,5', 2.5], [',5', 0.5], ['0,025', 0.025], ['12,5', 12.5]]) {
      assert.equal(profileNumber(text), value, text);
    }
  });
  it('reads a plain number, typed or stored, as before', function () {
    for (const [text, value] of [['0.85', 0.85], [' 5.5 ', 5.5], ['.5', 0.5], ['100', 100], ['0', 0], ['1e-7', 1e-7], [1000, 1000], [0.1, 0.1]]) {
      assert.equal(profileNumber(text), value, String(text));
    }
  });
  it('answers null for an empty field', function () {
    for (const text of ['', '  ', null, undefined]) assert.equal(profileNumber(text), null);
  });
  it('leaves text that is not clearly one number as text', function () {
    for (const text of ['abc', '5 x', '0.5U', '1,000', '1.000,5', '1,000.5', '1,2,3', '0,', '5.', ',', '-', '1e', 'NaN', 'Infinity', '0x10']) {
      assert.equal(profileNumber(text), text);
    }
    assert.equal(profileNumber(NaN), 'NaN');
  });
});
