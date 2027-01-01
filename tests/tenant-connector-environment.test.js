'use strict';

// LM-K2 gate (roadmap 4.10): the connector pool runs the vendor source a
// tenant's stored environment names, as a single site does, so the legacy
// move's delivery-on step starts vendor polling and delivery-off stops it.
// The chain: the legacy move's settings port (lib/legacy-move/settings.js)
// writes the delivery part through a fake provisioning endpoint that keeps the
// document as provisioning stores it (secrets by reference); the pool's
// snapshot is built from that document by environment-source.js, as the
// registry view builds it; the pool's runtime and frame poll a synthetic
// Dexcom Share upstream (TLS, in process; only the vendor host resolves, to
// loopback). Synthetic credentials and data only.
// Red control: without the environment-to-connector mapping no poll follows delivery-on.
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');
const names = require('../lib/tenant-environment/names');
const environmentSource = require('../lib/tenant-connector/environment-source');
const runtime = require('../lib/tenant-connector/runtime');

const A = '22222222-2222-4222-8222-222222222222';
const HOST = 'share2.dexcom.com';
const ROOT = 'synthetic-root-secret-0000000000';
// The connector subject's token as enroll enters it (lib/tenant-connector/connector-subject.js); the root itself is never decrypted.
const WRITER = require('../lib/tenant-connector/connector-subject').token(ROOT);
const NEWEST = Math.floor(Date.now() / 300000) * 300000 - 300000;
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = req => new Promise(resolve => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => resolve(b)); });
const close = s => new Promise(resolve => { s.closeAllConnections(); s.close(resolve); });

