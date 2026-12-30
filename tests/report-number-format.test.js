'use strict';

const assert = require('node:assert/strict');
const numberFormat = require('../lib/report_plugins/shared/number-format');
const language = require('../lib/language');

describe('report number formats', function () {
  function clientFor (code) {
    const lang = language();
    lang.set(code);
    return {language: lang, settings: {language: code}};
  }

  it('uses a decimal point for English', function () {
    assert.equal(numberFormat(clientFor('en')).fixed(7.55, 1), '7.6');
    assert.equal(numberFormat(clientFor('en')).fixed(7, 2), '7.00');
  });

  it('uses a decimal comma for German, French and Swedish', function () {
    for (const code of ['de', 'fr', 'sv']) {
      assert.equal(numberFormat(clientFor(code)).fixed(7.5, 1), '7,5', code);
    }
  });

  it('does not group thousands and keeps the fraction digits', function () {
    assert.equal(numberFormat(clientFor('de')).fixed(12345.5, 2), '12345,50');
    assert.equal(numberFormat(clientFor('de')).fixed(3, 0), '3');
  });

  it('falls back to a decimal point without a client', function () {
    assert.equal(numberFormat().fixed(1.25, 1), '1.3');
    assert.equal(numberFormat().fixed(NaN, 1), 'NaN');
  });

  it('rounded drops trailing zeros and keeps non-numbers as they are', function () {
    const de = numberFormat(clientFor('de'));
    assert.equal(de.rounded(0.5, 2), '0,5');
    assert.equal(de.rounded(2, 2), '2');
    assert.equal(de.rounded(1.23456, 2), '1,23');
    assert.equal(de.rounded('abc', 2), 'abc');
    assert.equal(de.rounded('', 2), '');
    assert.equal(numberFormat(clientFor('en')).rounded(0.27, 2), '0.27');
  });
});
