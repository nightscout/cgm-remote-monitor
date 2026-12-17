'use strict';

// A connector's first poll into an empty tenant (lab L-COH, round 5): the
// Nightscout source hands back two days of entries, treatments and device
// status plus a profile, and the shipping output (nightscout-connect's REST
// output, lib/tenant-connector/frame.js) writes them to the tenant's own api
// role. Every history write holds the tenant's write-clock row until COMMIT
// (lib/storage/postgres-write-clock.js, C4); an entries or treatments array
// chunk runs under the 15 s batch deadline, a one-record profile write under
// the api's 1 s interactive deadline (decision batch-write-deadline-separate).
// When the connector sends the four collections at once, the profile write
// waits on the clock behind its own connector's batch and is refused 503
// STORAGE_TIMEOUT (1 of 1 connectors in L-COH). The connector sends one
// write at a time per tenant, so its writes never queue behind each other.
// Actual api role child, PostgreSQL and Vault; synthetic tenant, source and
// data only.
// covers: lib/tenant-connector/frame.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createLab, enabled } = require('./fixtures/tenant-registry-lab');
const { createProvisioning } = require('../lib/tenant-registry/provision');
const scope = require('../lib/storage/tenant-scope');
const frame = require('../lib/tenant-connector/frame');
const layout = require('../lib/storage/lean-clinical-layout');
const { optInSuite } = require('./support/opt-in');

const BIN = path.resolve(__dirname, '../bin/nightscout.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const DAY = 86400000;
const GRID = { entries: 300000, devicestatus: 230000, treatments: 580000 };
const FIELD = { entries: ['date', 'dateString'], treatments: ['created_at'], devicestatus: ['created_at'] };
const iso = t => new Date(t).toISOString();
const idOf = (collection, t) => crypto.createHash('md5').update('first-poll' + collection + t).digest('hex').slice(0, 24);

// A synthetic Nightscout source: records on fixed grids over the last two days.
function record (collection, t, k) {
  if (collection === 'entries') return { _id: idOf('e', t), device: 'synthetic-cgm', date: t, dateString: iso(t), sysTime: iso(t), utcOffset: 0, type: 'sgv', sgv: 90 + (k * 7) % 120, direction: 'Flat' };
  if (collection === 'treatments') return k % 3 ? { _id: idOf('t', t), eventType: 'Temp Basal', created_at: iso(t), utcOffset: 0, enteredBy: 'synthetic', duration: 30, rate: 0.5, absolute: 0.5 }
    : { _id: idOf('t', t), eventType: 'Correction Bolus', created_at: iso(t), utcOffset: 0, enteredBy: 'synthetic', insulin: 0.5 };
  const s = iso(t);
  return { _id: idOf('d', t), device: 'loop://synthetic', created_at: s, utcOffset: 0, uploader: { battery: 80 },
    loop: { name: 'Loop', timestamp: s, iob: { iob: 1.2, timestamp: s }, cob: { cob: 12, timestamp: s },
      predicted: { startDate: s, values: Array.from({ length: 72 }, (_, i) => 80 + (i + k) % 60) } } };
}
function source (depthDays) {
  const reader = 'rdr-' + crypto.randomBytes(6).toString('hex');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://source'), now = Date.now();
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/api/v2/authorization/request/' + reader) return send(200, { token: 'jwt-' + reader, sub: 'subject', iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 28800 });
    if (req.headers.authorization !== 'Bearer jwt-' + reader && url.searchParams.get('token') !== reader) return send(401, { status: 401 });
    const m = /^\/api\/v1\/(entries|treatments|devicestatus)(?:\.json)?$/.exec(url.pathname);
    if (m) {
      const P = GRID[m[1]];
      let lo = now - depthDays * DAY, hi = now;
      for (const [key, value] of url.searchParams) {
        const f = /^find\[(\w+)\]\[\$(gte|gt|lte|lt)\]$/.exec(key);
        if (!f || !FIELD[m[1]].includes(f[1])) continue;
        const t = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
        if (f[2] === 'gte') lo = Math.max(lo, t); if (f[2] === 'gt') lo = Math.max(lo, t + 1);
        if (f[2] === 'lte') hi = Math.min(hi, t); if (f[2] === 'lt') hi = Math.min(hi, t - 1);
      }
      const count = Number(url.searchParams.get('count') || 10), rows = [];
      for (let k = Math.floor(hi / P); k >= Math.ceil(lo / P) && rows.length < count; k--) rows.push(record(m[1], k * P, k));
      return send(200, rows);
    }
    if (/^\/api\/v1\/profiles?(?:\.json)?$/.test(url.pathname)) {
      const start = iso(Math.floor((now - depthDays * DAY) / DAY) * DAY);
      const range = value => [{ time: '00:00', value, timeAsSeconds: 0 }];
      return send(200, [{ _id: idOf('p', 0), defaultProfile: 'Default', startDate: start, mills: Date.parse(start), units: 'mg/dl', created_at: start,
        store: { Default: { dia: 4, carbratio: range(10), sens: range(50), basal: range(0.8), target_low: range(100), target_high: range(120), timezone: 'UTC', units: 'mg/dl' } } }]);
    }
    return send(404, { status: 404 });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, reader, url: 'http://127.0.0.1:' + server.address().port + '/' })));
}

