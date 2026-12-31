'use strict';
const assert = require('node:assert/strict');
const moment = require('moment-timezone');
const path = require('path');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const globals = require('./fixtures/dom-globals');

// The AGP view is a Svelte 5 component mounted through the client runtime (see
// tests/svelte-mount.js); flush its scheduler so the DOM mirrors the data the
// presenter pushed via setData().
const svelteRoot = path.dirname(require.resolve('svelte/package.json'));
const { flushSync: flushSvelte } = require(path.join(svelteRoot, 'src/index-client.js'));

const DAY = '2026-10-25';

describe('AGP report values and gaps', function () {
  let env, state, $, report, view;
  beforeEach(function () {
    env = createSecureDOM(); state = globals.installDomGlobals(env); $ = env.window.$;
    env.window.moment = moment;
    const profile = {parseInTimezone: value => moment.tz(value, 'Europe/Oslo'), applyTimezone: value => value.tz('Europe/Oslo')};
    const client = {translate: text => text, settings: {units: 'mg/dl'}, sbx: {data: {profile}}};
    env.window.Nightscout = {client, report_plugins: {utils: {localeDate: value => value}}};
    report = require('../lib/report_plugins/agp')();
    const node = report.html(client);
    view = node.svelteInstance;
    $('body').append(node);
  });
  afterEach(function () {
    globals.restoreDomGlobals(state); env.cleanup();
  });
  function record(at, value = 120) {return {displayTime: new Date(at), bgValue: value, sgv: value};}
  function render(data, days = [DAY], units = 'mg/dl', targets = {}) {
    report.report({allstatsrecords: data}, days, {units, targetLow: units === 'mmol' ? 3.9 : 70, targetHigh: units === 'mmol' ? 10 : 180, ...targets});
    flushSvelte();
  }
  function p50 () { return view.getChart().series.p50; }
  it('bins and groups readings by the profile timezone rather than the host', function () {
    render([record('2026-10-24T23:00:00Z')]);
    assert.equal(p50()[4].v, 120);
    assert.ok(p50().slice(0, 4).every(point => point.v === null));
    assert.equal($('[data-testid="agp-daily"] path').length, 1);
    assert.equal(view.getDaily().cells[0].points[0].t, 60);
  });
  it('clears the previous report when the next result is empty', function () {
    render([record('2026-10-25T08:00:00+01:00')]);
    assert.ok($('[data-testid="agp-chart"] svg').length);
    render([], ['2026-10-26']);
    for (const selector of ['[data-testid="agp-stats"]', '[data-testid="agp-tir"]', '[data-testid="agp-chart"]', '[data-testid="agp-daily"]']) {
      assert.equal($(selector).text(), '');
      assert.equal($(selector).children().length, 0);
    }
    render([record('2026-10-26T09:00:00+01:00', 180)], ['2026-10-26']);
    assert.equal($('.report-stat-value').first().text(), '180mg/dL');
  });
  for (const units of ['mg/dl', 'mmol']) {
    it('keeps numerical statistics consistent in ' + units, function () {
      render([record('2026-10-25T08:00:00+01:00', 100), record('2026-10-25T08:05:00+01:00', 200)], [DAY], units);
      assert.equal($('.report-stat-value').eq(0).text(), units === 'mmol' ? '8.3mmol/L' : '150mg/dL');
      assert.equal($('.report-stat-value').eq(1).text(), '6.9%');
      assert.equal($('.report-stat-value').eq(2).text(), '33.3%');
      const point = p50()[32];
      assert.ok(Math.abs(point.v - (units === 'mmol' ? 150 / 18.0182 : 150)) < 0.01);
    });
    it('keeps summary chart ranges aligned with TIR when report targets change in ' + units, function () {
      const values = [65, 75, 175, 200];
      const data = values.map((value, i) => record('2026-10-25T08:' + String(i * 5).padStart(2, '0') + ':00+01:00', value));
      function geometry() {
        return ['[data-testid="agp-chart"]', '[data-testid="agp-daily"]'].map(selector => ({
          band: ['y', 'height'].map(attribute => Number($(selector + ' rect').first().attr(attribute))),
          lines: $(selector + ' line').toArray().map(node => [node.getAttribute('y1'), node.getAttribute('y2')])
        }));
      }
      render(data, [DAY], units);
      const consensus = geometry();
      const scale = units === 'mmol' ? 18.0182 : 1;
      render(data, [DAY], units, {targetLow: 80 / scale, targetHigh: 160 / scale});

      assert.equal($('.agp-target .agp-tir-range').text(), units === 'mmol' ? '3.9–10.0' : '70–180');
      assert.equal($('.agp-target .agp-tir-pct').text(), '50.0%');
      assert.deepEqual(geometry(), consensus, 'custom report targets do not change summary shading or reference lines');
    });
  }
  it('positions every chart coordinate on whole pixels', function () {
    const {fractionalCoordinates} = require('./fixtures/svg-coordinates');
    render(Array.from({length: 288}, (_, i) => record(Date.parse('2026-10-25T00:00:00Z') + i * 5 * 60000, 90 + (i * 37) % 113)));
    assert.ok(env.document.querySelectorAll('[data-testid="agp-chart"] path, [data-testid="agp-daily"] path').length > 0);
    assert.deepEqual(fractionalCoordinates(env.document), []);
  });
  it('leaves missing AGP intervals empty and splits the daily trace', function () {
    render([record('2026-10-25T00:00:00+02:00'), record('2026-10-25T12:00:00+01:00')]);
    for (const className of ['.band-outer', '.band-inner', '.median']) {
      const d = $('[data-testid="agp-chart"] ' + className).attr('d');
      assert.equal((d.match(/M/g) || []).length, 2);
    }
    assert.ok(p50().slice(1, 48).every(point => point.v === null));
    assert.equal(($('[data-testid="agp-daily"] path').attr('d').match(/M/g) || []).length, 2);
  });
  it('selects the latest 28 daily profiles regardless of the report sort option', function () {
    const days = Array.from({length: 31}, (_, i) => '2026-10-' + String(i + 1).padStart(2, '0'));
    const readings = days.map(day => record(day + 'T12:00:00+01:00'));
    render(readings, days);
    const forward = $('.agp-daily-label').toArray().map(node => node.textContent);
    render(readings, days.slice().reverse());
    assert.deepEqual($('.agp-daily-label').toArray().map(node => node.textContent), forward);
    assert.equal(forward[0], 'Sun, Oct 4');
    assert.equal(forward[27], 'Sat, Oct 31');
    assert.equal(forward[3], 'Wed, Oct 7');
  });
});
