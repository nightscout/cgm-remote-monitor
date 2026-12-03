'use strict';

// Legacy move settings gate (queue item LMOVE-SETTINGS; roadmap sections 4.7
// and 4.8): a synthetic single-site environment carried through the settings
// port into a multitenant tenant's environment document gives the tenant the
// single site's /api/v1/status settings and extended settings and the single
// site's evaluator thresholds, alarm switches, snooze times, enabled features
// and plugin extended settings. A tenant with no environment has a default
// single site's alarms (ar2 or simplealarms, lib/settings.js:247-275). Delivery
// settings are absent after applyClinical, present after applyDelivery and
// gone after removeDelivery; no secret value appears in any answer.
// The single site is the shipping parser (lib/server/env.js) in a child
// process whose whole environment is the synthetic one. Actual PostgreSQL and
// Vault, the api role as the shipping CLI child; synthetic values only.
// covers: lib/legacy-move/settings.js, lib/tenant-environment/names.js, lib/tenant-environment/document.js, lib/server/settings-from-env.js, lib/server/tenant-app/environment.js, lib/tenant-registry/provision.js, lib/tenant-registry/rest.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createLab, enabled } = require('./fixtures/tenant-registry-lab');
const { createProvisioning } = require('../lib/tenant-registry/provision');
const scope = require('../lib/storage/tenant-scope');
const { optInSuite } = require('./support/opt-in');

const ROOT_DIR = path.resolve(__dirname, '..');
const BIN = path.join(ROOT_DIR, 'bin/nightscout.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha1 = value => crypto.createHash('sha1').update(value).digest('hex');
const synthetic = label => 'synthetic-' + label + '-' + crypto.randomBytes(6).toString('hex');

// The legacy site. Clinical: mmol thresholds, alarm switches and snoozes,
// features, plugin extended settings, frames. Delivery: Pushover, IFTTT, Loop
// APNs, webhook and a vendor source. Deployment and root: never carried.
const CLINICAL = {
  DISPLAY_UNITS: 'mmol', BG_HIGH: '14', BG_TARGET_TOP: '10', BG_TARGET_BOTTOM: '4', BG_LOW: '3.5',
  ALARM_URGENT_HIGH: 'off', ALARM_HIGH_MINS: '30 60', ALARM_LOW_MINS: '10 20', ALARM_TIMEAGO_WARN_MINS: '20',
  ENABLE: 'careportal pump cage sage iage bage iob cob openaps loop basal bwp', DISABLE: 'dbsize',
  CUSTOM_TITLE: 'Synthetic Site', THEME: 'colors', TIME_FORMAT: '24', NIGHT_MODE: 'on', SHOW_PLUGINS: 'careportal pump',
  PUMP_WARN_RES: '20', PUMP_URGENT_RES: '5', PUMP_ENABLE_ALERTS: 'true', PUMP_FIELDS: 'reservoir battery',
  CAGE_INFO: '40', CAGE_WARN: '48', CAGE_URGENT: '70', CAGE_ENABLE_ALERTS: 'true', SAGE_URGENT: '240', SAGE_ENABLE_ALERTS: 'true',
  LOOP_WARN: '30', LOOP_URGENT: '60', LOOP_ENABLE_ALERTS: 'true', OPENAPS_FIELDS: 'status-symbol status-label', OPENAPS_WARN: '25',
  BWP_WARN: '0.75', BWP_SNOOZE_MINS: '15', DEVICESTATUS_ADVANCED: 'true', PROFILE_HISTORY: 'on',
  FRAME_URL_1: 'https://frame.example.test/one', FRAME_NAME_1: 'Synthetic frame', AUTH_DEFAULT_ROLES: 'readable'
};
const SECRETS = { PUSHOVER_API_TOKEN: synthetic('pushover-token'), PUSHOVER_USER_KEY: synthetic('pushover-user'), MAKER_KEY: synthetic('maker'),
  LOOP_APNS_KEY: synthetic('apns-key'), LOOP_APNS_KEY_ID: synthetic('apns-kid'), LOOP_DEVELOPER_TEAM_ID: synthetic('team'),
  CONNECT_SHARE_ACCOUNT_NAME: synthetic('share-account'), CONNECT_SHARE_PASSWORD: synthetic('share-password') };
const DELIVERY = { ...SECRETS, LOOP_PUSH_SERVER_ENVIRONMENT: 'development', WEBHOOK_HOST: 'hook.example.test', WEBHOOK_PORT: '8443',
  CONNECT_SOURCE: 'dexcomshare', CONNECT_SHARE_REGION: 'ous' };
const OTHER = { API_SECRET: synthetic('root'), MONGO_CONNECTION: 'mongodb://synthetic.invalid/none', PORT: '1337', INSECURE_USE_HTTP: 'true' };
const LEGACY = { ...CLINICAL, ...DELIVERY, ...OTHER };
const without = (env, drop) => Object.fromEntries(Object.entries(env).filter(([name]) => !Object.hasOwn(drop, name)));

// The shipping single-site parse of an environment: what its /api/v1/status
// shows and what its evaluator holds.
function singleSite (env) {
  const script = `
    for (const name of ['log', 'info', 'warn']) console[name] = () => {};
    const env = require('./lib/server/env')();
    const ctx = { settings: env.settings, language: require('./lib/language')(), levels: require('./lib/levels'), moment: require('moment') };
    const plugins = require('./lib/plugins')(ctx);
    const s = env.settings;
    const alarms = [['high', 2], ['high', 1], ['low', 2], ['low', 1], ['timeago', 2], ['timeago', 1]].map(([eventName, level]) =>
      ({ eventName, level, enabled: s.isAlarmEventEnabled({ eventName, level }), snooze: s.snoozeMinsForAlarmEvent({ eventName, level }) || null }));
    process.stdout.write(JSON.stringify({ status: s.filteredSettings(s), extended: s.filteredSettings(plugins.extendedClientSettings(env.extendedSettings)),
      thresholds: s.thresholds, enable: s.enable, alarms, extendedAll: env.extendedSettings }));`;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: ROOT_DIR, env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out.toString('utf8'));
}
// The same views of a multitenant environment (lib/server/tenant-app/environment.js).
function tenantViews (env) {
  const s = env.settings;
  const alarms = [['high', 2], ['high', 1], ['low', 2], ['low', 1], ['timeago', 2], ['timeago', 1]].map(([eventName, level]) =>
    ({ eventName, level, enabled: s.isAlarmEventEnabled({ eventName, level }), snooze: s.snoozeMinsForAlarmEvent({ eventName, level }) || null }));
  return JSON.parse(JSON.stringify({ thresholds: s.thresholds, enable: s.enable, alarms, extendedAll: env.extendedSettings }));
}
// Plugin extended settings a single site holds, minus secrets (the tenant's
// parser sees no secret: its consumer decrypts it).
function withoutSecrets (extended) {
  const secretKeys = new Set(Object.keys(SECRETS).map(name => require('../lib/server/settings-from-env').camelCase(name.slice(name.indexOf('_') + 1))));
  return Object.fromEntries(Object.entries(extended).map(([plugin, values]) => [plugin, Object.fromEntries(Object.entries(values)
    .filter(([key]) => !secretKeys.has(key)))]).filter(([, values]) => Object.keys(values).length));
}

