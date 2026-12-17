'use strict';

// Display settings: THEME, PALETTE and READINGS, with THEME values from earlier
// releases kept as aliases (lib/display-settings.js, docs/modern-dashboard.md).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const display = require('../lib/display-settings');
const makeSettings = require('../lib/settings');
const {createSecureDOM} = require('./fixtures/secure-jsdom');
const domGlobals = require('./fixtures/dom-globals');
const vision = require('./fixtures/colour-vision');

const KEYS = ['theme', 'palette', 'readings'];
const DEFAULTS = {theme: 'immersive', palette: 'standard', readings: 'dots'};

// The alias table, written out rather than read from the module under test.
const ALIASES = {
  default: {theme: 'immersive', palette: 'standard', readings: 'dots'},
  colors: {theme: 'immersive', palette: 'standard', readings: 'dots'},
  modern: {theme: 'immersive', palette: 'standard', readings: 'dots'},
  colorblindfriendly: {theme: 'immersive', palette: 'blue-orange', readings: 'dots'},
  classic: {theme: '2014', palette: 'standard', readings: 'dots'}
};

function serverSettings (env) {
  const settings = makeSettings();
  settings.eachSettingAsEnv(name => env[name]);
  // As lib/server/env.js does after reading the environment.
  return display.applyServer(settings, name => env[name]);
}

