'use strict';

const assert = require('assert/strict');
const moment = require('moment-timezone');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const domGlobals = require('./fixtures/dom-globals');

const TIMEZONE = 'Europe/Oslo';
const DAY = '2026-10-01';
const NEXT_DAY = '2026-10-02';
const FIVE_MINUTES = 5 * 60 * 1000;
const PLOT_START = Date.parse(DAY + 'T00:00:00.000Z');
const DOM_GLOBALS = ['window', 'document', 'navigator', '$', 'jQuery'];

describe('Loopalyzer report glucose chart', function () {
  let env;
  let state;
  let previousGlobals;
  let previousNow;
  let previousZone;

  beforeEach(function () {
    previousGlobals = Object.fromEntries(DOM_GLOBALS.map(function (name) {
      return [name, Object.getOwnPropertyDescriptor(global, name)];
    }));
    previousNow = moment.now;
    previousZone = moment.defaultZone && moment.defaultZone.name;
    // The report overlays historical days on today's axis. Freeze that axis on
    // a normal UTC day, independent of the CI host's date and timezone.
    moment.now = () => PLOT_START + 12 * 60 * 60 * 1000;
    moment.tz.setDefault('UTC');
    delete require.cache[require.resolve('../lib/report_plugins/loopalyzer')];
    env = createSecureDOM();
    state = domGlobals.installDomGlobals(env);
    env.window.moment = moment;
  });

  afterEach(function () {
    delete require.cache[require.resolve('../lib/report_plugins/loopalyzer')];
    domGlobals.restoreDomGlobals(state);
    DOM_GLOBALS.forEach(function (name) {
      if (previousGlobals[name]) Object.defineProperty(global, name, previousGlobals[name]);
      else delete global[name];
    });
    moment.now = previousNow;
    moment.tz.setDefault(previousZone);
  });

  function reading (day, offset, value) {
    return {
      displayTime: new Date(moment.tz(day, TIMEZONE).valueOf() + offset)
      , sgv: value, bgValue: value
    };
  }

  function render (records, days) {
    const $ = env.window.$;
    const ctx = {
      moment: moment
      , settings: require('../lib/settings')()
      , language: require('../lib/language')()
    };
    ctx.settings.units = 'mg/dl';
    const profile = require('../lib/profilefunctions')([{
      defaultProfile: 'Default', startDate: '1980-01-01'
      , store: { Default: {
        timezone: TIMEZONE, units: 'mg/dl', dia: 3, carbs_hr: 30
        , basal: [{ time: '00:00', value: 1 }]
        , sens: [{ time: '00:00', value: 50 }]
        , carbratio: [{ time: '00:00', value: 10 }]
        , target_low: [{ time: '00:00', value: 90 }]
        , target_high: [{ time: '00:00', value: 120 }]
      } }
    }], ctx);
    const plugins = {
      iob: require('../lib/plugins/iob')(ctx)
      , cob: require('../lib/plugins/cob')(ctx)
    };
    const client = {
      settings: ctx.settings, sbx: { data: { profile: profile } }
      , plugins: name => plugins[name], translate: value => value
    };
    env.window.Nightscout = {
      client: client
      , report_plugins: { utils: { localeDate: value => value } }
    };
    const report = require('../lib/report_plugins/loopalyzer')();
    $('body').empty().append(report.html(client));
    const plots = [];
    // Only canvas drawing is replaced: use the real report, slotting,
    // averaging, profile and IOB/COB implementations.
    report.plot = function (selector, spec) {
      if (selector === '#loopalyzer-bg') plots.push(spec.series);
    };
    // As in reportclient, statsrecords contain only the selected local days;
    // newest-first input also exercises the report's chronological ordering.
    const selected = records.filter(function (record) {
      return days.includes(moment(record.displayTime).tz(TIMEZONE).format('YYYY-MM-DD'));
    }).slice().sort((a, b) => b.displayTime - a.displayTime);
    report.report({
      allstatsrecords: selected, alldays: days.length, profiles: [], treatments: []
      , devicestatus: [], profileSwitchTreatments: [], tempbasalTreatments: [], combobolusTreatments: []
    }, days, { units: 'mg/dl', targetLow: 80, targetHigh: 180 });

    assert.equal(plots.length, 1, 'one glucose chart was rendered');
    const glucose = plots[0].find(series => series.id === 'glucose');
    assert.ok(glucose, 'the rendered chart includes the glucose series');
    assert.equal(glucose.type, 'line');
    assert.equal(glucose.data.length, 288);
    glucose.data.forEach(function (point, index) {
      assert.equal(point[0].getTime(), PLOT_START + index * FIVE_MINUTES);
    });
    return glucose.data.map(point => point[1]);
  }

  it('plots the issue #6236 readings at their expected times', function () {
    const records = [
      [1602547500286.0908, 72], [1602547800601.2769, 81], [1602548100006.845, 82]
      , [1602548399978.8152, 77], [1602548700313.8928, 75], [1602549000395.83, 76]
      , [1602549300030.324, 77]
    ].map(function (entry) {
      return { displayTime: new Date(entry[0]), sgv: entry[1], bgValue: entry[1] };
    });

    const values = render(records, ['2020-10-13']);
    // These timestamps are local 02:05 through 02:35 in Europe/Oslo.
    assert.deepEqual(values.slice(25, 32), [72, 81, 82, 77, 75, 76, 77]);
    assert.equal(values.filter(Number.isFinite).length, 7);
  });

  it('plots a genuine missing sample as a gap at its actual time', function () {
    const records = [0, 1, 3, 4].map(function (slot, index) {
      return reading(DAY, slot * FIVE_MINUTES + 200, 100 + index);
    });

    const values = render(records, [DAY]);
    assert.deepEqual(values.slice(0, 5), [100, 101, NaN, 102, 103]);
    assert.equal(values.filter(Number.isFinite).length, 4);
  });

  it('keeps the plotted midnight samples unchanged when adjacent days are selected', function () {
    const records = [reading(DAY, 288 * FIVE_MINUTES - 200, 80), reading(NEXT_DAY, 200, 200)];
    const firstAlone = render(records, [DAY]);
    const nextAlone = render(records, [NEXT_DAY]);
    const together = render(records, [NEXT_DAY, DAY]);

    assert.ok(Number.isNaN(firstAlone[0]));
    assert.equal(firstAlone[287], 80);
    assert.equal(nextAlone[0], 200);
    assert.ok(Number.isNaN(nextAlone[287]));
    assert.equal(together[0], nextAlone[0]);
    assert.equal(together[287], firstAlone[287]);
    assert.equal(together.filter(Number.isFinite).length, 2);
  });

  it('does not plot a next-day sample in the previous day\'s missing final interval', function () {
    const records = [];
    for (let i = 0; i < 287; i++) records.push(reading(DAY, i * FIVE_MINUTES + 200, 100));
    records.push(reading(NEXT_DAY, 200, 240));

    const firstAlone = render(records, [DAY]);
    const together = render(records, [NEXT_DAY, DAY]);
    assert.ok(Number.isNaN(firstAlone[287]));
    assert.ok(Number.isNaN(together[287]));
    // Overlapping times are intentionally averaged; a missing final time is not filled.
    assert.equal(together[0], 170);
    assert.equal(together.filter(Number.isFinite).length, 287);
  });

  describe('DST transition days (#8156)', function () {
    function renderAllCharts (overrides, days, enablePredictions, extraOptions) {
      extraOptions = extraOptions || {};
      const $ = env.window.$;
      const ctx = {
        moment: moment
        , settings: require('../lib/settings')()
        , language: require('../lib/language')()
      };
      ctx.settings.units = 'mg/dl';
      const utils = require('../lib/utils')(ctx);
      const profile = require('../lib/profilefunctions')([{
        defaultProfile: 'Default', startDate: '1980-01-01'
        , store: { Default: {
          timezone: extraOptions.timezone || TIMEZONE, units: 'mg/dl', dia: 3, carbs_hr: 30
          , basal: [{ time: '00:00', value: 1 }]
          , sens: [{ time: '00:00', value: 50 }]
          , carbratio: [{ time: '00:00', value: 10 }]
          , target_low: [{ time: '00:00', value: 90 }]
          , target_high: [{ time: '00:00', value: 120 }]
        } }
      }], ctx);
      const plugins = {
        iob: require('../lib/plugins/iob')(ctx)
        , cob: require('../lib/plugins/cob')(ctx)
      };
      const client = {
        settings: ctx.settings, utils: utils, sbx: { data: { profile: profile } }
        , plugins: name => plugins[name], translate: ctx.language.translate
      };
      env.window.Nightscout = {
        client: client
        , report_plugins: { utils: { localeDate: value => value } }
      };
      const report = require('../lib/report_plugins/loopalyzer')();
      $('body').empty().append(report.html(client));
      if (enablePredictions) {
        $('#rp_loopalyzerpredictions').prop('checked', true);
      }
      if (extraOptions.timeShift) {
        $('#rp_loopalyzertimeshift').prop('checked', true);
        $('#rp_loopalyzert1').val(extraOptions.timeShiftStart || '06:00');
        $('#rp_loopalyzert2').val(extraOptions.timeShiftEnd || '10:00');
      }
      const charts = {};
      if (!extraOptions.realPlot) {
        report.plot = function (selector, spec) {
          charts[selector] = spec;
        };
      }
      const datastorage = Object.assign({
        allstatsrecords: [], alldays: days.length, profiles: structuredClone(profile.data), treatments: []
        , devicestatus: [], profileSwitchTreatments: [], tempbasalTreatments: [], combobolusTreatments: []
      }, overrides);
      report.report(datastorage, days, { units: 'mg/dl', targetLow: 80, targetHigh: 180 });
      return charts;
    }

    it('draws all five charts as SVG with d3', function () {
      renderAllCharts({allstatsrecords: [reading(DAY, 8 * 60 * 60 * 1000, 125)]}, [DAY], false, {realPlot: true});
      for (const id of ['basal', 'bg', 'tempbasal', 'iob', 'cob']) {
        assert.equal(env.window.$('#loopalyzer-' + id + ' svg.loopalyzer-svg').length, 1, id);
      }
      assert.equal(env.window.$('#loopalyzer-cob .la-axis').length, 2, 'the last chart carries the time axis');
      assert.equal(env.window.$('#loopalyzer-basal .la-axis').length, 1);
    });

    it('uses isolated historical rates while retaining the report calendar and original profile switches', function () {
      const day = '2026-10-21', start = Date.parse(day + 'T00:00:00Z');
      const data = {
        profiles: [{startDate: '1980-01-01', defaultProfile: 'Default', store: {Default: {
          timezone: 'America/New_York', basal: [{time: '00:00', value: .5}, {time: '12:00', value: 1.5}]
        }}}],
        profileSwitchTreatments: [{mills: start + 6 * 3600000, profile: 'Exercise', duration: 60,
          profileJson: JSON.stringify({timezone: 'UTC', basal: [{time: '00:00', value: .25}]})}],
        tempbasalTreatments: [{mills: start + 6.5 * 3600000, duration: 30, absolute: 1.75}]
      };
      const original = structuredClone(data);
      const charts = renderAllCharts(data, [day], false, {timezone: 'UTC'});
      const basals = charts['#loopalyzer-basal'].series.find(series => series.id === 'basals').data;
      const temps = charts['#loopalyzer-tempbasal'].series.find(series => series.id === 'tempBasals').data;
      assert.equal(basals[0][1], 1.5);
      assert.equal(basals[5 * 12][1], .5);
      assert.equal(basals[6 * 12][1], .25);
      assert.equal(basals[16 * 12][1], 1.5);
      assert.equal(temps[6.5 * 12][1], 1.5);
      assert.deepEqual(data, original);
      const clientProfile = env.window.Nightscout.client.sbx.data.profile;
      assert.equal(clientProfile.getTimezone(), 'UTC');
      assert.equal(clientProfile.getBasal(start + 6 * 3600000), 1);
      assert.equal(clientProfile.profiletreatments.length, 0);
    });

    it('renders all charts when viewed on 23-hour and 25-hour DST days', function () {
      const bolusAt = moment.tz(DAY + 'T08:00:00', TIMEZONE).valueOf();
      const datastorage = {
        allstatsrecords: [reading(DAY, 8 * 60 * 60 * 1000, 125)]
        , treatments: [{
          eventType: 'Meal Bolus'
          , created_at: new Date(bolusAt).toISOString()
          , mills: bolusAt
          , insulin: 2
          , carbs: 30
        }]
        , tempbasalTreatments: [{
          eventType: 'Temp Basal'
          , created_at: new Date(bolusAt).toISOString()
          , mills: bolusAt
          , duration: 30
          , absolute: 1.5
        }]
      };

      ['2023-10-29', '2026-03-29'].forEach(function (viewerDay) {
        moment.tz.setDefault(TIMEZONE);
        moment.now = () => moment.tz(viewerDay + 'T12:00:00', TIMEZONE).valueOf();
        delete require.cache[require.resolve('../lib/report_plugins/loopalyzer')];

        const charts = renderAllCharts(datastorage, [DAY], false);
        const bgSeries = charts['#loopalyzer-bg'].series.find(s => s.id === 'glucose');
        const basalSeries = charts['#loopalyzer-basal'].series.find(s => s.id === 'basals');
        const tempSeries = charts['#loopalyzer-tempbasal'].series.find(s => s.id === 'tempBasals');
        const iobSeries = charts['#loopalyzer-iob'].series.find(s => s.id === 'iobs');
        const cobSeries = charts['#loopalyzer-cob'].series.find(s => s.id === 'cobs');

        [bgSeries, basalSeries, tempSeries, iobSeries, cobSeries].forEach(function (series) {
          assert.equal(series.data.length, 288);
          assert.ok(series.data.some(point => Number.isFinite(point[1])));
        });

        const axisStart = bgSeries.data[0][0].getTime();
        bgSeries.data.forEach(function (point, index) {
          assert.equal(point[0].getTime(), axisStart + index * FIVE_MINUTES);
        });
        const axisEnd = axisStart + 288 * FIVE_MINUTES;
        [charts['#loopalyzer-iob'], charts['#loopalyzer-cob']].forEach(function (chart) {
          const treatmentMarking = chart.markings.find(m => m.kind === 'treatment');
          assert.ok(treatmentMarking);
          assert.ok(treatmentMarking.x[0].getTime() >= axisStart);
          assert.ok(treatmentMarking.x[1].getTime() <= axisEnd);
        });
      });
    });

    it('uses a midnight-to-midnight axis when the viewer timezone skips midnight', function () {
      for (const [day, timezone] of [['2026-09-06', 'America/Santiago'], ['2026-04-24', 'Africa/Cairo']]) {
        moment.tz.setDefault(timezone);
        moment.now = () => Date.parse(day + 'T12:00:00Z');
        const report = require('../lib/report_plugins/loopalyzer')();
        const bins = report.getEmptyBins();
        assert.equal(bins.length, 288);
        bins.forEach((bin, index) => {
          const clock = moment(bin[0]);
          assert.equal(clock.hour() * 60 + clock.minute(), index * 5);
        });
      }
    });

    function mealAt(at) {
      return {eventType: 'Meal Bolus', created_at: at.toISOString(), mills: at.valueOf(), insulin: 2, carbs: 30};
    }

    function glucoseAt(at, value) {
      return {displayTime: at.toDate(), sgv: value, bgValue: value};
    }

    function values(charts, selector, id) {
      return charts[selector].series.find(series => series.id === id).data;
    }

    for (const [day, clock, timezone] of [
      ['2026-03-29', '08:00:00', TIMEZONE], ['2026-10-25', '08:00:00', TIMEZONE],
      ['2026-03-29', '23:30:00', TIMEZONE], ['2026-10-25', '23:30:00', TIMEZONE],
      ['2026-10-04', '08:00:00', 'Australia/Lord_Howe'], ['2026-04-05', '23:30:00', 'Australia/Lord_Howe'],
      ['2026-09-06', '01:00:00', 'America/Santiago'], ['2026-09-06', '08:00:00', 'America/Santiago'],
      ['2026-09-06', '23:30:00', 'America/Santiago']
    ]) {
      it('aligns calculated curves and markers at ' + clock + ' on ' + day + ' in ' + timezone, function () {
        const at = moment.tz(day + 'T' + clock, timezone);
        const slot = at.hour() * 12 + at.minute() / 5;
        const charts = renderAllCharts({
          allstatsrecords: [glucoseAt(at, 125)],
          treatments: [mealAt(at), mealAt(at.clone().add(1, 'day').startOf('day'))],
          tempbasalTreatments: [{eventType: 'Temp Basal', created_at: at.toISOString(), mills: at.valueOf(), duration: 30, absolute: 1.5}]
        }, [day], false, {timezone});
        const glucose = values(charts, '#loopalyzer-bg', 'glucose');
        assert.equal(glucose[slot][1], 125);
        assert.equal(values(charts, '#loopalyzer-iob', 'iobs')[slot][1], 2);
        // The existing COB model starts after the meal; check the next sample.
        const cob = values(charts, '#loopalyzer-cob', 'cobs')[slot + 1];
        assert.ok(cob[1] > 0 && cob[1] <= 30);
        assert.equal(cob[0].getTime(), glucose[slot][0].getTime() + FIVE_MINUTES);
        assert.equal(values(charts, '#loopalyzer-basal', 'basals')[slot][1], 1);
        assert.equal(values(charts, '#loopalyzer-tempbasal', 'tempBasals')[slot][1], 0.5);
        if (timezone === 'America/Santiago') {
          for (const [selector, id] of [['#loopalyzer-bg', 'glucose'], ['#loopalyzer-basal', 'basals'],
            ['#loopalyzer-tempbasal', 'tempBasals'], ['#loopalyzer-iob', 'iobs'], ['#loopalyzer-cob', 'cobs']]) {
            assert.ok(values(charts, selector, id).slice(0, 12).every(point => Number.isNaN(point[1])));
          }
        }
        for (const selector of ['#loopalyzer-iob', '#loopalyzer-cob']) {
          const markers = charts[selector].markings.filter(marking => marking.kind === 'treatment');
          assert.equal(markers.length, 1, 'exclude treatments at the next calendar boundary');
          assert.equal(markers[0].x[0].getTime(), glucose[slot][0].getTime());
        }
      });

      it('aligns uploaded status and prediction values at ' + clock + ' on ' + day + ' in ' + timezone, function () {
        const at = moment.tz(day + 'T' + clock, timezone);
        const predictedAt = at.clone().add(5, 'minutes');
        const first = moment.tz(day, timezone);
        function status(time, iob, cob, predictions) {
          return {device: 'loop://iPhone', mills: time.valueOf(), loop: {
            iob: {iob, timestamp: time.toISOString()}, cob: {cob, timestamp: time.toISOString()},
            predicted: {startDate: time.toISOString(), values: predictions}
          }};
        }
        const charts = renderAllCharts({
          allstatsrecords: [glucoseAt(at, 125)], treatments: [mealAt(at)],
          devicestatus: [status(predictedAt, 1.8, 20, [125, 130, 135]), status(first, 0.4, 0, [90, 95])]
        }, [day], true, {timezone});
        const slot = predictedAt.hour() * 12 + predictedAt.minute() / 5;
        assert.equal(values(charts, '#loopalyzer-iob', 'iobs')[slot][1], 1.8);
        assert.equal(values(charts, '#loopalyzer-cob', 'cobs')[slot][1], 20);
        const predictions = values(charts, '#loopalyzer-bg', 'predictions');
        assert.deepEqual(predictions.slice(slot, slot + 3).map(point => point[1]), [125, 130, 135]);
      });
    }

    it('keeps skipped clock times empty even when uploaded values interpolate across the jump', function () {
      const day = '2026-03-29';
      const times = ['01:50:00', '03:10:00'].map(time => moment.tz(day + 'T' + time, TIMEZONE));
      const charts = renderAllCharts({
        allstatsrecords: times.map(at => glucoseAt(at, 125)),
        devicestatus: times.map((at, index) => ({device: 'loop://iPhone', mills: at.valueOf(), loop: {
          iob: {iob: 2 - index, timestamp: at.toISOString()},
          cob: {cob: 30 - index * 10, timestamp: at.toISOString()}
        }}))
      }, [day], false);
      for (const [selector, id] of [['#loopalyzer-bg', 'glucose'], ['#loopalyzer-basal', 'basals'],
        ['#loopalyzer-tempbasal', 'tempBasals'], ['#loopalyzer-iob', 'iobs'], ['#loopalyzer-cob', 'cobs']]) {
        assert.ok(values(charts, selector, id).slice(24, 36).every(point => Number.isNaN(point[1])));
      }
      // Twenty real minutes separate 01:50 and 03:10: 03:00 is 10 minutes in.
      assert.equal(values(charts, '#loopalyzer-iob', 'iobs')[36][1], 1.5);
      assert.equal(values(charts, '#loopalyzer-cob', 'cobs')[36][1], 25);
    });

    it('keeps the earliest available repeated-hour value for uploaded and calculated curves', function () {
      const day = '2026-10-25';
      const first = moment.parseZone(day + 'T02:15:00+02:00');
      const second = moment.parseZone(day + 'T02:15:00+01:00');
      const charts = renderAllCharts({
        allstatsrecords: [glucoseAt(second, 200), glucoseAt(first, 100)],
        treatments: [mealAt(first)],
        devicestatus: [second, first].map((at, index) => ({device: 'loop://iPhone', mills: at.valueOf(), loop: {
          iob: {iob: index ? 2 : 4, timestamp: at.toISOString()},
          cob: {cob: index ? 30 : 40, timestamp: at.toISOString()}
        }}))
      }, [day], false);
      assert.equal(values(charts, '#loopalyzer-bg', 'glucose')[27][1], 100);
      assert.equal(values(charts, '#loopalyzer-iob', 'iobs')[27][1], 2);
      assert.equal(values(charts, '#loopalyzer-cob', 'cobs')[27][1], 30);
      const calculated = renderAllCharts({allstatsrecords: [], treatments: [mealAt(first)]}, [day], false);
      assert.equal(values(calculated, '#loopalyzer-iob', 'iobs')[27][1], 2);
    });

    it('aligns equal-clock meals when time-shifting a DST day together with an ordinary day', function () {
      const days = ['2026-03-29', '2026-03-30'];
      const times = days.map(day => moment.tz(day + 'T08:00:00', TIMEZONE));
      const charts = renderAllCharts({
        allstatsrecords: times.map(at => glucoseAt(at, 125)), treatments: times.map(mealAt)
      }, days, false, {timeShift: true});
      const glucose = values(charts, '#loopalyzer-bg', 'glucose');
      assert.equal(glucose[96][1], 125);
      assert.equal(glucose.filter(point => Number.isFinite(point[1])).length, 1);
      const shift = charts['#loopalyzer-bg'].markings.find(marking => marking.kind === 'timeshift');
      assert.equal(shift.x[0].getTime(), glucose[96][0].getTime());
    });

    it('shifts markers and curves together even when the average clock time is skipped by DST', function () {
      const days = ['2026-03-29', '2026-03-30'];
      const times = [moment.tz(days[0] + 'T01:30:00', TIMEZONE), moment.tz(days[1] + 'T03:30:00', TIMEZONE)];
      const charts = renderAllCharts({
        allstatsrecords: times.map(at => glucoseAt(at, 125)), treatments: times.map(mealAt)
      }, days, false, {timeShift: true, timeShiftStart: '00:00', timeShiftEnd: '04:00'});
      const glucose = values(charts, '#loopalyzer-bg', 'glucose');
      assert.equal(glucose[30][1], 125); // The normalized meal time is 02:30.
      assert.equal(glucose.filter(point => Number.isFinite(point[1])).length, 1);
      for (const selector of ['#loopalyzer-iob', '#loopalyzer-cob']) {
        const treatments = charts[selector].markings.filter(marking => marking.kind === 'treatment');
        assert.equal(treatments.length, 2);
        assert.ok(treatments.every(marking => marking.x[0].getTime() === glucose[30][0].getTime()));
      }
    });

    it('retains series data when selected days include 23-hour and 25-hour DST transitions', function () {
      ['2026-03-29', '2026-10-25'].forEach(function (dstDay) {
        const morning = moment.tz(dstDay, TIMEZONE).valueOf() + 6 * 60 * 60 * 1000;
        const lateHour = moment.tz(dstDay, TIMEZONE).valueOf() + 24 * 60 * 60 * 1000 + 30 * 60 * 1000;
        const isLongDay = dstDay === '2026-10-25';

        const calculatedCharts = renderAllCharts({
          allstatsrecords: [reading(dstDay, 6 * 60 * 60 * 1000, 118)]
          , treatments: [{
            eventType: 'Meal Bolus'
            , created_at: new Date(morning).toISOString()
            , mills: morning
            , insulin: 2
            , carbs: 25
          }]
          , tempbasalTreatments: [{
            eventType: 'Temp Basal'
            , created_at: new Date(morning).toISOString()
            , mills: morning
            , duration: 30
            , absolute: 1.5
          }]
        }, [dstDay], false);

        ['#loopalyzer-basal', '#loopalyzer-bg', '#loopalyzer-tempbasal', '#loopalyzer-iob', '#loopalyzer-cob'].forEach(function (selector) {
          const data = calculatedCharts[selector].series[0].data;
          assert.equal(data.length, 288);
          assert.ok(data.some(point => Number.isFinite(point[1])));
        });

        const midnightPlus5 = moment.tz(dstDay, TIMEZONE).valueOf() + FIVE_MINUTES;
        const devicestatus = [
          {
            device: 'loop://iPhone'
            , mills: morning + FIVE_MINUTES
            , loop: {
              iob: { iob: 1.8, timestamp: new Date(morning + FIVE_MINUTES).toISOString() }
              , cob: { cob: 20, timestamp: new Date(morning + FIVE_MINUTES).toISOString() }
              , predicted: {
                startDate: new Date(morning + FIVE_MINUTES).toISOString()
                , values: [120, 125, 130]
              }
            }
          }
          , {
            device: 'loop://iPhone'
            , mills: midnightPlus5
            , loop: {
              iob: { iob: 0.4, timestamp: new Date(midnightPlus5).toISOString() }
              , cob: { cob: 0, timestamp: new Date(midnightPlus5).toISOString() }
              , predicted: {
                startDate: new Date(midnightPlus5).toISOString()
                , values: [105, 106, 107]
              }
            }
          }
        ];
        if (isLongDay) {
          devicestatus.unshift({
            device: 'loop://iPhone'
            , mills: lateHour
            , loop: {
              iob: { iob: 0.9, timestamp: new Date(lateHour).toISOString() }
              , cob: { cob: 10, timestamp: new Date(lateHour).toISOString() }
              , predicted: {
                startDate: new Date(lateHour - 20 * 60 * 1000).toISOString()
                , values: [110, 112, 114, 116, 118, 120]
              }
            }
          });
        }
        const treatments = [{
          eventType: 'Meal Bolus'
          , created_at: new Date(morning).toISOString()
          , mills: morning
          , insulin: 2
          , carbs: 25
        }];
        if (isLongDay) {
          treatments.push({
            eventType: 'Meal Bolus'
            , created_at: new Date(lateHour).toISOString()
            , mills: lateHour
            , insulin: 1
            , carbs: 15
          });
        }

        const statusCharts = renderAllCharts({
          allstatsrecords: [reading(dstDay, 6 * 60 * 60 * 1000, 118)]
          , treatments: treatments
          , devicestatus: devicestatus
        }, [dstDay], true);

        const predictions = statusCharts['#loopalyzer-bg'].series.find(s => s.id === 'predictions');
        assert.ok(predictions);
        assert.equal(predictions.data.length, 288);
        assert.ok(predictions.data.some(point => Number.isFinite(point[1])));
        assert.ok(statusCharts['#loopalyzer-iob'].series[0].data.some(point => Number.isFinite(point[1])));
        assert.ok(statusCharts['#loopalyzer-cob'].series[0].data.some(point => Number.isFinite(point[1])));
      });
    });
  });

  describe('automatic boluses', function () {
    function boluses (treatments, days) {
      render([reading(DAY, 0, 100)], [DAY]); // sets up window.Nightscout and the plugin
      const profile = require('../lib/profilefunctions')([{
        defaultProfile: 'Default', startDate: '1980-01-01'
        , store: { Default: { timezone: 'UTC', units: 'mg/dl', basal: [{ time: '00:00', value: 1 }] } }
      }], { moment: moment, settings: require('../lib/settings')(), language: require('../lib/language')() });
      const plugin = require('../lib/report_plugins/loopalyzer')();
      return plugin.getAutomaticBoluses({ treatments: treatments }, days, profile);
    }

    it('turns automatic boluses into an equivalent U/h per 5 minute slot, averaged over all days', function () {
      const bins = boluses([
        { automatic: true, insulin: 0.25, created_at: DAY + 'T01:02:00.000Z' }
        , { automatic: false, insulin: 5, created_at: DAY + 'T01:02:00.000Z' }
      ], [DAY, NEXT_DAY]);
      const plugin = require('../lib/report_plugins/loopalyzer')();
      const avg = plugin.avgAll(bins);
      assert.equal(avg.length, 288);
      assert.equal(avg[12][1], 1.5); // 0.25 U * 12 = 3 U/h on one of two days
      assert.equal(avg[13][1], 0);
    });

    it('leaves out automatic boluses during the absorption time of a carb treatment', function () {
      const plugin = require('../lib/report_plugins/loopalyzer')();
      const bins = boluses([
        { eventType: 'Carb Correction', carbs: 40, duration: 180, created_at: DAY + 'T23:00:00.000Z' }
        , { automatic: true, insulin: 0.2, created_at: DAY + 'T23:30:00.000Z' } // inside the meal window
        , { automatic: true, insulin: 0.2, created_at: NEXT_DAY + 'T01:00:00.000Z' } // still inside, next day
        , { automatic: true, insulin: 0.3, created_at: NEXT_DAY + 'T02:00:00.000Z' } // window ended at 02:00
        , { automatic: true, insulin: 0.1, created_at: DAY + 'T22:55:00.000Z' } // before the meal
      ], [DAY, NEXT_DAY]);
      const avg = plugin.avgAll(bins);
      assert.ok(Math.abs(avg[22 * 12 + 11][1] - 0.6) < 1e-9); // 0.1 U * 12 on one of two days
      assert.equal(avg[23 * 12 + 6][1], 0);
      assert.equal(avg[12][1], 0);
      assert.ok(Math.abs(avg[24][1] - 1.8) < 1e-9); // 0.3 U * 12 on one of two days
    });

    it('returns no series when there are no automatic boluses', function () {
      assert.deepEqual(boluses([{ automatic: false, insulin: 1, created_at: DAY + 'T01:00:00.000Z' }], [DAY]), []);
    });
  });
});
