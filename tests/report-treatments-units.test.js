'use strict';

const moment = require('moment');
require('should');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const domGlobals = require('./fixtures/dom-globals');

describe('treatments report BG units', function () {
  let env;
  let state;
  let $;

  beforeEach(function () {
    delete global.window;
    delete global.document;
    env = createSecureDOM('<!DOCTYPE html><html><body></body></html>');
    state = domGlobals.installDomGlobals(env);
    $ = env.window.$;
    env.window.moment = moment;
  });

  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/treatments')];
    domGlobals.restoreDomGlobals(state);
  });

  function render (displayUnits, profileUnits, treatments) {
    const client = {
      careportal: {resolveEventName: function (value) { return value; }}
      , profilefunctions: {listBasalProfiles: function () { return []; }}
      , sbx: {data: {profile: {
        applyTimezone: function (value) { return moment(value); }
        , getUnits: function () { return profileUnits; }
      }}}
      , settings: {timeFormat: 24, units: displayUnits}
      , translate: function (value) { return value; }
      , utils: {}
    };
    env.window.Nightscout = {client: client, report_plugins: {
      consts: {ORDER_NEWESTONTOP: 'newest'}
      , utils: {localeDate: function (value) { return value; }}
    }};
    const plugin = require('../lib/report_plugins/treatments')();
    $('body').append(plugin.html(client));
    plugin.report({'2025-01-01': {treatments: treatments}}, ['2025-01-01'], {order: 'oldest', units: displayUnits});
    return $('#treatments-report tr.border_bottom').map(function () {
      return $(this).find('td').eq(3).text();
    }).get();
  }

  function tr (glucose, units, minute) {
    return {_id: 'id' + minute, created_at: '2025-01-01T00:0' + minute + ':00.000Z', eventType: 'BG Check', glucose: glucose, units: units};
  }

  it('converts mg/dl records to mmol when mmol is displayed', function () {
    render('mmol', 'mmol', [tr(180, 'mg/dl', 0), tr(10, 'mmol', 1), tr(5.5, undefined, 2)])
      .should.eql(['10', '10', '5.5']);
  });

  it('converts mmol records to mg/dl when mg/dl is displayed', function () {
    render('mg/dl', 'mg/dl', [tr(10, 'mmol', 0), tr(180, 'mg/dl', 1), tr(120, undefined, 2)])
      .should.eql(['180', '180', '120']);
  });

  it('takes a record without units to be in the profile units', function () {
    render('mg/dl', 'mmol', [tr(10, undefined, 0)]).should.eql(['180']);
  });

  // Opens the edit dialog for one record, lets `edit` change the form, presses
  // Save and returns the record sent to the server.
  function saveEdited (displayUnits, record, edit) {
    const client = {
      careportal: {events: [], resolveEventName: function (value) { return value; }}
      , hashauth: {isAuthenticated: function () { return true; }}
      , headers: function () { return {}; }
      , profilefunctions: {listBasalProfiles: function () { return []; }}
      , sbx: {data: {profile: {
        applyTimezone: function (value) { return moment.utc(value); }
        , parseInTimezone: function (value) { return moment.utc(value); }
        , getUnits: function () { return displayUnits; }
      }}}
      , settings: {timeFormat: 24, units: displayUnits}
      , translate: function (value) { return value; }
      , utils: {}
    };
    env.window.Nightscout = {client: client, report_plugins: {
      consts: {ORDER_NEWESTONTOP: 'newest'}
      , show: function () {}
      , utils: {localeDate: function (value) { return value; }}
    }};

    let dialogOptions;
    $.fn.dialog = function (options) {
      if (options && options.open) {
        dialogOptions = options;
        options.open.call(this[0]);
      }
      return this;
    };
    let sent;
    $.ajax = function (request) {
      sent = request.data;
      const done = {done: function () { return done; }, fail: function () { return done; }};
      return done;
    };

    const plugin = require('../lib/report_plugins/treatments')();
    $('body').append(plugin.html(client));
    plugin.report({'2025-01-01': {treatments: [record]}}, ['2025-01-01'], {order: 'oldest', units: displayUnits});
    $('.editTreatment').trigger('click');
    edit();
    dialogOptions.buttons[0].click.call($('#rp_edittreatmentdialog')[0]);
    return sent;
  }

  it('shows the converted BG in the edit dialog but saves an untouched BG with its own units', function () {
    let shown;
    const sent = saveEdited('mmol', tr(180, 'mg/dl', 0), function () {
      shown = $('#rped_glucoseValue').val();
    });
    shown.should.equal('10');
    sent.glucose.should.equal(180);
    sent.units.should.equal('mg/dl');
  });

  it('saves an edited BG in the report units', function () {
    const sent = saveEdited('mmol', tr(180, 'mg/dl', 0), function () {
      $('#rped_glucoseValue').val('9');
    });
    sent.glucose.should.equal('9');
    sent.units.should.equal('mmol');
  });

  it('keeps the profile-unit assumption for an untouched BG without units', function () {
    // profile (and display) mg/dl, record without units: nothing must be invented
    const sent = saveEdited('mg/dl', tr(120, undefined, 0), function () {});
    sent.glucose.should.equal(120);
    (sent.units === undefined).should.be.true();
  });
});
