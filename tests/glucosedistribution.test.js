'use strict';

var moment = require('moment-timezone');
var should = require('should');
var createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
var domGlobals = require('./fixtures/dom-globals');

describe('glucosedistribution report', function distributionReportTests () {
  var env;
  var state;
  var $;

  beforeEach(function installReportDOM () {
    delete global.window;
    delete global.document;
    env = createSecureDOM('<!DOCTYPE html><html><body></body></html>');
    state = domGlobals.installDomGlobals(env);
    $ = env.window.$;
    env.window.moment = moment;
  });

  afterEach(function cleanupReportDOM (done) {
    // the plugin defers its pie chart via setTimeout; let that timer fire
    // while the DOM globals are still installed, then clean up
    setTimeout(function restoreReportDOM () {
      delete require.cache[require.resolve('../lib/report_plugins/glucosedistribution')];
      domGlobals.restoreDomGlobals(state);
      done();
    }, 10);
  });

  // Stands in for a profile whose time zone is UTC. It must not use the
  // machine's zone, or the selected hours move with TZ (BF-177).
  var utcProfile = {
    parseInTimezone: function parseInTimezone (value) { return moment.utc(value); },
    applyTimezone: function applyTimezone (value) { return moment(value).utc(); }
  };

  function renderReport (records, selectedHours, profile, units, targetHigh = 180) {
    var client = {
      sbx: {
        data: {
          profile: profile || utcProfile
        }
      }
      , settings: {units: units || 'mg/dl'}
      , translate: function translate (value) { return value; }
    };
    env.window.Nightscout = {
      client: client
      , report_plugins: {
        utils: {localeDate: function localeDate (value) { return value; }}
      }
    };

    var plugin = require('../lib/report_plugins/glucosedistribution')();
    $('body').append(plugin.html(client));
    // These regressions use the configured 80/180 targets, which the new UI
    // exposes explicitly as Custom rather than its consensus TIR default.
    $('#glucosedistribution-rangemode-custom').prop('checked', true);
    if (selectedHours) {
      for (var hour = 0; hour < 24; hour++) {
        $('#glucosedistribution-' + hour).prop('checked', selectedHours.includes(hour));
      }
    }
    $.plot = function plot () {};
    plugin.report({allstatsrecords: records, alldays: 1}, ['2025-01-01'], {
      targetLow: 80
      , targetHigh
    });
  }

  function overallReadings () {
    return parseInt($('#glucosedistribution-report table tr:last td').eq(2).text(), 10);
  }

  function inRangeReadings () {
    return parseInt(rangeCells('In Range').eq(2).text(), 10);
  }

  function rangeCells (label) {
    // Numerical regressions identify the band, independently of display order.
    var row = $('#glucosedistribution-report table tr').filter(function () {
      var heading = $(this).find('td:first strong').text().trim();
      return heading === label + ':' || heading.startsWith(label + ' (');
    });
    row.length.should.equal(1);
    return row.find('td');
  }

  function reading (minute, value) {
    return {
      sgv: value
      , bgValue: value
      , displayTime: new Date(Date.parse('2025-01-01T00:00:00.000Z') + minute * 60 * 1000)
    };
  }

  function selectedTotals () {
    return $('#glucosedistribution-totals td').toArray().map(cell => cell.textContent);
  }

  it('does not show overlapping totals for reversed custom targets', function () {
    renderReport([reading(0, 75)], null, null, 'mg/dl', 70);
    selectedTotals().should.eql([]);
    $('#glucosedistribution-totals').text().should.containEql('lower target');
    $('#glucosedistribution-rangemode-tir').trigger('click');
    selectedTotals().should.eql(['0.0%', '100.0%', '0.0%']);
  });

  it('uses counts before rounding and retains separate extreme bands', function () {
    renderReport([38, 39, 54, 70, 180, 250, 251].map((v, i) => reading(i * 5, v)));
    $('#glucosedistribution-rangemode-tir').trigger('click');
    overallReadings().should.equal(6);
    selectedTotals().should.eql(['33.3%', '33.3%', '33.3%']);
    rangeCells('Very Low').eq(2).text().should.equal('1');
    rangeCells('Very High').eq(2).text().should.equal('1');
    $('#glucosedistribution-totals th').text().should.equal('Below (<70)In Range (70–180)Above (>180)');
  });

  it('matches each preset and keeps the fixed summary and PGS range stable', function () {
    renderReport([62, 63, 69, 70, 80, 140, 141, 180, 181, 251].map((v, i) => reading(i * 5, v)));
    selectedTotals().should.eql(['40.0%', '30.0%', '30.0%']);
    $('#glucosedistribution-totals th').last().text().should.equal('Above (≥180)');
    var summary = $('#glucosedistribution-summary').text();
    ['tir', 'tight', 'tinr'].forEach(function (mode, index) {
      $('#glucosedistribution-rangemode-' + mode).trigger('click');
      selectedTotals().should.eql([
        ['30.0%', '50.0%', '20.0%'], ['30.0%', '30.0%', '40.0%'], ['10.0%', '50.0%', '40.0%']
      ][index]);
      $('#glucosedistribution-summary').text().should.equal(summary);
      $('#glucosedistribution-stability').text().should.containEql('PGS (70–180)');
    });
  });

  it('labels mmol/L thresholds while using mg/dL for preset counts, even across gaps', function () {
    var records = [69, 70, 180, 181].map(function (v, i) {
      return Object.assign(reading(i * 30, v), {sgv: v / 18});
    });
    renderReport(records, null, null, 'mmol');
    $('#glucosedistribution-rangemode-tir').trigger('click');
    $('#glucosedistribution-totals th').text().should.equal('Below (<3.9)In Range (3.9–10.0)Above (>10.0)');
    selectedTotals().should.eql(['25.0%', '50.0%', '25.0%']);
    $('#glucosedistribution-totals caption').text().should.containEql('mmol/L');
    overallReadings().should.equal(4);
  });

  it('updates the pentagon when hours and distribution ranges change', function () {
    var records = Array.from({length: 288}, function (_, index) { return reading(index * 5, index < 144 ? 60 : 200); });
    renderReport(records);
    var score = $('.gd-pentagon-score').text();
    score.should.match(/^PGR: /);
    $('#glucosedistribution-rangemode-tight').prop('checked', true).trigger('change');
    $('.gd-pentagon-score').text().should.equal(score);
    $('#glucosedistribution-0').trigger('click');
    $('.gd-pentagon-score').length.should.equal(0);
    $('.gd-pentagon-message').text().should.match(/all 24 hours/);
    $('#glucosedistribution-0').trigger('click');
    $('.gd-pentagon-score').text().should.equal(score);
  });

  [
    { first: 54, label: 'Low', average: '99.8', name: 'low' }
    , { first: 250, label: 'High', average: '100.5', name: 'high' }
  ].forEach(function (example) {
    it('does not give the first ' + example.name + ' reading extra weight in a full day', function () {
      var records = [];
      for (var i = 0; i < 288; i++) {
        records.push(reading(i * 5, i === 0 ? example.first : 100));
      }

      renderReport(records);

      overallReadings().should.equal(288);
      inRangeReadings().should.equal(287);
      var cells = rangeCells(example.label);
      cells.eq(1).text().should.equal('0.3%');
      cells.eq(2).text().should.equal('1');
      $('#glucosedistribution-report table tr:last td').eq(3).text().should.equal(example.average);
    });
  });

  it('displays higher bands first and keeps Overall last', function () {
    renderReport([reading(0, 100)]);

    $('#glucosedistribution-report table td:first-child strong').toArray().map(function (node) {
      return node.textContent.trim();
    }).should.eql(['High (≥180):', 'In Range (80–<180):', 'Low (<80):', 'Overall:']);
  });

  it('still includes an interpolated sample for a missing five-minute reading', function () {
    var records = [reading(0, 100), reading(5, 101), reading(15, 103), reading(20, 104)];

    renderReport(records);

    // Four measurements plus the existing interpolation at minute 10.
    records.length.should.equal(4);
    overallReadings().should.equal(5);
    inRangeReadings().should.equal(5);
    $('#glucosedistribution-report table tr:last td').eq(3).text().should.equal('102.0');
    $('#glucosedistribution-stability tr').eq(1).find('td').eq(0).text().should.equal('288 mg/dl');
    $('#glucosedistribution-stability tr').eq(3).find('td').eq(0).text().should.equal('12 mg/dl');
  });

  it('includes the first selected interval when earlier hours are excluded', function () {
    var records = [];
    for (var i = 0; i < 288; i++) {
      records.push(reading(i * 5, 100 + i));
    }

    renderReport(records, [1]);

    // 01:00 through 01:55 contains 12 readings and eleven five-minute intervals.
    overallReadings().should.equal(12);
    $('#glucosedistribution-report table tr:last td').eq(3).text().should.equal('117.5');
    $('#glucosedistribution-stability tr').eq(1).find('td').eq(0).text().should.equal('288 mg/dl');
    $('#glucosedistribution-stability tr').eq(3).find('td').eq(0).text().should.equal('12 mg/dl');
  });

  // The real profile functions, with a named zone on each side of UTC: the
  // hour filter selects the profile's local hour, whatever the machine's TZ.
  [
    // 01:00-01:55 PST on 2025-01-01 is 09:00-09:55Z: readings 108-119.
    { timezone: 'America/Los_Angeles', average: '213.5' }
    // 01:00-01:55 NZDT on 2025-01-02 is 12:00-12:55Z on 2025-01-01: readings 144-155.
    , { timezone: 'Pacific/Auckland', average: '249.5' }
  ].forEach(function (example) {
    it('selects hours in the profile time zone ' + example.timezone + ', not the machine zone', function () {
      var profile = require('../lib/profilefunctions')([{
        defaultProfile: 'Default'
        , startDate: '2024-01-01T00:00:00.000Z'
        , store: { Default: { timezone: example.timezone, dia: 3 } }
      }], { moment: moment });
      var records = [];
      for (var i = 0; i < 288; i++) {
        records.push(reading(i * 5, 100 + i));
      }

      renderReport(records, [1], profile);

      overallReadings().should.equal(12);
      $('#glucosedistribution-report table tr:last td').eq(3).text().should.equal(example.average);
    });
  });

  it('counts each statsrecord once when readings arrive every 5 minutes', function countRegularReadings () {
    var start = Date.parse('2025-01-01T00:00:00.000Z');
    var records = [];
    for (var i = 0; i < 12; i++) {
      records.push({
        sgv: 100 + i
        , bgValue: 100 + i
        , displayTime: new Date(start + i * 5 * 60 * 1000)
      });
    }

    renderReport(records);

    inRangeReadings().should.equal(records.length);
    overallReadings().should.equal(records.length);
    $('#glucosedistribution-stability tr').eq(1).find('td').eq(0).text().should.equal('288 mg/dl');
    $('#glucosedistribution-stability tr').eq(3).find('td').eq(0).text().should.equal('12 mg/dl');
  });

  it('counts a single statsrecord once', function countSingleReading () {
    var records = [{
      sgv: 100
      , bgValue: 100
      , displayTime: new Date(Date.parse('2025-01-01T00:00:00.000Z'))
    }];

    renderReport(records);

    overallReadings().should.equal(1);
  });
});
