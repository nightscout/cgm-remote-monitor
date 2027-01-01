'use strict';

/*
 * tests/client-core/record-numbers.test.js
 *
 * The report editor (PUT /api/v1/treatments, JSON) and the chart's Move
 * insulin / Move carbs (socket dbAdd) send a stored record back. A number
 * field typed as '.5' or '1e1', or stored as text by an older version, is
 * refused by the server's clinical field rule (lib/server/clinical-fields.js).
 * recordNumbers (lib/client-core/careportal/normalize-treatment.js) turns such
 * text into numbers and names a field that holds no number.
 */

require('should');
var normalize = require('../../lib/client-core/careportal/normalize-treatment');
var clinicalFields = require('../../lib/server/clinical-fields');
var v1 = require('../../lib/server/swagger.json').components.schemas;
var v3 = require('../../lib/api3/swagger.json').components.schemas;

var recordNumbers = normalize.recordNumbers;

function serverProblems (doc, options) {
  return clinicalFields.normalize(JSON.parse(JSON.stringify(doc)), 'treatments', options)
    .map(function (p) { return p.message; });
}

describe('recordNumbers: a stored treatment sent back as JSON', function () {

  it('covers every treatment number field the server declares, other than the times', function () {
    var declared = {};
    [v3.DocumentBase, v1.Treatment, v3.Treatment].forEach(function (schema) {
      (schema.allOf || [schema]).forEach(function (part) {
        Object.entries((part && part.properties) || {}).forEach(function (entry) {
          if ((entry[1].type === 'number' || entry[1].type === 'integer') && !entry[1].readOnly) declared[entry[0]] = true;
        });
      });
    });
    ['date', 'srvCreated', 'srvModified'].forEach(function (time) { delete declared[time]; });
    Object.keys(declared).forEach(function (field) {
      normalize.RECORD_NUMBER_FIELDS.should.containEql(field);
    });
    // and each field on the list is one the server refuses as text
    normalize.RECORD_NUMBER_FIELDS.forEach(function (field) {
      var doc = { eventType: 'Note' };
      doc[field] = 'abc';
      serverProblems(doc).should.eql([field + ' must be a finite decimal number']);
    });
  });

  it('sends what a number input holds (.5, 1e1, -.5) as numbers the server stores', function () {
    var out = recordNumbers({ eventType: 'Meal Bolus', insulin: '.5', carbs: '1e1', absolute: '-.5', duration: '30' });
    out.dropped.should.eql([]);
    out.record.should.eql({ eventType: 'Meal Bolus', insulin: 0.5, carbs: 10, absolute: -0.5, duration: 30 });
    serverProblems(out.record, { api1: true }).should.eql([]);
  });

  it('sends legacy text (protein ".5", enteredinsulin "1e1") as numbers', function () {
    var legacy = { eventType: 'Meal Bolus', insulin: 2, protein: '.5', fat: '1,5', enteredinsulin: '1e1', notes: 'kept' };
    serverProblems(legacy, { api1: true }).should.not.eql([]);
    var out = recordNumbers(legacy);
    out.record.should.eql({ eventType: 'Meal Bolus', insulin: 2, protein: 0.5, fat: 1.5, enteredinsulin: 10, notes: 'kept' });
    serverProblems(out.record, { api1: true }).should.eql([]);
  });

  it('leaves out and names a field that holds no number; leaves the empty values the server reads as none', function () {
    var out = recordNumbers({ eventType: 'Note', protein: 'abc', rate: 'NaN', relative: true, fat: '', carbs: null, glucose: false });
    out.dropped.should.eql(['protein', 'relative', 'rate']);
    out.record.should.eql({ eventType: 'Note', fat: '', carbs: null, glucose: false });
    serverProblems(out.record, { api1: true }).should.eql([]);
  });

  it('does not change the record it is given', function () {
    var record = { insulin: '.5' };
    recordNumbers(record);
    record.should.eql({ insulin: '.5' });
  });
});
