'use strict';

const assert = require('assert/strict');
const moment = require('moment-timezone');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const domGlobals = require('./fixtures/dom-globals');

const HOUR = 60 * 60 * 1000;
const DAY1 = '2025-01-01';
const DAY2 = '2025-01-02';
const START = { [DAY1]: Date.parse(DAY1 + 'T00:00:00.000Z'), [DAY2]: Date.parse(DAY2 + 'T00:00:00.000Z') };
// Each day has readings at 00:00 and 23:55, which set the chart's time axis.
const LAST_READING = 23 * HOUR + 55 * 60 * 1000;
const WIDTH = 800;
const PADDING_LEFT = 35;
const PLOT_WIDTH = WIDTH - PADDING_LEFT - 22;

function xAt (day, hours) {
  return PADDING_LEFT + hours * HOUR / LAST_READING * PLOT_WIDTH;
}

function event (eventType, day, hours, minutes, fields) {
  return Object.assign({ eventType: eventType, mills: START[day] + hours * HOUR, duration: minutes }, fields);
}

describe('scheduled profile targets', function () {
  const targets = require('../lib/report/profile-targets');
  const noon = START[DAY1] + 12 * HOUR;
  const row = (value, time = '00:00') => ({time, value});
  function ranges (day, rows, switches = [], display = 'mg/dl') {
    const model = require('../lib/profilefunctions')(rows, {moment});
    model.updateTreatments(switches, [], []);
    return targets(model, day, +day.clone().add(1, 'day'), display);
  }

  it('keeps changes to each limit, switch expiry and the original units across records', function () {
    const base = {timezone: 'UTC', units: 'mg/dL', target_low: [row(90), row(99, '11:07')], target_high: [row(108)]};
    const alt = {...base, target_low: [row(120)], target_high: [row(120)]};
    const record = {startDate: DAY1 + 'T01:00:00Z', defaultProfile: 'Base', store: {Base: base, Alt: alt}};
    const later = {...record, startDate: new Date(noon + HOUR), store: {Base: {
      timezone: 'UTC', units: 'mmol/L', target_low: [row(5)], target_high: [row(6.2)]
    }}};
    const result = ranges(moment.utc(DAY1), [later, record], [{profile: 'Alt', mills: noon, duration: 30}], 'mmol');
    assert.deepEqual(result.map(b => [b.start, b.low, b.high]), [
      [START[DAY1] + HOUR, 5, 6], [noon - 53 * 60000, 5.5, 6], [noon, 6.7, 6.7],
      [noon + HOUR / 2, 5.5, 6], [noon + HOUR, 5, 6.2]
    ]);
    assert.equal(result.at(-1).end, START[DAY2]);
  });

  it('respects repeated wall times in the historical timezone', function () {
    const day = moment.tz('2025-11-02', 'America/New_York');
    const record = {startDate: DAY1, units: 'mmol', timezone: 'America/New_York',
      target_low: [row(5), row(6, '01:30')], target_high: [row(7)]};
    const result = ranges(day, [record]);
    assert.deepEqual(result.map(b => [(b.start - day) / HOUR, b.low]), [[0, 90], [1.5, 108], [2, 90], [2.5, 108]]);
    assert.equal(result.at(-1).end - day, 25 * HOUR);
  });

  it('does not guess unavailable, future or invalid targets', function () {
    for (const fields of [{}, {units: 'unknown'}, {units: 'mg/dl', startDate: DAY2}, {units: 'mg/dl', target_high: []},
      {units: 'mg/dl', target_low: [row(160)]}, {units: 'mg/dl', target_high: [row('110mg')]}]) {
      assert.deepEqual(ranges(moment.utc(DAY1), [{startDate: DAY1, target_low: [row(90)], target_high: [row(110)], ...fields}]), []);
    }
  });
});

