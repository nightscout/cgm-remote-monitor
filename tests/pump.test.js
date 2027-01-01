'use strict';

var should = require('should');
const cloneDeep = require('../lib/utils/clone');
const helper = require('./inithelper')();
const moment = helper.ctx.moment;

var top_ctx = helper.getctx();
top_ctx.language.set('en');

var env = require('../lib/server/env')();
const levels = top_ctx.levels;
const language = top_ctx.language;

var profile = require('../lib/profilefunctions')(null, top_ctx);
var pump = require('../lib/plugins/pump')(top_ctx);
var sandbox = require('../lib/sandbox')(top_ctx);

var statuses = [{
  created_at: '2015-12-05T17:35:00.000Z'
  , device: 'openaps://farawaypi'
  , pump: {
    battery: {
      status: 'normal',
      voltage: 1.52
    },
    status: {
      status: 'normal',
      bolusing: false,
      suspended: false
    },
    reservoir: 86.4,
    clock: '2015-12-05T17:32:00.000Z'
  }
}, {
  created_at: '2015-12-05T19:05:00.000Z'
  , device: 'openaps://abusypi'
  , pump: {
    battery: {
      status: 'normal',
      voltage: 1.52
    },
    status: {
      status: 'normal',
      bolusing: false,
      suspended: false
    },
    reservoir: 86.4,
    clock: '2015-12-05T19:02:00.000Z'
  }
}];

var profileData =
{
  'timezone': moment.tz.guess()
};

var statuses2 = [{
  created_at: '2015-12-05T17:35:00.000Z'
  , device: 'openaps://farawaypi'
  , pump: {
    battery: {
      status: 'normal',
      voltage: 1.52
    },
    status: {
      status: 'normal',
      bolusing: false,
      suspended: false
    },
    reservoir: 86.4,
    reservoir_display_override: '50+U',
    clock: '2015-12-05T17:32:00.000Z'
  }
}, {
  created_at: '2015-12-05T19:05:00.000Z'
  , device: 'openaps://abusypi'
  , pump: {
    battery: {
      status: 'normal',
      voltage: 1.52
    },
    status: {
      status: 'normal',
      bolusing: false,
      suspended: false
    },
    reservoir: 86.4,
    reservoir_display_override: '50+U',
    clock: '2015-12-05T19:02:00.000Z'
  }
}];

var now = moment(statuses[1].created_at);

statuses.forEach(function updateMills (status) {
  status.mills = moment(status.created_at).valueOf();
});

statuses2.forEach(function updateMills (status) {
  status.mills = moment(status.created_at).valueOf();
});

