'use strict';

require('should');

var treatmentTime = require('../lib/client/treatmenttime');
var clinicalFields = require('../lib/server/clinical-fields');

var OLD = Date.parse('2026-01-02T10:00:00.000Z');
var NEW = new Date('2026-01-02T11:30:00.000Z');

// What the page holds for a Care Portal Meal Bolus once it has been loaded and
// drawn: the stored fields plus the ones Nightscout derived at the old time.
function pageTreatment (extra) {
  return Object.assign({
    _id: '65a000000000000000000001'
    , eventType: 'Meal Bolus'
    , created_at: new Date(OLD).toISOString()
    , carbs: 25
    , insulin: 2.5
    , enteredBy: 'synthetic'
    , notes: 'lunch'
    , mills: OLD
    , date: new Date(OLD)
    , mgdl: 110
    , scaled: 110
  }, extra);
}

describe('treatmenttime: moving a treatment from the chart', function () {

  describe('splitRecord (Move carbs / Move insulin)', function () {

    it('writes the new time only, with nothing the page derived at the old time', function () {
      var copy = treatmentTime.splitRecord(pageTreatment(), 'insulin', NEW);
      copy.created_at.should.equal(NEW.toISOString());
      ['mills', 'date', 'mgdl', 'scaled', 'endmills', 'cuttedby', 'cutting'].forEach(function (f) {
        copy.should.not.have.property(f);
      });
    });

    it('drops the identity and the half that stays behind, keeps the stored fields', function () {
      var copy = treatmentTime.splitRecord(pageTreatment({ NSCLIENT_ID: 7 }), 'insulin', NEW);
      copy.should.not.have.property('_id');
      copy.should.not.have.property('NSCLIENT_ID');
      copy.should.not.have.property('insulin');
      copy.carbs.should.equal(25);
      copy.eventType.should.equal('Meal Bolus');
      copy.enteredBy.should.equal('synthetic');
      copy.notes.should.equal('lunch');
    });

    it('drops every client identity, so the new record does not share the original\'s', function () {
      var ids = { _id: '65a000000000000000000002', NSCLIENT_ID: 7, syncIdentifier: 'sync-1', id: 'trio-1',
        uuid: 'xdrip-1', identifier: 'v3-1' };
      var t = pageTreatment(ids);
      var copy = treatmentTime.splitRecord(t, 'insulin', NEW);
      Object.keys(ids).forEach(function (f) {
        copy.should.not.have.property(f);
        t[f].should.equal(ids[f]);
      });
    });

    it('drops the time-derived fields a duration record carries', function () {
      var copy = treatmentTime.splitRecord(pageTreatment({ duration: 30, endmills: OLD + 1800000,
        cuttedby: 'A', cutting: 'B' }), 'carbs', NEW);
      copy.duration.should.equal(30);
      copy.should.not.have.property('endmills');
      copy.should.not.have.property('cuttedby');
      copy.should.not.have.property('cutting');
    });

    it('moves a stored date (API v3 epoch ms) to the new time instead of dropping it', function () {
      var copy = treatmentTime.splitRecord(pageTreatment({ date: OLD }), 'insulin', NEW);
      copy.date.should.equal(NEW.getTime());
    });

    it('moves a stored ISO date left by an earlier split to the new time, as a number', function () {
      var copy = treatmentTime.splitRecord(pageTreatment({ date: new Date(OLD).toISOString() }), 'carbs', NEW);
      copy.date.should.equal(NEW.getTime());
    });

    it('does not modify the page object', function () {
      var t = pageTreatment();
      treatmentTime.splitRecord(t, 'insulin', NEW);
      t.mills.should.equal(OLD);
      t.insulin.should.equal(2.5);
      (t.date instanceof Date).should.equal(true);
    });
  });

  describe('splitRecord on a record an older version stored with number fields as text', function () {

    // What the server's socket dbAdd checks first (lib/server/socket-write-handlers.js).
    function socketProblems (doc) {
      return clinicalFields.normalize(JSON.parse(JSON.stringify(doc)), 'treatments');
    }

    it('writes the new record with numbers the server stores (protein ".5", enteredinsulin "1e1")', function () {
      var t = pageTreatment({ protein: '.5', fat: '7', enteredinsulin: '1e1', notes: 'lunch' });
      socketProblems(Object.assign({}, t, { mills: undefined, date: undefined })).should.not.eql([]);
      var copy = treatmentTime.splitRecord(t, 'carbs', NEW);
      copy.insulin.should.equal(2.5);
      copy.protein.should.equal(0.5);
      copy.fat.should.equal(7);
      copy.enteredinsulin.should.equal(10);
      copy.notes.should.equal('lunch');
      socketProblems(copy).should.eql([]);
    });

    it('leaves a field that holds no number on the original only', function () {
      var t = pageTreatment({ protein: 'abc' });
      var copy = treatmentTime.splitRecord(t, 'insulin', NEW);
      copy.should.not.have.property('protein');
      copy.carbs.should.equal(25);
      socketProblems(copy).should.eql([]);
      t.protein.should.equal('abc');
    });

    it('gives no new record when the amount being moved holds no number, so nothing is taken off the original', function () {
      (treatmentTime.splitRecord(pageTreatment({ insulin: 'abc' }), 'carbs', NEW) === null).should.equal(true);
      (treatmentTime.splitRecord(pageTreatment({ carbs: '2 0' }), 'insulin', NEW) === null).should.equal(true);
      // The half that stays behind does not matter.
      treatmentTime.splitRecord(pageTreatment({ carbs: 'abc' }), 'carbs', NEW).insulin.should.equal(2.5);
    });
  });

  describe('retryWrite (taking the amount off the original, or removing the new record again)', function () {
    // Replies in turn; the last one repeats. `wait` runs the retry at once.
    function run (replies) {
      var sent = 0;
      var outcome;
      function send (name, data, done) { done(replies[Math.min(sent++, replies.length - 1)]); }
      treatmentTime.retryWrite(send, 'dbUpdateUnset', {}, function () { outcome = Array.from(arguments); }, function (next) { next(); });
      return { sent: sent, outcome: outcome };
    }

    it('stops at the first success', function () {
      run([{ result: 'success' }]).should.eql({ sent: 1, outcome: [null] });
      run([{ result: 'no reply' }, { result: 'success' }]).should.eql({ sent: 2, outcome: [null] });
    });

    it('gives up after three attempts, saying whether any of them may have been written', function () {
      run([{ result: 'Not permitted' }]).should.eql({ sent: 3, outcome: ['Not permitted', false] });
      run([[{ refused: { message: 'record is read-only' } }]]).should.eql({ sent: 3, outcome: ['record is read-only', false] });
      run([{ result: 'Unable to process update' }, { result: 'Not permitted' }]).should.eql({ sent: 3, outcome: ['Not permitted', true] });
      run([{ result: 'no reply' }]).should.eql({ sent: 3, outcome: ['no reply', true] });
    });
  });

  describe('unwritten (a failure the server made before writing)', function () {
    it('refusals before the write, nothing stored and a match to the original wrote nothing', function () {
      [{ result: 'Not permitted' }, { result: 'Not authorized' }, { result: 'Invalid data' }, { result: 'Missing or invalid _id' },
        { result: 'Wrong collection' }, [{ refused: { message: 'x' } }], { result: 'Refused', refused: { message: 'x' } }, [], [{ _id: '65a000000000000000000001' }]]
        .forEach(function (reply) { treatmentTime.unwritten(reply).should.equal(true, JSON.stringify(reply)); });
    });

    it('an unconfirmed write, an unknown answer and no reply may have been written', function () {
      [{ result: 'Unable to process update' }, { result: 'Unable to process removal' }, [{ failed: { message: 'x' } }],
        { result: 'no reply' }, undefined, 'ok']
        .forEach(function (reply) { treatmentTime.unwritten(reply).should.equal(false, JSON.stringify(reply)); });
    });
  });

  describe('writeFailure (the socket replies a split waits for)', function () {
    var original = pageTreatment();

    it('a stored new record and a successful update are not failures', function () {
      (treatmentTime.writeFailure([{ _id: '65a000000000000000000002', insulin: 2.5 }], original) === null).should.equal(true);
      (treatmentTime.writeFailure({ result: 'success' }) === null).should.equal(true);
    });

    it('a refused, unconfirmed, unauthorized or empty reply is a failure, with the server\'s reason', function () {
      treatmentTime.writeFailure([{ insulin: '.5', refused: { status: 400, message: 'record: insulin must be a finite decimal number' } }], original)
        .should.equal('record: insulin must be a finite decimal number');
      treatmentTime.writeFailure([{ failed: { status: 500, message: 'Treatment write could not be confirmed' } }], original)
        .should.equal('Treatment write could not be confirmed');
      treatmentTime.writeFailure({ result: 'Refused', refused: { status: 410, message: 'record is deleted' } }, original).should.equal('record is deleted');
      treatmentTime.writeFailure({ result: 'Not permitted' }, original).should.equal('Not permitted');
      treatmentTime.writeFailure([], original).should.equal('no record stored');
      treatmentTime.writeFailure(undefined, original).should.equal('no record stored');
      treatmentTime.writeFailure('ok', original).should.equal('no record stored');
    });

    it('a dbAdd answered with the original record (matched to it) stored no new record', function () {
      treatmentTime.writeFailure([Object.assign({}, original)], original).should.equal('matched the original record');
    });
  });

  describe('timeFields (plain Move, and the half a split leaves behind)', function () {

    it('a plain Move sets created_at and clears a stored mills, endmills, mgdl and scaled', function () {
      var f = treatmentTime.timeFields(pageTreatment(), NEW);
      f.set.should.eql({ created_at: NEW.toISOString() });
      f.unset.should.eql({ mills: 1, endmills: 1, mgdl: 1, scaled: 1 });
    });

    it('a plain Move does not add a date to a record that had none', function () {
      treatmentTime.timeFields(pageTreatment(), NEW).set.should.not.have.property('date');
    });

    it('a plain Move carries a stored date (number or ISO string) to the new time', function () {
      treatmentTime.timeFields(pageTreatment({ date: OLD }), NEW).set.date.should.equal(NEW.getTime());
      treatmentTime.timeFields(pageTreatment({ date: new Date(OLD).toISOString() }), NEW)
        .set.date.should.equal(NEW.getTime());
    });

    it('the record a split leaves behind keeps its time, and a stored date that disagrees is corrected', function () {
      var t = pageTreatment({ created_at: NEW.toISOString(), date: new Date(OLD).toISOString() });
      var f = treatmentTime.timeFields(t);
      f.set.should.eql({ date: NEW.getTime() });
      f.unset.should.eql({ mills: 1, endmills: 1, mgdl: 1, scaled: 1 });
    });

    it('the record a split leaves behind is not rewritten when its stored date agrees', function () {
      var t = pageTreatment({ date: OLD });
      treatmentTime.timeFields(t).set.should.eql({});
    });
  });

  describe('alignEditedRecord (report editor PUT)', function () {

    it('drops mills, endmills, mgdl and scaled, and moves a stored date to the edited time', function () {
      var r = { _id: 'x', created_at: new Date(OLD).toISOString(), mills: OLD, endmills: OLD + 1,
        date: new Date(OLD).toISOString(), mgdl: 110, scaled: 110, carbs: 25 };
      treatmentTime.alignEditedRecord(r, NEW.toISOString());
      ['mills', 'endmills', 'mgdl', 'scaled'].forEach(function (f) { r.should.not.have.property(f); });
      r.date.should.equal(NEW.getTime());
      r.carbs.should.equal(25);
    });

    it('does not add a date to a record that had none', function () {
      var r = { mills: OLD, carbs: 25 };
      treatmentTime.alignEditedRecord(r, NEW.toISOString());
      r.should.not.have.property('date');
    });
  });
});
