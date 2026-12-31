'use strict';

const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const createProfile = require('../lib/profilefunctions');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const globals = require('./fixtures/dom-globals');
const DAY = '2026-10-21';
const START = Date.parse(DAY + 'T00:00:00Z');

describe('Hourly stats average', function () {
  let env, state, previousD3, plugin;
  beforeEach(function () {
    env = createSecureDOM('<div id="hourlystats-report"></div><div id="hourlystats-overviewchart"></div>');
    state = globals.installDomGlobals(env);
    previousD3 = global.d3; global.d3 = require('./fixtures/d3');
    env.window.moment = moment;
    const profile = createProfile(null, {moment});
    profile.loadData([{startDate: '2020-01-01T00:00:00Z', defaultProfile: 'Default', store: {Default: {timezone: 'UTC'}}}]);
    env.window.Nightscout = {client: {sbx: {data: {profile}}, translate: value => value}, report_plugins: {utils: {localeDate: day => day}}};
    plugin = require('../lib/report_plugins/hourlystats')();
  });
  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/hourlystats')];
    if (previousD3 === undefined) delete global.d3; else global.d3 = previousD3;
    globals.restoreDomGlobals(state);
  });

  // Values are in display units, as the report client passes them. All fall in the 03:00 hour.
  function average (values, units) {
    const records = values.map((sgv, i) => ({sgv, displayTime: new Date(START + (3 * 60 + i * 5) * 60000)}));
    plugin.report({allstatsrecords: records, profiles: [], tempbasalTreatments: [], [DAY]: {}}, [DAY], {units});
    const row = env.document.querySelectorAll('#hourlystats-report tr')[4];
    assert.equal(row.cells[1].textContent, values.length + ' (100%)');
    return row.cells[2].textContent;
  }

  it('keeps one decimal in mmol/L', function () {
    assert.equal(average([3.9, 3.9, 3.8, 4.0], 'mmol'), '3.9');
    assert.equal(average([9.9, 9.9, 9.8], 'mmol'), '9.9');
    assert.equal(average([6, 6], 'mmol'), '6.0');
  });

  it('stays a whole number in mg/dL', function () {
    assert.equal(average([106, 107], 'mg/dl'), '106');
  });
});
