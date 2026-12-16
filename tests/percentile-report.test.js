'use strict';

const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const globals = require('./fixtures/dom-globals');
const DAY = '2026-10-21';

// Svelte 5 applies reactive DOM updates on a microtask; the tests therefore
// await one tick after report() has pushed the view-model into the mounted view.
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('Percentile report', function () {
  let env, state, plugin;
  beforeEach(function () {
    env = createSecureDOM('<div id="report"></div>');
    state = globals.installDomGlobals(env);
    env.window.moment = moment;
    const profile = {applyTimezone: value => value.tz('UTC')};
    env.window.Nightscout = {
      client: {sbx: {data: {profile}}, translate: value => value}
      , report_plugins: {utils: {localeDate: day => day}}
    };
    plugin = require('../lib/report_plugins/percentile')();
    env.document.getElementById('report').appendChild(plugin.html(env.window.Nightscout.client));
  });
  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/percentile')];
    globals.restoreDomGlobals(state);
  });

  function records () {
    const data = [];
    for (let h = 0; h < 24; h++) {
      data.push({displayTime: new Date(Date.UTC(2026, 9, 21, h, 10)), sgv: 100 + h});
      data.push({displayTime: new Date(Date.UTC(2026, 9, 22, h, 10)), sgv: 100 + h});
    }
    return data;
  }

  it('draws the percentile SVG with bands, median and target range', async function () {
    plugin.report({allstatsrecords: records()}, [DAY], {units: 'mg/dl', targetLow: 80, targetHigh: 180});
    await flush();
    assert.ok(env.document.querySelector('#percentile-chart'));
    assert.ok(env.document.querySelector('.percentile-band-outer'));
    assert.ok(env.document.querySelector('.percentile-band-inner'));
    assert.ok(env.document.querySelector('.percentile-median'));
    assert.ok(env.document.querySelector('.percentile-target-band'));
  });

  it('shows a no-data message when there are no readings', async function () {
    plugin.report({allstatsrecords: []}, [DAY], {units: 'mg/dl', targetLow: 80, targetHigh: 180});
    await flush();
    assert.ok(env.document.querySelector('.percentile-no-data'));
    assert.equal(env.document.querySelector('#percentile-chart'), null);
  });
});
