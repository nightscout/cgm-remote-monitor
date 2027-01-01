'use strict';

// Display settings. See docs/modern-dashboard.md, "Display settings".
//
//   theme     immersive | reserved | 2014   which page, and which readings carry colour
//   palette   standard | blue-orange | high-contrast | teal-violet   which colours are used
//   readings  dots | line | both            how readings are drawn (not under 2014)
//
// None of them changes thresholds, units, alarms, calculations or plugins.

var CHOICES = {
  theme: ['immersive', 'reserved', '2014']
  , palette: ['standard', 'blue-orange', 'high-contrast', 'teal-violet']
  , readings: ['dots', 'line', 'both']
};

var KEYS = Object.keys(CHOICES);

var ENV_NAMES = { theme: 'THEME', palette: 'PALETTE', readings: 'READINGS' };

var DEFAULTS = {
  theme: 'immersive'
  , palette: 'standard'
  , readings: 'dots'
};

// THEME values that shipped (default, colors, colorblindfriendly) or were on
// dev (modern), and classic as another name for 2014. A palette given
// explicitly at the same layer wins over the alias's palette.
var THEME_ALIASES = {
  default: { theme: 'immersive' }
  , colors: { theme: 'immersive' }
  , modern: { theme: 'immersive' }
  , colorblindfriendly: { theme: 'immersive', palette: 'blue-orange' }
  , classic: { theme: '2014' }
};

// Colours by palette and surface. `dark` is the dashboard (classic #000,
// responsive #101419); `light` is the report canvas (#fff). The dashboard's
// CSS custom properties (static/css/main.css, :root and html.palette-*)
// carry the same dark values; tests/display-settings.test.js keeps them equal.
// Okabe-Ito colours: sky blue, orange, vermilion; blue for the light canvas,
// where sky blue and orange fall under 3:1 against white, and there a lighter
// orange and a darker vermilion, which stay apart in lightness where
// red-green colour blindness makes their hues alike. High contrast (low
// vision): at least 7:1 on both dark backgrounds and 5:1 on white, with in
// range, warning and urgent apart in lightness as well as hue. Teal, violet and
// red stay apart under blue-yellow (tritan) as well as red-green colour
// blindness (docs/modern-dashboard.md, "Display settings").
var PALETTES = {
  standard: {
    dark: { inrange: '#4cff00', warning: 'yellow', urgent: 'red', reserved: 'grey' }
    , light: { inrange: 'darkgreen', warning: '#A86A00', urgent: 'red', reserved: 'gray' }
  }
  , 'blue-orange': {
    dark: { inrange: '#56B4E9', warning: '#E69F00', urgent: '#D55E00', reserved: 'grey' }
    , light: { inrange: '#0072B2', warning: '#C08000', urgent: '#9C2E00', reserved: 'gray' }
  }
  , 'high-contrast': {
    dark: { inrange: '#77DD99', warning: '#FFFF55', urgent: '#FF7766', reserved: '#B0B0B0' }
    , light: { inrange: '#005C33', warning: '#906600', urgent: '#700000', reserved: 'gray' }
  }
  , 'teal-violet': {
    dark: { inrange: '#40E0D0', warning: '#8F7BFF', urgent: '#FF2A1A', reserved: 'grey' }
    , light: { inrange: '#007F76', warning: '#6A4CFF', urgent: '#D7190A', reserved: 'gray' }
  }
};

