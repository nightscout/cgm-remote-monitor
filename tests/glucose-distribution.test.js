'use strict';

const moment = require('moment-timezone');
const path = require('path');
const createSecureDOM = require('./fixtures/secure-jsdom').createSecureDOM;
const domGlobals = require('./fixtures/dom-globals');

// Svelte report views mount through the client runtime (see tests/svelte-mount.js);
// that runtime has its own scheduler, so flush through it to force DOM updates.
const svelteRoot = path.dirname(require.resolve('svelte/package.json'));
const { flushSync: flushSvelte } = require(path.join(svelteRoot, 'src/index-client.js'));

describe('glucose-distribution report', function distributionReportTests () {
  let env;
  let state;
  let $;

  beforeEach(function installReportDOM () {
    delete global.window;
    delete global.document;
    env = createSecureDOM('<!DOCTYPE html><html lang="en"><body></body></html>');
    state = domGlobals.installDomGlobals(env);
    $ = env.window.$;
    env.window.moment = moment;
  });

  afterEach(function cleanupReportDOM (done) {
    // clean up after the mounted Svelte view is no longer needed
    setTimeout(function restoreReportDOM () {
      delete require.cache[require.resolve('../lib/report_plugins/glucose-distribution')];
      domGlobals.restoreDomGlobals(state);
      done();
    }, 10);
  });

  // Stands in for a profile whose time zone is UTC. It must not use the
  // machine's zone, or the selected hours move with TZ (BF-177).
  const utcProfile = {
    parseInTimezone: function parseInTimezone (value) { return moment.utc(value); },
    applyTimezone: function applyTimezone (value) { return moment(value).utc(); }
  };

  // Mounting the view goes through the real presenter (module-level view
  // instance), then a single report() pass pushes the computed data in. The
  // control state lives in Svelte, so the range mode and selected hours are
  // set through the mounted instance rather than the (jQuery) DOM.
  function renderReport (records, selectedHours, profile) {
    const client = {
      sbx: {
        data: {
          profile: profile || utcProfile
        }
      }
      , settings: {units: 'mg/dl'}
      , translate: function translate (value) { return value; }
    };
    env.window.Nightscout = {
      client: client
      , report_plugins: {
        utils: {localeDate: function localeDate (value) { return value; }}
      }
    };

    const plugin = require('../lib/report_plugins/glucose-distribution')();
    const node = plugin.html(client);
    $('body').append(node);
    const view = node.svelteInstance;

    // These regressions use the configured 80/180 targets, which the new UI
    // exposes explicitly as Custom rather than its consensus TIR default.
    view.setRangeMode('custom');
    if (selectedHours) {
      view.setEnabledHours(Array.from({length: 24}, function (_, hour) {
        return selectedHours.includes(hour);
      }));
    }
    const data = {allstatsrecords: records, alldays: 1};
    const days = ['2025-01-01'];
    const options = {targetLow: 80, targetHigh: 180};
    // Svelte applies state changes on the next flush; force it so the DOM
    // mirrors the pushed data before the regression assertions run.
    function rerender () {
      plugin.report(data, days, options);
      flushSvelte();
    }
    rerender();
    return {view: view, rerender: rerender};
  }

  function overallReadings () {
    return parseInt($('#glucose-distribution-report table tr:last td').eq(2).text(), 10);
  }

  // Stability tiles: value and unit are separate elements
  function statValue (index) {
    const tile = $('#glucose-distribution-stability .report-stat').eq(index);
    return tile.find('.report-stat-value').contents().first().text() + ' ' + tile.find('.report-stat-unit').text();
  }

  function inRangeReadings () {
    return parseInt(rangeCells('In Range').eq(2).text(), 10);
  }

  function rangeCells (label) {
    // Numerical regressions identify the band, independently of display order.
    const row = $('#glucose-distribution-report table tr').filter(function () {
      const heading = $(this).find('td:first strong').text().trim();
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

  it('updates the pentagon when hours and distribution ranges change', function () {
    const records = Array.from({length: 288}, function (_, index) { return reading(index * 5, index < 144 ? 60 : 200); });
    const handle = renderReport(records);
    const score = $('.gd-pentagon-score').text();
    score.should.match(/^PGR: /);
    handle.view.setRangeMode('tight');
    handle.rerender();
    $('.gd-pentagon-score').text().should.equal(score);
    handle.view.toggleHour(0);
    handle.rerender();
    $('.gd-pentagon-score').length.should.equal(0);
    $('.gd-pentagon-message').text().should.match(/all 24 hours/);
    handle.view.toggleHour(0);
    handle.rerender();
    $('.gd-pentagon-score').text().should.equal(score);
  });

  [
    { first: 54, label: 'Low', average: '99.8', name: 'low' }
    , { first: 250, label: 'High', average: '100.5', name: 'high' }
  ].forEach(function (example) {
    it('does not give the first ' + example.name + ' reading extra weight in a full day', function () {
      const records = [];
      for (let i = 0; i < 288; i++) {
        records.push(reading(i * 5, i === 0 ? example.first : 100));
      }

      renderReport(records);

      overallReadings().should.equal(288);
      inRangeReadings().should.equal(287);
      const cells = rangeCells(example.label);
      cells.eq(1).text().should.equal('0.3%');
      cells.eq(2).text().should.equal('1');
      $('#glucose-distribution-report table tr:last td').eq(3).text().should.equal(example.average);
    });
  });

  it('displays higher bands first and keeps Overall last', function () {
    renderReport([reading(0, 100)]);

    $('#glucose-distribution-report table td:first-child strong').toArray().map(function (node) {
      return node.textContent.trim();
    }).should.eql(['High (>=180):', 'In Range:', 'Low (<80):', 'Overall:']);
  });

  it('still includes an interpolated sample for a missing five-minute reading', function () {
    const records = [reading(0, 100), reading(5, 101), reading(15, 103), reading(20, 104)];

    renderReport(records);

    // Four measurements plus the existing interpolation at minute 10.
    records.length.should.equal(4);
    overallReadings().should.equal(5);
    inRangeReadings().should.equal(5);
    $('#glucose-distribution-report table tr:last td').eq(3).text().should.equal('102.0');
    statValue(0).should.equal('288 mg/dl');
    statValue(3).should.equal('12 mg/dl');
  });

  it('includes the first selected interval when earlier hours are excluded', function () {
    const records = [];
    for (let i = 0; i < 288; i++) {
      records.push(reading(i * 5, 100 + i));
    }

    renderReport(records, [1]);

    // 01:00 through 01:55 contains 12 readings and eleven five-minute intervals.
    overallReadings().should.equal(12);
    $('#glucose-distribution-report table tr:last td').eq(3).text().should.equal('117.5');
    statValue(0).should.equal('288 mg/dl');
    statValue(3).should.equal('12 mg/dl');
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
      const profile = require('../lib/profilefunctions')([{
        defaultProfile: 'Default'
        , startDate: '2024-01-01T00:00:00.000Z'
        , store: { Default: { timezone: example.timezone, dia: 3 } }
      }], { moment: moment });
      const records = [];
      for (let i = 0; i < 288; i++) {
        records.push(reading(i * 5, 100 + i));
      }

      renderReport(records, [1], profile);

      overallReadings().should.equal(12);
      $('#glucose-distribution-report table tr:last td').eq(3).text().should.equal(example.average);
    });
  });

  it('counts each statsrecord once when readings arrive every 5 minutes', function countRegularReadings () {
    const start = Date.parse('2025-01-01T00:00:00.000Z');
    const records = [];
    for (let i = 0; i < 12; i++) {
      records.push({
        sgv: 100 + i
        , bgValue: 100 + i
        , displayTime: new Date(start + i * 5 * 60 * 1000)
      });
    }

    renderReport(records);

    inRangeReadings().should.equal(records.length);
    overallReadings().should.equal(records.length);
    statValue(0).should.equal('288 mg/dl');
    statValue(3).should.equal('12 mg/dl');
  });

  it('counts a single statsrecord once', function countSingleReading () {
    const records = [{
      sgv: 100
      , bgValue: 100
      , displayTime: new Date(Date.parse('2025-01-01T00:00:00.000Z'))
    }];

    renderReport(records);

    overallReadings().should.equal(1);
  });
});
