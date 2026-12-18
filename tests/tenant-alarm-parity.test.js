'use strict';

// Alarm parity (maintainer ruling A1, 2026-12-18): a tenant resolves the same
// alarm configuration as a single site with the same environment. The default
// tenant (an empty environment document, as provisioning stores it without an
// environment, lib/tenant-registry/provision.js, and the default operator
// policy) is the core case. The single site is this tree's own parser
// (lib/server/env.js on the process environment), never hard-coded values, so
// the test keeps meaning parity if the defaults change. The tenant side is the
// evaluator's path: resolveEffectiveSettings, then applySettings
// (lib/server/serve/evaluator-config.js), which parses the document with the
// single-site parser and applies the owner layer.
// covers: lib/server/tenant-app/environment.js, lib/server/serve/evaluator-config.js, lib/tenant-settings/component.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const moment = require('moment-timezone');
const { resolveEffectiveSettings } = require('../lib/tenant-settings/component');
const evaluatorConfig = require('../lib/server/serve/evaluator-config');

const DEFAULT_POLICY = Object.freeze({ deployment: {}, overrides: {}, generation: 1 });
// A single site's process environment: the deployment's own names only, plus
// the settings under test.
const DEPLOYMENT = Object.freeze({ API_SECRET: 'synthetic-parity-secret-0123456789' });

// A fresh single-site env (lib/server/env.js holds one settings object per
// module load), with the process environment replaced for the call only. The
// module cache entry is put back so other files keep their instance.
function singleSite (variables) {
  const file = require.resolve('../lib/server/env');
  const cached = require.cache[file];
  const saved = { ...process.env };
  delete require.cache[file];
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, DEPLOYMENT, variables);
  const { info, log } = console;
  try {
    console.info = console.log = () => {};
    return require(file)();
  } finally {
    Object.assign(console, { info, log });
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
    if (cached) require.cache[file] = cached; else delete require.cache[file];
  }
}
function tenant (document) {
  const state = resolveEffectiveSettings({ version: 1, values: {}, environment: document }, DEFAULT_POLICY);
  return evaluatorConfig.applySettings({ identity: 'synthetic-parity' }, state).env;
}

const ALARM_PLUGINS = ['simplealarms', 'ar2', 'timeago', 'upbat', 'treatmentnotify', 'cage', 'sage', 'iage', 'bage', 'pump', 'loop', 'openaps', 'speech'];
function alarmConfiguration (env) {
  const settings = env.settings;
  const enabled = ALARM_PLUGINS.filter(name => settings.enable.includes(name));
  return {
    units: settings.units,
    alarmTypes: settings.alarmTypes,
    enabledAlarmPlugins: enabled,
    thresholds: { ...settings.thresholds },
    flags: Object.fromEntries(Object.keys(settings).filter(key => /^alarm/.test(key) && key !== 'alarmTypes' && typeof settings[key] !== 'function')
      .sort().map(key => [key, settings[key]])),
    extended: Object.fromEntries(enabled.filter(name => env.extendedSettings[name]).map(name => [name, env.extendedSettings[name]]))
  };
}

// The server plugins (lib/plugins) evaluated over one synthetic reading
// history with the given env: the highest alarm each scenario raises, after
// the env's own alarm enables (settings.isAlarmEventEnabled).
const language = require('../lib/language')(fs);
const levels = require('../lib/levels');
function raised (env, mgdls) {
  const ctx = { settings: env.settings, language, levels, moment, runtimeState: 'loaded' };
  ctx.ddata = require('../lib/data/ddata')();
  ctx.notifications = require('../lib/notifications')(env, ctx);
  ctx.plugins = require('../lib/plugins')(ctx).registerServerDefaults();
  const now = Date.now();
  ctx.ddata.sgvs = mgdls.map((mgdl, index) => ({ mills: now - (mgdls.length - 1 - index) * 5 * 60 * 1000, mgdl, direction: 'Flat' }));
  ctx.notifications.initRequests();
  const sbx = require('../lib/sandbox')().serverInit(env, ctx);
  ctx.plugins.setProperties(sbx);
  ctx.plugins.checkNotifications(sbx);
  const alarm = ctx.notifications.findHighestAlarm('default', notify => env.settings.isAlarmEventEnabled(notify));
  return alarm ? { level: alarm.level, eventName: alarm.eventName, plugin: alarm.plugin && alarm.plugin.name } : null;
}
// Synthetic mg/dL histories, oldest first.
const SCENARIOS = Object.freeze({
  'in range': [110, 110, 110],
  'rising toward high': [150, 175, 200],
  high: [270, 275, 280],
  'urgent high': [390, 395, 400],
  'falling toward low': [110, 95, 80],
  low: [70, 68, 66],
  'urgent low': [48, 45, 42]
});

// The default tenant first; then documents that exercise ALARM_TYPES, the
// thresholds, an mmol display and the alarm enables, each against a single
// site with the same environment.
const ENVIRONMENTS = Object.freeze({
  'default (empty document)': {},
  'ALARM_TYPES=simple': { ALARM_TYPES: 'simple' },
  'ALARM_TYPES=predict simple': { ALARM_TYPES: 'predict simple' },
  'thresholds set (simple alarms implied)': { BG_HIGH: '250', BG_TARGET_TOP: '170', BG_TARGET_BOTTOM: '75', BG_LOW: '60' },
  'mmol display with mmol targets': { DISPLAY_UNITS: 'mmol', BG_TARGET_TOP: '10', BG_TARGET_BOTTOM: '4' },
  'alarm enables off': { ALARM_URGENT_HIGH: 'off', ALARM_LOW: 'off', ALARM_TIMEAGO_WARN: 'off' },
  'ENABLE and DISABLE': { ENABLE: 'careportal simplealarms', DISABLE: 'ar2' }
});

describe('tenant alarm parity with a single site (ruling A1)', function () {
  for (const [label, document] of Object.entries(ENVIRONMENTS)) {
    it('resolves the same alarm configuration as a single site: ' + label, function () {
      const site = alarmConfiguration(singleSite(document));
      const own = alarmConfiguration(tenant(document));
      assert.ok(site.enabledAlarmPlugins.some(name => ['ar2', 'simplealarms'].includes(name)), 'the single site enables a glucose alarm plugin');
      assert.deepEqual(own, site, 'ALARM_PARITY tenant alarm configuration equals the single site\'s');
    });
  }

  // ar2 on the default environment; simplealarms where thresholds are set.
  for (const [label, plugin] of [['default (empty document)', 'ar2'], ['thresholds set (simple alarms implied)', 'simplealarms']]) {
    it('raises the same alarms as a single site over synthetic readings: ' + label, function () {
      const site = singleSite(ENVIRONMENTS[label]), own = tenant(ENVIRONMENTS[label]);
      const observed = Object.fromEntries(Object.entries(SCENARIOS).map(([name, mgdls]) => [name, { site: raised(site, mgdls), tenant: raised(own, mgdls) }]));
      for (const [name, { site: expected, tenant: actual }] of Object.entries(observed)) {
        assert.deepEqual(actual, expected, 'ALARM_PARITY ' + name);
      }
      for (const name of ['urgent high', 'urgent low']) {
        assert.equal(observed[name].site?.plugin, plugin, 'the single site alarms on ' + name + ' with ' + plugin);
      }
      assert.equal(observed['in range'].site, null, 'no alarm in range');
    });
  }
});
