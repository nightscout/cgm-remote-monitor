'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {entries, output, measure} = require('../tools/measure-page-bundles');

// Measured prototype d79b8a74 with Node 22.23.2/24.20.0 zlib level 9:
// 332151/53156/7923/6665/5306/61784 bytes; 405201 across application entries.
// Re-measured on b8ff91cb, after merging dev eb72a1d3 (opt-in modern theme, #8831), with Node
// 24.22.1: 341123/50948/7923/7017/5285/61736 bytes; 412296 across application
// entries, against 506304 for dev's single bundle.app.js. App and total keep their
// earlier allowances (7849 and about 4800 bytes) over that measurement.
// These bounded allowances permit small fixes, not restoring the
// monolithic dashboard. Update only with a reviewed resource measurement.
// AGP/D3 report features measured on patched Node 24.22.1 after removing unused
// Flot pie/fillbetween plugins: 58638 reports / 423281 total gzip bytes.
// Final Modern daily rendering, combined hover and compact treatment rows:
// 61032 reports / 425675 total gzip bytes on patched Node 24.22.1. Static chart
// styles are loaded as CSS. See the modernReportRefinements audit entry.
// Only reports and total allowances increase; other page limits stay fixed.
// LIMIT CHANGED at the cut 5 merge: Flot 0.8 -> 4.2.6 (the modernization
// branch's upgrade, kept for Loopalyzer, the remaining Flot chart) measured
// 66853 reports gzip bytes against 61076 on cut 4 (+5777) on Node 24.22.1;
// the modernization branch measured +5975 for the same modules. The reports
// allowance moves by that measured cost; every other limit is unchanged.
// The glucose pentagon adds 2,538 gzip bytes to reports (66,783 -> 69,321
// on Node 26.12.1). Increase only that allowance by the measured cost.
// Source-aware pentagon coverage adds 655 gzip bytes (69,265 -> 69,920
// on Node 26.12.1); retain the prior reports allowance above the measured cost.
// BF-223: removing a refused saved API secret and saying so adds 43 gzip bytes
// to clock (62,968 -> 63,011 on Node 22.23.4); the clock allowance moves by
// that measured cost and keeps its prior 32-byte margin.
// Bar/Pie selectors add 858 reports gzip bytes (70,353 -> 71,211 on Node
// 24.22.1). Move only the reports allowance by that cost, preserving its
// 340-byte margin; all other artifacts and limits, including total, stay fixed.
// See docs/audits/report-chart-style-bundle.json for the paired measurements.
// Calibrations matching and responsive presentation add 468 reports gzip bytes
// (71,211 -> 71,679 on Node 24.22.1). Keep the existing 340-byte headroom and
// every other limit. See docs/audits/calibrations-report-bundle.json.
// Independent hourly basal calculations and their legend add 1,014 reports gzip
// bytes (71,679 -> 72,693 on Node 24.22.1), retaining the 340-byte margin.
// Other artifacts/limits are unchanged; see docs/audits/hourly-basal-bundle.json.
// Final review: formatting unavailable daily insulin averages adds 28 bytes
// (72,721 reports / 414,169 combined), within these existing limits.
// Isolated report profile state adds 9 app and 57 reports gzip bytes; all
// existing allowances hold (72,778 reports / 414,235 combined).
// Loopalyzer uses the same isolated model: +14 reports gzip bytes
// (72,792 reports / 414,249 combined), with no change to these limits.
// Scheduled profile targets and decimal axis labels add 937 compressed bytes
// (73,021 to 73,958 with Node 26.15.0). Retain the existing overall limit.
// Profile-local shortcuts and hourly keyboard scrolling add 226 bytes (73,958 to 74,184).
// Treatment notes search adds 151 gzip bytes (74,184 to 74,335).
// Excluding days by treatment adds 521 gzip bytes (74,335 to 74,856).
// Selected Loop limits and overrides add 447 gzip bytes (74,856 to 75,303).
// Per-day on-board series add 166 gzip bytes (75,303 to 75,469).
// Prediction key adds 55 gzip bytes (75,469 to 75,524).
// Independent IOB axis and series keys add 68 gzip bytes (75,524 to 75,592).
// Exercise and duration captions add 221 gzip bytes (75,592 to 75,813).
// Week and month comparisons add 514 bytes net (75,813 to 76,327 with Node
// 26.15.0) after avoiding two transpilation helpers. Keep the total unchanged.
// Careportal and Bolus Wizard number cleaning before a save (so the server's
// clinical field rules accept what the form sends) adds 244 gzip bytes to app
// (329,385 to 329,629; total 425,943 to 426,187 with Node 24.22.1). The total
// moves by that measured cost plus a 13-byte margin; page limits are unchanged.
// Web-client writes the server's clinical field rules accept (Move insulin /
// Move carbs, the reports treatment editor, food quick picks) add 75 gzip bytes
// to reports (76,327 to 76,402), 385 to app and 25 to food (total 426,187 to
// 426,672 with Node 22.24.0). The reports limit and the total move by that
// measured cost; the other page limits are unchanged.
// Room rule, from here on: a limit that moves is set to the measured size plus
// at least 50 gzip bytes, rounded up to the next 100, so small changes in later
// slices need no new allowance and gzip's non-additive sizes do not fail it:
// reports 76,402 -> 76,500, total 426,672 -> 426,800.
// Move insulin / Move carbs retrying the second write and undoing the new
// record add 317 gzip bytes to app (330,014 to 330,331; total 426,672 to
// 426,989 with Node 22.24.0). By the room rule the total moves to 427,100;
// the page limits are unchanged.
// Daily combo bolus intervals add 132 gzip bytes to reports (76,402 to
// 76,534 on Node 22.24.0). Apply the room rule only to this page. The
// combined bundle stays within its existing limit.
// Profile editor rows off the half hour, the no-start-left notice and the
// server's message on a failed save add 370 gzip bytes to profile (7,012 to
// 7,382; total 429,207 to 429,577 on Node 22.24.0). By the room rule the page
// limit moves to 7,500 and the total to 429,700.
// Profile editor fields read by one strict number reader, and the notice that
// names a value it cannot read, add 265 gzip bytes to profile (7,382 to 7,647;
// total 429,577 to 429,842 on Node 22.24.0). By the room rule the page limit
// moves to 7,700 and the total to 429,900.
// Keeping each alarm threshold as it was read, for the notice at start, adds 48
// gzip bytes to clock (63,037 to 63,085; total 429,842 to 429,930 with the
// absorption rate and dependency updates, on Node 22.24.0). By the room rule the
// clock limit moves to 63,200 and the total to 430,000.
// One reader for typed numbers on every page, and the digits of every script
// (about 400 bytes where the page had none), add 653 gzip bytes to app
// (332,750 to 333,403), 86 to reports (76,581 to 76,667) and 32 to food, and
// take 119 from profile; total 430,249 to 430,901 on Node 22.24.0. By the room
// rule the reports limit moves to 76,800 and the total to 431,000.
const limits = {app: 349000, reports: 76800, admin: 8500, profile: 7700, food: 5700, clock: 63200};

