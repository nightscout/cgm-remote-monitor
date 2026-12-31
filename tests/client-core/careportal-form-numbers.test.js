'use strict';

/*
 * tests/client-core/careportal-form-numbers.test.js
 *
 * The Careportal and Bolus Wizard forms send treatments form-encoded.
 * The server stores declared number fields only when the text is a plain
 * decimal (lib/server/clinical-fields.js). These tests feed what the forms
 * can hold through normalize-treatment and its send boundary (forPost), encode
 * the body as jQuery does, and check the server's rule accepts it.
 */

require('should');
var qs = require('qs');
var JSDOM = require('jsdom').JSDOM;
var $ = require('jquery')(new JSDOM('').window);
var normalize = require('../../lib/client-core/careportal/normalize-treatment');
var clinicalFields = require('../../lib/server/clinical-fields');

var now = new Date('2026-12-17T10:05:07.123Z');

function careportal (raw) {
  var data = normalize(Object.assign({ enteredBy: 'tester' }, raw), { units: 'mg/dl', now: now });
  return normalize.forPost(data);
}

function serverProblems (data) {
  var doc = qs.parse($.param(data));
  return clinicalFields.normalize(doc, 'treatments', { api1: true }).map(function (p) { return p.message; });
}

describe('client-core/careportal form numbers at the send boundary', function () {

  describe('Combo Bolus', function () {
    function combo (insulin, duration, now, ext) {
      return careportal({ eventType: 'Combo Bolus', insulin: insulin, duration: duration, carbs: '40', splitNowRaw: now, splitExtRaw: ext });
    }

    it('records the entered insulin and its immediate part when the duration is blank or 0', function () {
      [combo('4', '', '50', '50'), combo('4', 0, '50', '50')].forEach(function (out) {
        out.enteredinsulin.should.equal(4);
        out.insulin.should.equal(2);
        out.should.not.have.property('relative');
        serverProblems(out).should.eql([]);
      });
      var allExtended = combo('4', 0, '0', '100');
      allExtended.insulin.should.equal(0);
      allExtended.enteredinsulin.should.equal(4);
      allExtended.should.not.have.property('relative');
    });

    it('keeps the extended rate when the duration is positive', function () {
      var out = combo('4', 120, '50', '50');
      out.should.containEql({ enteredinsulin: 4, insulin: 2, relative: 1 });
      serverProblems(out).should.eql([]);
    });

    it('sends no insulin fields when the insulin is blank', function () {
      var out = combo('', 60, '50', '50');
      out.should.not.have.property('insulin');
      out.should.not.have.property('enteredinsulin');
      out.should.not.have.property('relative');
      serverProblems(out).should.eql([]);
    });
  });

  it('sends number-input text such as .5 and 1e1 as plain decimals', function () {
    var out = careportal({ eventType: 'Meal Bolus', insulin: '.5', carbs: '1e1', protein: '1e1', glucose: '.5' });
    out.should.containEql({ insulin: 0.5, carbs: 10, protein: 10, glucose: 0.5 });
    serverProblems(out).should.eql([]);
  });

  it('writes very small or large numbers without an exponent', function () {
    var out = careportal({ eventType: 'Temp Basal Start', duration: 30, absoluteRaw: '0.0000001' });
    out.absolute.should.equal('0.0000001');
    careportal({ eventType: 'Meal Bolus', insulin: '1.5e-7' }).insulin.should.equal('0.00000015');
    careportal({ eventType: 'Meal Bolus', carbs: '1e21' }).carbs.should.equal('1000000000000000000000');
    serverProblems(out).should.eql([]);
  });

  describe('Temp Basal percent text', function () {
    it('accepts a trailing %, a leading + and surrounding spaces', function () {
      ['20%', '+20', ' 20 ', '20 %'].forEach(function (p) {
        var out = careportal({ eventType: 'Temp Basal Start', duration: 30, percent: p });
        out.percent.should.equal(20);
        serverProblems(out).should.eql([]);
      });
      careportal({ eventType: 'Temp Basal Start', duration: 30, percent: '-50' }).percent.should.equal(-50);
      careportal({ eventType: 'Temp Basal Start', duration: 30, percent: '0' }).percent.should.equal(0);
    });

    it('reads a decimal comma as a decimal point, as the form does for glucose', function () {
      var out = careportal({ eventType: 'Temp Basal Start', duration: 30, percent: '20,5' });
      out.percent.should.equal(20.5);
      serverProblems(out).should.eql([]);
    });

    it('leaves out text that is not a number', function () {
      ['abc', '0x10', 'Infinity', '1,2,3'].forEach(function (p) {
        var out = careportal({ eventType: 'Temp Basal Start', duration: 30, percent: p });
        out.should.not.have.property('percent');
        serverProblems(out).should.eql([]);
      });
    });
  });

  it('leaves out duration text that is not a number', function () {
    var out = careportal({ eventType: 'Exercise', duration: 'abc' });
    out.should.not.have.property('duration');
    serverProblems(out).should.eql([]);
  });

  it('rounds protein, fat and duration to whole numbers, which AndroidAPS 3.4 needs', function () {
    var out = careportal({ eventType: 'Meal Bolus', insulin: '7.5', carbs: '12.5', protein: '3.5', fat: '1.4' });
    out.should.containEql({ insulin: 7.5, carbs: 12.5, protein: 4, fat: 1 });
    serverProblems(out).should.eql([]);
    [['1.5', 2], ['90.33', 90], ['45', 45], ['0', 0]].forEach(function (pair) {
      careportal({ eventType: 'Exercise', duration: pair[0] }).duration.should.equal(pair[1]);
    });
  });

  it('does not round a short duration to 0, which cancels a temporary target or basal', function () {
    ['0.4', '0,01'].forEach(function (duration) {
      careportal({ eventType: 'Temporary Target', duration: duration }).duration.should.equal(1);
    });
  });

  it('works out the extended rate of a Combo Bolus from the rounded duration', function () {
    careportal({ eventType: 'Combo Bolus', insulin: '4', duration: '119.6', splitNowRaw: '50', splitExtRaw: '50' })
      .should.containEql({ duration: 120, relative: 1 });
  });

  it('applies the same rule to the Bolus Wizard fields', function () {
    var data = { eventType: 'Bolus Wizard', enteredBy: 'tester', glucose: '.5', carbs: '1e1', insulin: '1.20', preBolus: NaN,
      boluscalc: { carbs: 10, othercorrection: NaN } };
    var out = normalize.forPost(data);
    out.should.containEql({ glucose: 0.5, carbs: 10, insulin: 1.2 });
    out.should.not.have.property('preBolus');
    out.boluscalc.should.equal(data.boluscalc);
    serverProblems(out).should.eql([]);
  });

  it('does not change the data it is given', function () {
    var data = { eventType: 'Combo Bolus', insulin: '4', duration: 0, splitNow: 50, splitExt: 50 };
    normalize.forPost(data);
    data.should.eql({ eventType: 'Combo Bolus', insulin: '4', duration: 0, splitNow: 50, splitExt: 50 });
  });
});
