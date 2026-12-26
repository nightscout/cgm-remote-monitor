'use strict';

require('should');
var should = require('should');
var decimalInput = require('../../lib/client-core/careportal/decimal-input');

describe('client-core/careportal/decimal-input', function () {

  it('reads a decimal comma like a decimal point', function () {
    decimalInput('7,5').should.equal('7.5');
    decimalInput('0,5').should.equal('0.5');
    decimalInput(',5').should.equal('.5');
    decimalInput('1,125').should.equal('1.125');
    decimalInput('0,025').should.equal('0.025');
  });

  it('keeps what the number inputs accepted', function () {
    ['7.5', '0.60', '.5', '1e1', '1.5e-7', '-5', '100', '0', '1.000'].forEach(function (text) {
      decimalInput(text).should.equal(text);
    });
    decimalInput(' 7.5 ').should.equal('7.5');
    decimalInput('').should.equal('');
    decimalInput('  ').should.equal('');
    decimalInput(undefined).should.equal('');
  });

  it('reads Arabic-Indic and Persian digits and their decimal separator', function () {
    decimalInput('\u06f7\u066b\u06f5').should.equal('7.5');
    decimalInput('\u0667\u066b\u0665').should.equal('7.5');
    decimalInput('\u06f1\u06f0').should.equal('10');
  });

  it('does not guess when the text is not clearly one number', function () {
    ['1,000', '12,000', '1,000.5', '1.000,5', '1,2,3', '7,5,', '7 5', '7,5 U', 'abc', ',', '.', '-', '1e', '\u0661\u066c\u0660\u0660\u0660'].forEach(function (text) {
      should(decimalInput(text)).equal(null, text);
    });
  });
});