optInSuite(enabled(), 'disposable NS_TEST_POSTGRES_ADMIN_URI and NS_VAULT_DOCKER_TEST=1 (or NS_TEST_VAULT_ADDR)')('legacy move settings carry (actual PostgreSQL and Vault)', function () {
  this.timeout(240000);
  let lab, dir, worker, provisioning, adminServer, adminUrl, reader, prior;
  const answers = [];
  const request = (host, route, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: worker.port, path: route, method: 'GET', agent: false, timeout: 5000,
      headers: { host, accept: 'application/json', ...headers } },
    res => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8'); answers.push(text);
      let parsed = text; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      resolve({ status: res.statusCode, body: parsed }); }); });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end();
  });
  // Records every admin answer, so no secret value can pass unseen.
  const recordingFetch = async (url, init) => {
    const res = await fetch(url, init); const text = await res.text(); answers.push(text);
    return { status: res.status, json: async () => JSON.parse(text) };
  };
  const adminGet = async route => { const res = await recordingFetch(adminUrl + route.replace(/^\//, ''), { headers: { accept: 'application/json' } }); return { status: res.status, body: await res.json() }; };
  async function tenant (label, extra = {}) {
    const id = crypto.randomUUID(), host = label + '.example.test';
    const row = await provisioning.provision({ id, hosts: [host], issueRootSecret: true, ...extra });
    assert.equal(row.outcome, 'created', JSON.stringify(row.code));
    return { id, host, root: row.rootSecret };
  }
  const status = async t => {
    const until = Date.now() + 8000; let last;
    while (Date.now() < until) {
      last = await request(t.host, '/api/v1/status.json', { 'api-secret': sha1(t.root) });
      if (last.status === 200 && last.body?.settings) return last.body;
      await sleep(150);
    }
    throw new Error('status not served: ' + JSON.stringify(last));
  };
  let settingsReader;
  async function evaluatorEnv (t) {
    const config = require('../lib/server/serve/evaluator-config');
    const state = await settingsReader.read(t.id);
    return config.applySettings(config.registryEntry(t.id), state).env;
  }
  // Every key the tenant's status shows equals the single site's, and the
  // tenant shows at least the display, alarm, feature and frame keys.
  function assertStatus (shown, single, label) {
    const environment = require('../lib/server/tenant-app/environment');
    for (const key of [...environment.CLIENT_KEYS, 'enable', 'thresholds', 'alarmTypes', 'frameUrl1', 'frameName1']) {
      assert.ok(Object.hasOwn(shown.settings, key), label + ': status shows ' + key);
    }
    for (const [key, value] of Object.entries(shown.settings)) assert.deepEqual(value, single.status[key], label + ': status settings.' + key);
    assert.deepEqual(shown.extendedSettings, single.extended, label + ': status extendedSettings');
  }
  function assertEvaluator (env, single, label) {
    const tenantView = tenantViews(env);
    assert.deepEqual(tenantView.thresholds, single.thresholds, label + ': evaluator thresholds');
    assert.deepEqual(tenantView.alarms, single.alarms, label + ': evaluator alarm switches and snoozes');
    assert.deepEqual([...tenantView.enable].sort(), [...single.enable].sort(), label + ': evaluator features');
    assert.deepEqual(tenantView.extendedAll, withoutSecrets(single.extendedAll), label + ': evaluator plugin extended settings');
  }

  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await createLab({ servingApi: true });
    await lab.vaultRequest('sys/policies/acl/' + lab.mount + '_api', { policy: `path "${lab.mount}/decrypt/tenant-data-*" { capabilities = ["update"] }` });
    const apiToken = (await lab.vaultRequest('auth/token/create', { policies: [lab.mount + '_api'], no_default_policy: true, ttl: '1h' })).auth.client_token;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-lmove-settings-'));
    const env = { PATH: process.env.PATH, API_HOSTNAME: '127.0.0.1', API_PORT: '0',
      NS_PG_PREFIX: lab.prefix, NS_STORAGE_KEYS_NAMESPACE: lab.storageKeys, NS_REGISTRY_REFRESH_MS: '300', NS_SECRETS_DIR: dir,
      NS_SERVE_INTERNAL_SOCKET: path.join(dir, 'api.sock'),
      NS_VAULT_ADDR: lab.vault.address, NS_VAULT_ALLOW_INSECURE_LOOPBACK: 'true', NS_VAULT_TOKEN: apiToken, ...require('./fixtures/signing-secret').env(),
      NS_API_PG: lab.urls.api, NS_READINESS_PG: lab.urls.readiness, NS_API_ROOT_WRITER_PG: lab.urls.root_writer,
      NS_ALARM_PG: lab.urls.alarm, NS_DISPLAY_PG: lab.urls.display_reader };
    const child = spawn(process.execPath, [BIN, 'multitenant', 'api'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    worker = { child, stdout: '', stderr: '' };
    child.stdout.on('data', bytes => { worker.stdout += bytes; });
    child.stderr.on('data', bytes => { worker.stderr += bytes; });
    const until = Date.now() + 30000;
    for (;;) {
      const found = /Listening for role api on 127\.0\.0\.1:(\d+)/.exec(worker.stdout);
      if (found) { worker.port = Number(found[1]); break; }
      if (child.exitCode !== null || Date.now() > until) throw new Error('api did not listen: ' + worker.stderr);
      await sleep(50);
    }
    provisioning = createProvisioning(lab.provisioningOptions());
    const api = require('../lib/tenant-registry/rest').createProvisioningApi({ provisioning });
    adminServer = http.createServer((req, res) => api(req, res));
    await new Promise(resolve => adminServer.listen(0, '127.0.0.1', resolve));
    adminUrl = 'http://127.0.0.1:' + adminServer.address().port + '/';
    settingsReader = await require('../lib/tenant-settings/effective-postgres')({ connectionString: lab.urls.display_reader,
      namespaces: { settings: lab.namespaces.settings, operatorPolicy: lab.namespaces.operatorPolicy } }, { pool: { max: 2, connectionTimeoutMillis: 5000 } });
    reader = new Map();
  });
  after(async function () {
    if (settingsReader) await settingsReader.close().catch(() => {});
    if (adminServer) await new Promise(resolve => adminServer.close(resolve));
    if (worker && worker.child.exitCode === null) { worker.child.kill('SIGTERM'); await new Promise(resolve => worker.child.once('exit', resolve)); }
    if (provisioning) await provisioning.close().catch(() => {});
    if (lab) await lab.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    scope.setTenancyMode(prior);
  });

  it('LS_GATE: clinical at enroll, delivery only after applyDelivery and gone after removeDelivery; status and evaluator equal the single site', async function () {
    const t = await tenant('ls-gate');
    // Red control (threshold): NS_LMS_CONTROL_THRESHOLD=1 carries a changed BG_HIGH.
    const carried = process.env.NS_LMS_CONTROL_THRESHOLD === '1' ? { ...LEGACY, BG_HIGH: '15' } : LEGACY;
    reader.set(t.id, carried);
    const port = require('../lib/legacy-move/settings').create({ adminUrl, reader: require('../lib/legacy-move/settings').memoryReader(reader), fetchImpl: recordingFetch });
    const source = { legacy: 'http://legacy.invalid', hostname: t.host };

    const enrolled = await port.applyClinical(t.id, source);
    assert.deepEqual(enrolled.anonymousRoles, ['readable']);
    assert.deepEqual(enrolled.review, ['INSECURE_USE_HTTP', 'MONGO_CONNECTION', 'PORT'], 'not carried, by name');
    const atEnroll = (await adminGet('/v1/tenants/' + t.id + '/environment')).body;
    const deliveryNames = Object.keys(DELIVERY).sort();
    assert.deepEqual(Object.keys(atEnroll.names).filter(name => deliveryNames.includes(name)), [], 'no delivery setting at enroll');
    assert.deepEqual(Object.keys(atEnroll.names).sort(), Object.keys(without(CLINICAL, { AUTH_DEFAULT_ROLES: 1 })).sort());
    assert.deepEqual(atEnroll.anonymousRoles, ['readable']);
    const singleAtEnroll = singleSite(without(LEGACY, DELIVERY));
    assertStatus(await status(t), singleAtEnroll, 'enroll');
    assertEvaluator(await evaluatorEnv(t), singleAtEnroll, 'enroll');
    // The carried anonymous role: an anonymous status read is admitted.
    assert.equal((await request(t.host, '/api/v1/entries.json')).status, 200, 'readable anonymous');

    await port.applyDelivery(t.id, source);
    const atFlip = (await adminGet('/v1/tenants/' + t.id + '/environment')).body;
    assert.deepEqual(Object.keys(atFlip.names).filter(name => deliveryNames.includes(name)).sort(), deliveryNames, 'every delivery setting after applyDelivery');
    for (const name of Object.keys(SECRETS)) assert.equal(atFlip.names[name], 'secret', name + ' is held by the secrets component');
    const refs = (await lab.admin.query(`SELECT id FROM "${lab.namespaces.secrets}".secret_records WHERE tenant_id = $1 AND id LIKE 'env-%'`, [t.id])).rows.map(row => row.id.replace(/-v[0-9]+$/, '').slice(4)).sort();
    assert.deepEqual(refs, Object.keys(SECRETS).sort(), 'one secret record per secret');
    const singleAtFlip = singleSite(LEGACY);
    assertStatus(await status(t), singleAtFlip, 'flip');
    assertEvaluator(await evaluatorEnv(t), singleAtFlip, 'flip');

    await port.removeDelivery(t.id);
    const afterRollback = (await adminGet('/v1/tenants/' + t.id + '/environment')).body;
    assert.deepEqual(Object.keys(afterRollback.names).filter(name => deliveryNames.includes(name)), [], 'no delivery setting after removeDelivery');
    assertStatus(await status(t), singleAtEnroll, 'rollback');
    assertEvaluator(await evaluatorEnv(t), singleAtEnroll, 'rollback');

    const seen = answers.join('\n');
    for (const value of Object.values(SECRETS).concat(OTHER.API_SECRET)) assert.ok(!seen.includes(value), 'no secret value in any answer');
  });

  it('LS_DEFAULT: a tenant with no environment has a default single site\'s settings and alarms', async function () {
    const t = await tenant('ls-default');
    const single = singleSite({});
    assertStatus(await status(t), single, 'default');
    assertEvaluator(await evaluatorEnv(t), single, 'default');
    assert.ok(single.enable.includes('ar2'), 'a default single site forecasts with ar2');
  });

  it('LS_PROVISION: POST /v1/tenants takes the environment at enroll, anonymous roles within the D22 floor', async function () {
    const values = { ...without(CLINICAL, { AUTH_DEFAULT_ROLES: 1 }) };
    const t = await tenant('ls-provision', { environment: { values, anonymousRoles: ['status-only'] } });
    const held = (await adminGet('/v1/tenants/' + t.id + '/environment')).body;
    assert.deepEqual(Object.keys(held.names).sort(), Object.keys(values).sort());
    assert.deepEqual(held.anonymousRoles, ['status-only']);
    assertEvaluator(await evaluatorEnv(t), singleSite(values), 'provisioned');
    assert.equal((await provisioning.provision({ id: crypto.randomUUID(), hosts: ['ls-floor.example.test'], environment: { values: {}, anonymousRoles: ['careportal'] } })).code,
      'TENANT_ENVIRONMENT_INVALID', 'anonymous roles outside the floor');
    assert.equal((await provisioning.provision({ id: crypto.randomUUID(), hosts: ['ls-deploy.example.test'], environment: { values: { MONGO_CONNECTION: 'mongodb://x.invalid' } } })).code,
      'TENANT_ENVIRONMENT_INVALID', 'a deployment-level setting');
  });
});