// Browser storage keeps JSON, so a saved 2014 comes back as a number.
function lower (value) {
  if (typeof value === 'number') value = String(value);
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function normal (key, value) {
  var name = lower(value);
  return CHOICES[key].indexOf(name) > -1 ? name : undefined;
}

// Resolve the three settings from one layer of values ({theme, palette,
// readings}): an explicit valid setting, else the THEME alias, else `base`
// (the layer below), else the defaults.
function resolve (values, base) {
  values = values || {};
  base = base || DEFAULTS;
  var theme = lower(values.theme);
  var alias = Object.prototype.hasOwnProperty.call(THEME_ALIASES, theme) ? THEME_ALIASES[theme] : {};
  var result = {};
  KEYS.forEach(function eachKey (key) {
    result[key] = normal(key, values[key]) || alias[key] || normal(key, base[key]) || DEFAULTS[key];
  });
  return result;
}

// The responsive page: THEME immersive or reserved. 2014 is the Classic page.
function isResponsive (settings) {
  return resolve(settings).theme !== '2014';
}

// How readings are drawn: 2014 always draws dots.
function readingsMode (settings) {
  var display = resolve(settings);
  return display.theme === '2014' ? 'dots' : display.readings;
}

// Range of a glucose value in mg/dl against the four thresholds.
function sgvToRange (sgv, thresholds) {
  if (sgv > thresholds.bgHigh || sgv < thresholds.bgLow) return 'urgent';
  if (sgv > thresholds.bgTargetTop || sgv < thresholds.bgTargetBottom) return 'warning';
  return 'inrange';
}

function colorsFor (display, surface) {
  var palette = PALETTES[display.palette] || PALETTES.standard;
  return palette[surface === 'light' ? 'light' : 'dark'];
}

// Readings carry colour only under immersive. Under reserved and 2014 they are
// grey: colour is kept for the alarm display.
function coloursReadings (display) {
  return display.theme === 'immersive';
}

function rangeToColor (range, display, surface) {
  display = resolve(display);
  var colors = colorsFor(display, surface);
  if (!coloursReadings(display)) return colors.reserved;
  return colors[range] || colors.reserved;
}

function sgvToColor (sgv, thresholds, display, surface) {
  return rangeToColor(sgvToRange(sgv, thresholds), display, surface);
}

// The class given to the current value: none under reserved and 2014, so the
// current value stays grey unless an alarm is active (the alarm display has
// its own classes).
function sgvToColoredRange (sgv, thresholds, display) {
  return coloursReadings(resolve(display)) ? sgvToRange(sgv, thresholds) : '';
}

// Classes on <html> so CSS can follow the settings.
function htmlClasses (display) {
  display = resolve(display);
  return ['theme-' + display.theme, 'palette-' + display.palette, 'readings-' + readingsMode(display)];
}

// The server's settings: THEME (already read into settings.theme by
// lib/settings.js), PALETTE and READINGS (read with readEnv), each resolved
// with the THEME aliases (lib/server/env.js). PALETTE and READINGS are kept
// out of lib/settings.js, which the clock bundle loads.
function applyServer (settings, readEnv) {
  var values = { theme: settings.theme };
  KEYS.forEach(function eachKey (key) {
    if (key !== 'theme') values[key] = readEnv(ENV_NAMES[key]);
  });
  return Object.assign(settings, resolve(values));
}

// Settings imported with IMPORT_CONFIG apply over the environment's.
function applyImported (settings, imported) {
  return Object.assign(settings, resolve(imported, settings));
}

// The browser's settings resolve in two layers, so a saved browser choice
// takes precedence over the server: the server's settings first, then what
// this browser saved (a saved THEME from an earlier release maps through the
// aliases).
function applySaved (settings, serverSettings, storage) {
  var saved = {};
  KEYS.forEach(function eachSaved (key) {
    var value = storage.get(key);
    if (value !== undefined && value !== null) saved[key] = value;
  });
  return Object.assign(settings, resolve(saved, resolve(serverSettings || {})));
}

module.exports = {
  CHOICES: CHOICES
  , KEYS: KEYS
  , DEFAULTS: DEFAULTS
  , THEME_ALIASES: THEME_ALIASES
  , PALETTES: PALETTES
  , ENV_NAMES: ENV_NAMES
  , resolve: resolve
  , applyServer: applyServer
  , applyImported: applyImported
  , applySaved: applySaved
  , isResponsive: isResponsive
  , readingsMode: readingsMode
  , sgvToRange: sgvToRange
  , rangeToColor: rangeToColor
  , sgvToColor: sgvToColor
  , sgvToColoredRange: sgvToColoredRange
  , htmlClasses: htmlClasses
};
