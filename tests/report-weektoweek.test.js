'use strict';

const assert = require('assert/strict');
const moment = require('moment'); require('moment-timezone');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const domGlobals = require('./fixtures/dom-globals');

const HOUR = 60 * 60 * 1000;
const WIDTH = 800;

describe('week-to-week report', function () {
  let env;
  let state;
  let priorD3;

  beforeEach(function () {
    priorD3 = global.d3;
    global.d3 = require('./fixtures/d3');
    delete global.window;
    delete global.document;
    env = createSecureDOM('<!DOCTYPE html><html><body><div id="weektoweekcharts"></div></body></html>');
    state = domGlobals.installDomGlobals(env);
    env.window.moment = moment;
    env.window.SVGElement.prototype.getBBox = () => ({ x: 0, y: 0, width: 0, height: 0 });
  });

  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/weektoweek')];
    if (priorD3 === undefined) delete global.d3;
    else global.d3 = priorD3;
    domGlobals.restoreDomGlobals(state);
  });

  function render (days, options = {}, perDayOverrides = {}) {
    const mmol = options && options.units === 'mmol';
    const createProfile = require('../lib/profilefunctions');
    const basal = options && options.basalRate !== undefined
      ? [{ time: '00:00', value: options.basalRate }]
      : [{ time: '00:00', value: 0.5 }];
    const record = {
      startDate: '2020-01-01T00:00:00Z',
      defaultProfile: 'Default',
      store: { Default: { timezone: options.timezone || 'UTC', basal } }
    };
    const profile = createProfile(structuredClone([record]), { moment });

    env.window.Nightscout = {
      client: {
        plugins: () => ({ isDeviceStatusAvailable: () => false }),
        profilefunctions: profile,
        sbx: { data: { profile } },
        settings: { timeFormat: 24, units: mmol ? 'mmol' : 'mg/dl', theme: options && options.theme },
        ticks: () => [],
        tooltip: global.d3.select(env.document.body).append('div'),
        translate: value => value,
        utils: {
          scaleMgdl: value => (mmol ? value / 18.0182 : value),
          roundBGForDisplay: value => (mmol ? Number(value).toFixed(1) : Math.round(value)),
          toRoundedStr: value => String(value)
        }
      },
      report_plugins: {
        consts: { SCALE_LOG: 'log' },
        utils: { localeDate: value => value }
      }
    };

    const datastorage = {
      alldays: days.length,
      combobolusTreatments: [],
      devicestatus: [],
      profiles: options.profiles || [structuredClone(record)],
      profileSwitchTreatments: [],
      tempbasalTreatments: [],
      treatments: []
    };

    days.forEach(function (day) {
      const start = Date.parse(day + 'T00:00:00.000Z');
      const override = perDayOverrides[day] || {};
      datastorage[day] = Object.assign({
        dailyCarbs: 0,
        dailyFat: 0,
        dailyProtein: 0,
        devicestatus: [],
        sgv: [0, 5, 10].map(min => ({
          color: 'green',
          date: new Date(start + min * 60000),
          mills: start + min * 60000,
          sgv: 120,
          type: 'sgv'
        })),
        treatments: []
      }, override);
    });

    datastorage.combobolusTreatments = days.flatMap(day =>
      datastorage[day].treatments.filter(t => t.eventType === 'Combo Bolus'));

    const plugin = require('../lib/report_plugins/weektoweek')({
      language: { translate: value => value }
    });

    plugin.report(datastorage, days, Object.assign({
      targetHigh: 180,
      targetLow: 80,
      weekheight: 250,
      weekscale: 'linear',
      weekwidth: WIDTH
    }, options));
  }

  for (const duration of [30, 60, 120]) {
    it('counts a four-unit combo over ' + duration + ' minutes in both comparison rows', function () {
      const day = '2025-01-01';
      const combo = require('../lib/client-core/careportal/normalize-treatment').forPost({
        eventType: 'Combo Bolus', insulin: 4, splitNow: 50, splitExt: 50, duration
        , mills: Date.parse(day + 'T12:00:00Z')
      });
      render([day], {}, { [day]: { treatments: [combo] } });
      const rows = env.document.querySelectorAll('.wtw-comparison tr');
      for (const row of [rows[1], rows[2]]) {
        assert.equal(row.cells[4].textContent, '4.0 / 4.0');
        assert.equal(row.cells[2].textContent, '16.0 / 16.0');
      }
      assert.equal(env.document.querySelector('.daily-insulin-total').textContent, '16.0');
    });
  }

  it('splits a combo across month boundaries using the profile time zone', function () {
    const combo = { eventType: 'Combo Bolus', insulin: '2', relative: '1', duration: '120'
      , mills: Date.parse('2025-01-31T22:30:00Z') };
    render(['2025-01-31', '2025-02-01'], { timezone: 'Europe/Paris' }, {
      '2025-01-31': { treatments: [combo] }
    });
    const rows = env.document.querySelectorAll('.wtw-comparison tr');
    assert.equal(rows[1].cells[4].textContent, '2.5 / 2.5');
    assert.equal(rows[2].cells[4].textContent, '1.5 / 1.5');
    assert.equal(rows[3].cells[4].textContent, '4.0 / 2.0');
  });

  it('uses elapsed hours through the autumn clock change', function () {
    const day = '2025-10-26';
    const combo = { eventType: 'Combo Bolus', insulin: 0, relative: 2, duration: 120
      , mills: Date.parse(day + 'T00:30:00Z') };
    render([day], { timezone: 'Europe/London' }, { [day]: { treatments: [combo] } });
    const row = env.document.querySelectorAll('.wtw-comparison tr')[1];
    assert.equal(row.cells[4].textContent, '4.0 / 4.0');
    assert.equal(row.cells[2].textContent, '16.5 / 16.5');
  });

  it('groups days into weekly cards and renders day-of-week legend', function () {
    const days = [
      '2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04',
      '2025-01-05', '2025-01-06', '2025-01-07',
      '2025-01-08', '2025-01-09'
    ];
    render(days, { theme: 'modern' });

    const cards = env.document.querySelectorAll('#weektoweekcharts .daily-report-card');
    assert.equal(cards.length, 2, 'splits 9 consecutive days into 2 weekly cards');
    assert.ok(env.document.querySelector('#weektoweekchart-2025-01-01-2025-01-07'));
    assert.ok(env.document.querySelector('#weektoweekchart-2025-01-08-2025-01-09'));

    const legendText = env.document.querySelector('.wtw-legend').textContent;
    ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].forEach(dayName => {
      assert.ok(legendText.includes(dayName), 'legend includes ' + dayName);
    });
  });

  it('smooths glucose traces per day without connecting raw readings or transparent sentinels', function () {
    const day = '2025-01-01';
    const start = Date.parse(day + 'T00:00:00.000Z');
    const sgv = [
      { type: 'sgv', color: 'green', sgv: 110, date: new Date(start), mills: start },
      { type: 'sgv', color: 'green', sgv: 120, date: new Date(start + 5 * 60000), mills: start + 5 * 60000 },
      { type: 'sgv', color: 'green', sgv: 130, date: new Date(start + 10 * 60000), mills: start + 10 * 60000 },
      { type: 'rawbg', color: 'gray', sgv: 125, date: new Date(start + 15 * 60000), mills: start + 15 * 60000 },
      { type: 'rawbg', color: 'transparent', sgv: 450, date: new Date(start + 23 * HOUR), mills: start + 23 * HOUR }
    ];

    render([day], { theme: 'modern' }, { [day]: { sgv } });

    const chart = env.document.querySelector('#weektoweekchart-2025-01-01-2025-01-01');
    const paths = Array.from(chart.querySelectorAll('.daytoday-glucose-line'));
    assert.equal(paths.length, 1);
    assert.match(paths[0].getAttribute('d'), /^M/, 'renders svg path for smoothed glucose trace');

    // Transparent sentinel and gray raw reading must not be drawn as visible circles
    const circles = Array.from(chart.querySelectorAll('circle'));
    assert.equal(circles.length, 0);
  });

  it('aggregates weekly insulin and nutrition totals into modern distribution cards', function () {
    const day1 = '2025-01-01';
    const day2 = '2025-01-02';
    const day8 = '2025-01-08';

    render([day1, day2, day8], { theme: 'modern', basalRate: 0.5 }, {
      [day1]: {
        dailyCarbs: 60,
        dailyProtein: 20,
        dailyFat: 10,
        treatments: [{ insulin: 3.0 }, { relative: 1.0 }]
      },
      [day2]: {
        dailyCarbs: 40,
        dailyProtein: 15,
        dailyFat: 5,
        treatments: [{ insulin: 2.0 }]
      },
      [day8]: {
        dailyCarbs: 200,
        dailyProtein: 50,
        dailyFat: 30,
        treatments: [{ insulin: 4.0 }]
      }
    });

    // Week 1: 2 days * 24h * 0.5 U/h = 24.0 U basal + (3 + 1 + 2) = 6.0 U bolus = 30.0 U total
    const week1Aside = env.document.querySelector('#weektoweekstatchart-2025-01-01-2025-01-02');
    assert.equal(week1Aside.querySelector('.daily-insulin-total').textContent, '30.0');
    const week1Legend = week1Aside.querySelector('.daily-insulin-legend').textContent;
    assert.ok(week1Legend.includes('24.0 U'));
    assert.ok(week1Legend.includes('6.0 U'));
    assert.equal(week1Aside.querySelector('.daily-carbs-total').textContent, '100 g');
    assert.equal(week1Aside.querySelector('.daily-carbs-track > span').style.width, '50%');

    // Week 2: 1 day * 24h * 0.5 U/h = 12.0 U basal + 4.0 U bolus = 16.0 U total
    const week2Aside = env.document.querySelector('#weektoweekstatchart-2025-01-08-2025-01-08');
    assert.equal(week2Aside.querySelector('.daily-insulin-total').textContent, '16.0');
    assert.equal(week2Aside.querySelector('.daily-carbs-total').textContent, '200 g');
    assert.equal(week2Aside.querySelector('.daily-carbs-track > span').style.width, '100%');
  });

  it('separates months and averages only selected days across DST and gaps', function () {
    render(['2025-03-30', '2025-03-31', '2025-04-02'], {theme: 'immersive', timezone: 'Europe/London'}, {
      '2025-03-31': {dailyCarbs: 50}, '2025-04-02': {dailyCarbs: 75}
    });
    const rows = Array.from(env.document.querySelectorAll('.wtw-comparison tr'), row => Array.from(row.cells, cell => cell.textContent));
    assert.deepEqual(rows[1].slice(0, 4), ['2025-03', '2', '23.5 / 11.8', '23.5 / 11.8']);
    assert.equal(rows[1][5], '50.0 / 25.0');
    assert.equal(rows[2][5], '75.0 / 75.0');
    assert.equal(rows[3][1], '3');
    assert.equal(rows[3][5], '125.0 / 41.7');
    assert.ok(env.document.querySelector('.daily-chart-header'));
  });

  it('keeps selected days separate across an empty week and a repeated local hour', function () {
    render(['2025-10-26', '2025-10-05'], {timezone: 'Europe/London'}, {
      '2025-10-26': {treatments: [{insulin: '1.5', relative: '2'}], dailyCarbs: 25}
    });
    const rows = Array.from(env.document.querySelectorAll('.wtw-comparison tr'), row => Array.from(row.cells, cell => cell.textContent));
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[1].slice(0, 6), ['2025-10', '2', '28.0 / 14.0', '24.5 / 12.3', '3.5 / 1.8', '25.0 / 12.5']);
    assert.equal(rows[2][3], '12.5 / 12.5');
    assert.equal(rows[3][3], '12.0 / 12.0');
  });

  it('withholds unknown profile totals and future insulin while keeping recorded carbs', function () {
    for (const [day, options] of [['2025-01-01', {profiles: []}], ['2099-01-01', {}]]) {
      render([day], options, {[day]: {dailyCarbs: 30}});
      assert.equal(env.document.querySelector('.daily-insulin-total').textContent, '—');
      assert.equal(env.document.querySelector('.daily-carbs-total').textContent, '30 g');
    }
  });

  it('supports default (non-modern) theme rendering without errors', function () {
    render(['2025-01-01'], { theme: '2014' });
    const chart = env.document.querySelector('#weektoweekchart-2025-01-01-2025-01-01');
    assert.ok(chart.querySelector('b'));
    assert.equal(chart.querySelector('.daily-chart-header'), null);
  });
});
