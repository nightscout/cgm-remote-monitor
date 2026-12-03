'use strict';

// Two Nightscout sites for one synthetic tenant, as a legacy move sees them
// (lane LM-D, comparator): side A is a single-site server on its own MongoDB
// (a lab-owned container on tmpfs), side B is tenant A of the multitenant
// preview api (tests/fixtures/multitenant-preview-replicas.js: lab-owned
// PostgreSQL and Vault). Both sides get the same documents, with the same
// _id, through their own v1 write path, as the loader and the follower will
// deliver them. Synthetic data only.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { MongoClient } = require('mongodb');
const replicas = require('./multitenant-preview-replicas');

const ROOT = path.resolve(__dirname, '../..');
const MONGO_IMAGE = process.env.NS_LMOVE_MONGO_IMAGE || 'mongo:8.0.34';
const sha1 = value => crypto.createHash('sha1').update(value).digest('hex');
const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).trim();

function freePort () {
  return new Promise((resolve, reject) => {
    const server = require('node:net').createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// Synthetic history ending at `now`: 30 days of a few records a day, the last
// hour of readings at 5-minute intervals (the evaluator's window), one day
// that holds `busyDay` extra readings (paging), a profile, foods, activity.
// Every document carries its _id, as a loaded or followed copy does, and one
// treatment carries an explicit null.
const DAY = 86400000;
function history (now, { days = 30, busyDay = 30 } = {}) {
  let n = 0;
  const id = prefix => prefix + (++n).toString(16).padStart(22, '0');
  const iso = ms => new Date(ms).toISOString();
  const entries = [], treatments = [], devicestatus = [], activity = [];
  const sgv = (ms, value) => entries.push({ _id: id('e0'), type: 'sgv', sgv: value, date: ms, dateString: iso(ms),
    direction: 'Flat', device: 'synthetic-cgm', noise: 1 });
  for (let d = days; d >= 1; d--) {
    const base = now - d * DAY;
    for (const h of [2, 9, 17]) sgv(base + h * 3600000, 100 + ((d * 7 + h) % 60));
    treatments.push({ _id: id('70'), eventType: 'Meal Bolus', carbs: 10 + (d % 5) * 5, insulin: 1 + (d % 4) * 0.5,
      created_at: iso(base + 12 * 3600000), enteredBy: 'synthetic', notes: d === 10 ? null : 'day ' + d });
    for (const h of [6, 18]) devicestatus.push({ _id: id('d0'), device: 'synthetic://pump', created_at: iso(base + h * 3600000),
      pump: { reservoir: 100 - d, battery: { percent: 80 } }, uploaderBattery: 60 });
    activity.push({ _id: id('a0'), created_at: iso(base + 8 * 3600000), steps: 1000 + d, heartRate: 70 });
  }
  const busy = now - 5 * DAY + 3 * 3600000;
  for (let i = 0; i < busyDay; i++) sgv(busy + i * 60000, 140 + (i % 9));
  for (let i = 12; i >= 1; i--) sgv(now - i * 300000, 110 + i);
  entries.push({ _id: id('e0'), type: 'mbg', mbg: 115, date: now - 40 * 60000, dateString: iso(now - 40 * 60000), device: 'synthetic-meter' });
  const profile = [{ _id: id('f0'), defaultProfile: 'Default', startDate: iso(now - (days + 1) * DAY), created_at: iso(now - (days + 1) * DAY),
    units: 'mg/dl', store: { Default: { dia: 4, carbratio: [{ time: '00:00', value: 10 }], sens: [{ time: '00:00', value: 40 }],
      basal: [{ time: '00:00', value: 1 }], target_low: [{ time: '00:00', value: 100 }], target_high: [{ time: '00:00', value: 120 }],
      timezone: 'UTC', units: 'mg/dl' } } }];
  const food = [{ _id: id('b0'), type: 'food', category: 'Synthetic', name: 'Apple', carbs: 15, portion: 100, unit: 'g', created_at: iso(now - 20 * DAY) },
    { _id: id('b0'), type: 'food', category: 'Synthetic', name: 'Bread', carbs: 12, portion: 30, unit: 'g', created_at: iso(now - 19 * DAY) }];
  return { entries, treatments, devicestatus, profile, food, activity };
}

function legacyMoveCompareLab ({ singleEnv = {} } = {}) {
  const suffix = crypto.randomBytes(6).toString('hex');
  const mongoName = 'lmd-compare-mongo-' + suffix;
  const secret = 'lmd-' + crypto.randomBytes(12).toString('hex');
  const mt = replicas();
  let mongoOwned = false, mongoURI, mongo, single, singlePort, worker;

  async function startMongo () {
    docker(['run', '--detach', '--rm', '--name', mongoName, '--publish', '127.0.0.1::27017',
      '--tmpfs', '/data/db', '--ulimit', 'nofile=64000:64000', MONGO_IMAGE]);
    mongoOwned = true;
    const port = docker(['port', mongoName, '27017/tcp']).split(':').pop();
    mongoURI = 'mongodb://127.0.0.1:' + port + '/lmd_single';
    const deadline = Date.now() + 30000;
    for (;;) {
      try { mongo = new MongoClient(mongoURI, { serverSelectionTimeoutMS: 1000 }); await mongo.connect(); break; } catch (error) {
        if (Date.now() > deadline) throw error;
        await delay(300);
      }
    }
  }

  async function startSingle () {
    singlePort = await freePort();
    single = spawn(process.execPath, [path.join(ROOT, 'lib/server/server.js')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC', NODE_ENV: 'production', CUSTOMCONNSTR_mongo: mongoURI,
        API_SECRET: secret, HOSTNAME: '127.0.0.1', PORT: String(singlePort), INSECURE_USE_HTTP: 'true', AUTH_DEFAULT_ROLES: 'denied',
        ENABLE: 'careportal food simplealarms', ...singleEnv } });
    let out = '';
    single.stdout.on('data', b => { out += b; });
    single.stderr.on('data', b => { out += b; });
    single.output = () => out;
    const deadline = Date.now() + 60000;
    for (;;) {
      if (single.exitCode !== null || Date.now() > deadline) throw new Error('single site did not start: ' + out.slice(-2000));
      try { if ((await fetch(singleURL() + '/api/v1/status.json')).status < 500) break; } catch { /* not listening yet */ }
      await delay(200);
    }
  }

  const singleURL = () => 'http://127.0.0.1:' + singlePort;
  // The multitenant api selects the tenant by Host: side B is its listener
// address plus the tenant's public hostname, as the controller passes them.
  const multitenantURL = () => 'http://127.0.0.1:' + worker.port;
  const multitenantHost = () => mt.hosts[0];

  async function open () {
    await startMongo();
    await startSingle();
    await mt.setup();
    worker = mt.start();
    await mt.ready(worker);
  }

  async function close () {
    if (worker && worker.port) await mt.stop(worker).catch(() => {});
    await mt.cleanup().catch(() => {});
    if (single && single.exitCode === null) { single.kill('SIGTERM'); await delay(300); }
    if (mongo) await mongo.close().catch(() => {});
    if (mongoOwned) { try { docker(['rm', '-fv', mongoName]); } catch { /* already gone */ } }
  }

  // Credentials as a comparator receives them: the sha1 form of each side's
  // root secret (legacy-move-credentials carries it unchanged in a real move;
  // the lab's two sides have different secrets, which the tool must not care about).
  const credentials = () => ({ a: sha1(secret), b: mt.rootCredential(mt.tenants[0]) });

  function send (side, method, resource, body) {
    const port = side === 'a' ? singlePort : worker.port;
    return new Promise((resolve, reject) => {
      const request = require('node:http').request({ hostname: '127.0.0.1', port, path: resource, method, agent: false,
        headers: { ...(side === 'b' ? { host: multitenantHost() } : {}), 'api-secret': credentials()[side], accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}) } }, response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => {
          let parsed = text;
          try { parsed = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: response.statusCode, body: parsed });
        });
      });
      request.on('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
  }

  // One write on both sides, each through its own v1 route.
  async function both (method, resource, body) {
    const a = await send('a', method, resource, body);
    const b = await send('b', method, resource, body);
    assert.ok(a.status < 300, 'single ' + method + ' ' + resource + ' ' + a.status + ' ' + JSON.stringify(a.body).slice(0, 300));
    assert.ok(b.status < 300, 'multitenant ' + method + ' ' + resource + ' ' + b.status + ' ' + JSON.stringify(b.body).slice(0, 300));
    return { a, b };
  }

  // Direct edits of side A's MongoDB (the legacy store), by _id in either form.
  function byId (id) {
    const { ObjectId } = require('mongodb');
    return { _id: { $in: ObjectId.isValid(id) && String(id).length === 24 ? [id, new ObjectId(id)] : [id] } };
  }
  async function editA (collection, id, update) {
    const result = await mongo.db().collection(collection).updateOne(byId(id), update);
    assert.equal(result.matchedCount, 1, 'side A holds ' + collection + ' ' + id);
  }
  async function deleteA (collection, id) {
    const result = await mongo.db().collection(collection).deleteOne(byId(id));
    assert.equal(result.deletedCount, 1, 'side A deleted ' + collection + ' ' + id);
  }

  // The same history written to both sides through each side's v1 route.
  async function fill (data) {
    for (const name of ['entries', 'treatments', 'devicestatus', 'activity']) await both('POST', '/api/v1/' + name, data[name]);
    for (const doc of data.profile) await both('POST', '/api/v1/profile', doc);
    for (const doc of data.food) await both('POST', '/api/v1/food', doc);
    // Both v1 food routes stamp created_at with their own clock; the loader
    // carries the source's. Side A takes the copy's stamp, as one would.
    for (const food of (await send('b', 'GET', '/api/v1/food.json')).body) await editA('food', food._id, { $set: { created_at: food.created_at } });
    return data;
  }

  async function resetMultitenant () {
    const { layout } = require('../../lib/server/serve/deployment-settings');
    const namespaces = layout({ NS_PG_PREFIX: mt.platform ? mt.platform.prefix : 'preview' }).namespaces;
    const exists = async name => (await mt.admin.query('SELECT to_regclass($1) AS t', [name])).rows[0].t !== null;
    for (const domain of ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity']) {
      // Lean entries and treatments keep their rows behind a read view;
      // device status is an updatable view with its day seals.
      const rows = namespaces[domain] + '.' + domain + '_rows';
      await mt.admin.query('DELETE FROM ' + (await exists(rows) ? rows : namespaces[domain] + '.' + domain));
      if (domain === 'devicestatus' && await exists(namespaces.devicestatus + '.devicestatus_days')) {
        await mt.admin.query('DELETE FROM ' + namespaces.devicestatus + '.devicestatus_days');
      }
    }
  }

  // The tenant's display and alarm settings set to the single site's, as a
  // settings import would carry them (tenant settings: the client keys,
  // enable and thresholds; lib/tenant-settings/catalogue.js). `change` alters
  // the written values (a break). Waits until the api serves them.
  async function matchSettings (change = values => values) {
    const served = (await send('a', 'GET', '/api/v1/status.json')).body.settings;
    const { CLIENT_KEYS } = require('../../lib/server/tenant-app/environment');
    const aliases = { units: 'DISPLAY_UNITS', showSeconds: 'SHOW_SECONDS' };
    const values = {};
    for (const key of CLIENT_KEYS) if (served[key] !== undefined) values[aliases[key] || key] = served[key];
    values.enable = served.enable;
    Object.assign(values, served.thresholds);
    const written = change(values);
    require('../../lib/tenant-settings/catalogue').normalize(written);
    await mt.admin.query('UPDATE preview_display_settings.tenant_settings SET version=version+1, values=$2 WHERE tenant_id=$1',
      [mt.tenants[0], written]);
    const want = JSON.stringify([...written.enable].sort()) + written.bgHigh;
    const deadline = Date.now() + 20000;
    for (;;) {
      const now = (await send('b', 'GET', '/api/v1/status.json')).body.settings;
      if (JSON.stringify([...now.enable].sort()) + now.thresholds.bgHigh === want) return;
      if (Date.now() > deadline) throw new Error('multitenant settings did not change: ' + JSON.stringify(now).slice(0, 400));
      await delay(250);
    }
  }

  async function reset () {
    for (const name of ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity']) await mongo.db().collection(name).deleteMany({});
    await resetMultitenant();
    for (const side of ['a', 'b']) {
      for (const resource of ['entries.json?find[date][$gte]=0&count=10', 'treatments.json?find[created_at][$gte]=1970&count=10',
        'devicestatus.json?find[created_at][$gte]=1970&count=10', 'profile.json', 'food.json', 'activity.json']) {
        const reply = await send(side, 'GET', '/api/v1/' + resource);
        assert.deepEqual([reply.status, reply.body], [200, []], side + ' is empty after reset: ' + resource);
      }
    }
  }

  return { open, close, reset, both, fill, matchSettings, editA, deleteA, send, credentials, singleURL, multitenantURL, multitenantHost, mongo: () => mongo,
    tenant: () => mt.tenants[0], mt, single: () => single, worker: () => worker };
};

module.exports = legacyMoveCompareLab;
module.exports.history = history;
module.exports.DAY = DAY;
