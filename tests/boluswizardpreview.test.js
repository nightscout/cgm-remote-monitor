var should = require('should');
var Stream = require('stream');
const helper = require('./inithelper')();

describe('boluswizardpreview', function ( ) {
  var env = require('../lib/server/env')();
  env.testMode = true;

  var ctx = helper.getctx();

  ctx.ddata = require('../lib/data/ddata')();
  ctx.notifications = require('../lib/notifications')(env, ctx);

  var boluswizardpreview = require('../lib/plugins/boluswizardpreview')(ctx);
  var ar2 = require('../lib/plugins/ar2')(ctx);
  var iob = require('../lib/plugins/iob')(ctx);
  var bgnow = require('../lib/plugins/bgnow')(ctx);
  var simplealarms = require('../lib/plugins/simplealarms')(ctx);

  function prepareSandbox ( ) {
    var sbx = require('../lib/sandbox')().serverInit(env, ctx);
    // The data below is stamped with `now`, taken once when this file loads;
    // serverInit reads the clock again, so pin the sandbox to `now` too.
    sbx.time = now;
    bgnow.setProperties(sbx);
    ar2.setProperties(sbx);
    iob.setProperties(sbx);
    boluswizardpreview.setProperties(sbx);
    sbx.offerProperty('direction', function setFakeDirection() {
      return {value: 'FortyFiveUp', label: '↗', entity: '&#8599;'};
    });

    return sbx;
  }

  var now = Date.now();
  var before = now - (5 * 60 * 1000);

  var profile = {
    dia: 3
    , units: ctx.settings.units
    , sens: ctx.settings.units === 'mmol' ? 5 : 90
    , target_high: ctx.settings.units === 'mmol' ? 6.7 : 120
    , target_low: ctx.settings.units === 'mmol' ? 5.6 : 100
  };

  it('should calculate IOB results correctly with 0 IOB', function (done) {
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 100}, {mills: now, mgdl: 100}];
    ctx.ddata.treatments = [];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    var results = boluswizardpreview.calc(sbx);
    
    results.effect.should.equal(0);
    results.effectDisplay.should.equal(0);

    var expectedOutcome =
      ctx.settings.units === 'mmol' ? 5.6 : 100;
    results.outcome.should.equal(expectedOutcome);
    results.outcomeDisplay.should.equal(expectedOutcome);

    results.bolusEstimate.should.equal(0);
    results.displayLine.should.equal('BWP: 0U');
    
    done();
  });

  it('converts profile units to display units before estimating the bolus', function (done) {
    ctx.notifications.initRequests();

    var MMOL_TO_MGDL = 18.01559;
    var displayUnits = ctx.settings.units;

    // A profile stored in the opposite units to the site's display units. getSensitivity and the
    // BG targets return these raw stored values, so the plugin must convert them to display units
    // before mixing them with the (display-unit) scaled SGV.
    var profile = displayUnits === 'mmol'
      ? { dia: 3, units: 'mg/dl', sens: 54, target_high: 126, target_low: 90 }
      : { dia: 3, units: 'mmol', sens: 3, target_high: 7, target_low: 5 };

    function toDisplay (v) {
      return displayUnits === 'mmol' ? v / MMOL_TO_MGDL : v * MMOL_TO_MGDL;
    }
    var sens = toDisplay(profile.sens);
    var targetHigh = toDisplay(profile.target_high);

    var bgMgdl = 250;
    ctx.ddata.sgvs = [{mills: before, mgdl: bgMgdl}, {mills: now, mgdl: bgMgdl}];
    ctx.ddata.treatments = [{mills: now, insulin: '1.0'}];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    var results = boluswizardpreview.calc(sbx);

    // IOB is 1.0 U at `now`, so effect = sens and the estimate is (outcome - targetHigh) / sens,
    // all in display units. On the unconverted (buggy) code this comes out ~18x too large.
    var scaled = displayUnits === 'mmol' ? bgMgdl / MMOL_TO_MGDL : bgMgdl;
    var expectedEstimate = ((scaled - sens) - targetHigh) / sens;

    results.bolusEstimate.should.be.approximately(expectedEstimate, 0.01);
    done();
  });

  ['mg/dl', 'mmol'].forEach(function (historicalUnits) {
    ['mg/dl', 'mmol'].forEach(function (displayUnits) {
      [250, 72].forEach(function (bgMgdl) {
        it('uses historical ' + historicalUnits + ' profile units on a ' + displayUnits +
          ' display at ' + bgMgdl + ' mg/dl after a units change', function () {
          var eventTime = now - 2 * 60 * 60 * 1000;
          var currentUnits = historicalUnits === 'mg/dl' ? 'mmol' : 'mg/dl';
          var localCtx = {
            settings: Object.assign({}, ctx.settings, { units: displayUnits })
            , moment: ctx.moment
            , language: ctx.language
            , levels: ctx.levels
          };

          function datedProfile (units, startTime) {
            return {
              defaultProfile: 'Default'
              , startDate: new Date(startTime).toISOString()
              , store: {
                Default: {
                  dia: 3, units: units, timezone: 'UTC', basal: 1, carbratio: 10
                  , sens: units === 'mg/dl' ? 54 : 3
                  , target_low: units === 'mg/dl' ? 90 : 5
                  , target_high: units === 'mg/dl' ? 126 : 7
                }
              }
            };
          }

          var historicalProfile = require('../lib/profilefunctions')([
            datedProfile(currentUnits, eventTime + 60 * 60 * 1000)
            , datedProfile(historicalUnits, eventTime - 60 * 60 * 1000)
          ], localCtx);
          var data = {
            profile: historicalProfile
            , sgvs: [{ mills: eventTime, mgdl: bgMgdl }]
            , treatments: [{ mills: eventTime, insulin: '1.0' }]
            , devicestatus: []
          };
          var sbx = require('../lib/sandbox')().clientInit(localCtx, eventTime, data);
          sbx.properties.iob = iob.calcTotal(data.treatments, [], historicalProfile, eventTime);

          historicalProfile.getUnits().should.equal(currentUnits);
          historicalProfile.getUnits(undefined, eventTime).should.equal(historicalUnits);
          var result = boluswizardpreview.calc(sbx);
          should.not.exist(result.errors);
          result.iob.should.equal(1);
          result.effect.should.be.approximately(displayUnits === 'mg/dl' ? 54 : 3, 0.05);
          // Equivalent profiles give about +1.30 U above target and -1.33 U below it,
          // regardless of the current profile's units or the site's display units.
          result.bolusEstimate.should.be.approximately(bgMgdl === 250 ? 1.30 : -1.33, 0.01);
          result.belowLowTarget.should.equal(bgMgdl === 72);
        });
      });
    });
  });

  it('should calculate IOB results correctly with 1.0 U IOB', function (done) {
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 100}, {mills: now, mgdl: 100}];
    ctx.ddata.treatments = [{mills: now, insulin: '1.0'}];
    
    var profile = {
      dia: 3
      , units: ctx.settings.units
      , sens: ctx.settings.units === 'mmol' ? 2.8 : 50
      , target_high: ctx.settings.units === 'mmol' ? 5.6 : 100
      , target_low: ctx.settings.units === 'mmol' ? 2.8 : 50
    };

    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    var results = boluswizardpreview.calc(sbx);

    var expectedEffect =
      ctx.settings.units === 'mmol' ? 2.8 : 50;
    results.effect.should.equal(expectedEffect);
    results.effectDisplay.should.equal(expectedEffect);

    var expectedOutcome =
      ctx.settings.units === 'mmol' ? 2.8 : 50;
    results.outcome.should.equal(expectedOutcome);
    results.outcomeDisplay.should.equal(expectedOutcome);

    results.bolusEstimate.should.equal(0);
    results.displayLine.should.equal('BWP: 0U');
    
    done();
  });

  it('converts profile units to display units before estimating the bolus', function (done) {
    ctx.notifications.initRequests();

    var MMOL_TO_MGDL = 18.01559;
    var displayUnits = ctx.settings.units;

    // A profile stored in the opposite units to the site's display units. getSensitivity and the
    // BG targets return these raw stored values, so the plugin must convert them to display units
    // before mixing them with the (display-unit) scaled SGV.
    var profile = displayUnits === 'mmol'
      ? { dia: 3, units: 'mg/dl', sens: 54, target_high: 126, target_low: 90 }
      : { dia: 3, units: 'mmol', sens: 3, target_high: 7, target_low: 5 };

    function toDisplay (v) {
      return displayUnits === 'mmol' ? v / MMOL_TO_MGDL : v * MMOL_TO_MGDL;
    }
    var sens = toDisplay(profile.sens);
    var targetHigh = toDisplay(profile.target_high);

    var bgMgdl = 250;
    ctx.ddata.sgvs = [{mills: before, mgdl: bgMgdl}, {mills: now, mgdl: bgMgdl}];
    ctx.ddata.treatments = [{mills: now, insulin: '1.0'}];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    var results = boluswizardpreview.calc(sbx);

    // IOB is 1.0 U at `now`, so effect = sens and the estimate is (outcome - targetHigh) / sens,
    // all in display units. On the unconverted (buggy) code this comes out ~18x too large.
    var scaled = displayUnits === 'mmol' ? bgMgdl / MMOL_TO_MGDL : bgMgdl;
    var expectedEstimate = ((scaled - sens) - targetHigh) / sens;

    results.bolusEstimate.should.be.approximately(expectedEstimate, 0.01);
    done();
  });

  it('should calculate IOB results correctly with 1.0 U IOB resulting in going low', function (done) {
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 100}, {mills: now, mgdl: 100}];
    ctx.ddata.treatments = [{mills: now, insulin: '1.0'}];
    
    var profile = {
      dia: 3
      , units: ctx.settings.units
      , sens: ctx.settings.units === 'mmol' ? 2.8 : 50
      , target_high: ctx.settings.units === 'mmol' ? 11.1 : 200
      , target_low: ctx.settings.units === 'mmol' ? 5.6 : 100
      , basal: 1
    };

    
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    var results = boluswizardpreview.calc(sbx);
    
    var expectedResult =
      ctx.settings.units === 'mmol' ? 2.8 : 50;
    results.effect.should.equal(expectedResult);
    results.effectDisplay.should.equal(expectedResult);

    var expectedOutcome =
      ctx.settings.units === 'mmol' ? 2.8 : 50;
    results.outcome.should.equal(expectedOutcome);
    results.outcomeDisplay.should.equal(expectedOutcome);

    Math.round(results.bolusEstimate).should.equal(-1);
    results.displayLine.should.equal('BWP: -1.00U');
    results.tempBasalAdjustment.thirtymin.should.equal(-100);
    results.tempBasalAdjustment.onehour.should.equal(0);
    
    done();
  });

  it('should calculate IOB results correctly with 1.0 U IOB resulting in going low in MMOL', function (done) {

    // boilerplate for client sandbox running in mmol

    var profileData = {
      dia: 3
      , units: 'mmol'
      , sens: 10
      , target_high: 10
      , target_low: 5.6
      , basal: 1
    };

    var sandbox = require('../lib/sandbox')();
    var ctx = {
      settings: {
        units: 'mmol'
      }
      , pluginBase: {}
      , moment: helper.ctx.moment
    };
    
    ctx.language = require('../lib/language')();
    
    var data = {sgvs: [{mills: before, mgdl: 100}, {mills: now, mgdl: 100}]};
    data.treatments = [{mills: now, insulin: '1.0'}];
    data.devicestatus = [];
    data.profile = require('../lib/profilefunctions')([profileData], ctx);
    var sbx = sandbox.clientInit(ctx, now, data);
    sbx.properties.iob = iob.calcTotal(data.treatments, data.devicestatus, data.profile, now);

    var results = boluswizardpreview.calc(sbx);
    
    results.effect.should.equal(10);
    results.outcome.should.equal(-4.4);
    results.bolusEstimate.should.equal(-1);
    results.displayLine.should.equal('BWP: -1.00U');
    results.tempBasalAdjustment.thirtymin.should.equal(-100);
    results.tempBasalAdjustment.onehour.should.equal(0);
    
    done();
  });

  it('should calculate IOB results correctly with 0.45 U IOB resulting in going low in MMOL', function (done) {

    // boilerplate for client sandbox running in mmol

    var profileData = {
      dia: 3
      , units: 'mmol'
      , sens: 9
      , target_high: 6
      , target_low: 5
      , basal: 0.125
    };

    var sandbox = require('../lib/sandbox')();
    var ctx = {
      settings: {
        units: 'mmol'
      }
      , pluginBase: {}
      , moment: helper.ctx.moment
    };
    
    ctx.language = require('../lib/language')();

    var data = {sgvs: [{mills: before, mgdl: 175}, {mills: now, mgdl: 153}]};
    data.treatments = [{mills: now, insulin: '0.45'}];
    data.devicestatus = [];
    data.profile = require('../lib/profilefunctions')([profileData], ctx);
    var sbx = sandbox.clientInit(ctx, now, data);
    sbx.properties.iob = iob.calcTotal(data.treatments, data.devicestatus, data.profile, now);

    var results = boluswizardpreview.calc(sbx);
    
    results.effect.should.equal(4.05);
    results.outcome.should.equal(4.45);
    Math.round(results.bolusEstimate*100).should.equal(-6);
    results.displayLine.should.equal('BWP: -0.07U');
    results.tempBasalAdjustment.thirtymin.should.equal(2);
    results.tempBasalAdjustment.onehour.should.equal(51);
    
    done();
  });


  it('Not trigger an alarm when in range', function (done) {
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 95}, {mills: now, mgdl: 100}];
    ctx.ddata.treatments = [];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    boluswizardpreview.checkNotifications(sbx);

    should.not.exist(ctx.notifications.findHighestAlarm());

    done();
  });

  it('trigger a warning when going out of range', function (done) {
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 175}, {mills: now, mgdl: 180}];
    ctx.ddata.treatments = [];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    boluswizardpreview.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm();
    highest.level.should.equal(ctx.levels.WARN);
    highest.title.should.equal('Warning, Check BG, time to bolus?');

    var expectedMessage =
      ctx.settings.units === 'mmol' ?
        'BG Now: 10 +0.3 ↗ mmol/L\nBG 15m: 10.4 mmol/L\nBWP: 0.66U' :
        'BG Now: 180 +5 ↗ mg/dl\nBG 15m: 187 mg/dl\nBWP: 0.66U';
    highest.message.should.equal(expectedMessage);

    done();
  });

  it('trigger an urgent alarms when going too high', function (done) {
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 295}, {mills: now, mgdl: 300}];
    ctx.ddata.treatments = [];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    boluswizardpreview.checkNotifications(sbx);
    ctx.notifications.findHighestAlarm().level.should.equal(ctx.levels.URGENT);

    done();
  });

  it('request a snooze when there is enough IOB', function (done) {

    ctx.notifications.resetStateForTests();
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 295}, {mills: now, mgdl: 300}];
    ctx.ddata.treatments = [{mills: before, insulin: '5.0'}];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();

    //start fresh to we don't pick up other notifications
    ctx.bus = new Stream;
    //if notification doesn't get called test will time out
    ctx.bus.on('notification', function callback (notify) {
      notify.clear.should.equal(true);
      if (notify.clear) {
        done();
      }
    });

    ar2.checkNotifications(sbx);
    boluswizardpreview.checkNotifications(sbx);
    should(ctx.notifications.snoozedBy({ level: 2, group: 'default', eventName: 'low' })).not.be.ok();
    ctx.notifications.process();

  });

  it('does not snooze a high alarm with no IOB when the BG sits below the profile high target', function (done) {
    // Faithful to #6348: a complete profile whose target_high is above the
    // current high reading leaves bolusEstimate at 0 even though calc succeeds.
    // With no insulin on board that must not be read as "enough IOB".
    ctx.notifications.resetStateForTests();
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 270}, {mills: now, mgdl: 273}];
    ctx.ddata.treatments = []; // no insulin -> no IOB
    ctx.ddata.profiles = [{ dia: 3, units: ctx.settings.units, sens: 100, target_high: 280, target_low: 100 }];

    var sbx = prepareSandbox();

    simplealarms.checkNotifications(sbx);
    boluswizardpreview.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('default');
    should.exist(highest);
    should(ctx.notifications.snoozedBy(highest)).not.be.ok();

    done();
  });

  it('still snoozes a high alarm when real IOB covers it', function (done) {
    // Contract contrast for #6348: the guard discriminates on iob > 0, so a
    // genuine "enough IOB" high is still snoozed.
    ctx.notifications.resetStateForTests();
    ctx.notifications.initRequests();
    ctx.ddata.sgvs = [{mills: before, mgdl: 295}, {mills: now, mgdl: 300}];
    ctx.ddata.treatments = [{mills: before, insulin: '5.0'}];
    ctx.ddata.profiles = [profile];

    var sbx = prepareSandbox();
    var prop = sbx.properties.bwp;

    prop.iob.should.be.greaterThan(0);
    boluswizardpreview.highSnoozedByIOB(prop, {snoozeBWP: 0.10}, sbx).should.equal(true);

    done();
  });

  it('set a pill to the BWP with infos', function (done) {
    // BWP-TIME-001: Use fixed timestamp for deterministic IOB calculation
    // Using `now` instead of `Date.now()` prevents timing drift between
    // when data timestamps are set and when sandbox is initialized
    var ctx = {
      settings: {
        units: helper.ctx.settings.units
      }
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.label.should.equal('BWP');
          options.value.should.equal('0.50U');
          done();
        }
      }
      , moment: helper.ctx.moment
    };
    
    ctx.language = require('../lib/language')();
    var loadedProfile = require('../lib/profilefunctions')(null, ctx);
    loadedProfile.loadData([profile]);

    var data = {
      sgvs: [{mills: before, mgdl: 295}, {mills: now, mgdl: 300}]
      , treatments: [{mills: before, insulin: '1.5'}]
      , devicestatus: []
      , profile: loadedProfile
    };

    // Use `now` (same as data timestamps) instead of Date.now() for determinism
    var sbx = require('../lib/sandbox')().clientInit(ctx, now, data);

    iob.setProperties(sbx);
    boluswizardpreview.setProperties(sbx);
    boluswizardpreview.updateVisualisation(sbx);
  });

});