describe('day-to-day report: events with a duration', function () {
  let env;
  let state;
  let priorD3;

  beforeEach(function () {
    priorD3 = global.d3;
    global.d3 = require('./fixtures/d3');
    delete global.window;
    delete global.document;
    env = createSecureDOM('<!DOCTYPE html><html><body><div id="daytodaycharts"></div></body></html>');
    state = domGlobals.installDomGlobals(env);
    env.window.moment = moment;
    // jsdom has no SVG layout; the empty temp-basal label measures zero.
    env.window.SVGElement.prototype.getBBox = () => ({x: 0, y: 0, width: 0, height: 0});
  });

  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/daytoday')];
    if (priorD3 === undefined) delete global.d3;
    else global.d3 = priorD3;
    domGlobals.restoreDomGlobals(state);
  });

  // Mirrors reportclient: each shown day holds the treatments that start on it, and
  // datastorage.treatments holds every loaded day, including the day before the first.
  function render (days, treatments, options, readings) {
    const mmol = options && options.units === 'mmol';
    const createProfile = require('../lib/profilefunctions');
    const basal = options && options.basalRate !== undefined ? [{time: '00:00', value: options.basalRate}] :
      [{time: '00:00', value: .5}, {time: '12:00', value: .8}];
    const record = {startDate: '2020-01-01T00:00:00Z', defaultProfile: 'Default', store: {Default: {timezone: 'UTC', basal}}};
    const profile = createProfile(structuredClone([record]), {moment});
    env.window.Nightscout = {
      client: {
        plugins: () => ({ isDeviceStatusAvailable: () => false })
        , profilefunctions: profile
        , sbx: { data: { profile: profile } }
        , settings: { timeFormat: 24, units: mmol ? 'mmol' : 'mg/dl', theme: (options && options.theme) || '2014' }
        , ticks: () => []
        , tooltip: global.d3.select(env.document.body).append('div')
        , translate: value => value
        , utils: { scaleMgdl: value => mmol ? value / 18.0182 : value, roundBGForDisplay: value => mmol ? Number(value).toFixed(1) : Math.round(value), toRoundedStr: value => String(value) }
      }
      , predictions: { offset: 0 }
      , report_plugins: {
        consts: { SCALE_LOG: 'log' }
        , utils: { localeDate: value => value, scaledTreatmentBG: () => 100 }
      }
    };
    const datastorage = {
      alldays: days.length
      , combobolusTreatments: []
      , devicestatus: []
      , profiles: (options && options.reportProfiles || [{}]).map(fields => Object.assign(structuredClone(record), fields))
      , profileSwitchTreatments: []
      , tempbasalTreatments: options && options.tempBasalRate !== undefined ? days.map(day => ({mills: START[day], duration: 1440, absolute: options.tempBasalRate})) : []
      , treatments: treatments.slice().sort((a, b) => a.mills - b.mills)
    };
    days.forEach(function (day) {
      datastorage[day] = {
        dailyCarbs: 0
        , dailyFat: 0
        , dailyProtein: 0
        , devicestatus: []
        , sgv: readings || [0, LAST_READING].map(offset => ({
          color: 'green', date: new Date(START[day] + offset), mills: START[day] + offset, sgv: 120, type: 'sgv'
        }))
        , treatments: treatments.filter(t => t.mills >= START[day] && t.mills < START[day] + 24 * HOUR)
      };
    });

    require('../lib/report_plugins/daytoday')().report(datastorage, days, Object.assign({
      basal: false, bgcheck: false, carbs: false, cob: false, food: false, height: 250, insulin: false
      , insulindistribution: false, iob: false, maxCarbsValue: 20, maxDailyCarbsValue: 1, maxInsulinValue: 1
      , notes: true, openAps: false, othertreatments: false, predicted: false, raw: false, scale: 'linear'
      , targetHigh: 180, targetLow: 80, width: WIDTH
    }, options));
  }

  function sensor (minutes, value = 120, fields = {}) {
    return Object.assign({type: 'sgv', color: 'green', sgv: value, date: new Date(START[DAY1] + minutes * 60000)}, fields);
  }

  it('smooths sensor readings without joining raw values, fingersticks or missing intervals', function () {
    const readings = [sensor(0), sensor(5, 130), sensor(10, 140), sensor(30, 150), sensor(35, 160),
      sensor(15, 145, {type: 'rawbg', color: 'gray'}), sensor(20, 130, {type: 'mbg', color: 'red'})];
    render([DAY1], [], {}, readings);
    const paths = Array.from(env.document.querySelectorAll('.daytoday-glucose-line'));
    assert.equal(paths.length, 2);
    assert.match(paths[0].getAttribute('d'), /C/, 'uses a smooth trend curve');
    assert.deepEqual(paths.map(path => path.__data__.points.map(point => point.mills)),
      [[0, 5, 10], [30, 35]].map(minutes => minutes.map(minute => START[DAY1] + minute * 60000)));
    assert.ok(paths.every(path => path.getAttribute('stroke') === '#348165'));
    assert.ok(paths.every(path => path.__data__.points.every(point => point.reading.type === 'sgv')));
  });

  for (const units of ['mg/dl', 'mmol']) {
    it('shows the original reading and time on hover in ' + units, function () {
      const value = units === 'mmol' ? 6.7 : 121;
      render([DAY1], [], {units}, [sensor(0, value), sensor(5, value), sensor(10, value)]);
      const sample = env.document.querySelectorAll('.daytoday-glucose-sample')[1];
      sample.dispatchEvent(new env.window.MouseEvent('mouseover', {bubbles: true, clientX: 200, clientY: 100}));
      const tooltip = env.document.querySelector('.daytoday-reading-tooltip');
      assert.equal(tooltip.querySelector('.daily-tooltip-glucose strong').textContent, value + (units === 'mmol' ? ' mmol/L' : ' mg/dL'));
      assert.ok(tooltip.textContent.includes('00:05'));
      assert.equal(tooltip.style.display, 'block');
      assert.equal(sample.getAttribute('fill'), '#fff');
      sample.dispatchEvent(new env.window.MouseEvent('mouseout', {bubbles: true}));
      assert.equal(tooltip.style.display, 'none');
      assert.equal(sample.getAttribute('fill'), 'transparent');
    });
  }

  for (const theme of ['2014', 'immersive']) {
    for (const openAps of [false, true]) {
      it('keeps connected reading targets invisible before and after hover in ' + theme + ' with OpenAPS ' + openAps, function () {
        const openaps = {suggested: {reason: 'Synthetic OpenAPS reason', mealAssist: 'Synthetic meal assist'}};
        const readings = [sensor(0), sensor(5, 121, {openaps}), sensor(10)];
        const options = {theme, openAps};
        render([DAY1], [], options, readings);
        const samples = Array.from(env.document.querySelectorAll('.daytoday-glucose-sample'));
        function assertInvisible (sample) {
          assert.equal(sample.getAttribute('fill'), 'transparent');
          assert.equal(Number(sample.getAttribute('stroke-width')), 0);
          assert.equal(Number(sample.getAttribute('r')), 6, 'retains the larger hover target');
        }
        samples.forEach(assertInvisible);

        const sample = samples[1];
        sample.dispatchEvent(new env.window.MouseEvent('mouseover', {bubbles: true, clientX: 200, clientY: 100}));
        assert.equal(sample.getAttribute('fill'), '#fff');
        assert.ok(Number(sample.getAttribute('stroke-width')) > 0, 'the selected reading remains highlighted');
        const tooltip = env.document.querySelector('.daytoday-reading-tooltip');
        assert.equal(tooltip.style.display, 'block');
        assert.equal(tooltip.querySelector('.daily-tooltip-glucose strong').textContent, '121 mg/dL');
        assert.equal(tooltip.textContent.includes(openaps.suggested.reason), openAps);
        assert.equal(tooltip.textContent.includes(openaps.suggested.mealAssist), openAps);
        sample.dispatchEvent(new env.window.MouseEvent('mouseout', {bubbles: true}));
        assert.equal(tooltip.style.display, 'none');
        samples.forEach(assertInvisible);

        render([DAY1], [], options, readings);
        Array.from(env.document.querySelectorAll('.daytoday-glucose-sample')).forEach(assertInvisible);
      });
    }

    it('retains visible isolated, raw and fingerstick markers with OpenAPS in ' + theme, function () {
      const openaps = {suggested: {reason: 'Synthetic OpenAPS reason'}};
      render([DAY1], [], {theme, openAps: true, raw: true}, [
        sensor(0), sensor(5), sensor(30, 140, {openaps}),
        sensor(15, 130, {type: 'rawbg', color: 'gray'}), sensor(20, 125, {type: 'mbg', color: 'red'})
      ]);
      const markers = Array.from(env.document.querySelectorAll('#daytodaychart-' + DAY1 + ' circle'));
      for (const [type, fill, strokeWidth] of [['sgv', 'green', 1], ['rawbg', 'gray', 0], ['mbg', 'red', 2]]) {
        const marker = markers.find(node => node.__data__ && node.__data__.type === type &&
          (type !== 'sgv' || node.__data__.openaps));
        assert.ok(marker, type + ' marker exists');
        assert.equal(marker.getAttribute('fill'), fill);
        assert.equal(Number(marker.getAttribute('stroke-width')), strokeWidth);
      }
    });
  }

  for (const units of ['mg/dl', 'mmol']) {
    it('tracks the nearest reading from empty plot space in ' + units, function () {
      const values = units === 'mmol' ? [5.5, 6.7, 7.8] : [100, 121, 140];
      render([DAY1], [], {units}, [sensor(0, values[0]), sensor(5, values[1]), sensor(10, values[2])]);
      const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
      const focus = svg.querySelector('.daytoday-glucose-focus');
      // Move well above the glucose curve, halfway through the time axis.
      svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: PADDING_LEFT + PLOT_WIDTH / 2, clientY: 25}));
      const tooltip = env.document.querySelector('.daytoday-reading-tooltip');
      assert.equal(tooltip.style.display, 'block');
      assert.equal(tooltip.querySelector('.daily-tooltip-glucose strong').textContent, values[1] + (units === 'mmol' ? ' mmol/L' : ' mg/dL'));
      assert.ok(tooltip.textContent.includes('00:05'));
      assert.equal(focus.style.display, '');
      assert.equal(Number(focus.querySelector('circle').getAttribute('cx')), PADDING_LEFT + PLOT_WIDTH / 2);
      svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: PADDING_LEFT + PLOT_WIDTH * .85, clientY: 25}));
      assert.ok(tooltip.textContent.includes('00:10'), 'moves to the nearest sample by time');
      svg.dispatchEvent(new env.window.MouseEvent('mouseleave'));
      assert.equal(tooltip.style.display, 'none');
      assert.equal(focus.style.display, 'none');
    });
  }

  it('keeps modern basal rates on their own axis and retains exact treatment amounts and totals', function () {
    const readings = [sensor(0, 100), sensor(5, 121), sensor(10, 140)];
    const original = JSON.stringify(readings);
    render([DAY1], [event('Meal Bolus', DAY1, 5 / 60, 0, {insulin: 2, carbs: 25})],
      {theme: 'immersive', basal: true, insulin: true, carbs: true, insulindistribution: true}, readings);
    const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
    assert.ok(svg.querySelector('.daily-basal-axis'));
    assert.ok(svg.querySelector('.daily-glucose-wash'));
    assert.equal(svg.querySelector('.daily-treatment-carbs text').textContent, '25 g');
    assert.equal(svg.querySelector('.daily-treatment-bolus text').textContent, '2 U');
    assert.equal(env.document.querySelector('.daily-insulin-total').textContent, '17.6');
    const legend = env.document.querySelector('.daily-insulin-legend').textContent;
    assert.ok(legend.includes('15.6 U')); assert.ok(legend.includes('2.0 U'));
    assert.equal(JSON.stringify(readings), original, 'presentation leaves the sensor readings untouched');
    const basalTicks = Array.from(svg.querySelectorAll('.daily-basal-axis .tick')).map(node => Number(node.getAttribute('transform').match(/,([^)]*)/)[1]));
    const glucoseTicks = Array.from(svg.querySelectorAll('.y.axis .tick')).map(node => Number(node.getAttribute('transform').match(/,([^)]*)/)[1]));
    // Axis fixture supplies no glucose ticks; the basal track still starts below the 260px glucose plot.
    assert.ok(basalTicks.every(y => y > 260));
    assert.equal(glucoseTicks.length, 0);
  });

  it('keeps basal totals independent of whether the basal chart is shown', function () {
    for (const basal of [true, false]) {
      render([DAY1], [], {basal, tempBasalRate: 1, insulindistribution: true});
      assert.equal(env.document.querySelector('.daily-insulin-total').textContent, '24.0');
      assert.match(env.document.querySelector('#daytodaycharts').textContent, /TDD average:\s*24\.0U/);
      assert.match(env.document.querySelector('#daytodaycharts').textContent, /Basal average:\s*100%/);
    }
  });

  it('renders profile-switch boundaries when historical profile records are unavailable', function () {
    render([DAY1], [event('Profile Switch', DAY1, 6, 60, {profile: 'Exercise'})], {reportProfiles: []});
    assert.ok(env.document.querySelector('#daytodaycharts').textContent.includes('Not available'));
  });

  it('includes only days with profile history in the stated denominator', function () {
    for (const theme of ['2014', 'immersive']) {
      for (const reportProfiles of [[], [{startDate: DAY2 + 'T00:00:00Z'}]]) {
        render([DAY1, DAY2], [], {theme, reportProfiles, insulindistribution: true});
        const report = env.document.querySelector('#daytodaycharts');
        assert.equal(report.querySelector('.daily-insulin-total').textContent, '—');
        assert.ok(!report.textContent.includes('NaN'), report.textContent);
        if (reportProfiles.length) {
          assert.match(report.textContent, /TDD average:\s*15\.6U/);
          assert.match(report.textContent, /Basal average:\s*100%/);
          assert.match(report.textContent, /1\/2 days/);
        } else {
          assert.match(report.textContent, /TDD average:\s*—/);
          assert.match(report.textContent, /Basal average:\s*—/);
          assert.match(report.textContent, /0\/2 days/);
        }
        assert.match(report.textContent, /Carbs average:\s*0g/);
      }
    }
  });

  for (const units of ['mg/dl', 'mmol']) {
    it('combines glucose, basal and all nearby treatments in ' + units, function () {
      const value = units === 'mmol' ? 6.7 : 121;
      render([DAY1], [
        event('Meal Bolus', DAY1, 4 / 60, 0, {insulin: 2, carbs: 25, notes: '<img src=x onerror=alert(1)>'}),
        event('Temp Basal', DAY1, 8 / 60, 30, {absolute: 0}),
        event('Meal Bolus', DAY1, 20 / 60, 0, {insulin: 99})
      ], {units, theme: 'immersive', basal: true, insulin: true, carbs: true}, [sensor(0, value), sensor(5, value), sensor(10, value)]);
      const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
      const x = Number(svg.querySelectorAll('.daytoday-glucose-sample')[1].getAttribute('cx'));
      svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: 60}));
      const tooltip = env.document.querySelector('.daytoday-reading-tooltip');
      assert.equal(tooltip.querySelector('.daily-tooltip-glucose strong').textContent, value + (units === 'mmol' ? ' mmol/L' : ' mg/dL'));
      assert.equal(tooltip.querySelector('.daily-tooltip-basal strong').textContent, '0.5 U/h');
      assert.equal(tooltip.querySelectorAll('li').length, 2);
      assert.ok(tooltip.querySelector('li span').textContent.includes('2 U · 25 g'));
      assert.equal(tooltip.querySelectorAll('li span')[1].textContent, '0 U/h · 30 min');
      assert.ok(!tooltip.textContent.includes('99 U'));
      assert.equal(tooltip.querySelector('img'), null, 'treatment notes are text, not executable markup');
      assert.equal(svg.querySelectorAll('.daily-treatment.is-selected').length, 2);
      assert.equal(svg.querySelector('.daily-basal-focus').style.display, '');
      svg.dispatchEvent(new env.window.MouseEvent('mouseleave'));
      assert.equal(svg.querySelectorAll('.daily-treatment.is-selected').length, 0);
    });
  }

  it('selects the new basal rate at a rate boundary and displays suspension as zero', function () {
    for (const basalRate of [undefined, 0]) {
      render([DAY1], [], {basal: true, basalRate}, [sensor(0), sensor(720), sensor(1435)]);
      const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
      const x = Number(svg.querySelectorAll('.daytoday-glucose-sample')[1].getAttribute('cx'));
      svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: 25}));
      const tooltip = Array.from(env.document.querySelectorAll('.daytoday-reading-tooltip')).at(-1);
      assert.equal(tooltip.querySelector('.daily-tooltip-basal strong').textContent, basalRate === 0 ? '0 U/h' : '0.8 U/h');
      assert.ok(tooltip.textContent.includes('No nearby treatments'));
    }
  });

  it('shows treatments and basal when the day has no sensor readings', function () {
    render([DAY1], [event('Meal Bolus', DAY1, 5 / 60, 0, {insulin: 2})],
      {theme: 'immersive', basal: true, insulin: true},
      [sensor(0, 40, {type: 'rawbg', color: 'transparent'}), sensor(1440, 40, {type: 'rawbg', color: 'transparent'})]);
    const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
    const x = Number(svg.querySelector('.daily-treatment-bolus circle').getAttribute('cx'));
    svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: x, clientY: 60}));
    const tooltip = env.document.querySelector('.daytoday-reading-tooltip');
    assert.ok(tooltip.textContent.includes('No glucose reading'));
    assert.equal(tooltip.querySelector('li span').textContent, '2 U');
    assert.equal(tooltip.querySelector('.daily-tooltip-basal strong').textContent, '0.5 U/h');
  });

  it('keeps tooltip height fixed while following horizontal pointer movement', function () {
    render([DAY1], [], {theme: 'immersive', basal: true}, [sensor(0), sensor(5), sensor(10)]);
    const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
    svg.getBoundingClientRect = () => ({left: 0, top: 100});
    Object.defineProperty(env.document.documentElement, 'clientWidth', {configurable: true, value: 1200});
    const tooltip = env.window.Nightscout.client.tooltip.node();
    let height = 100;
    tooltip.getBoundingClientRect = () => ({width: 240, height});
    svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: 300, clientY: 160}));
    const top = tooltip.style.top, left = Number.parseFloat(tooltip.style.left);
    height = 500;
    svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: 500, clientY: 300}));
    assert.equal(tooltip.style.top, top, 'vertical position ignores pointer Y and tooltip height');
    assert.equal(Number.parseFloat(tooltip.style.left) - left, 200);
  });

  it('keeps the first reading selectable at the rounded plot boundary', function () {
    render([DAY1], [], {basal: true}, [sensor(0), sensor(5), sensor(10)]);
    const svg = env.document.querySelector('#daytodaychart-' + DAY1 + ' svg');
    svg.dispatchEvent(new env.window.MouseEvent('mousemove', {bubbles: true, clientX: PADDING_LEFT - .5, clientY: 25}));
    const tooltip = env.document.querySelector('.daytoday-reading-tooltip');
    assert.equal(tooltip.style.display, 'block');
    assert.ok(tooltip.textContent.includes('00:00'));
  });

  function bands (day) {
    const svg = env.document.querySelector('#daytodaychart-' + day + ' svg');
    return Array.from(svg.querySelectorAll('rect.daily-duration'))
      .map(rect => ({
        fill: rect.getAttribute('fill')
        , x: Number(rect.getAttribute('x'))
        , end: Number(rect.getAttribute('x')) + Number(rect.getAttribute('width'))
      }));
  }

  function label (day, text) {
    const node = Array.from(env.document.querySelectorAll('#daytodaychart-' + day + ' svg text'))
      .find(candidate => candidate.textContent === text);
    return node && Number(node.getAttribute('x'));
  }

  function assertNear (actual, expected, message) {
    assert.ok(Math.abs(actual - expected) < 1e-6, message + ' (x ' + actual + ', should be ' + expected + ')');
  }

  for (const scale of ['linear', 'log']) {
    it('separates exercise labels and identifies uncaptioned events on ' + scale + ' charts', function () {
      render([DAY1], [
        event('Exercise', DAY1, 4, 60, {notes: 'Run'}),
        event('Temporary Target', DAY1, 10, 90, {targetBottom: 108, targetTop: 144}),
        event('Pump Disconnect', DAY1, 13, 20)
      ], {othertreatments: true, units: 'mmol', scale});
      const band = env.document.querySelector('rect.daily-duration');
      const labelNode = env.document.querySelector('text.daily-duration-label');
      assert.equal(labelNode.textContent, 'Run');
      assert.ok(+labelNode.getAttribute('y') >= +band.getAttribute('y') + +band.getAttribute('height') - 0.01);
      assert.ok(label(DAY1, 'Temporary Target 6.0–8.0 mmol/L'));
      assert.ok(label(DAY1, 'Pump Disconnect'));
    });
  }

  it('draws an event that crosses midnight on both days, clipped to each day', function () {
    render([DAY1, DAY2], [event('Exercise', DAY1, 22, 240, { notes: 'Walk' })]);

    const first = bands(DAY1);
    const second = bands(DAY2);
    assert.equal(first.length, 1, 'bands on the day the event starts');
    assert.equal(second.length, 1, 'bands on the day after');

    assertNear(first[0].x, xAt(DAY1, 22), 'first day band start');
    assertNear(first[0].end, xAt(DAY1, 24), 'first day band ends at midnight');
    assertNear(label(DAY1, 'Walk'), xAt(DAY1, 23), 'first day label centred on 22:00 to 24:00');

    assertNear(second[0].x, xAt(DAY2, 0), 'second day band starts at midnight');
    assertNear(second[0].end, xAt(DAY2, 2), 'second day band ends when the event ends');
    assertNear(label(DAY2, 'Walk'), xAt(DAY2, 1), 'second day label centred on 00:00 to 02:00');
  });

  it('draws every band type on a day shown alone when the event began the day before', function () {
    render([DAY2], [
      event('Temporary Override', DAY1, 21.5, 270, { reason: 'Override' })
      , event('Note', DAY1, 22.5, 210, { notes: 'Note' })
      , event('OpenAPS Offline', DAY1, 23, 180, { notes: 'Offline' })
      , event('Temporary Target', DAY1, 23.5, 150, { notes: 'Target', targetTop: 140, targetBottom: 140 })
    ], { othertreatments: true });

    const drawn = bands(DAY2);
    assert.deepEqual(drawn.map(band => band.fill), ['black', 'Salmon', 'Brown', 'black']);
    drawn.forEach(function (band) {
      assertNear(band.x, xAt(DAY2, 0), band.fill + ' band starts at midnight');
      assertNear(band.end, xAt(DAY2, 2), band.fill + ' band ends when the event ends');
    });
    ['Override', 'Note', 'Offline', 'Target'].forEach(function (text) {
      assertNear(label(DAY2, text === 'Target' ? 'Target 140 mg/dL' : text), xAt(DAY2, 1), text + ' label centred on 00:00 to 02:00');
    });
  });

  it('leaves same-day events unchanged and carries over only what is drawn as a band', function () {
    render([DAY1, DAY2], [
      event('Exercise', DAY1, 14, 60, { notes: 'Same day' })
      , event('Note', DAY1, 22, 240, { notes: 'Hidden note' })
      , event('Temp Basal', DAY1, 22, 240, { absolute: 0.5 })
      , event('Combo Bolus', DAY1, 22, 240, { insulin: 1, relative: 1 })
      , event('Profile Switch', DAY1, 22, 240, { profile: 'Night' })
      , event('Carb Correction', DAY1, 22, 240, { carbs: 20 })
    ], { notes: false, othertreatments: true });

    assert.deepEqual(bands(DAY1).map(band => band.fill), ['Violet']);
    assertNear(bands(DAY1)[0].x, xAt(DAY1, 14), 'same-day band start');
    assertNear(bands(DAY1)[0].end, xAt(DAY1, 15), 'same-day band end');
    assertNear(label(DAY1, 'Same day'), xAt(DAY1, 14.5), 'same-day label');
    assert.deepEqual(bands(DAY2), []);
    assert.equal(label(DAY2, 'Hidden note'), undefined);
  });

  for (const basal of [true, false]) {
    it('shows only complete days in insulin averages with the basal layer ' + basal, function () {
      const marker = (hours, state) => event('Note', DAY1, hours, 0, {basalDelivery: {version: 1, stream: 'x', state}});
      render([DAY1, DAY2], [marker(3, 'interrupted'), marker(4, 'resumed'), event('Bolus', DAY1, 5, 0, {insulin: 2})],
        {basal, basalRate: 1, insulindistribution: true, notes: false});
      const report = env.document.querySelector('#daytodaycharts');
      assert.deepEqual(Array.from(report.querySelectorAll('.daily-insulin-total'), node => node.textContent), ['—', '24.0']);
      assert.equal(report.querySelector('.daily-bolus-only').textContent, 'Bolus 2.0 U');
      assert.match(report.textContent, /TDD average:\s*24\.0U/);
      assert.match(report.textContent, /1\/2 days/);
      if (basal) {
        assert.equal(report.querySelector('.basalline').getAttribute('d').match(/M/g).length, 2);
        assert.equal(report.querySelector('.notempline').getAttribute('d').match(/M/g).length, 1);
      }
    });
  }
});
