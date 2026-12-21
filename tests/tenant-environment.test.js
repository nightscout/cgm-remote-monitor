'use strict';

// The per-tenant environment's pure parts (roadmap section 4.8): which part a
// legacy setting belongs to, the stored document's shape, and the single-site
// parser run on a document. The PostgreSQL, REST and api path is the gate in
// tests/legacy-move-settings.integration.test.js.
// covers: lib/tenant-environment/names.js, lib/tenant-environment/document.js, lib/legacy-move/settings.js, lib/server/settings-from-env.js
const assert = require('node:assert/strict');
const names = require('../lib/tenant-environment/names');
const document = require('../lib/tenant-environment/document');
const { split } = require('../lib/legacy-move/settings');
const environment = require('../lib/server/tenant-app/environment');

describe('tenant environment', function () {
  it('classifies legacy settings into clinical, delivery, access, deployment and root', function () {
    const expected = { BG_HIGH: 'clinical', PUMP_WARN_RES: 'clinical', LOOP_WARN: 'clinical', FRAME_URL_1: 'clinical', ENABLE: 'clinical',
      PUSHOVER_API_TOKEN: 'delivery', MAKER_KEY: 'delivery', WEBHOOK_HOST: 'delivery', LOOP_APNS_KEY: 'delivery',
      LOOP_PUSH_SERVER_ENVIRONMENT: 'delivery', CONNECT_SOURCE: 'delivery', BRIDGE_PASSWORD: 'delivery',
      AUTH_DEFAULT_ROLES: 'access', TREATMENTS_AUTH: 'access', MONGO_CONNECTION: 'deployment', DBSIZE_MAX: 'deployment',
      V1_LOCALIZED_TIMESTAMP_DIGITS: 'deployment', WRITE_RESEND: 'deployment', API3_AUTOPRUNE_ENTRIES: 'deployment', API_SECRET: 'root', 'bad-name': 'invalid' };
    for (const [name, kind] of Object.entries(expected)) assert.equal(names.classOf(name), kind, name);
    for (const name of ['PUSHOVER_API_TOKEN', 'PUSHOVER_USER_KEY', 'MAKER_KEY', 'LOOP_APNS_KEY', 'LOOP_APNS_KEY_ID', 'LOOP_DEVELOPER_TEAM_ID',
      'CONNECT_SHARE_PASSWORD', 'CONNECT_SHARE_ACCOUNT_NAME', 'CONNECT_SOURCE_API_SECRET', 'BRIDGE_USER_NAME']) assert.ok(names.isSecret(name), name);
    for (const name of ['WEBHOOK_HOST', 'LOOP_PUSH_SERVER_ENVIRONMENT', 'CONNECT_SOURCE', 'BG_HIGH', 'PUMP_WARN_RES']) assert.ok(!names.isSecret(name), name);
  });

  it('BF-275 defaults to localized v1 timestamp digits and honors the deployment opt-out', function () {
    const key = 'V1_LOCALIZED_TIMESTAMP_DIGITS';
    const keys = [key, key.toLowerCase(), 'CUSTOMCONNSTR_' + key, 'CUSTOMCONNSTR_' + key.toLowerCase()];
    const saved = keys.map(name => process.env[name]);
    const site = require('../lib/server/env');
    const configured = () => [site(), environment(), environment.fromDocument({})]
      .map(env => env.v1LocalizedTimestampDigits);
    try {
      keys.forEach(name => { delete process.env[name]; });
      assert.deepEqual(configured(), [true, true, true]);
      process.env[key] = 'false';
      assert.deepEqual(configured(), [false, false, false]);
      process.env['CUSTOMCONNSTR_' + key] = ' ON ';
      assert.deepEqual(configured(), [true, true, true]);
    } finally {
      for (const [index, name] of keys.entries()) {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      }
    }
  });

  it('reads a legacy map as a single site does: CUSTOMCONNSTR_ first, upper case before lower, trimmed', function () {
    assert.deepEqual(names.normalize({ ' bg_high ': '10', BG_HIGH: ' 11 ', CUSTOMCONNSTR_BG_HIGH: '12', THEME: '', TIME_FORMAT: 24 }), { BG_HIGH: '12' });
    assert.deepEqual(names.normalize({ bg_low: '3', BG_LOW: '4' }), { BG_LOW: '4' });
  });

  it('splits an environment and keeps anonymous roles within the D22 floor', function () {
    const parts = split({ BG_HIGH: '200', PUSHOVER_API_TOKEN: 'synthetic', PORT: '1337', JWT_SIGNING_KEY_FILE: '/run/key', API_SECRET: 'synthetic-root',
      AUTH_DEFAULT_ROLES: 'readable careportal', TREATMENTS_AUTH: 'off' });
    assert.deepEqual(parts.clinical, { BG_HIGH: '200' });
    assert.deepEqual(parts.delivery, { PUSHOVER_API_TOKEN: 'synthetic' });
    assert.deepEqual(parts.anonymousRoles, ['readable']);
    assert.deepEqual(parts.review, ['AUTH_DEFAULT_ROLES', 'JWT_SIGNING_KEY_FILE', 'PORT', 'TREATMENTS_AUTH']);
    assert.deepEqual(split({}).anonymousRoles, ['readable'], 'a single site defaults to readable');
    assert.deepEqual(split({ AUTH_DEFAULT_ROLES: 'careportal' }).anonymousRoles, ['denied']);
  });

  it('stores secrets only as references and refuses any other stored shape', function () {
    assert.doesNotThrow(() => document.check({ BG_HIGH: '200', PUSHOVER_API_TOKEN: { secret: 'env-PUSHOVER_API_TOKEN-v2' } }));
    for (const bad of [{ PUSHOVER_API_TOKEN: 'plain-secret' }, { BG_HIGH: { secret: 'env-BG_HIGH-v1' } }, { MONGO_CONNECTION: 'x' }, { API_SECRET: 'x' }, { BG_HIGH: '' }]) {
      assert.throws(() => document.check(bad), { code: 'TENANT_ENVIRONMENT_INVALID' }, JSON.stringify(Object.keys(bad)));
    }
    assert.throws(() => document.values('clinical', { PUSHOVER_API_TOKEN: 'x' }), { code: 'TENANT_ENVIRONMENT_INVALID' });
    assert.deepEqual(document.names({ BG_HIGH: '200', MAKER_KEY: { secret: 'env-MAKER_KEY-v3' } }), { BG_HIGH: 'plain', MAKER_KEY: 'secret' });
  });

  it('parses a document with the single-site parser: a secret is presence only, a default tenant forecasts with ar2', function () {
    const env = environment.fromDocument({ ENABLE: 'careportal', PUSHOVER_API_TOKEN: { secret: 'env-PUSHOVER_API_TOKEN-v2' }, PUSHOVER_USER_KEY: { secret: 'env-PUSHOVER_USER_KEY-v2' } });
    assert.ok(env.settings.isEnabled('pushover'), 'a token enables pushover, as on a single site');
    assert.equal(env.extendedSettings.pushover, undefined, 'no secret reaches plugin settings');
    assert.ok(environment.isSafe(env));
    assert.ok(environment.fromDocument({}).settings.enable.includes('ar2'));
    assert.ok(environment.fromDocument({ BG_HIGH: '250' }).settings.enable.includes('simplealarms'));
    // The owner layer: an owner value applies; an operator default yields to the document.
    const effective = { customTitle: { value: 'Owner title', source: 'owner' }, theme: { value: 'colors', source: 'operator-default' },
      timeFormat: { value: 12, source: 'code' } };
    const layered = environment.fromDocument({ THEME: 'modern', TIME_FORMAT: '24' }, effective);
    assert.equal(layered.settings.customTitle, 'Owner title');
    assert.equal(layered.settings.theme, 'immersive', 'THEME=modern resolves as on a single site');
    assert.equal(layered.settings.timeFormat, 24);
  });

  it('resolves display settings as a single site: the document as the environment, an owner theme as IMPORT_CONFIG', function () {
    const shown = env => env.settings.filteredSettings(env.settings);
    const fromEnvironment = environment.fromDocument({ THEME: 'colorblindfriendly', READINGS: 'line' });
    assert.deepEqual(['theme', 'palette', 'readings'].map(key => shown(fromEnvironment)[key]), ['immersive', 'blue-orange', 'line']);
    assert.deepEqual(['theme', 'palette', 'readings'].map(key => shown(environment.fromDocument({}))[key]), ['immersive', 'standard', 'dots']);
    const owner = environment.fromDocument({ PALETTE: 'high-contrast' }, { theme: { value: 'classic', source: 'owner' } });
    assert.deepEqual(['theme', 'palette'].map(key => owner.settings[key]), ['2014', 'high-contrast']);
    const alias = environment.fromDocument({}, { theme: { value: 'colorblindfriendly', source: 'owner' } });
    assert.deepEqual(['theme', 'palette'].map(key => alias.settings[key]), ['immersive', 'blue-orange']);
  });
});