// WCAG 2.2: marks 3:1 (1.4.11) against the dashboard (#101419 responsive,
// #000 2014) and the report canvas (#fff); alarm text 4.5:1 (1.4.3).
const NAMED = {red: 'ff0000', yellow: 'ffff00', darkgreen: '006400', grey: '808080', gray: '808080'};
function luminance (color) {
  const value = NAMED[color] || color.replace('#', '');
  return [0, 2, 4].map(i => parseInt(value.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
}
function contrast (a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

function pick (settings) {
  return Object.fromEntries(KEYS.map(key => [key, settings[key]]));
}

function other (key, value) {
  return display.CHOICES[key].find(choice => choice !== value);
}

describe('display settings', function () {
  describe('server settings', function () {
    it('defaults to immersive, standard and dots', function () {
      assert.deepStrictEqual(pick(serverSettings({})), DEFAULTS);
    });

    display.CHOICES.theme.forEach(theme => {
      it('takes THEME=' + theme, function () {
        assert.deepStrictEqual(pick(serverSettings({THEME: theme})), Object.assign({}, DEFAULTS, {theme}));
      });
    });

    it('offers the standard, blue-orange, high-contrast and teal-violet palettes', function () {
      assert.deepStrictEqual(display.CHOICES.palette, ['standard', 'blue-orange', 'high-contrast', 'teal-violet']);
    });

    display.CHOICES.palette.forEach(palette => {
      it('takes PALETTE=' + palette + ' under every theme', function () {
        display.CHOICES.theme.forEach(theme => {
          assert.deepStrictEqual(pick(serverSettings({THEME: theme, PALETTE: palette})), Object.assign({}, DEFAULTS, {theme, palette}), theme);
        });
        assert.deepStrictEqual(pick(serverSettings({PALETTE: palette.toUpperCase()})), Object.assign({}, DEFAULTS, {palette}));
      });
    });

    Object.keys(ALIASES).forEach(theme => {
      it('maps THEME=' + theme + ' to its row', function () {
        assert.deepStrictEqual(pick(serverSettings({THEME: theme})), ALIASES[theme]);
      });

      it('lets an explicit PALETTE win over THEME=' + theme, function () {
        const palette = other('palette', ALIASES[theme].palette);
        assert.deepStrictEqual(pick(serverSettings({THEME: theme, PALETTE: palette})),
          Object.assign({}, ALIASES[theme], {palette}));
      });
    });

    it('is resolved from the environment by the server', function () {
      const keys = ['THEME', 'PALETTE', 'READINGS'];
      const original = new Map(keys.map(key => [key, process.env[key]]));
      try {
        process.env.THEME = 'colorblindfriendly';
        process.env.READINGS = 'Line';
        delete process.env.PALETTE;
        const env = require('../lib/server/env')();
        assert.deepStrictEqual(pick(env.settings), {theme: 'immersive', palette: 'blue-orange', readings: 'line'});
      } finally {
        for (const [key, value] of original) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    });

    it('applies IMPORT_CONFIG settings over the environment', function () {
      const settings = serverSettings({THEME: 'reserved', PALETTE: 'blue-orange'});
      // colors sets the theme only: the environment's PALETTE stays.
      assert.deepStrictEqual(pick(display.applyImported(settings, {theme: 'colors'})),
        Object.assign({}, ALIASES.colors, {palette: 'blue-orange'}));
      assert.deepStrictEqual(pick(display.applyImported(serverSettings({THEME: 'reserved'}), {theme: 'colorblindfriendly'})),
        ALIASES.colorblindfriendly);
      assert.deepStrictEqual(pick(display.applyImported(serverSettings({PALETTE: 'blue-orange'}), {readings: 'line'})),
        Object.assign({}, DEFAULTS, {palette: 'blue-orange', readings: 'line'}));
    });

    it('takes PALETTE=high-contrast under every theme, over THEME=colorblindfriendly too', function () {
      display.CHOICES.theme.concat(Object.keys(ALIASES)).forEach(theme => {
        assert.strictEqual(serverSettings({THEME: theme, PALETTE: 'High-Contrast'}).palette, 'high-contrast', theme);
      });
      assert.deepStrictEqual(pick(display.applyImported(serverSettings({}), {palette: 'high-contrast'})),
        Object.assign({}, DEFAULTS, {palette: 'high-contrast'}));
    });

    it('takes values in any case and ignores unknown ones', function () {
      assert.deepStrictEqual(pick(serverSettings({THEME: 'Reserved', PALETTE: 'BLUE-ORANGE', READINGS: 'Both'})),
        {theme: 'reserved', palette: 'blue-orange', readings: 'both'});
      assert.deepStrictEqual(pick(serverSettings({THEME: 'neon', PALETTE: 'colorblind', READINGS: 'bars'})), DEFAULTS);
      assert.deepStrictEqual(pick(serverSettings({THEME: 'reserved', COLOR_USE: 'immersive', LAYOUT: 'classic'})),
        Object.assign({}, DEFAULTS, {theme: 'reserved'}), 'COLOR_USE and LAYOUT are not settings');
    });

    it('leaves thresholds, units and alarms unchanged', function () {
      const plain = serverSettings({});
      const changed = serverSettings({THEME: 'reserved', PALETTE: 'blue-orange', READINGS: 'line'});
      ['units', 'thresholds', 'alarmUrgentHigh', 'alarmHigh', 'alarmLow', 'alarmUrgentLow', 'alarmTypes', 'enable'].forEach(key => {
        assert.deepStrictEqual(changed[key], plain[key], key);
      });
    });
  });

  describe('browser settings', function () {
    let env, state, storage, browserSettings;
    const client = {browserUtils: {}, translate: value => value};

    beforeEach(function () {
      env = createSecureDOM('<!doctype html><html><body></body></html>');
      state = domGlobals.installDomGlobals(env);
      domGlobals.defineConfigurable(global, 'location', env.window.location);
      storage = require('../lib/client/storage').localStorage;
      browserSettings = require('../lib/client/browser-settings');
      KEYS.forEach(key => storage.remove(key));
    });

    afterEach(function () {
      KEYS.forEach(key => storage.remove(key));
      delete global.location;
      domGlobals.restoreDomGlobals(state);
    });

    function browser (server) {
      const serverSettings = {settings: Object.assign({enable: 'ar2'}, server), extendedSettings: {}};
      // As lib/client/index.js does after loading the browser settings.
      return pick(display.applySaved(browserSettings(client, serverSettings, env.window.$), serverSettings.settings, storage));
    }

    it('uses the server settings when nothing is saved', function () {
      const server = pick(serverSettings({THEME: 'reserved', READINGS: 'line'}));
      assert.deepStrictEqual(browser(server), Object.assign({}, DEFAULTS, {theme: 'reserved', readings: 'line'}));
    });

    it('lets saved choices take precedence over the server', function () {
      storage.set('theme', '2014'); // stored as JSON: read back as the number 2014
      storage.set('palette', 'blue-orange');
      assert.deepStrictEqual(browser({theme: 'reserved', palette: 'standard', readings: 'both'}),
        {theme: '2014', palette: 'blue-orange', readings: 'both'});
    });

    Object.keys(ALIASES).forEach(theme => {
      it('maps a saved THEME=' + theme + ' through the aliases', function () {
        storage.set('theme', theme);
        const server = {theme: 'reserved', palette: 'standard', readings: 'line'};
        const expected = Object.assign({}, server, display.THEME_ALIASES[theme]);
        assert.deepStrictEqual(browser(server), expected);
      });
    });

    it('takes a saved high-contrast palette over the server', function () {
      storage.set('palette', 'high-contrast');
      assert.deepStrictEqual(browser({theme: 'reserved', palette: 'blue-orange'}),
        Object.assign({}, DEFAULTS, {theme: 'reserved', palette: 'high-contrast'}));
    });

    it('lets a saved palette win over a saved colorblindfriendly', function () {
      storage.set('theme', 'colorblindfriendly');
      storage.set('palette', 'standard');
      assert.deepStrictEqual(browser({}), DEFAULTS);
    });
  });

  describe('colour function', function () {
    const thresholds = {bgLow: 55, bgTargetBottom: 80, bgTargetTop: 180, bgHigh: 260};
    const values = {urgent: [40, 300], warning: [70, 200], inrange: [80, 120, 180]};
    const expected = {
      standard: {inrange: '#4cff00', warning: 'yellow', urgent: 'red'},
      'blue-orange': {inrange: '#56B4E9', warning: '#E69F00', urgent: '#D55E00'},
      'high-contrast': {inrange: '#77DD99', warning: '#FFFF55', urgent: '#FF7766'},
      'teal-violet': {inrange: '#40E0D0', warning: '#8F7BFF', urgent: '#FF2A1A'}
    };
    // Reserved and 2014 draw readings grey; high contrast uses a lighter grey.
    const reservedGrey = {standard: 'grey', 'blue-orange': 'grey', 'high-contrast': '#B0B0B0', 'teal-violet': 'grey'};

    display.CHOICES.palette.forEach(palette => {
      Object.keys(values).forEach(range => {
        it('colours ' + range + ' readings under immersive with the ' + palette + ' palette', function () {
          values[range].forEach(sgv => {
            const settings = {theme: 'immersive', palette};
            assert.strictEqual(display.sgvToRange(sgv, thresholds), range, String(sgv));
            assert.strictEqual(display.sgvToColor(sgv, thresholds, settings), expected[palette][range], String(sgv));
            assert.strictEqual(display.sgvToColoredRange(sgv, thresholds, settings), range, String(sgv));
          });
        });

        ['reserved', '2014'].forEach(theme => {
          it('keeps ' + range + ' readings grey under ' + theme + ' with the ' + palette + ' palette', function () {
            values[range].forEach(sgv => {
              const settings = {theme, palette};
              assert.strictEqual(display.sgvToColor(sgv, thresholds, settings), reservedGrey[palette], String(sgv));
              assert.strictEqual(display.sgvToColoredRange(sgv, thresholds, settings), '', String(sgv));
            });
          });
        });
      });
    });

    it('follows the THEME alias when given only a theme', function () {
      assert.strictEqual(display.sgvToColor(120, thresholds, {theme: 'default'}), '#4cff00');
      assert.strictEqual(display.sgvToColor(120, thresholds, {theme: 'colors'}), '#4cff00');
      assert.strictEqual(display.sgvToColor(300, thresholds, {theme: 'colorblindfriendly'}), '#D55E00');
      assert.strictEqual(display.sgvToColor(120, thresholds, {theme: 'classic'}), 'grey');
    });

    it('gives the report canvas its own shades, unchanged for the standard palette', function () {
      const target = {bgLow: 70, bgTargetBottom: 70, bgTargetTop: 180, bgHigh: 180};
      const report = palette => sgv => display.sgvToColor(sgv, target, {theme: 'immersive', palette}, 'light');
      assert.deepStrictEqual([60, 120, 200].map(report('standard')), ['red', 'darkgreen', 'red']);
      assert.deepStrictEqual([60, 120, 200].map(report('blue-orange')), ['#9C2E00', '#0072B2', '#9C2E00']);
      const outside = {bgLow: 55, bgTargetBottom: 80, bgTargetTop: 180, bgHigh: 260};
      assert.strictEqual(display.sgvToColor(200, outside, {theme: 'immersive', palette: 'blue-orange'}, 'light'), '#C08000');
      assert.deepStrictEqual([60, 75, 120, 200].map(report('high-contrast')), ['#700000', '#005C33', '#005C33', '#700000']);
      const warning = sgv => display.sgvToColor(sgv, {bgLow: 55, bgTargetBottom: 80, bgTargetTop: 180, bgHigh: 260}, {palette: 'high-contrast'}, 'light');
      assert.deepStrictEqual([70, 200].map(warning), ['#906600', '#906600']);
      assert.deepStrictEqual([60, 75, 120, 200].map(report('teal-violet')), ['#D7190A', '#007F76', '#007F76', '#D7190A']);
      const warningOnly = {bgLow: 55, bgTargetBottom: 80, bgTargetTop: 180, bgHigh: 260};
      assert.strictEqual(display.sgvToColor(200, warningOnly, {theme: 'immersive', palette: 'teal-violet'}, 'light'), '#6A4CFF');
    });

    it('keeps high-contrast reading colours at 7:1 on the dark backgrounds and 5:1 on the report', function () {
      const {dark, light} = display.PALETTES['high-contrast'];
      ['inrange', 'warning', 'urgent', 'reserved'].forEach(role => {
        ['#101419', '#000000'].forEach(bg => assert.ok(contrast(dark[role], bg) >= 7, role + ' on ' + bg + ': ' + contrast(dark[role], bg)));
      });
      ['inrange', 'warning', 'urgent'].forEach(role => {
        assert.ok(contrast(light[role], '#ffffff') >= 5, role + ' on the report: ' + contrast(light[role], '#ffffff'));
      });
    });

    it('keeps high-contrast in range, warning and urgent apart in brightness, not hue alone', function () {
      ['dark', 'light'].forEach(surface => {
        const c = display.PALETTES['high-contrast'][surface];
        [['inrange', 'warning'], ['inrange', 'urgent'], ['warning', 'urgent']].forEach(([a, b]) => {
          assert.ok(contrast(c[a], c[b]) >= 1.5, surface + ' ' + a + '/' + b + ': ' + contrast(c[a], c[b]));
        });
      });
    });

    // Report shades told apart: minimum CIEDE2000 difference between in range,
    // outside target and urgent on the white report canvas, under normal
    // vision and simulated protanopia, deuteranopia and tritanopia (Machado
    // 2009, severity 1.0). Measured minimums: blue-orange 21.6 (deutan,
    // outside target/urgent), teal-violet 16.8, high-contrast 11.0; the earlier
    // blue-orange shades (#A86A00, #D55E00) were 0.8 apart under protanopia.
    // Standard is the 15.0.9 green and red and is checked under normal vision
    // only; the other palettes exist for colour vision that differs.
    const REPORT_MIN_DIFFERENCE = 10;
    it('keeps every palette\'s report shades apart, under colour blindness too for the colour-blind palettes', function () {
      const roles = ['inrange', 'warning', 'urgent'];
      display.CHOICES.palette.forEach(palette => {
        const light = display.PALETTES[palette].light;
        const visions = palette === 'standard' ? ['normal'] : vision.VISION;
        visions.forEach(kind => {
          roles.forEach((a, i) => roles.slice(i + 1).forEach(b => {
            const d = vision.difference(light[a], light[b], kind);
            assert.ok(d >= REPORT_MIN_DIFFERENCE, palette + ' ' + a + '/' + b + ' under ' + kind + ': ' + d.toFixed(1));
          }));
        });
      });
    });

    it('keeps blue-orange outside target and urgent apart in lightness on the report', function () {
      const {warning, urgent} = display.PALETTES['blue-orange'].light;
      assert.ok(vision.lightness(warning) - vision.lightness(urgent) >= 20, warning + ' / ' + urgent);
    });

    it('measures CIEDE2000 as published (Sharma, Wu and Dalal 2005 test pairs)', function () {
      [[[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
        [[50, 0, 0], [50, -1, 2], 2.3669],
        [[50, 2.5, 0], [73, 25, -18], 27.1492],
        [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644]].forEach(([a, b, expected]) => {
        assert.ok(Math.abs(vision.deltaE2000(a, b) - expected) < 1e-4, JSON.stringify([a, b]) + ': ' + vision.deltaE2000(a, b));
      });
    });

    display.CHOICES.palette.forEach(palette => {
      it('keeps every ' + palette + ' range colour at 3:1 against its background', function () {
        ['inrange', 'warning', 'urgent'].forEach(range => {
          const dark = display.PALETTES[palette].dark[range];
          const light = display.PALETTES[palette].light[range];
          ['#101419', '#000000'].forEach(bg => assert.ok(contrast(dark, bg) >= 3, palette + ' ' + range + ' ' + dark + ' on ' + bg));
          assert.ok(contrast(light, '#ffffff') >= 3, palette + ' ' + range + ' ' + light + ' on the report canvas');
        });
      });
    });
  });

  describe('page and readings', function () {
    it('shows the responsive page under immersive and reserved, and the Classic page under 2014', function () {
      assert.strictEqual(display.isResponsive({theme: 'immersive'}), true);
      assert.strictEqual(display.isResponsive({theme: 'reserved'}), true);
      assert.strictEqual(display.isResponsive({theme: '2014'}), false);
      assert.strictEqual(display.isResponsive({theme: 'classic'}), false);
      assert.strictEqual(display.isResponsive({}), true);
      ['default', 'colors', 'modern', 'colorblindfriendly'].forEach(theme => {
        assert.strictEqual(display.isResponsive({theme}), true, theme);
      });
    });

    it('always draws dots under 2014', function () {
      ['dots', 'line', 'both'].forEach(readings => {
        assert.strictEqual(display.readingsMode({theme: '2014', readings}), 'dots', readings);
        assert.strictEqual(display.readingsMode({theme: 'reserved', readings}), readings, readings);
      });
    });
  });

  describe('dashboard palette in CSS', function () {
    // The dashboard's alarm colours come from CSS custom properties; the chart's
    // come from lib/display-settings.js. They must name the same colours.
    function block (css, selector) {
      const start = css.indexOf(selector + ' {');
      assert.ok(start > -1, selector);
      const body = css.slice(start, css.indexOf('}', start));
      return Object.fromEntries(Array.from(body.matchAll(/--ns-([a-z-]+):\s*([^;]+);/g)).map(m => [m[1], m[2].trim()]));
    }

    it('sets the alarm colours of every palette once, matching the chart', function () {
      const css = fs.readFileSync(path.join(__dirname, '../static/css/main.css'), 'utf8');
      display.CHOICES.palette.forEach(palette => {
        const selector = palette === 'standard' ? ':root' : 'html.palette-' + palette;
        assert.strictEqual(css.split(selector + ' {').length, 2, selector + ' once');
        const vars = block(css, selector);
        ['inrange', 'warning', 'urgent'].forEach(range => {
          assert.strictEqual(vars[range], display.PALETTES[palette].dark[range], selector + ' --ns-' + range);
        });
        // Alarm text on the dashboard (pills, current value) needs 4.5:1.
        ['warning-text', 'urgent-text'].forEach(name => {
          ['#101419', '#000000'].forEach(bg => assert.ok(contrast(vars[name], bg) >= 4.5, selector + ' --ns-' + name + ' on ' + bg));
        });
      });
    });

    it('keeps high-contrast pill values at 7:1 on their pills', function () {
      const css = fs.readFileSync(path.join(__dirname, '../static/css/main.css'), 'utf8');
      const vars = block(css, 'html.palette-high-contrast');
      // Pill backgrounds from static/css/modern.css (.pill.warn, .pill.urgent) and the Classic pill (#000).
      [['warning-text', '#211f18'], ['urgent-text', '#371d24'], ['warning-text', '#000000'], ['urgent', '#000000'], ['urgent-border', '#101419']].forEach(([name, bg]) => {
        assert.ok(contrast(vars[name], bg) >= 7, '--ns-' + name + ' on ' + bg + ': ' + contrast(vars[name], bg));
      });
    });

    it('uses palette colours for alarms, allowing only the standard missing-variable fallbacks', function () {
      const main = fs.readFileSync(path.join(__dirname, '../static/css/main.css'), 'utf8');
      const modern = fs.readFileSync(path.join(__dirname, '../static/css/modern.css'), 'utf8');
      const rules = (main + modern).split('}').filter(rule => /(alarming|\.urgent|\.warning|\.inrange|\.warn\b)/.test(rule.split('{')[0]));
      rules.forEach(rule => {
        const declarations = (rule.split('{')[1] || '').replace(/var\(--ns-(?:urgent, red|warning, yellow)\)/g, '');
        assert.ok(!/:\s*[^;]*\b(red|yellow|#4cff00|#ff5353|#ff6565|#ffff00)\b/i.test(declarations), rule.trim());
      });
    });
  });

  describe('page classes', function () {
    it('puts the theme, palette and readings on the page and replaces stale ones', function () {
      const env = createSecureDOM('<!doctype html><html class="modern-ui palette-standard"><head></head><body></body></html>');
      const apply = require('../lib/client/dashboard-theme');
      const html = env.document.documentElement;
      apply(env.document, {theme: 'colorblindfriendly'});
      assert.deepStrictEqual(Array.from(html.classList).sort(), ['modern-ui', 'palette-blue-orange', 'readings-dots', 'theme-immersive']);
      apply(env.document, {theme: 'reserved', palette: 'standard', readings: 'both'});
      assert.deepStrictEqual(Array.from(html.classList).sort(), ['modern-ui', 'palette-standard', 'readings-both', 'theme-reserved']);
      apply(env.document, {theme: '2014', readings: 'line'});
      assert.deepStrictEqual(Array.from(html.classList).sort(), ['palette-standard', 'readings-dots', 'theme-2014']);
      env.cleanup();
    });
  });
});
