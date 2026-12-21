'use strict';

var should = require('should');
var levels = require('../lib/levels');

describe('settings', function ( ) {
  var settings = require('../lib/settings')();

  it('have defaults ready', function () {
    settings.timeFormat.should.equal(12);
    settings.nightMode.should.equal(false);
    settings.showSeconds.should.equal(false);
    settings.showRawbg.should.equal('never');
    settings.customTitle.should.equal('Nightscout');
    settings.theme.should.equal('immersive');
    settings.alarmUrgentHigh.should.equal(true);
    settings.alarmUrgentHighMins.should.eql([30, 60, 90, 120]);
    settings.alarmHigh.should.equal(true);
    settings.alarmHighMins.should.eql([30, 60, 90, 120]);
    settings.alarmLow.should.equal(true);
    settings.alarmLowMins.should.eql([15, 30, 45, 60]);
    settings.alarmUrgentLow.should.equal(true);
    settings.alarmUrgentLowMins.should.eql([15, 30, 45]);
    settings.alarmUrgentMins.should.eql([30, 60, 90, 120]);
    settings.alarmWarnMins.should.eql([30, 60, 90, 120]);
    settings.alarmTimeagoWarn.should.equal(true);
    settings.alarmTimeagoWarnMins.should.equal(15);
    settings.alarmTimeagoUrgent.should.equal(true);
    settings.alarmTimeagoUrgentMins.should.equal(30);
    settings.language.should.equal('en');
    settings.showPlugins.should.equal('dbsize');
    settings.insecureUseHttp.should.equal(false);
    settings.secureHstsHeader.should.equal(true);
    settings.secureCsp.should.equal(false);
  });
  it('support setting from env vars', function () {
    var expected = [
      'ENABLE'
      , 'DISABLE'
      , 'UNITS'
      , 'TIME_FORMAT'
      , 'NIGHT_MODE'
      , 'SHOW_SECONDS'
      , 'SHOW_RAWBG'
      , 'CUSTOM_TITLE'
      , 'THEME'
      , 'ALARM_TYPES'
      , 'ALARM_URGENT_HIGH'
      , 'ALARM_HIGH'
      , 'ALARM_LOW'
      , 'ALARM_URGENT_LOW'
      , 'ALARM_TIMEAGO_WARN'
      , 'ALARM_TIMEAGO_WARN_MINS'
      , 'ALARM_TIMEAGO_URGENT'
      , 'ALARM_TIMEAGO_URGENT_MINS'
      , 'LANGUAGE'
      , 'SHOW_PLUGINS'
      , 'BG_HIGH'
      , 'BG_TARGET_TOP'
      , 'BG_TARGET_BOTTOM'
      , 'BG_LOW'
      , 'SCALE_Y'
      , 'FOCUS_RANGE_LOW'
      , 'FOCUS_RANGE_HIGH'
    ];

    expected.length.should.equal(27);

    var seen = { };
    settings.eachSettingAsEnv(function markSeenNames(name) {
      seen[name] = true;
    });


    var expectedAndSeen = expected.filter(function (name) {
      return seen[name];
    });

    expectedAndSeen.length.should.equal(expected.length);
  });

  it('maps the SHOW_SECONDS server default without overriding an explicit off value', function () {
    [ [undefined, false], ['on', true], ['off', false], ['true', true], ['false', false] ].forEach(function (example) {
      var fresh = require('../lib/settings')();
      fresh.eachSettingAsEnv(function (name) { return name === 'SHOW_SECONDS' ? example[0] : undefined; });
      fresh.showSeconds.should.equal(example[1]);
    });
  });
  it('support setting each', function () {
    var expected = [
      'enable'
      , 'disable'
      , 'units'
      , 'timeFormat'
      , 'nightMode'
      , 'showRawbg'
      , 'customTitle'
      , 'theme'
      , 'alarmTypes'
      , 'alarmUrgentHigh'
      , 'alarmHigh'
      , 'alarmLow'
      , 'alarmUrgentLow'
      , 'alarmTimeagoWarn'
      , 'alarmTimeagoWarnMins'
      , 'alarmTimeagoUrgent'
      , 'alarmTimeagoUrgentMins'
      , 'language'
      , 'showPlugins'
    ];

    expected.length.should.equal(19);

    var seen = { };
    settings.eachSetting(function markSeenNames(name) {
      seen[name] = true;
    });


    var expectedAndSeen = expected.filter(function (name) {
      return seen[name];
    });

    expectedAndSeen.length.should.equal(expected.length);

  });

  it('support setting numbered camel-case env vars', function () {
    var userSetting = {
      SHOW_RAWBG: 'always'
      , SECURE_CSP: 'true'
    };

    for (var i = 1; i <= 8; i++) {
      userSetting['FRAME_URL_' + i] = 'https://example' + i + '.com';
      userSetting['FRAME_NAME_' + i] = 'Site ' + i;
    }

    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return userSetting[name];
    });

    for (var frameIndex = 1; frameIndex <= 8; frameIndex++) {
      fresh['frameUrl' + frameIndex].should.equal('https://example' + frameIndex + '.com');
      fresh['frameName' + frameIndex].should.equal('Site ' + frameIndex);
    }
    fresh.showRawbg.should.equal('always');
    fresh.secureCsp.should.equal(true);
  });

  it('have default features', function () {
    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function () {
      return undefined;
    });

    fresh.DEFAULT_FEATURES?.forEach(function eachDefault (feature) {
      fresh.enable.should.containEql(feature);
    });

  });

  it('support disabling default features', function () {
    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return name === 'DISABLE' ?
        fresh.DEFAULT_FEATURES.join(' ') + ' ar2' //need to add ar2 here since it will be auto enabled
        : undefined;
    });

    fresh.enable.length.should.equal(0);
  });

  it('parse custom snooze mins', function () {
    var userSetting = {
      ALARM_URGENT_LOW_MINS: '5 10 15'
    };

    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return userSetting[name];
    });

    fresh.alarmUrgentLowMins.should.eql([5, 10, 15]);

    fresh.snoozeMinsForAlarmEvent({eventName: 'low', level: levels.URGENT}).should.eql([5, 10, 15]);
    fresh.snoozeFirstMinsForAlarmEvent({eventName: 'low', level: levels.URGENT}).should.equal(5);
  });

  it('selects dashboard and Pushover durations by emitted type, independently of enable flags', function snoozeOptions () {
    const fresh = require('../lib/settings')();
    for (const direction of ['Low', 'High']) {
      fresh['alarm' + direction] = false;
      fresh['alarmUrgent' + direction] = false;
      fresh['alarm' + direction + 'Mins'] = [3, 9];
      fresh['alarmUrgent' + direction + 'Mins'] = [2, 7];
      const eventName = direction.toLowerCase();
      for (const [level, expected] of [[levels.WARN, [3, 9]], [levels.URGENT, [2, 7]]]) {
        const event = { level, eventName };
        fresh.isAlarmEventEnabled(event).should.equal(false);
        fresh.snoozeMinsForAlarmEvent(event).should.eql(expected);
        fresh.snoozeFirstMinsForAlarmEvent(event).should.equal(expected[0]);
      }
    }
  });

  it('set thresholds', function () {
    var userThresholds = {
      BG_HIGH: '200'
      , BG_TARGET_TOP: '170'
      , BG_TARGET_BOTTOM: '70'
      , BG_LOW: '60'
    };

    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return userThresholds[name];
    });

    fresh.thresholds.bgHigh.should.equal(200);
    fresh.thresholds.bgTargetTop.should.equal(170);
    fresh.thresholds.bgTargetBottom.should.equal(70);
    fresh.thresholds.bgLow.should.equal(60);

    should.deepEqual(fresh.alarmTypes, ['simple']);
  });

  describe('thresholds on an mmol site', function () {
    function thresholdsFor (vars) {
      var fresh = require('../lib/settings')();
      var realInfo = console.info;
      console.info = function () {};
      try {
        fresh.eachSettingAsEnv(function (name) {
          return Object.assign({ UNITS: 'mmol' }, vars)[name];
        });
      } finally {
        console.info = realInfo;
      }
      return fresh.thresholds;
    }

    it('convert all four when all four are set in mmol/L', function () {
      thresholdsFor({ BG_HIGH: '14', BG_TARGET_TOP: '10', BG_TARGET_BOTTOM: '4', BG_LOW: '3.0' })
        .should.eql({ bgHigh: 252, bgTargetTop: 180, bgTargetBottom: 72, bgLow: 54 });
    });

    it('keep all four when all four are set in mg/dl', function () {
      thresholdsFor({ BG_HIGH: '260', BG_TARGET_TOP: '180', BG_TARGET_BOTTOM: '80', BG_LOW: '55' })
        .should.eql({ bgHigh: 260, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 });
    });

    it('convert the targets set in mmol/L and keep the mg/dl defaults of the rest', function () {
      thresholdsFor({ BG_TARGET_TOP: '8.5', BG_TARGET_BOTTOM: '3.9' })
        .should.eql({ bgHigh: 260, bgTargetTop: 153, bgTargetBottom: 70, bgLow: 55 });
    });

    it('convert the targets and BG_LOW set in mmol/L and keep the mg/dl default of BG_HIGH', function () {
      thresholdsFor({ BG_TARGET_TOP: '8.5', BG_TARGET_BOTTOM: '3.9', BG_LOW: '3.5' })
        .should.eql({ bgHigh: 260, bgTargetTop: 153, bgTargetBottom: 70, bgLow: 63 });
    });

    it('keep a target set in mg/dl when BG_HIGH is set in mmol/L', function () {
      thresholdsFor({ BG_HIGH: '14', BG_TARGET_TOP: '180' })
        .should.eql({ bgHigh: 252, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 });
    });

    it('log each threshold it converts', function () {
      var fresh = require('../lib/settings')();
      var lines = [];
      var realInfo = console.info;
      console.info = function () { lines.push(Array.prototype.join.call(arguments, ' ')); };
      try {
        fresh.eachSettingAsEnv(function (name) {
          return { UNITS: 'mmol', BG_TARGET_TOP: '8.5', BG_TARGET_BOTTOM: '3.9' }[name];
        });
      } finally {
        console.info = realInfo;
      }
      var converted = lines.filter(function (line) { return line.indexOf('converted to') > -1; });
      converted.should.eql([
        'Threshold bgTargetTop 8.5 taken as mmol/L, converted to 153 mg/dl'
        , 'Threshold bgTargetBottom 3.9 taken as mmol/L, converted to 70 mg/dl'
      ]);
    });
  });

  it('default to predict if no thresholds are set', function () {
    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function ( ) {
      return undefined;
    });

    should.deepEqual(fresh.alarmTypes, ['predict']);
  });

  it('ignore junk alarm types', function () {
    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return name === 'ALARM_TYPES' ? 'beep bop' : undefined;
    });

    should.deepEqual(fresh.alarmTypes, ['predict']);
  });

  it('allow multiple alarm types to be set', function () {
    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return name === 'ALARM_TYPES' ? 'predict simple' : undefined;
    });

    should.deepEqual(fresh.alarmTypes, ['predict', 'simple']);
  });

  it('handle screwed up thresholds in a way that will display something that looks wrong', function () {
    var screwedUp = {
      BG_HIGH: '89'
      , BG_TARGET_TOP: '90'
      , BG_TARGET_BOTTOM: '95'
      , BG_LOW: '96'
    };

    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return screwedUp[name];
    });

    fresh.thresholds.bgHigh.should.equal(91);
    fresh.thresholds.bgTargetTop.should.equal(90);
    fresh.thresholds.bgTargetBottom.should.equal(89);
    fresh.thresholds.bgLow.should.equal(88);

    should.deepEqual(fresh.alarmTypes, ['simple']);
  });

  it('check if a feature isEnabled', function () {
    var fresh = require('../lib/settings')();
    fresh.enable = ['feature1'];
    fresh.isEnabled('feature1').should.equal(true);
    fresh.isEnabled('feature2').should.equal(false);
  });

  it('check if any listed feature isEnabled', function () {
    var fresh = require('../lib/settings')();
    fresh.enable = ['feature1'];
    fresh.isEnabled(['unknown', 'feature1']).should.equal(true);
    fresh.isEnabled(['unknown', 'feature2']).should.equal(false);
  });

  it('set focus range', function () {
    var userRange = {
      FOCUS_RANGE_LOW: '80'
      , FOCUS_RANGE_HIGH: '180'
    };

    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return userRange[name];
    });

    fresh.focusRangeLow.should.equal(80);
    fresh.focusRangeHigh.should.equal(180);
  });

  it('disable focus range when low is not below high', function () {
    var userRange = {
      FOCUS_RANGE_LOW: '180'
      , FOCUS_RANGE_HIGH: '80'
    };

    var fresh = require('../lib/settings')();
    fresh.eachSettingAsEnv(function (name) {
      return userRange[name];
    });

    fresh.focusRangeLow.should.equal(0);
    fresh.focusRangeHigh.should.equal(0);
  });

});