describe('vcpool vendor source from the tenant environment (LM-K2 gate: delivery on polls, delivery off stops)', function () {
  this.timeout(30000);
  let TLS, restore = [], upstream, tenantApi, admin, logins, writes, document, secrets, version, decrypted;

  before(function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcpool-env-'));
    const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=synthetic.example.test',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:' + HOST], { stdio: 'ignore' });
    TLS = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    fs.rmSync(dir, { recursive: true, force: true });
    const originalCa = tls.getCACertificates('default');
    tls.setDefaultCACertificates([...originalCa, TLS.cert.toString()]);
    const lookup = dns.lookup;
    dns.lookup = (host, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {}; }
      if (![HOST, '127.0.0.1', 'localhost'].includes(host)) return process.nextTick(callback, Object.assign(new Error('not synthetic: ' + host), { code: 'ENOTSYNTHETIC' }));
      return process.nextTick(callback, null, ...(options && options.all ? [[{ address: '127.0.0.1', family: 4 }]] : ['127.0.0.1', 4]));
    };
    restore = [() => tls.setDefaultCACertificates(originalCa), () => { dns.lookup = lookup; }];
  });
  after(() => { for (const undo of restore) undo(); });

  beforeEach(async function () {
    logins = 0; writes = []; document = {}; secrets = new Map(); version = 1; decrypted = []; snapshots.clear();
    upstream = await new Promise(resolve => { const s = https.createServer(TLS, async (req, res) => {
      const body = await readBody(req);
      if (req.url.startsWith('/ShareWebServices/Services/General/AuthenticatePublisherAccount')) {
        logins++;
        return JSON.parse(body).password === 'synthetic-share-password' ? json(res, 200, 'a1b2c3d4-0000-4000-8000-000000000001') : json(res, 500, { Code: 'AccountPasswordInvalid' });
      }
      if (req.url.startsWith('/ShareWebServices/Services/General/LoginPublisherAccountById')) return json(res, 200, 'e5f6a7b8-0000-4000-8000-000000000002');
      if (req.url.startsWith('/ShareWebServices/Services/Publisher/ReadPublisherLatestGlucoseValues')) {
        return json(res, 200, [0, 5].map((n, i) => { const ms = NEWEST - n * 60000; return { WT: '/Date(' + ms + ')/', ST: '/Date(' + ms + ')/', DT: '/Date(' + ms + '-0000)/', Value: 110 + i, Trend: 4 }; }));
      }
      return json(res, 404, {});
    }); s.listen(0, '127.0.0.1', () => resolve(s)); });
    tenantApi = await new Promise(resolve => { const s = http.createServer(async (req, res) => {
      const body = await readBody(req);
      if (req.method === 'POST' || req.method === 'PUT') { writes.push({ url: req.url, apiSecret: req.headers['api-secret'] }); return json(res, 200, JSON.parse(body)); }
      return json(res, 200, []);
    }); s.listen(0, '127.0.0.1', () => resolve(s)); });
    // Provisioning's environment resource, as writeEnvironment keeps the document: one part replaced, secrets by reference.
    admin = await new Promise(resolve => { const s = http.createServer(async (req, res) => {
      const match = /^\/v1\/tenants\/([^/]+)\/environment\/(clinical|delivery)$/.exec(req.url);
      if (!match) return json(res, 404, {});
      const part = match[2], body = await readBody(req);
      version++;
      document = Object.fromEntries(Object.entries(document).filter(([name]) => names.classOf(name) !== part));
      if (req.method === 'PUT') {
        for (const [name, value] of Object.entries(JSON.parse(body).values)) {
          if (names.isSecret(name)) { const ref = 'env-' + name + '-v' + version; secrets.set(ref, value); document[name] = { secret: ref }; } else document[name] = value;
        }
      }
      json(res, 200, { id: match[1], outcome: 'applied', version, names: Object.fromEntries(Object.keys(document).map(name => [name, 'plain'])) });
    }); s.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  afterEach(async function () { await Promise.all([upstream, tenantApi, admin].map(close)); });

  // The pool's snapshot, as registry-view.js builds it from the stored document (one entry per settings version).
  const snapshots = new Map();
  function current () {
    const found = environmentSource.sourceOf(document);
    if (!found) return new Map();
    const key = A + '/' + environmentSource.SOURCE_ID;
    if (!snapshots.has(version)) snapshots.set(version, Object.freeze({ id: A, sourceId: environmentSource.SOURCE_ID, definitionGeneration: version, host: 'ns-a.localhost',
      connector: found, binding: Object.freeze({ tenant: A, principal: 'vcpool', consumer: 'tenant-connector' }) }));
    return new Map([[key, snapshots.get(version)]]);
  }
  function pool (clock) {
    const config = { tenants: new Map(), currentTenants: current, api: 'http://127.0.0.1:' + tenantApi.address().port + '/', sources: { allowHosts: [HOST], allowInsecureHttp: false },
      egress: { proxy: null }, cycleMs: 100, pollIntervalMs: 300000, retryMs: 100 };
    const member = { configured: { mode: 'standalone', members: 1, ordinal: 0 }, slice: async () => ({ eligible: true, includes: () => true }), heartbeat: async () => ({}),
      inspect: async () => ({ kind: 'vcpool', configured: { mode: 'standalone', members: 1, ordinal: 0, rule: null }, observed: null }) };
    const activity = require('../lib/tenant-activity/eligibility').create({ read: async () => ({ state: 'active' }) });
    // Decrypt only what the snapshot's references name, never the root (vcpool-preview.js authorizes the same).
    const decrypt = async (tenant, ref) => {
      decrypted.push(ref);
      if (ref === require('../lib/tenant-connector/config').ROOT_REF || !tenant.connector.refs.includes(ref)) throw Object.assign(new Error('SECRETS_FORBIDDEN'), { code: 'SECRETS_FORBIDDEN' });
      return Buffer.from(ref === 'connector-writer' ? WRITER : secrets.get(ref));
    };
    return runtime.create({ config, member, activity, decrypt, log: () => {}, now: () => clock.t, random: () => 0, observe: () => {} });
  }
  const settingsPort = legacyEnv => require('../lib/legacy-move/settings').create({ adminUrl: 'http://127.0.0.1:' + admin.address().port + '/',
    reader: require('../lib/legacy-move/settings').memoryReader({ [A]: legacyEnv }) });
  // A poll interval: two cycles one interval apart. A source added while the pool runs is polled on the
  // first (round 3, O3) and again on the second; one known before the pool's first cycle waits for its phase.
  const interval = async (rt, clock) => { await rt.cycle(); clock.t += 300001; await rt.cycle(); };

  const SOURCES = {
    connect: () => ({ ENABLE: 'connect careportal', CONNECT_SOURCE: 'dexcomshare', CONNECT_SHARE_ACCOUNT_NAME: 'synthetic-share-account',
      CONNECT_SHARE_PASSWORD: 'synthetic-share-password', CONNECT_SHARE_SERVER: HOST + ':' + upstream.address().port, BG_HIGH: '250' }),
    bridge: () => ({ ENABLE: 'bridge careportal', BRIDGE_USER_NAME: 'synthetic-share-account', BRIDGE_PASSWORD: 'synthetic-share-password',
      BRIDGE_SERVER: HOST + ':' + upstream.address().port })
  };
  for (const [label, legacyEnv] of Object.entries(SOURCES)) {
    it('LMK2_VENDOR_' + label.toUpperCase() + ': polls from multitenant after delivery on and stops after delivery off', async function () {
      const port = settingsPort(legacyEnv()), clock = { t: 1e12 }, rt = pool(clock);
      await port.applyClinical(A, {});
      await interval(rt, clock); await interval(rt, clock);
      assert.equal(logins, 0, 'clinical settings alone run no vendor source');
      assert.equal(environmentSource.sourceOf(document), null);

      await port.applyDelivery(A, {});
      await interval(rt, clock);
      assert.ok(logins >= 1, 'multitenant polled the vendor after delivery on');
      assert.equal(environmentSource.sourceOf(document).sourceKind, 'dexcomshare');
      assert.ok(writes.some(row => row.url.startsWith('/api/v1/entries')), 'the readings were written to the tenant');
      assert.ok(writes.every(row => row.apiSecret === require('node:crypto').createHash('sha1').update(WRITER).digest('hex')), 'written as the connector subject');
      assert.equal(decrypted.includes('root'), false, 'the root is never decrypted');
      const view = await rt.inspect();
      assert.equal(view.tenants[0].status, 'polling', JSON.stringify(view.tenants[0]));
      // Delivery on adds the source while the pool runs: polled at once (O3), then one interval later.
      assert.deepEqual(view.member.outcomes, [{ source: 'dexcomshare', class: 'ok', count: 2 }]);

      await port.removeDelivery(A);
      const after = logins;
      await interval(rt, clock); await interval(rt, clock);
      assert.equal(logins, after, 'no vendor request after delivery off');
      assert.equal((await rt.inspect()).tenants.length, 0, 'no source configured');
      await rt.close();
    });
  }

  it('LMK2_VENDOR_SCOPE: the source reads only its own names; a Nightscout or unknown CONNECT_SOURCE runs nothing', function () {
    const found = environmentSource.sourceOf({ ENABLE: 'connect', CONNECT_SOURCE: 'dexcomshare', CONNECT_SHARE_ACCOUNT_NAME: { secret: 'env-CONNECT_SHARE_ACCOUNT_NAME-v2' },
      CONNECT_SHARE_PASSWORD: { secret: 'env-CONNECT_SHARE_PASSWORD-v2' }, PUSHOVER_API_TOKEN: { secret: 'env-PUSHOVER_API_TOKEN-v2' }, BG_HIGH: '250' });
    assert.deepEqual([...found.refs].sort(), ['connector-writer', 'env-CONNECT_SHARE_ACCOUNT_NAME-v2', 'env-CONNECT_SHARE_PASSWORD-v2']);
    assert.deepEqual(Object.keys(found.environment).sort(), ['CONNECT_SHARE_ACCOUNT_NAME', 'CONNECT_SHARE_PASSWORD', 'CONNECT_SOURCE', 'ENABLE']);
    assert.equal(environmentSource.sourceOf({ ENABLE: 'connect', CONNECT_SOURCE: 'nightscout', CONNECT_SOURCE_ENDPOINT: 'https://x.example.test' }), null);
    assert.equal(environmentSource.sourceOf({ ENABLE: 'connect', CONNECT_SOURCE: 'testImpl' }), null);
    assert.equal(environmentSource.sourceOf({ ENABLE: 'careportal', CONNECT_SOURCE: 'dexcomshare', CONNECT_SHARE_ACCOUNT_NAME: 'a', CONNECT_SHARE_PASSWORD: 'b' }), null,
      'CONNECT_* without connect in ENABLE runs nothing, as on a single site');
  });

  it('LMK2_NO_ROOT: a connector definition naming the root secret is refused (RED CONTROL)', function () {
    const connectorOf = require('../lib/tenant-connector/config').connectorOf;
    const base = { collections: ['entries'], sourceEndpoint: 'connector-a', sourceCredential: 'connector-b', sourceCredentialKind: 'token', writeCredential: 'connector-writer' };
    assert.equal(connectorOf(base).writeCredential, 'connector-writer');
    for (const field of ['sourceEndpoint', 'sourceCredential', 'writeCredential']) assert.throws(() => connectorOf({ ...base, [field]: 'root' }), { code: 'CONNECTOR_CONFIG_INVALID' }, field);
  });
});
