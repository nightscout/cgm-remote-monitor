'use strict';
const path = require('path');

const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const domGlobals = require('./fixtures/dom-globals');

// The report mounts through the Svelte client runtime (see tests/svelte-mount.js),
// whose $effect lays out each week; flushSync forces those effects to run.
const svelteRoot = path.dirname(require.resolve('svelte/package.json'));
const {flushSync: flushSvelte} = require(path.join(svelteRoot, 'src/index-client.js'));

// Eight consecutive days span two calendar weeks from 2025-01-01.
const DAYS = ['2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04', '2025-01-05', '2025-01-06', '2025-01-07', '2025-01-08'];

describe('week-to-week report', function () {
  let env;
  let state;
  let plugin;
  let datastorage;

  beforeEach(function () {
    env = createSecureDOM('<!DOCTYPE html><html><body></body></html>');
    state = domGlobals.installDomGlobals(env);
    env.window.moment = moment;
    env.window.SVGElement.prototype.getBBox = () => ({x: 0, y: 0, width: 0, height: 0});

    const createProfile = require('../lib/profilefunctions');
    const record = {startDate: '2020-01-01T00:00:00Z', defaultProfile: 'Default', store: {Default: {timezone: 'UTC'}}};
    const profile = createProfile(structuredClone([record]), {moment});
    env.window.Nightscout = {
      client: {
        profilefunctions: profile
        , sbx: { data: { profile: profile } }
        , settings: { timeFormat: 24, units: 'mg/dl', scaleY: 'linear' }
        , ticks: () => []
        , tooltip: {}
        , translate: value => value
        , utils: { scaleMgdl: value => value }
      }
      , report_plugins: {
        consts: { SCALE_LOG: 1, SCALE_LINEAR: 0 }
        , utils: { localeDate: value => value }
      }
    };

    datastorage = { alldays: DAYS.length };
    DAYS.forEach(function (day, i) {
      const start = Date.parse(day + 'T00:00:00.000Z');
      datastorage[day] = {
        dailyCarbs: 0, dailyFat: 0, dailyProtein: 0, devicestatus: [], treatments: []
        , sgv: [
          { color: 'green', date: new Date(start), mills: start, sgv: 120 + i, type: 'sgv' }
          , { color: 'green', date: new Date(start + 12 * 3600 * 1000), mills: start + 12 * 3600 * 1000, sgv: 180 + i, type: 'sgv' }
        ]
      };
    });

    plugin = require('../lib/report_plugins/week-to-week')();
  });

  afterEach(function (done) {
    setTimeout(function () {
      delete require.cache[require.resolve('../lib/report_plugins/week-to-week')];
      domGlobals.restoreDomGlobals(state);
      done();
    }, 10);
  });

  function render (options) {
    const node = plugin.html(env.window.Nightscout.client);
    env.window.$('body').append(node);
    plugin.report(datastorage, DAYS, Object.assign({
      targetHigh: 180, targetLow: 80, units: 'mg/dl'
    }, options || {}));
    flushSvelte();
    return node.svelteInstance;
  }

  const all = selector => Array.from(env.document.querySelectorAll(selector));

  it('exposes plugin metadata', function () {
    assert.equal(plugin.name, 'week-to-week');
    assert.equal(plugin.pluginType, 'report');
  });

  it('groups the shown days into one card per week and draws the samples', function () {
    render();
    const cards = all('#weektoweekcharts .report-card');
    assert.equal(cards.length, 2, 'two calendar weeks');
    assert.equal(all('#weektoweekcharts .report-card h3').length, 2);
    assert.match(cards[0].textContent, /2025-01-01-2025-01-07/);
    assert.match(cards[1].textContent, /2025-01-08-2025-01-08/);
    const circles = all('#weektoweekcharts .wtw-sample');
    assert.equal(circles.length, 16, 'two readings per shown day');
    circles.forEach(circle => {
      assert.match(circle.getAttribute('class'), /wtw-day-[0-6]/);
      assert.ok(Number.isFinite(Number(circle.getAttribute('cx'))));
      assert.ok(Number.isFinite(Number(circle.getAttribute('cy'))));
    });
  });

  it('renders the weekday legend with all seven day colours', function () {
    render();
    const legend = env.document.querySelector('#weektoweekcharts .report-card .legend');
    assert.ok(legend, 'week-to-week legend is present');
    const swatches = Array.from(legend.querySelectorAll('li'));
    assert.equal(swatches.length, 7);
    const classes = swatches.map(c => c.getAttribute('class'));
    for (let i = 0; i < 7; i++) assert.ok(classes.some(name => name && name.includes('wtw-day-' + i)));
  });

  it('has no option panel (scale comes from the main view settings, width is responsive)', function () {
    render();
    assert.equal(env.document.querySelector('.daily-display-controls'), null);
    assert.equal(env.document.querySelector('#wrp_scale'), null);
    assert.equal(env.document.querySelector('#wrp_size'), null);
  });
});
