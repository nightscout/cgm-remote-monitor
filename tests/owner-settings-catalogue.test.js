'use strict';

// Owner settings catalogue (maintainer ruling A3, 2026-12-18; decision
// owner-settings-projected-catalogue): every owner-writable name, the
// projected display keys plus the plugin `enable` list and the four glucose
// thresholds, goes through the typed validation path of the settings
// component. A valid value is accepted and stored as typed; an invalid value
// is refused by name, and nothing is stored. No database: the store is in
// memory, the path is the same createTenantSettings the owner REST route calls.
// covers: lib/tenant-settings/catalogue.js, lib/tenant-settings/component.js
const assert = require('node:assert/strict');
const catalogue = require('../lib/tenant-settings/catalogue');
const environment = require('../lib/server/tenant-app/environment');
const { createTenantSettings } = require('../lib/tenant-settings/component');

const CONTEXT = Object.freeze({ tenant: 'synthetic-tenant', principal: 'synthetic-owner', consumer: 'synthetic-console' });
const ALIASES = Object.freeze({ units: 'DISPLAY_UNITS', showSeconds: 'SHOW_SECONDS' });
const { THRESHOLDS, DEFAULTS } = catalogue;
const THRESHOLD_DEFAULTS = Object.fromEntries(THRESHOLDS.map(name => [name, DEFAULTS[name]]));

function service () {
  let state = { version: 1, values: {} };
  const writes = [];
  const settings = createTenantSettings({
    store: {
      async read () { return structuredClone(state); },
      async history () { return null; },
      async write (who, expectedVersion, values) {
        if (expectedVersion !== state.version) return null;
        writes.push(structuredClone(values));
        state = { version: state.version + 1, values: structuredClone(values) };
        return structuredClone(state);
      }
    },
    policyFor: async () => ({ deployment: {}, overrides: {}, generation: 1 }),
    authorize: async () => true
  });
  return { settings, writes, version: () => state.version };
}

// One valid and one invalid value per name, from the type of its default, so
// a name added to the catalogue is covered without editing this table.
function cases (name) {
  const fallback = DEFAULTS[name];
  if (name === 'DISPLAY_UNITS') return { valid: 'mmol', invalid: ['mmol/L', 1] };
  if (name === 'enable') return { valid: ['ar2', 'careportal', 'simplealarms'], invalid: [['AR2'], 'ar2', ['ar2', 'ar2']] };
  if (THRESHOLDS.includes(name)) return { valid: fallback + 5, invalid: [601, 29, String(fallback), Number.NaN] };
  if (Array.isArray(fallback)) return { valid: [5, 10, 20], invalid: [['5'], 5, [Number.POSITIVE_INFINITY]] };
  if (typeof fallback === 'boolean') return { valid: !fallback, invalid: [String(!fallback), 1, null] };
  if (typeof fallback === 'number') return { valid: fallback + 1, invalid: [String(fallback + 1), Number.POSITIVE_INFINITY, true] };
  if (typeof fallback === 'string') return { valid: fallback + '-synthetic', invalid: [1, true, null] };
  throw new Error('no cases for the catalogue type of ' + name);
}
// The thresholds are written as a complete set (decision owner-alarm-thresholds).
const write = (name, value) => THRESHOLDS.includes(name) ? { ...THRESHOLD_DEFAULTS, [name]: value } : { [name]: value };

describe('owner settings catalogue: typed validation of every owner-writable name (ruling A3)', function () {
  it('is the projected display catalogue plus enable and the four thresholds', function () {
    const expected = environment.CLIENT_KEYS.map(key => ALIASES[key] || key).concat('enable', THRESHOLDS);
    assert.deepEqual(Object.keys(DEFAULTS).sort(), expected.slice().sort());
    assert.ok(Object.keys(DEFAULTS).length >= 30, 'the catalogue is not empty');
  });

  for (const name of Object.keys(DEFAULTS)) {
    it('accepts a valid ' + name + ', stores it as typed and projects it; refuses invalid values by name', async function () {
      const { valid, invalid } = cases(name);
      assert.ok(catalogue.valid(name, DEFAULTS[name]), 'the default itself is valid');
      const { settings, writes, version } = service();
      const result = await settings.replace(CONTEXT, 1, write(name, valid));
      assert.deepEqual(writes.at(-1)[name], valid, 'stored as typed');
      assert.equal(typeof writes.at(-1)[name], typeof valid);
      assert.deepEqual(result.effective[name], { value: valid, source: 'owner', policy: { mode: 'open', source: 'catalogue' }, storedOwnerValue: valid });
      const projected = catalogue.project(result.effective);
      const key = Object.keys(ALIASES).find(alias => ALIASES[alias] === name) || name;
      assert.deepEqual(THRESHOLDS.includes(name) ? projected.thresholds[name] : projected[key], valid, 'projected into the environment typed');
      for (const value of invalid) {
        const stored = writes.length, before = version();
        await assert.rejects(settings.replace(CONTEXT, before, write(name, value)),
          error => error.code === 'SETTINGS_VALUE' && assert.deepEqual(error.details, [name]) === undefined,
          'refused by name: ' + name + ' = ' + JSON.stringify(value));
        assert.equal(writes.length, stored, 'nothing stored for a refused value');
        assert.equal(version(), before);
      }
    });
  }

  it('refuses a partial threshold set and a name outside the catalogue by name', async function () {
    const { settings, writes } = service();
    await assert.rejects(settings.replace(CONTEXT, 1, { bgHigh: 250 }), error => error.code === 'SETTINGS_VALUE' && error.details[0] === 'thresholds');
    for (const name of ['API_SECRET', 'BG_HIGH', 'alarmTypes', 'thresholdsTypo']) {
      await assert.rejects(settings.replace(CONTEXT, 1, { [name]: 'synthetic' }), error => error.code === 'SETTINGS_UNSUPPORTED' && error.details[0] === name);
    }
    assert.equal(writes.length, 0);
  });
});