optInSuite(enabled(), 'disposable NS_TEST_POSTGRES_ADMIN_URI and NS_VAULT_DOCKER_TEST=1 (or NS_TEST_VAULT_ADDR)')('connector first poll into an empty tenant (actual api role, PostgreSQL and Vault)', function () {
  this.timeout(180000);
  let lab, dir, worker, provisioning, prior, upstream;
  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await createLab({ servingApi: true });
    await lab.vaultRequest('sys/policies/acl/' + lab.mount + '_api', { policy: `path "${lab.mount}/decrypt/tenant-data-*" { capabilities = ["update"] }` });
    const apiToken = (await lab.vaultRequest('auth/token/create', { policies: [lab.mount + '_api'], no_default_policy: true, ttl: '1h' })).auth.client_token;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-connector-first-poll-'));
    const env = {
      PATH: process.env.PATH, API_HOSTNAME: '127.0.0.1', API_PORT: '0',
      NS_REGISTRY_REFRESH_MS: '500', NS_SECRETS_DIR: dir,
      NS_SERVE_INTERNAL_SOCKET: path.join(dir, 'api.sock'),
      TRUST_PROXY: 'false', NS_VAULT_ADDR: lab.vault.address, NS_VAULT_ALLOW_INSECURE_LOOPBACK: 'true', NS_VAULT_TOKEN: apiToken, ...require('./fixtures/signing-secret').env(),
      NS_API_PG: lab.urls.api, NS_READINESS_PG: lab.urls.readiness, NS_API_ROOT_WRITER_PG: lab.urls.root_writer,
      NS_ALARM_PG: lab.urls.alarm, NS_DISPLAY_PG: lab.urls.display_reader
    };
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
    upstream = await source(2);
  });
  after(async function () {
    if (worker && worker.child.exitCode === null) { worker.child.kill('SIGTERM'); await new Promise(resolve => worker.child.once('exit', resolve)); }
    if (upstream) await new Promise(resolve => { upstream.server.closeAllConnections(); upstream.server.close(resolve); });
    if (provisioning) await provisioning.close().catch(() => {});
    if (lab) await lab.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    scope.setTenancyMode(prior);
  });

  it('CONNECTOR_FIRST_POLL: two days and a profile land in one poll with no write refused', async function () {
    const id = crypto.randomUUID(), host = 'first-poll-' + id.slice(0, 8) + '.example.test';
    const created = await provisioning.provision({ id, hosts: [host], issueRootSecret: true });
    assert.equal(created.outcome, 'created');
    // The registry refresh (500 ms) brings the tenant to the api.
    for (const until = Date.now() + 15000; ;) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: worker.port, path: '/api/v1/entries.json?count=1', headers: { host, 'api-secret': crypto.createHash('sha1').update(created.rootSecret).digest('hex') }, agent: false },
          res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject); req.end();
      });
      if (status === 200) break;
      if (Date.now() > until) assert.fail('tenant not served: ' + status);
      await sleep(200);
    }
    const refusals = [];
    const connector = frame.create({ tenant: id, api: 'http://127.0.0.1:' + worker.port, host, endpoint: new URL(upstream.url),
      credential: upstream.reader, credentialKind: 'token', writeCredential: created.rootSecret,
      collections: ['entries', 'treatments', 'devicestatus', 'profiles'], onRefusal: event => refusals.push(event) });
    // The resume point's read (ruling 2026-12-02, item 5): an empty tenant has no newest reading.
    assert.equal(await connector.newestReading(), null);
    let result, failure;
    try { result = await connector.run(); } catch (error) { failure = error; }
    assert.deepEqual(refusals, [], 'no write refused on the first poll ' + JSON.stringify(refusals));
    assert.equal(failure, undefined, 'first poll ' + (failure && failure.code + ' ' + failure.status));
    assert.ok(result.counts.entries >= 570, 'two days of entries in one poll: ' + result.counts.entries);
    assert.equal(result.counts.profiles, 1);
    const stored = await lab.admin.query('SELECT count(*)::int AS n FROM (' + layout.logicalProjection({ domain: 'entries' }) + ') AS entries WHERE tenant_id = $1', [id]);
    assert.equal(stored.rows[0].n, result.counts.entries);
    // A fresh connector (a restarted member) reads the newest stored reading from the tenant.
    const fresh = frame.create({ tenant: id, api: 'http://127.0.0.1:' + worker.port, host, endpoint: new URL(upstream.url),
      credential: upstream.reader, credentialKind: 'token', writeCredential: created.rootSecret,
      collections: ['entries', 'treatments', 'devicestatus', 'profiles'] });
    const newest = await fresh.newestReading();
    assert.equal(newest % GRID.entries, 0, 'newest reading is a source grid time: ' + newest);
    assert.ok(Date.now() - newest < 2 * GRID.entries, 'newest reading within two intervals: ' + newest);
  });
});
