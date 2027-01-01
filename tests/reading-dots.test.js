'use strict';

// Glucose reading dot sizes: responsive themes size dots by the spacing
// between readings (lib/client/reading-dots.js); THEME=2014 keeps its
// width steps (lib/client/renderer.js).

const assert = require('assert');
const dots = require('../lib/client/reading-dots');
const renderer = require('../lib/client/renderer');

const HOUR = 60 * 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;
const WIDTHS = {desktop: 1300, tablet: 700, phone: 360};

// Diameters in px, written out rather than computed by the module under test.
const EXPECTED = {
  desktop: {3: 13, 6: 8.92, 12: 6.5, 24: 6.5},
  tablet: {3: 9.33, 6: 6.5, 12: 6.5, 24: 4.5},
  phone: {3: 6.5, 6: 6.5, 12: 4.5, 24: 4.5}
};

function options (width, hours, readings, intervalMS) {
  return {width, focusRangeMS: hours * HOUR, intervalMS: intervalMS || FIVE_MINUTES, readings: readings || 'dots'};
}

function sgv (mills, extra) {
  return Object.assign({type: 'sgv', mills, mgdl: 120, color: 'grey'}, extra);
}

describe('reading dot sizes', function () {
  describe('diameter follows the spacing between readings', function () {
    Object.keys(EXPECTED).forEach(screen => {
      Object.keys(EXPECTED[screen]).forEach(hours => {
        it(screen + ' (' + WIDTHS[screen] + ' px) at ' + hours + ' h', function () {
          const r = dots.radius(options(WIDTHS[screen], Number(hours)));
          assert.ok(Math.abs(2 * r - EXPECTED[screen][hours]) < 0.01, screen + ' ' + hours + ' h: ' + 2 * r);
        });
      });
    });

    it('lands in the calibrated 1.5-1.68x band at the calibrated points', function () {
      // Earlier diameters: desktop 3 h 8 px, phone 3 h 4 px, desktop 24 h 4.27 px.
      [[1300, 3, 8], [360, 3, 4], [1300, 24, 8 / 1.875]].forEach(([width, hours, before]) => {
        const ratio = 2 * dots.radius(options(width, hours)) / before;
        assert.ok(ratio >= 1.5 && ratio <= 1.68, width + ' px ' + hours + ' h: ' + ratio);
      });
    });

    it('clamps at both ends', function () {
      assert.strictEqual(dots.diameter(0), dots.DOT.mergedMin);
      assert.strictEqual(dots.diameter(dots.DOT.pitchAtMin), dots.DOT.min);
      assert.strictEqual(dots.diameter(500), dots.DOT.max);
      assert.strictEqual(2 * dots.radius(options(4000, 3)), dots.DOT.max);
      assert.strictEqual(2 * dots.radius(options(100, 24)), dots.DOT.mergedMin);
    });

    it('tapers from 6.5 to 4.5 px as readings merge, between 4.5 and 2.5 px apart', function () {
      // Written out: pitch -> diameter (maintainer decision, 2026-12-16).
      [[10, 6.5], [4.5, 6.5], [4, 6], [3.5, 5.5], [3, 5], [2.5, 4.5], [2, 4.5], [0.5, 4.5]].forEach(([pitchPx, expected]) => {
        assert.ok(Math.abs(dots.diameter(pitchPx) - expected) < 1e-9, pitchPx + ' px: ' + dots.diameter(pitchPx));
      });
      // Never grows as readings get closer.
      const sizes = [5, 4.5, 4, 3.5, 3, 2.5, 2].map(dots.diameter);
      sizes.slice(1).forEach((size, i) => assert.ok(size <= sizes[i], sizes.join(',')));
    });

    it('grows with spacing between the clamps', function () {
      const sizes = [12, 16, 20, 24, 28].map(dots.diameter);
      sizes.slice(1).forEach((size, i) => assert.ok(size > sizes[i], sizes.join(',')));
    });

    it('uses the readings\' own interval: one-minute readings get smaller dots than five-minute ones', function () {
      assert.ok(dots.radius(options(1300, 3, 'dots', 60 * 1000)) < dots.radius(options(1300, 3)));
      assert.strictEqual(2 * dots.radius(options(1300, 3, 'dots', 60 * 1000)), dots.DOT.min);
    });
  });

  describe('sampling interval', function () {
    it('is the median interval of valid readings', function () {
      const entries = [0, 1, 2, 3, 4, 5].map(i => sgv(i * 60 * 1000));
      assert.strictEqual(dots.samplingInterval(entries), 60 * 1000);
    });

    it('ignores gaps, error records and other types, and defaults to five minutes', function () {
      const entries = [sgv(0), sgv(FIVE_MINUTES), sgv(FIVE_MINUTES + 30000, {mgdl: 10}),
        sgv(FIVE_MINUTES + 60000, {color: 'transparent'}), {type: 'mbg', mills: FIVE_MINUTES + 1000, mgdl: 100},
        sgv(3 * HOUR)];
      assert.strictEqual(dots.samplingInterval(entries), FIVE_MINUTES);
      assert.strictEqual(dots.samplingInterval([]), FIVE_MINUTES);
      assert.strictEqual(dots.samplingInterval(undefined), FIVE_MINUTES);
    });
  });

  describe('READINGS', function () {
    it('both: dots at 0.6 of the full diameter, so the line shows between them', function () {
      [[1300, 3], [700, 6], [360, 24]].forEach(([width, hours]) => {
        const full = dots.radius(options(width, hours));
        assert.ok(Math.abs(dots.radius(options(width, hours, 'both')) - 0.6 * full) < 1e-9);
      });
    });

    it('line: small marks at every size', function () {
      [[1300, 3], [360, 24]].forEach(([width, hours]) => {
        assert.strictEqual(dots.radius(options(width, hours, 'line')), 1.3);
      });
    });
  });

  describe('latest reading and rings', function () {
    const cases = [];
    Object.values(WIDTHS).forEach(width => [3, 6, 12, 24].forEach(hours =>
      ['dots', 'line', 'both'].forEach(readings => cases.push([width, hours, readings]))));

    it('ring > latest > dot, with a visible gap, under every READINGS mode', function () {
      cases.forEach(([width, hours, readings]) => {
        const opts = options(width, hours, readings);
        const dot = dots.radius(opts);
        const latest = dots.latestRadius(opts);
        const label = width + ' ' + hours + ' ' + readings;
        assert.ok(latest >= dots.radius(options(width, hours)) + 1.5, label);
        assert.ok(latest > dot, label);
        assert.ok(latest >= 4.5, label);
        // The ring's 1.5 px stroke stays clear of the dot it marks.
        assert.ok(dots.ringRadius(latest) - 0.75 > latest + 1, label);
        assert.ok(dots.ringRadius(dot) - 0.75 > dot + 1, label);
      });
    });
  });

  describe('in the renderer', function () {
    function client (theme, width, hours, readings) {
      const entries = [0, 1, 2, 3].map(i => sgv(i * FIVE_MINUTES));
      return {
        settings: {theme, palette: 'standard', readings: readings || 'dots'},
        chart: {prevChartWidth: width},
        focusRangeMS: hours * HOUR,
        entries,
        latestSGV: entries[3]
      };
    }

    it('sizes responsive readings by spacing, the latest largest', function () {
      ['immersive', 'reserved'].forEach(theme => {
        const c = client(theme, 1300, 3);
        const r = renderer(c, {});
        assert.strictEqual(2 * r.readingRadius(c.entries[0]), 13);
        assert.strictEqual(r.readingRadius(c.entries[3]), 6.5 + 1.5);
      });
    });

    // THEME=2014 reproduces 15.0.9: 4/3/2 px radius by width, divided by the
    // focus range adjustment (1 at 3 h, 1.875 at 24 h), whatever READINGS says.
    [[1300, 3, 4], [700, 3, 3], [360, 3, 2], [1300, 24, 4 / 1.875], [360, 6, 2 / 1.125]].forEach(([width, hours, expected]) => {
      it('keeps THEME=2014 at ' + width + ' px ' + hours + ' h unchanged', function () {
        ['dots', 'both', 'line'].forEach(readings => {
          const c = client('2014', width, hours, readings);
          const r = renderer(c, {});
          assert.ok(Math.abs(r.readingRadius(c.entries[0]) - expected) < 1e-9, readings);
          assert.ok(Math.abs(r.readingRadius(c.entries[3]) - expected) < 1e-9, readings + ' latest');
        });
      });
    });
  });
});
