'use strict';

const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const createProfile = require('../lib/profilefunctions');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const globals = require('./fixtures/dom-globals');
const DAY = '2026-10-21', NEXT = '2026-10-22';
const START = Date.parse(DAY + 'T00:00:00Z');

// Svelte 5 applies reactive DOM updates on a microtask; the tests therefore
// await one tick after report() has pushed the data into the mounted view.
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('Hourly basal report without drawing Day to Day', function () {
  let env, state, plugin, data;
  beforeEach(function () {
    env = createSecureDOM('<div id="report"></div>');
    state = globals.installDomGlobals(env);
    env.window.moment = moment;
    const profile = createProfile(null, {moment});
    env.window.Nightscout = {client: {sbx: {data: {profile}}, translate: value => value}, report_plugins: {utils: {localeDate: day => day}}};
    data = {allstatsrecords: [], profiles: [{startDate: '2020-01-01T00:00:00Z', defaultProfile: 'Default',
      store: {Default: {timezone: 'UTC', basal: [{time: '00:00', value: 1}]}}}],
      tempbasalTreatments: [{mills: START, duration: 30, absolute: 0}, {mills: START + 3600000, duration: 30, absolute: 2}],
      [DAY]: {}, [NEXT]: {}};
    profile.loadData(structuredClone(data.profiles));
    plugin = require('../lib/report_plugins/hourlystats')();
    env.document.getElementById('report').appendChild(plugin.html(env.window.Nightscout.client));
  });
  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/hourlystats')];
    globals.restoreDomGlobals(state);
  });
  async function render (days = [DAY], basal = false) {
    plugin.report(data, days, {units: 'mg/dl', targetLow: 80, targetHigh: 180, basal});
    await flush();
  }
  const selector = '#hourly-basal-adjustments';
  function cells () { return Array.from(env.document.querySelectorAll(selector + ' tbody tr:first-child td')); }

  it('keeps a single hover tooltip inside the chart container when Show is pressed repeatedly', async function () {
    await render(); await render(); await render();
    assert.equal(env.document.querySelectorAll('.hourlystats-tooltip').length, 1);
    assert.equal(env.document.querySelectorAll('#hourlystats-overviewchart > .hourlystats-tooltip').length, 1);
  });

  it('opens directly with the new name and calculated values even when charts are hidden', async function () {
    // Stale fields left by an older chart render must not control this report.
    data[DAY].netBasalPositive = Array(24).fill(99);
    data[DAY].netBasalNegative = Array(24).fill(0);
    await render();
    assert.equal(env.document.querySelector(selector + ' h3').textContent, 'Hourly basal adjustments (U)');
    assert.equal(cells()[0].querySelector('.basal-net').textContent, '-0.50');
    assert.equal(cells()[1].querySelector('.basal-net').textContent, '0.50');
    assert.equal(cells()[2].querySelector('.basal-net').textContent, '0.00');
    assert.ok(!env.document.querySelector(selector).textContent.includes('must be rendered'));
    assert.match(env.document.querySelector('.hourly-basal-legend').textContent, /Counts in parentheses/);
    const first = env.document.querySelector(selector).textContent;
    await render([DAY], true);
    assert.equal(env.document.querySelector(selector).textContent, first);
  });

  it('replaces the section on refresh and uses the new selected period', async function () {
    await render(); await render([NEXT]);
    assert.equal(env.document.querySelectorAll(selector).length, 1);
    assert.equal(cells()[0].querySelector('.basal-net').textContent, '0.00');
    assert.equal(env.document.querySelector(selector + ' tbody th').textContent, NEXT);
  });

  it('shows an unavailable message without a header-only table when profiles are absent', async function () {
    await render(); data.profiles = []; await render();
    assert.equal(env.document.querySelector(selector + ' table'), null);
    assert.match(env.document.querySelector('.hourly-basal-unavailable').textContent, /profile data is unavailable/);
    assert.equal(env.document.querySelectorAll(selector).length, 1);
  });

  it('keeps zero adjustments available and explains that no temporary basals were loaded', async function () {
    data.tempbasalTreatments = []; await render();
    assert.equal(cells()[0].querySelector('.basal-net').textContent, '0.00');
    assert.match(env.document.querySelector('.hourly-basal-unavailable').textContent, /No temporary basal records/);
  });

  it('excludes unavailable days from hourly averages and explains net direction counts', async function () {
    data.profiles[0].startDate = DAY + 'T00:00:00Z';
    await render(['2026-10-20', DAY]);
    const first = env.document.querySelector(selector + ' tbody tr:first-child td');
    assert.equal(first.textContent, '—');
    const average = env.document.querySelector(selector + ' tfoot td');
    assert.equal(average.querySelector('.basal-reduced').textContent, '-0.50 (1)');
    assert.equal(average.querySelector('.basal-added').textContent, '0.00 (0)');
    assert.equal(average.querySelector('.basal-net').textContent, '-0.50');
  });
});
