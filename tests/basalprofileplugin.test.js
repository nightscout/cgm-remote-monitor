const should = require('should');
const fs = require('fs');
const language = require('../lib/language')(fs);

const helper = require('./inithelper')();

describe('basalprofile', function ( ) {

  var sandbox = require('../lib/sandbox')();
  var env = require('../lib/server/env')();
  var ctx = {
    settings: {}
    , language: language
  };
  ctx.ddata = require('../lib/data/ddata')();
  ctx.notifications = require('../lib/notifications')(env, ctx);

  var basal = require('../lib/plugins/basalprofile')(ctx);

  var profileData = 
  {
    'timezone': 'UTC',
    'startDate': '2015-06-21',
    'basal': [
        {
            'time': '00:00',
            'value': 0.175
        },
        {
            'time': '02:30',
            'value': 0.125
        },
        {
            'time': '05:00',
            'value': 0.075
        },
        {
            'time': '08:00',
            'value': 0.1
        },
        {
            'time': '14:00',
            'value': 0.125
        },
        {
            'time': '20:00',
            'value': 0.3
        },
        {
            'time': '22:00',
            'value': 0.225
        }
    ]
  };

  var profile = require('../lib/profilefunctions')([profileData], helper.ctx);

  it('shows the scheduled rate only when enabled and a temp is active', function () {
    let value;
    const ctx = {settings: {}, language, pluginBase: { updatePillText (plugin, options) { value = options.value; } }};
    const time = Date.parse('2015-06-21T00:00:00Z');
    const sbx = sandbox.clientInit(ctx, time, {});
    sbx.data.profile = profile;
    basal.setProperties(sbx);
    sbx.extendedSettings = {showScheduled: true};
    basal.updateVisualisation(sbx);
    value.should.equal('0.175U');
    const prop = sbx.properties.basal;
    prop.current = {...prop.current};
    prop.current.treatment = {mills: time, absolute: 0, duration: 30};
    prop.current.totalbasal = 0;
    prop.display = 'T: 0.000U';
    basal.updateVisualisation(sbx);
    value.should.equal('T: 0.000U (0.175 U/h)');
    sbx.extendedSettings = {};
    basal.updateVisualisation(sbx);
    value.should.equal('T: 0.000U');
  });

  it('update basal profile pill', function (done) {
    var data = {};

    var ctx = {
      settings: {}
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.value.should.equal('0.175U');
          done();
        }
      }
      , language: language
    };

    var time = new Date('2015-06-21T00:00:00+00:00');

    console.log('TIME1', time);

    var sbx = sandbox.clientInit(ctx, time, data);
    sbx.data.profile = profile;
    basal.setProperties(sbx);
    basal.updateVisualisation(sbx);

  });

  it('should handle virtAsst requests', function (done) {
    var data = {};

    var ctx = {
      settings: {}
      , pluginBase: { }
      , language: language
    };

    var time = new Date('2015-06-21T00:00:00+00:00');

    var sbx = sandbox.clientInit(ctx, time, data);
    sbx.data.profile = profile;

    basal.virtAsst.intentHandlers.length.should.equal(1);
    basal.virtAsst.rollupHandlers.length.should.equal(1);

    basal.virtAsst.intentHandlers[0].intentHandler(function next(title, response) {
      title.should.equal('Current Basal');
      response.should.equal('Your current basal is 0.175 units per hour');

      basal.virtAsst.rollupHandlers[0].rollupHandler([], sbx, function callback (err, response) {
        should.not.exist(err);
        response.results.should.equal('Your current basal is 0.175 units per hour');
        response.priority.should.equal(1);
        done();
      });

    }, [], sbx);
  });


  it('retains a valid zero profile', function zeroRate () {
    const time = Date.parse('2015-06-21T00:00:00Z');
    const model = require('../lib/profilefunctions')([{...profileData, basal: [{time: '00:00', value: 0}]}], helper.ctx);
    const sbx = sandbox.clientInit({settings: {}, language}, time, {});
    sbx.data.profile = model;
    basal.setProperties(sbx);
    sbx.properties.basal.display.should.equal('0.000U');
  });

  it('withholds a rate in the pill, tooltip and both voice responses while interrupted', function unavailable () {
    const time = new Date('2015-06-21T00:00:00Z');
    let pill;
    const sbx = sandbox.clientInit({settings: {}, language, pluginBase: {
      updatePillText: (plugin, options) => { pill = options; }
    }}, time, {});
    sbx.data.profile = profile;
    sbx.data.treatments = [{mills: +time, eventType: 'Note'
      , tidepool: {type: 'deviceEvent', subType: 'alarm', alarmType: 'occlusion'}}];
    basal.setProperties(sbx);
    basal.updateVisualisation(sbx);
    pill.value.should.equal('No data available');
    pill.info[0].value.should.equal(pill.value);
    const unknown = language.translate('virtAsstUnknown');
    basal.virtAsst.intentHandlers[0].intentHandler((title, text) => text.should.equal(unknown), [], sbx);
    basal.virtAsst.rollupHandlers[0].rollupHandler([], sbx, (err, result) => result.results.should.equal(unknown));
    profile.getTempBasal(time).totalbasal.should.equal(0.175);
  });
});
