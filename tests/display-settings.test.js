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

function pick (settings) {
  return Object.fromEntries(KEYS.map(key => [key, settings[key]]));
}

function other (key, value) {
  return display.CHOICES[key].find(choice => choice !== value);
}

// WCAG 2.2 contrast ratio from relative luminance, for the high-contrast gate.
function luminance (colour) {
  const named = {grey: '#808080', gray: '#808080'};
  const hex = (named[colour] || colour).replace('#', '');
  const channel = i => {
    const v = parseInt(hex.substr(i * 2, 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

function ratio (a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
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
      'high-contrast': {inrange: '#77DD99', warning: '#FFFF55', urgent: '#FF7766'}
    };
    // Reserved and 2014 draw readings grey; high contrast uses a lighter grey.
    const reservedGrey = {standard: 'grey', 'blue-orange': 'grey', 'high-contrast': '#B0B0B0'};

    ['standard', 'blue-orange', 'high-contrast'].forEach(palette => {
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
      assert.deepStrictEqual([60, 120, 200].map(report('blue-orange')), ['#D55E00', '#0072B2', '#D55E00']);
      assert.deepStrictEqual([60, 75, 120, 200].map(report('high-contrast')), ['#700000', '#005C33', '#005C33', '#700000']);
      const warning = sgv => display.sgvToColor(sgv, {bgLow: 55, bgTargetBottom: 80, bgTargetTop: 180, bgHigh: 260}, {palette: 'high-contrast'}, 'light');
      assert.deepStrictEqual([70, 200].map(warning), ['#906600', '#906600']);
    });

    it('keeps high-contrast reading colours at 7:1 on the dark backgrounds and 5:1 on the report', function () {
      const {dark, light} = display.PALETTES['high-contrast'];
      ['inrange', 'warning', 'urgent', 'reserved'].forEach(role => {
        ['#101419', '#000000'].forEach(bg => assert.ok(ratio(dark[role], bg) >= 7, role + ' on ' + bg + ': ' + ratio(dark[role], bg)));
      });
      ['inrange', 'warning', 'urgent'].forEach(role => {
        assert.ok(ratio(light[role], '#ffffff') >= 5, role + ' on the report: ' + ratio(light[role], '#ffffff'));
      });
    });

    it('keeps high-contrast in range, warning and urgent apart in brightness, not hue alone', function () {
      ['dark', 'light'].forEach(surface => {
        const c = display.PALETTES['high-contrast'][surface];
        [['inrange', 'warning'], ['inrange', 'urgent'], ['warning', 'urgent']].forEach(([a, b]) => {
          assert.ok(ratio(c[a], c[b]) >= 1.5, surface + ' ' + a + '/' + b + ': ' + ratio(c[a], c[b]));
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
      [[':root', 'standard'], ['html.palette-blue-orange', 'blue-orange'], ['html.palette-high-contrast', 'high-contrast']].forEach(([selector, palette]) => {
        const vars = block(css, selector);
        ['inrange', 'warning', 'urgent'].forEach(range => {
          assert.strictEqual(vars[range], display.PALETTES[palette].dark[range], selector + ' --ns-' + range);
        });
      });
    });

    it('keeps high-contrast pill values at 7:1 on their pills', function () {
      const css = fs.readFileSync(path.join(__dirname, '../static/css/main.css'), 'utf8');
      const vars = block(css, 'html.palette-high-contrast');
      // Pill backgrounds from static/css/modern.css (.pill.warn, .pill.urgent) and the Classic pill (#000).
      [['warning-text', '#211f18'], ['urgent-text', '#371d24'], ['warning-text', '#000000'], ['urgent', '#000000'], ['urgent-border', '#101419']].forEach(([name, bg]) => {
        assert.ok(ratio(vars[name], bg) >= 7, '--ns-' + name + ' on ' + bg + ': ' + ratio(vars[name], bg));
      });
    });

    it('leaves no fixed alarm colour in the alarm rules', function () {
      const main = fs.readFileSync(path.join(__dirname, '../static/css/main.css'), 'utf8');
      const modern = fs.readFileSync(path.join(__dirname, '../static/css/modern.css'), 'utf8');
      const rules = (main + modern).split('}').filter(rule => /(alarming|\.urgent|\.warning|\.inrange|\.warn\b)/.test(rule.split('{')[0]));
      rules.forEach(rule => {
        assert.ok(!/:\s*[^;]*\b(red|yellow|#4cff00|#ff5353|#ff6565|#ffff00)\b/i.test(rule.split('{')[1] || ''), rule.trim());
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