describe('pump', function ( ) {

  it('does not infer a high Insulet reservoir from a missing value between low readings', function () {
    for (const model of ['Dash', 'Eros']) {
      for (const [fields, display, level] of [
        [{reservoir: 2.1}, '2.10U', levels.URGENT],
        [{}, 'Unknown', levels.NONE],
        [{reservoir: null}, 'Unknown', levels.NONE],
        [{reservoir: 0}, '0.00U', levels.URGENT],
        [{reservoir_display_override: '50+ U'}, '50+ U', levels.NONE],
        [{reservoir: 48}, '48.0U', levels.NONE]
      ]) {
        const status = {device: 'loop://test', mills: +now, created_at: now.toISOString(),
          pump: Object.assign({manufacturer: 'Insulet', model, clock: now.toISOString()}, fields)};
        const ctx = {settings: {units: 'mg/dl'}, levels, language, pluginBase: {
          updatePillText (plugin, options) { options.value.should.equal(display); }
        }};
        const sbx = sandbox.clientInit(ctx, +now, {devicestatus: [status]});
        pump.setProperties(sbx);
        sbx.properties.pump.data.level.should.equal(level);
        pump.updateVisualisation(sbx);
      }
    }
  });

  it('set the property and update the pill', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.label.should.equal('Pump');
          options.value.should.equal('86.4U');
          done();
        }
      }
      , language: language
      , levels: levels
    };

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {devicestatus: statuses});

    var unmockedOfferProperty = sbx.offerProperty;
    sbx.offerProperty = function mockedOfferProperty (name, setter) {
      name.should.equal('pump');
      var result = setter();
      should.exist(result);
      result.data.level.should.equal(levels.NONE);
      result.data.battery.value.should.equal(1.52);
      result.data.reservoir.value.should.equal(86.4);

      sbx.offerProperty = unmockedOfferProperty;
      unmockedOfferProperty(name, setter);

    };

    pump.setProperties(sbx);
    pump.updateVisualisation(sbx);

  });

  it('use reservoir_display_override when available', function (done) {
    var ctx = {
      settings: {
        units: 'mmol'
      }
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.label.should.equal('Pump');
          options.value.should.equal('50+U');
          done();
        }
      }
      , language: language
      , levels: levels
    };

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {devicestatus: statuses2});

    var unmockedOfferProperty = sbx.offerProperty;
    sbx.offerProperty = function mockedOfferProperty (name, setter) {
      name.should.equal('pump');
      sbx.offerProperty = unmockedOfferProperty;
      unmockedOfferProperty(name, setter);
    };

    pump.setProperties(sbx);
    pump.updateVisualisation(sbx);

  });

  it('not generate an alert when pump is ok', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };

    ctx.notifications.initRequests();

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: statuses
    });
    sbx.extendedSettings = { 'enableAlerts': true };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    should.not.exist(highest);

    done();
  });

  it('generate an alert when reservoir is low', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };
    ctx.notifications.initRequests();

    // Deep clone statuses array for test isolation
    var lowResStatuses = cloneDeep(statuses);
    lowResStatuses[1].pump.reservoir = 0.5;

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: lowResStatuses
    });
    sbx.extendedSettings = { 'enableAlerts': true };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    highest.level.should.equal(levels.URGENT);
    highest.title.should.equal('URGENT: Pump Reservoir Low');

    done();
  });

  it('generate an alert when reservoir is 0', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };

    ctx.notifications.initRequests();
    var lowResStatuses = JSON.parse(JSON.stringify(statuses));
    lowResStatuses[1].pump.reservoir = 0;

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: lowResStatuses
    });
    sbx.extendedSettings = { 'enableAlerts': true };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    highest.level.should.equal(levels.URGENT);
    highest.title.should.equal('URGENT: Pump Reservoir Low');

    done();
  });


  function suspendedCheck (extendedSettings, pumpFields) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };
    ctx.notifications.initRequests();

    var suspendedStatuses = cloneDeep(statuses);
    suspendedStatuses[1].pump.status.suspended = true;
    Object.assign(suspendedStatuses[1].pump, pumpFields);

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: suspendedStatuses
    });
    sbx.extendedSettings = extendedSettings;
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    return ctx.notifications.findHighestAlarm('Pump');
  }

  it('generate a warning when the pump is suspended and PUMP_WARN_ON_SUSPEND is true', function (done) {
    var highest = suspendedCheck({ 'enableAlerts': true, 'warnOnSuspend': true });
    should.exist(highest);
    highest.level.should.equal(levels.WARN);
    highest.title.should.equal('Pump Suspended');
    highest.message.should.equal('Pump Battery: 1.52v\nPump Reservoir: 86.4U');

    done();
  });

  it('queues a suspension warning without battery or reservoir data', function () {
    var highest = suspendedCheck({ enableAlerts: true, warnOnSuspend: true }, {
      battery: undefined, reservoir: undefined
    });
    should.exist(highest);
    highest.level.should.equal(levels.WARN);
    highest.title.should.equal('Pump Suspended');
    highest.message.should.equal('Pump Suspended');
  });

  it('keeps the available reading when only one pump detail is present', function () {
    var prefs = { enableAlerts: true, warnOnSuspend: true };
    suspendedCheck(prefs, { battery: undefined }).message.should.equal('Pump Reservoir: 86.4U');
    suspendedCheck(prefs, { reservoir: undefined }).message.should.equal('Pump Battery: 1.52v');
  });

  it('still requires both alert settings for a suspension without readings', function () {
    var missing = { battery: undefined, reservoir: undefined };
    should.not.exist(suspendedCheck({ enableAlerts: true }, missing));
    should.not.exist(suspendedCheck({ warnOnSuspend: true }, missing));
  });

  it('keeps a higher priority stale clock alert without battery or reservoir data', function () {
    var highest = suspendedCheck({ enableAlerts: true, warnOnSuspend: true }, {
      battery: undefined, reservoir: undefined, clock: now.clone().subtract(65, 'minutes').toISOString()
    });
    should.exist(highest);
    highest.level.should.equal(levels.URGENT);
    highest.title.should.equal('URGENT: Pump data stale');
    highest.message.should.equal(highest.title);
  });

  it('not generate an alert when the pump is suspended and PUMP_WARN_ON_SUSPEND is off', function (done) {
    var highest = suspendedCheck({ 'enableAlerts': true });
    should.not.exist(highest);

    done();
  });

  it('read warnOnSuspend from the plugin settings, not from the devicestatus', function (done) {
    var highest;
    (function () {
      highest = suspendedCheck({ 'enableAlerts': true }, { warnOnSuspend: true });
    }).should.not.throw();
    should.not.exist(highest);

    (function () {
      highest = suspendedCheck({ 'enableAlerts': true, 'warnOnSuspend': true }, { warnOnSuspend: false });
    }).should.not.throw();
    should.exist(highest);
    highest.level.should.equal(levels.WARN);
    highest.title.should.equal('Pump Suspended');

    done();
  });

  it('generate an alert when battery is low', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };

    ctx.notifications.initRequests();
    var lowBattStatuses = JSON.parse(JSON.stringify(statuses));
    lowBattStatuses[1].pump.battery.voltage = 1.33;

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: lowBattStatuses
    });
    sbx.extendedSettings = { 'enableAlerts': true };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    highest.level.should.equal(levels.WARN);
    highest.title.should.equal('Warning, Pump Battery Low');

    done();
  });
  it('generate an urgent alarm when battery is really low', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };

    ctx.notifications.initRequests();

    var lowBattStatuses = JSON.parse(JSON.stringify(statuses));
    lowBattStatuses[1].pump.battery.voltage = 1.00;

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: lowBattStatuses
    });
    sbx.extendedSettings = { 'enableAlerts': true };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    highest.level.should.equal(levels.URGENT);
    highest.title.should.equal('URGENT: Pump Battery Low');

    done();
  });

  it('not generate a battery alarm during night when PUMP_WARN_BATT_QUIET_NIGHT is true', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
        , dayStart: 24 // Set to 24 so it always evaluates true in test
        , dayEnd: 21.0
      }
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.label.should.equal('Pump');
          options.value.should.equal('86.4U');
          done();
        }
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: require('../lib/language')()
      , levels: levels
    };

    ctx.notifications.initRequests();

    var lowBattStatuses = JSON.parse(JSON.stringify(statuses));
    lowBattStatuses[1].pump.battery.voltage = 1.00;

    var sbx = sandbox.clientInit(ctx, now.valueOf(), {
      devicestatus: lowBattStatuses
      , profiles: [profileData]
    });
    profile.loadData(JSON.parse(JSON.stringify([profileData])));
    sbx.data.profile = profile;

    sbx.extendedSettings = {
      enableAlerts: true
      , warnBattQuietNight: true
    };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    should.not.exist(highest);

    done();
  });

  describe('after an AAPS open-ended loop disable', function () {
    var H = 60 * 60 * 1000;
    var alertTime = moment(statuses[1].created_at).add(1, 'hours').valueOf();
    var source = { eventType: 'OpenAPS Offline', isValid: true, pumpType: 'X', pumpSerial: 'S', enteredBy: 'AndroidAPS' };
    var openEndedShapes = {
      'duration 2147483647 minutes': { duration: 2147483647, durationInMilliseconds: 2147483647 * 60000, originalDuration: 2147483647 * 60000 },
      '10 years with originalDuration 0': { duration: 5256000, durationInMilliseconds: 5256000 * 60000, originalDuration: 0 }
    };

    function processed (treatments) {
      var ddata = require('../lib/data/ddata')();
      ddata.treatments = treatments;
      ddata.processTreatments(true);
      return ddata.treatments;
    }

    function highestAlarm (treatments) {
      var ctx = {
        settings: {
          units: 'mg/dl'
        }
        , notifications: require('../lib/notifications')(env, top_ctx)
        , language: language
        , levels: levels
      };

      ctx.notifications.initRequests();

      var sbx = sandbox.clientInit(ctx, alertTime, {
        devicestatus: statuses
        , treatments: processed(treatments)
      });
      sbx.extendedSettings = { 'enableAlerts': true };
      pump.setProperties(sbx);
      pump.checkNotifications(sbx);

      return ctx.notifications.findHighestAlarm('Pump');
    }

    Object.keys(openEndedShapes).forEach(function (shape) {
      it('generate an alert for stale pump data once the loop is re-enabled (' + shape + ')', function () {
        var highest = highestAlarm([
          Object.assign({}, source, openEndedShapes[shape], { mode: 'DISABLED_LOOP', mills: alertTime - 6 * H })
          , Object.assign({}, source, { mode: 'CLOSED_LOOP', mills: alertTime - 5 * H, duration: 0, durationInMilliseconds: 0, originalDuration: 0 })
        ]);

        should.exist(highest);
        highest.level.should.equal(levels.URGENT);
      });

      it('not generate an alert for stale pump data while the loop is still disabled (' + shape + ')', function () {
        var highest = highestAlarm([
          Object.assign({}, source, openEndedShapes[shape], { mode: 'DISABLED_LOOP', mills: alertTime - 6 * H })
        ]);

        should.not.exist(highest);
      });
    });
  });

  it('not generate an alert for a stale pump data, when there is an offline marker', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };

    ctx.notifications.initRequests();

    var sbx = sandbox.clientInit(ctx, now.add(1, 'hours').valueOf(), {
      devicestatus: statuses
      , treatments: [{eventType: 'OpenAPS Offline', mills: now.valueOf(), duration: 60}]
    });
    sbx.extendedSettings = { 'enableAlerts': true };
    pump.setProperties(sbx);
    pump.checkNotifications(sbx);

    var highest = ctx.notifications.findHighestAlarm('Pump');
    should.not.exist(highest);
    done();
  });

  it('should handle virtAsst requests', function (done) {
    var ctx = {
      settings: {
        units: 'mg/dl'
      }
      , notifications: require('../lib/notifications')(env, top_ctx)
      , language: language
      , levels: levels
    };

    ctx.language.set('en');
    var sbx = sandbox.clientInit(ctx, now.valueOf(), {devicestatus: statuses});
    pump.setProperties(sbx);

    pump.virtAsst.intentHandlers.length.should.equal(4);

    pump.virtAsst.intentHandlers[0].intentHandler(function next(title, response) {
      title.should.equal('Insulin Remaining');
      response.should.equal('You have 86.4 units remaining');

      pump.virtAsst.intentHandlers[1].intentHandler(function next(title, response) {
        title.should.equal('Pump Battery');
        response.should.equal('Your pump battery is at 1.52 volts');

        pump.virtAsst.intentHandlers[2].intentHandler(function next(title, response) {
          title.should.equal('Insulin Remaining');
          response.should.equal('You have 86.4 units remaining');

          pump.virtAsst.intentHandlers[3].intentHandler(function next(title, response) {
            title.should.equal('Pump Battery');
            response.should.equal('Your pump battery is at 1.52 volts');
            done();
          }, [], sbx);

        }, [], sbx);

      }, [], sbx);

    }, [], sbx);

  });

});
