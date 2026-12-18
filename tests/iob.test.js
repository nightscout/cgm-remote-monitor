'use strict';

const deepMerge = require('../lib/utils/deepMerge');
const should = require('should');
const helper = require('./inithelper')();

describe('IOB', function() {

  let ctx = helper.ctx;

  var iob = require('../lib/plugins/iob')(ctx);

  it('only appends reported OpenAPS activity when opted in, including zero', function () {
    let value;
    const iobData = {display: 1, source: 'OpenAPS', activity: 0.0136};
    const sbx = {properties: {iob: iobData}, roundInsulinForDisplayFormat: n => n,
      pluginBase: {updatePillText (plugin, options) { value = options.value; }}};
    iob.updateVisualisation(sbx);
    value.should.equal('1U');
    sbx.extendedSettings = {showActivity: true};
    iob.updateVisualisation(sbx);
    value.should.equal('1U Activity 0.0136 U/min');
    iobData.activity = 0;
    iob.updateVisualisation(sbx);
    value.should.equal('1U Activity 0 U/min');
    delete iobData.source;
    iob.updateVisualisation(sbx);
    value.should.equal('1U');
  });

  it('should handle virtAsst requests', function (done) {

    var sbx = {
      properties: {
        iob: {
          iob: 1.5
        }
      }
    };

    iob.virtAsst.intentHandlers.length.should.equal(1);
    iob.virtAsst.rollupHandlers.length.should.equal(1);

    iob.virtAsst.intentHandlers[0].intentHandler(function next(title, response) {
      title.should.equal('Current IOB');
      response.should.equal('You have 1.50 units of insulin on board');

      iob.virtAsst.rollupHandlers[0].rollupHandler([], sbx, function callback (err, response) {
        should.not.exist(err);
        response.results.should.equal('and you have 1.50 units of insulin on board.');
        response.priority.should.equal(2);
        done();
      });

    }, [], sbx);

  });

  describe('missing insulin history', function () {
    const time = Date.parse('2026-01-01T12:00:00Z');
    const note = {mills: time, eventType: 'Note'};
    const status = (minutesAgo, value) => ({
      mills: time
      , openaps: {iob: {iob: value, time: new Date(time - minutesAgo * 60000).toISOString()}}
    });

    it('keeps a stale measurement unavailable when a note arrives', function staleMeasurement () {
      const stale = [status(31, 1.25)];
      iob.calcTotal([], stale, undefined, time).should.eql({});
      const result = iob.calcTotal([note], stale, undefined, time);
      result.should.eql({});
      let text;
      iob.updateVisualisation({properties: {iob: result}, pluginBase: {
        updatePillText (plugin, options) { text = options.value; }
      }});
      text.should.equal('---U');
    });

    it('requires insulin recorded by the selected time, including in retro mode', function selectedTime () {
      const records = [note, {mills: time, carbs: 10}, {mills: time, eventType: 'Temp Basal', absolute: 0},
        {mills: time + 1, insulin: '1.00'}];
      iob.calcTotal(records, [], undefined, new Date(time)).should.eql({});
      iob.calcTotal(records, [], undefined, time + 1).iob.should.equal(1);
      for (const insulin of [null, '', 0, '0', 'invalid', Infinity, true]) {
        iob.calcTotal([{mills: time, insulin}], [], undefined, time).should.eql({});
      }
    });

    it('keeps a measured zero and a calculated zero after a bolus wears off', function measuredAndCalculatedZero () {
      iob.calcTotal([note], [status(0, 0)], undefined, time)
        .should.containEql({source: 'OpenAPS', iob: 0, display: '0'});
      const bolus = {mills: time - 4 * 60 * 60000, insulin: 1};
      iob.calcTotal([bolus, note], [status(31, 1.25)], undefined, time)
        .should.containEql({source: 'Care Portal', iob: 0, display: '0'});
    });

    it('omits missing IOB from spoken glucose updates and retains a measured zero', function spokenGlucose () {
      const speech = require('../lib/plugins/speech')(ctx);
      const messages = [];
      speech.say = text => messages.push(text);
      const sbx = {data: {}, time, lastSGVEntry: () => ({mills: sbx.time, mgdl: 100})
        , scaleMgdl: n => n, roundBGToDisplayFormat: String, roundInsulinForDisplayFormat: String
        , properties: {iob: iob.calcTotal([note], [], undefined, time)}};
      speech.updateVisualisation(sbx);
      sbx.time += 60000;
      sbx.properties.iob = iob.calcTotal([note], [status(0, 0)], undefined, sbx.time);
      speech.updateVisualisation(sbx);
      messages[0].should.not.match(/IOB/);
      messages[1].should.match(/IOB 0/);
    });

    it('does not speak an unavailable value as zero', function unavailableSpeech () {
      const sbx = {properties: {iob: iob.calcTotal([note], [], undefined, time)}};
      iob.virtAsst.intentHandlers[0].intentHandler(function intentResponse (title, response) {
        response.should.equal(ctx.language.translate('virtAsstUnknown'));
      }, [], sbx);
      iob.virtAsst.rollupHandlers[0].rollupHandler([], sbx, function rollupResponse (err, response) {
        should.not.exist(err);
        response.results.should.equal('');
      });
    });
  });

  describe('from treatments', function ( ) {

    it('should calculate IOB', function() {

      var time = Date.now()
        , treatments = [ {
            mills: time - 1,
            insulin: '1.00'
          }
        ];
      
 
    var profileData = {
      dia: 3,
      sens: 0};

     var profile = require('../lib/profilefunctions')([profileData], ctx);

      var rightAfterBolus = iob.calcTotal(treatments, [], profile, time);

      rightAfterBolus.display.should.equal('1.00');

      var afterSomeTime = iob.calcTotal(treatments, [], profile, time + (60 * 60 * 1000));

      afterSomeTime.iob.should.be.lessThan(1);
      afterSomeTime.iob.should.be.greaterThan(0);

      var afterDIA = iob.calcTotal(treatments, [], profile, time + (3 * 60 * 60 * 1000));

      afterDIA.iob.should.equal(0);

    });

    it('should calculate IOB using defaults', function() {

      var treatments = [{
        mills: Date.now() - 1,
        insulin: '1.00'
      }];

      var rightAfterBolus = iob.calcTotal(treatments, []);

      rightAfterBolus.display.should.equal('1.00');

    });

    it('should not show a negative IOB when approaching 0', function() {

      var time = Date.now() - 1;

      var treatments = [{
        mills: time,
        insulin: '5.00'
      }];

      var whenApproaching0 = iob.calcTotal(treatments, [], undefined, time + (3 * 60 * 60 * 1000) - (90 * 1000));

      //before fix we got this: AssertionError: expected '-0.00' to be '0.00'
      whenApproaching0.display.should.equal('0.00');

    });

    it('should calculate IOB using a 4 hour duration', function() {

      var time = Date.now()
        , treatments = [ {
          mills: time - 1,
          insulin: '1.00'
        } ];
         
    var profileData = {
      dia: 4,
      sens: 0};

     var profile = require('../lib/profilefunctions')([profileData], ctx);

      var rightAfterBolus = iob.calcTotal(treatments, [], profile, time);

      rightAfterBolus.display.should.equal('1.00');

      var afterSomeTime = iob.calcTotal(treatments, [], profile, time + (60 * 60 * 1000));

      afterSomeTime.iob.should.be.lessThan(1);
      afterSomeTime.iob.should.be.greaterThan(0);

      var after3hDIA = iob.calcTotal(treatments, [], profile, time + (3 * 60 * 60 * 1000));

      after3hDIA.iob.should.greaterThan(0);

      var after4hDIA = iob.calcTotal(treatments, [], profile, time + (4 * 60 * 60 * 1000));

      after4hDIA.iob.should.equal(0);

    });


  });

  describe('from devicestatus', function () {
    var time = Date.now();
    var profile = require('../lib/profilefunctions')([{ dia: 3, sens: 0 }], ctx);
    var treatments = [{
      mills: time - 1,
      insulin: '3.00'
    }];
    var treatmentIOB = iob.fromTreatments(treatments, profile, time).iob;

    var OPENAPS_DEVICESTATUS = {
      device: 'openaps://pi1',
      openaps: {
        iob: {
           iob: 0.047,
           basaliob: -0.298,
           activity: 0.0147
         }
      }
    };

    it('should fall back to treatment data if no devicestatus data', function() {
      iob.calcTotal(treatments, [], profile, time).should.containEql({
        source: 'Care Portal',
        iob: treatmentIOB
      });
    });

    it('should fall back to treatments if openaps devicestatus is present but empty', function() {
      var devicestatus = [{
        device: 'openaps://pi1',
        mills: time - 1,
        openaps: {}
      }];
      iob.calcTotal(treatments, devicestatus, profile, time).iob.should.equal(treatmentIOB);
    });

    it('should fall back to treatments if openaps devicestatus is present but too stale', function() {
      var devicestatus = [deepMerge(OPENAPS_DEVICESTATUS, { mills: time - iob.RECENCY_THRESHOLD - 1, openaps: {iob: {timestamp: time - iob.RECENCY_THRESHOLD - 1} } })];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        source: 'Care Portal',
        iob: treatmentIOB
      });
    });

    it('should return IOB data from openaps', function () {
      var devicestatus = [deepMerge(OPENAPS_DEVICESTATUS, { mills: time - 1, openaps: {iob: {timestamp: time - 1} } })];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        iob: 0.047,
        basaliob: -0.298,
        activity: 0.0147,
        source: 'OpenAPS',
        device: 'openaps://pi1'
      });
    });

    it('should not blow up with null IOB data from openaps', function () {
      var devicestatus = [deepMerge(OPENAPS_DEVICESTATUS, { mills: time - 1, openaps: {iob: null } })];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        source: 'Care Portal',
        display: '3.00'
      });
    });

    it('should return IOB data from openaps post AMA (an array)', function () {
      var devicestatus = [deepMerge(OPENAPS_DEVICESTATUS, { mills: time - 1, openaps: {iob: [{
        iob: 0.047,
        basaliob: -0.298,
        activity: 0.0147,
        time: time - 1
      }]}})];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        iob: 0.047,
        basaliob: -0.298,
        activity: 0.0147,
        source: 'OpenAPS',
        device: 'openaps://pi1'
      });
    });

    it('should return IOB data from Loop', function () {

      var LOOP_DEVICESTATUS = {
        device: 'loop://iPhone',
        loop: {
          iob: {
            iob: 0.75
          }
        }
      };

      var devicestatus = [deepMerge(LOOP_DEVICESTATUS, { mills: time - 1, loop: {iob: {timestamp: time - 1} } })];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        iob: 0.75,
        source: 'Loop',
        device: 'loop://iPhone'
      });
    });

    it('should return IOB data from openaps from multiple devices', function () {
      var devicestatus = [
        deepMerge(OPENAPS_DEVICESTATUS, { mills: time - 1000, openaps: {iob: {timestamp: time - 1000} } })
        , deepMerge(OPENAPS_DEVICESTATUS, { mills: time - 1, openaps: {iob: {timestamp: time - 1} } })
        , deepMerge(OPENAPS_DEVICESTATUS, { mills: time - 20000, openaps: {iob: {timestamp: time - 20000} } })
      ];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        iob: 0.047,
        basaliob: -0.298,
        activity: 0.0147,
        source: 'OpenAPS',
        device: 'openaps://pi1'
      });
    });

    describe('an IOB without its own timestamp (BF-206)', function () {
      // Fresh documents per call: deepMerge writes into its target, so the
      // shared fixtures above carry timestamps from earlier tests.
      function openaps (fields, iobFields) {
        return Object.assign({ device: 'openaps://pi1'
          , openaps: { iob: Object.assign({ iob: 0.047, basaliob: -0.298, activity: 0.0147 }, iobFields) } }, fields);
      }
      function loop (fields, iobFields) {
        return Object.assign({ device: 'loop://iPhone', loop: { iob: Object.assign({ iob: 0.75 }, iobFields) } }, fields);
      }

      it('takes the device status time, not now', function () {
        iob.fromDeviceStatus(openaps({ mills: time - 600000 })).mills.should.equal(time - 600000);
        iob.fromDeviceStatus(loop({ created_at: new Date(time - 600000).toISOString() })).mills.should.equal(time - 600000);
        iob.fromDeviceStatus(loop({ mills: time - 600000 }, { timestamp: 'not a time' })).mills.should.equal(time - 600000);
      });

      it('does not win over a newer timestamped OpenAPS IOB', function () {
        var devicestatus = [
          openaps({ mills: time - 20 * 60000 }, { iob: 9 })
          , openaps({ mills: time - 60000 }, { timestamp: time - 60000 })
        ];
        iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
          iob: 0.047,
          source: 'OpenAPS'
        });
      });

      it('does not win over a newer timestamped Loop IOB', function () {
        var devicestatus = [
          loop({ mills: time - 20 * 60000 }, { iob: 9 })
          , loop({ mills: time - 60000 }, { timestamp: time - 60000 })
        ];
        iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
          iob: 0.75,
          source: 'Loop'
        });
      });
    });

    it('keeps a pump total of zero even when bolus IOB is present', function () {
      const status = { mills: time, pump: { iob: { iob: 0, bolusiob: 0.87 } } };
      iob.calcTotal([], [status], profile, time).should.containEql({ iob: 0, display: '0' });
      for (const missing of [null, undefined, '']) {
        status.pump.iob.iob = missing;
        iob.calcTotal([], [status], profile, time).iob.should.equal(0.87);
      }
    });

    it('does not display a missing Loop IOB as zero', function () {
      const status = { mills: time, loop: { iob: { iob: null } } };
      for (const missing of [null, undefined, '', '  ', false, 'unknown']) {
        status.loop.iob.iob = missing;
        iob.calcTotal([], [status], profile, time).should.eql({});
      }
      status.loop.iob.iob = '0';
      iob.calcTotal([], [status], profile, time).iob.should.equal(0);
    });

    it('checks the IOB timestamp inside a fresh status before preferring Loop', function () {
      const fresh = { mills: time, openaps: { iob: { iob: 0.8 } } };
      const loop = { mills: time, loop: { iob: { iob: 0, timestamp: time - iob.RECENCY_THRESHOLD } } };
      const statuses = [fresh, loop];
      const read = () => iob.calcTotal([], statuses, profile, time);
      read().should.containEql({ iob: 0, source: 'Loop' });
      loop.loop.iob.timestamp--;
      read().should.containEql({ iob: 0.8, source: 'OpenAPS' });
      loop.loop.iob.timestamp = time + 5 * 60000 + 1;
      read().source.should.equal('OpenAPS');
      loop.loop.iob.timestamp = time;
      read().source.should.equal('Loop');
    });

    it('should return IOB data from MiniMed Connect', function () {
      var devicestatus = [{
        device: 'connect://paradigm',
        mills: time - 1,
        pump: { iob: { bolusiob: 0.87 } },
        connect: { sensorState: 'copacetic' }
      }];
      iob.calcTotal(treatments, devicestatus, profile, time).should.containEql({
        iob: 0.87,
        source: 'MM Connect',
        device: 'connect://paradigm'
      });
    });

  });

});