describe('Production page bundle resource budgets', function () {
  let measurements;
  before(function () {measurements = measure();});
  for (const entry of entries) {
    it('keeps ' + entry + ' within its measured gzip budget', function () {
      const actual = measurements.bundles[entry].gzipBytes;
      assert.ok(actual <= limits[entry], entry + ': ' + actual + ' gzip bytes exceeds ' + limits[entry]);
    });
  }
  // One named exception: bundle.oidc.js, the optional OIDC sign-in client. Only
  // a page that advertises OIDC loads it (lib/client/index.js), so a site
  // without OIDC never downloads it and it counts toward no page or total.
  const lazyChunks = ['bundle.oidc.js'];
  it('does not emit additional JavaScript chunks outside these budgets', function () {
    const emitted = fs.readdirSync(output).filter(name => name.endsWith('.js')).sort();
    assert.deepEqual(emitted, entries.map(entry => 'bundle.' + entry + '.js').concat(lazyChunks).sort());
  });
  // Total allowance: slice E measures 426,881, plus 1,689 gzip bytes measured for the optional OIDC
  // sign-in (total 426,881 -> 428,570 on Node 22.24.0, slice F over slice E): the chunk
  // loader, the startup probe and two device-dialog extension points. The OIDC client and
  // its dialog branches are the lazy bundle.oidc.js above and count toward no page. The
  // multitenant layers add 383 more (total 428,570 -> 428,953 on Node 22.24.0, over slice F).
  // With D's Move insulin / Move carbs retry and undo: E 427,201, F 428,900, this slice
  // 429,314 (+414 over F); limit 429,400 by the room rule above.
  it('keeps the total for visiting every application page within 431000 gzip bytes', function () {
    assert.ok(measurements.allApplicationGzipBytes <= 431000,
      'All application entries: ' + measurements.allApplicationGzipBytes + ' gzip bytes exceeds 431000');
  });
  it('emits report modules only in the reports entry', function () {
    for (const entry of entries) {
      const map = JSON.parse(fs.readFileSync(path.join(output, 'bundle.' + entry + '.js.map'), 'utf8'));
      const reportSources = map.sources.filter(source => /\/node_modules\/flot\/|\/lib\/report(?:_plugins)?\//.test(source));
      if (entry === 'reports') {
        assert.ok(reportSources.some(source => source.endsWith('/flot/source/jquery.flot.js')), 'Reports must include the real Flot implementation');
        assert.ok(reportSources.some(source => source.endsWith('/report_plugins/index.js')), 'Reports must include report plugins');
      } else assert.deepEqual(reportSources, [], entry + ' must not contain report code');
    }
  });
});
