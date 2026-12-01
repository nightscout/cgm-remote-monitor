'use strict';

// LMOVE-VENDOR-SOURCES: the connector pool admits nightscout-connect's vendor
// sources (Dexcom Share, LibreLinkUp, Glooko, CareLink). Per source, a synthetic
// in-process upstream serves the vendor's documented shape and the same driver
// runs twice: as a single site (nightscout-connect's own machine and Nightscout
// output) and through the pool's frame. The tenant must store what the single
// site stores. Synthetic credentials and data only; no vendor service is contacted.
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');
const axios = require('axios');
const config = require('../lib/tenant-connector/config');
const frame = require('../lib/tenant-connector/frame');
const runtime = require('../lib/tenant-connector/runtime');
const contracts = require('../lib/server/internal-api/contracts');
const { validate } = require('../lib/server/internal-api/schema');

const A = '11111111-1111-4111-8111-111111111111';
const WRITE = 'vcpool-fedcba9876543210';
const NEWEST = Math.floor(Date.now() / 300000) * 300000 - 300000;
const iso = ms => new Date(ms).toISOString();
const MINUTES = [0, 5, 10].map(n => NEWEST - n * 60000);

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
let TLS = null;
const listenTls = handler => new Promise(resolve => { const s = https.createServer(TLS, handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const listen = handler => new Promise(resolve => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const close = s => new Promise(resolve => { s.close(resolve); s.closeAllConnections(); (s.tunnels || []).forEach(socket => socket.destroy()); });
function readBody (req) { return new Promise(resolve => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => resolve(b)); }); }

// Vendors: the vendor host the driver builds its URLs for, the synthetic secrets, and an upstream.
// Each upstream answers only the documented shape of the vendor's endpoints it needs.
const GOOD = Object.freeze({
  dexcomshare: { host: 'share2.dexcom.com', credential: { accountName: 'synthetic-share-account', password: 'synthetic-share-password' } },
  linkup: { host: 'api-eu.libreview.io', credential: { username: 'synthetic@example.test', password: 'synthetic-llu-password' } },
  glooko: { host: 'api.glooko.com', credential: { email: 'synthetic@example.test', password: 'synthetic-glooko-password' } },
  minimedcarelink: { host: 'carelink.minimed.com', credential: { username: 'synthetic-cl-user', password: 'synthetic-cl-password', countryCode: 'us' } }
});
let THROTTLE = 0;
const UPSTREAM = {
  dexcomshare (req, res, body) {
    const input = body ? JSON.parse(body) : {};
    if (THROTTLE && req.url.startsWith('/ShareWebServices/Services/General/AuthenticatePublisherAccount')) return json(res, THROTTLE, { Code: 'Throttled' });
    if (req.url.startsWith('/ShareWebServices/Services/General/AuthenticatePublisherAccount')) {
      return input.password === GOOD.dexcomshare.credential.password ? json(res, 200, 'a1b2c3d4-0000-4000-8000-000000000001') : json(res, 500, { Code: 'AccountPasswordInvalid' });
    }
    if (req.url.startsWith('/ShareWebServices/Services/General/LoginPublisherAccountById')) return json(res, 200, 'e5f6a7b8-0000-4000-8000-000000000002');
    if (req.url.startsWith('/ShareWebServices/Services/Publisher/ReadPublisherLatestGlucoseValues')) {
      return json(res, 200, MINUTES.map((ms, i) => ({ WT: '/Date(' + ms + ')/', ST: '/Date(' + ms + ')/', DT: '/Date(' + ms + '-0000)/', Value: 100 + i * 7, Trend: 4 })));
    }
    return json(res, 404, {});
  },
  linkup (req, res, body) {
    if (req.url === '/llu/auth/login') {
      const input = JSON.parse(body);
      if (input.password !== GOOD.linkup.credential.password) return json(res, 200, { status: 2, error: { message: 'notAuthenticated' } });
      return json(res, 200, { status: 0, data: { user: { id: 'synthetic-user-id' }, authTicket: { token: 'synthetic.llu.ticket', expires: 9999999999, duration: 3600000 } } });
    }
    if (req.headers.authorization !== 'Bearer synthetic.llu.ticket') return json(res, 401, { status: 401 });
    if (req.url === '/llu/connections') return json(res, 200, { status: 0, data: [{ patientId: 'patient-1', firstName: 'Synthetic' }] });
    if (req.url === '/llu/connections/patient-1/graph') {
      return json(res, 200, { status: 0, data: { connection: { patientId: 'patient-1', glucoseMeasurement: { FactoryTimestamp: iso(MINUTES[0]), ValueInMgPerDl: 118, TrendArrow: 3 } },
        graphData: MINUTES.slice(1).map((ms, i) => ({ FactoryTimestamp: iso(ms), ValueInMgPerDl: 110 + i, TrendArrow: 3 })), activeSensors: [] } });
    }
    return json(res, 404, {});
  },
  glooko (req, res, body) {
    const path = req.url.split('?')[0];
    if (path === '/api/v2/users/sign_in') {
      const input = JSON.parse(body);
      if (input.userLogin.password !== GOOD.glooko.credential.password) return json(res, 401, { error: 'invalid' });
      res.setHeader('set-cookie', '_logbook-web_session=synthetic-session; path=/');
      return json(res, 200, { userLogin: { glookoCode: 'synthetic-code' } });
    }
    if (!(req.headers.cookie || '').includes('_logbook-web_session=synthetic-session')) return json(res, 401, {});
    if (path === '/api/v2/cgm/egvs') return json(res, 200, { egvs: MINUTES.map((ms, i) => ({ guid: 'egv-' + i, glucoseValue: (120 + i) * 100, timestamp: iso(ms) })), lastPage: true });
    if (path === '/api/v3/graph/data') return json(res, 200, { series: {} });
    const resource = require('nightscout-connect/lib/sources/glooko/sync').RESOURCES.find(row => row[1] === path);
    if (resource) return json(res, 200, { [resource[2] || resource[0]]: [], lastPage: true });
    return json(res, 404, {});
  },
  minimedcarelink (req, res, body) {
    const path = req.url.split('?')[0];
    const form = (action, id, data) => '<html><form action="' + action + '" method="POST">\n<input type="hidden" name="sessionID" value="' + id + '">\n<input type="hidden" name="sessionData" value="' + data + '">\n</form></html>';
    if (path === '/patient/sso/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(form('/synthetic/login-submit', 's1', 'd1')); }
    if (path === '/synthetic/login-submit') {
      if (!body.includes('password=' + encodeURIComponent(GOOD.minimedcarelink.credential.password))) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(form('/synthetic/login-submit', 's', 'd')); }
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['login_ok=1; Path=/'] });
      return res.end(form('/synthetic/consent', 's2', 'd2'));
    }
    if (path === '/synthetic/consent') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['auth_tmp_token=synthetic-cl-token; Path=/', 'c_token_valid_to=' + new Date(Date.now() + 600000).toUTCString().replace(/,/g, '') + '; Path=/'] });
      return res.end('ok');
    }
    if (req.headers.authorization !== 'Bearer synthetic-cl-token') return json(res, 401, {});
    if (path === '/patient/users/me') return json(res, 200, { role: 'PATIENT', username: 'synthetic-cl-user' });
    if (path === '/patient/users/me/profile') return json(res, 200, { username: 'synthetic-cl-user' });
    if (path === '/patient/configuration/system/personal.cp.m2m.enabled') return json(res, 200, { value: false });
    if (path === '/patient/countries/settings') return json(res, 200, { blePereodicDataEndpoint: 'https://carelink.minimed.com/patient/synthetic/ble' });
    if (path === '/patient/monitor/data') return json(res, 200, { deviceFamily: 'GUARDIAN' });
    if (path === '/patient/dataUpload/recentUploads') return json(res, 200, []);
    if (path.startsWith('/patient/m2m/connect/data/gc/patients/')) {
      return json(res, 200, { medicalDeviceFamily: 'GUARDIAN', lastConduitDateTime: iso(NEWEST), lastMedicalDeviceDataUpdateServerTime: NEWEST, medicalDeviceBatteryLevelPercent: 80,
        sgs: MINUTES.map((ms, i) => ({ datetime: iso(ms), sg: 130 + i, kind: 'SG' })), lastSG: { sg: 130 }, lastSGTrend: 'NONE', markers: [] });
    }
    return json(res, 404, {});
  }
};

// The vendor hosts resolve to loopback and nothing else resolves outside it: a driver that builds a URL
// for any other host fails here and never reaches a real service. The upstream speaks TLS with a
// certificate made for this run, trusted for this process only while the suite runs.
const VENDOR_HOSTS = Object.values(GOOD).map(v => v.host);
let restore = [];
function isolate () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcpool-vendor-'));
  const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=synthetic.example.test',
    '-addext', 'subjectAltName=IP:127.0.0.1,' + VENDOR_HOSTS.map(h => 'DNS:' + h).join(',')], { stdio: 'ignore' });
  TLS = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  fs.rmSync(dir, { recursive: true, force: true });
  const originalCa = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...originalCa, TLS.cert.toString()]);
  const lookup = dns.lookup;
  dns.lookup = (host, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (!VENDOR_HOSTS.includes(host) && host !== '127.0.0.1' && host !== 'localhost') return process.nextTick(callback, Object.assign(new Error('not synthetic: ' + host), { code: 'ENOTSYNTHETIC' }));
    const address = '127.0.0.1';
    return process.nextTick(callback, null, ...(options && options.all ? [[{ address, family: 4 }]] : [address, 4]));
  };
  restore = [() => tls.setDefaultCACertificates(originalCa), () => { dns.lookup = lookup; }];
}

describe('vcpool vendor sources', function () {
  this.timeout(20000);
  before(isolate);
  after(() => { for (const undo of restore) undo(); });
  let upstream, tenantApi, seen, writes;
  async function lab (kind) {
    seen = []; writes = [];
    upstream = await listenTls(async (req, res) => {
      const body = await readBody(req);
      seen.push({ method: req.method, path: req.url.split('?')[0] });
      UPSTREAM[kind](req, res, body);
    });
    tenantApi = await listen(async (req, res) => {
      const body = await readBody(req);
      if (req.method === 'POST' || req.method === 'PUT') { writes.push({ url: req.url.split('?')[0], body: JSON.parse(body) }); return json(res, 200, JSON.parse(body)); }
      return json(res, 200, []);
    });
  }
  afterEach(async function () { THROTTLE = 0; await Promise.all([upstream, tenantApi].filter(Boolean).map(close)); upstream = tenantApi = null; });
  const stored = () => {
    const by = {};
    for (const w of writes) {
      const name = w.url.replace(/^\/api\/v1\//, '').replace(/\.json$/, '');
      by[name] = (by[name] || []).concat(w.body);
    }
    for (const key of Object.keys(by)) by[key] = by[key].map(row => JSON.stringify(row, Object.keys(row).sort())).sort();
    return by;
  };
  const originOf = kind => new URL('https://' + GOOD[kind].host + ':' + upstream.address().port + '/');

  // The single site: nightscout-connect's own state machine with its Nightscout output.
  async function singleSite (kind) {
    const { interpret } = require('xstate');
    const builder = require('nightscout-connect/lib/builder'), sources = require('nightscout-connect/lib/sources'), outputs = require('nightscout-connect/lib/outputs');
    const driver = sources({ kind }), options = require('../lib/tenant-connector/vendor-sources').optionsOf(kind, originOf(kind), require('../lib/tenant-connector/vendor-sources').credentialOf(kind, JSON.stringify(GOOD[kind].credential)));
    const validated = driver.validate(options);
    assert.ok(validated.ok, 'driver accepts the options');
    const output = outputs({ name: 'nightscout' })({ name: 'nightscout', url: 'http://127.0.0.1:' + tenantApi.address().port + '/', apiSecret: WRITE }, axios);
    const make = builder({ output });
    driver(validated.config, axios).generate_driver(make);
    const actor = interpret(make());
    actor.start(); actor.send({ type: 'START' });
    const until = Date.now() + 10000;
    while (!writes.some(w => w.url === '/api/v1/entries.json') && Date.now() < until) await new Promise(r => setTimeout(r, 25));
    // The single site sends a frame's collections at once; stop only after its writes settle, or the
    // Glooko sync checkpoint (device status) can still be in flight when the baseline is read.
    for (let quiet = 0, last = -1; quiet < 8 && Date.now() < until + 5000; await new Promise(r => setTimeout(r, 25))) { quiet = writes.length === last ? quiet + 1 : 0; last = writes.length; }
    actor.send({ type: 'STOP' }); actor.stop();
    assert.ok(writes.some(w => w.url === '/api/v1/entries.json'), 'the single site stored entries');
  }
  const poolFrame = (kind, credential = GOOD[kind].credential, extra = {}) => frame.create({ tenant: A, api: 'http://127.0.0.1:' + tenantApi.address().port + '/', host: 'ns-a.localhost',
    endpoint: originOf(kind), sourceKind: kind, allowHosts: [GOOD[kind].host], credential: JSON.stringify(credential), credentialKind: 'login',
    writeCredential: WRITE, collections: ['entries', 'treatments', 'devicestatus', 'profiles'], ...extra });

  for (const kind of ['dexcomshare', 'linkup', 'glooko', 'minimedcarelink']) {
    describe(kind, function () {
      it('the tenant stores what a single site running the same driver stores', async function () {
        await lab(kind);
        await singleSite(kind);
        const site = stored();
        writes.length = 0; seen.length = 0;
        const result = await poolFrame(kind).run();
        const tenant = stored();
        assert.ok(result.counts.entries >= 3, JSON.stringify(result.counts));
        // The Glooko sync checkpoint carries the wall clock of the run that wrote it; nothing else differs between runs.
        const normal = value => Object.fromEntries(Object.entries(value).map(([name, rows]) =>
          [name, rows.map(row => row.replace(/("created_at":")[^"]*(","device":"nightscout-connect-glooko-sync")/, '$1<run clock>$2'))]));
        assert.deepEqual(normal(tenant), normal(site));
        assert.ok(Object.keys(tenant).includes('entries'));
      });
      it('reports a wrong credential through the connector inspection read', async function () {
        await lab(kind);
        const wrong = { ...GOOD[kind].credential, password: 'synthetic-wrong-password' };
        const rt = inspectLab(kind, wrong);
        await firstPoll(rt);
        const view = await rt.inspect();
        validate(contracts.connectorInspection.operations.inspectConnectors.response, view);
        assert.equal(view.tenants[0].status, 'refused');
        assert.match(view.tenants[0].code, /^CONNECTOR_SOURCE_AUTH_FAILED$/);
        assert.equal(writes.length, 0, 'nothing is stored for a refused tenant');
        await rt.close();
      });
    });
  }

  const clock = { t: 1e12 };
  // The first poll waits for the tenant's phase offset: one cycle places it, one interval later it polls.
  const firstPoll = async rt => { await rt.cycle(); clock.t += 300001; await rt.cycle(); };
  function inspectLab (kind, credential, extra = {}) {
    const connector = config.connectorOf({ sourceKind: kind, collections: ['entries', 'treatments', 'devicestatus', 'profiles'], sourceEndpoint: 'src-endpoint',
      sourceCredential: 'src-credential', sourceCredentialKind: 'login', writeCredential: 'write-credential' });
    const map = new Map([[A, Object.freeze({ id: A, host: 'ns-a.localhost', connector, binding: Object.freeze({ tenant: A, principal: 'vcpool', consumer: 'tenant-connector' }) })]]);
    const parsed = { tenants: map, api: 'http://127.0.0.1:' + tenantApi.address().port + '/', sources: { allowHosts: [GOOD[kind].host], allowInsecureHttp: false },
      egress: { proxy: null }, cycleMs: 100, pollIntervalMs: 300000, retryMs: 100 };
    const member = { configured: { mode: 'standalone', members: 1, ordinal: 0 }, slice: async () => ({ eligible: true, includes: () => true }), heartbeat: async () => ({}),
      inspect: async () => ({ kind: 'vcpool', configured: { mode: 'standalone', members: 1, ordinal: 0, rule: null }, observed: null }) };
    const activity = require('../lib/tenant-activity/eligibility').create({ read: async () => ({ state: 'active' }) });
    const values = { 'src-endpoint': originOf(kind).href, 'src-credential': JSON.stringify(credential), 'write-credential': WRITE };
    return runtime.create({ config: parsed, member, activity, log: () => {}, now: () => clock.t, random: () => 0, ...extra, decrypt: async (tenant, ref) => Buffer.from(values[ref]),
      frame: frame });
  }

  describe('member egress proxy', function () {
    // An http forward proxy for https targets: axios tunnels with CONNECT, so the proxy sees the host and port only.
    let proxy, tunnels;
    beforeEach(async function () {
      tunnels = [];
      proxy = await listen((req, res) => { res.writeHead(405); res.end(); });
      proxy.on('connect', (req, client, head) => {
        const [host, port] = req.url.split(':');
        tunnels.push(host); proxy.tunnels = (proxy.tunnels || []).concat(client);
        const upstreamSocket = net.connect(Number(port), '127.0.0.1', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstreamSocket.write(head); upstreamSocket.pipe(client); client.pipe(upstreamSocket); });
        upstreamSocket.on('error', () => client.destroy()); client.on('error', () => upstreamSocket.destroy());
      });
    });
    afterEach(() => close(proxy));
    const viaProxy = kind => poolFrame(kind, undefined, { proxy: { protocol: 'http', host: '127.0.0.1', port: proxy.address().port } });
    for (const kind of ['dexcomshare', 'linkup', 'glooko']) {
      it(kind + ': every source request goes through the proxy and the tenant stores the entries', async function () {
        await lab(kind);
        const result = await viaProxy(kind).run();
        assert.ok(result.counts.entries >= 3, JSON.stringify(result.counts));
        assert.ok(tunnels.length >= 1 && tunnels.every(host => host === GOOD[kind].host), JSON.stringify(tunnels));
        assert.ok(seen.length >= 3, 'the upstream was reached through the tunnel');
      });
    }
    it('minimedcarelink: refused with its own code behind a proxy, not reported as a wrong credential', async function () {
      await lab('minimedcarelink');
      assert.throws(() => viaProxy('minimedcarelink'), { code: 'CONNECTOR_SOURCE_PROXY_UNSUPPORTED' });
      assert.equal(seen.length, 0);
    });
  });


  describe('pacing and telemetry', function () {
    const outcomesOf = view => Object.fromEntries(view.member.outcomes.map(row => [row.source + ':' + row.class, row.count]));
    it('counts a 429 as 429, not auth, backs off with doubling waits, and resets on success', async function () {
      await lab('dexcomshare');
      const observed = [];
      const rt = inspectLab('dexcomshare', GOOD.dexcomshare.credential, { observe: (source, cls) => observed.push(source + ':' + cls) });
      try {
        clock.t = 1e12; THROTTLE = 429;
        await rt.cycle(); clock.t += 300001; await rt.cycle();
        let view = await rt.inspect();
        validate(contracts.connectorInspection.operations.inspectConnectors.response, view);
        assert.deepEqual(outcomesOf(view), { 'dexcomshare:429': 1 });
        assert.equal(view.tenants[0].status, 'refused');
        const requests = () => seen.length;
        // retryMs is 100: waits are 100, 200, 400 with no random extra here.
        let before = requests(); clock.t += 99; await rt.cycle(); assert.equal(requests(), before, 'still backing off');
        clock.t += 1; await rt.cycle(); assert.ok(requests() > before); before = requests();
        clock.t += 150; await rt.cycle(); assert.equal(requests(), before, 'second wait is double');
        clock.t += 50; await rt.cycle(); assert.ok(requests() > before); before = requests();
        clock.t += 399; await rt.cycle(); assert.equal(requests(), before, 'third wait is four times');
        clock.t += 1; THROTTLE = 0; await rt.cycle();
        view = await rt.inspect();
        assert.deepEqual(outcomesOf(view), { 'dexcomshare:429': 3, 'dexcomshare:ok': 1 });
        assert.equal(view.tenants[0].status, 'polling');
        assert.deepEqual(observed, ['dexcomshare:429', 'dexcomshare:429', 'dexcomshare:429', 'dexcomshare:ok']);
        assert.ok(!JSON.stringify(view).includes(GOOD.dexcomshare.credential.password));
      } finally { await rt.close(); }
    });
    // The refusal code comes first: Share answers a wrong login with HTTP 500 and is still counted 'auth'.
    for (const [kind, expected] of [['linkup', 'auth'], ['glooko', 'auth'], ['dexcomshare', 'auth'], ['minimedcarelink', 'auth']]) {
      it(kind + ': a wrong credential is counted as ' + expected + (kind === 'dexcomshare' ? ' although Share answers a bad login with HTTP 500' : ''), async function () {
        await lab(kind);
        const rt = inspectLab(kind, { ...GOOD[kind].credential, password: 'synthetic-wrong-password' });
        try {
          clock.t = 1e12; await rt.cycle(); clock.t += 300001; await rt.cycle();
          assert.deepEqual(outcomesOf(await rt.inspect()), { [kind + ':' + expected]: 1 });
        } finally { await rt.close(); }
      });
    }
    it('dexcomshare: a wrong login answered with HTTP 500 is auth and takes the plain retry, not the back-off', async function () {
      await lab('dexcomshare');
      const statuses = [];
      const observed = [];
      const rt = inspectLab('dexcomshare', { ...GOOD.dexcomshare.credential, password: 'synthetic-wrong-password' }, { observe: (source, cls) => observed.push(source + ':' + cls) });
      const logins = () => seen.filter(row => row.path.startsWith('/ShareWebServices/Services/General/AuthenticatePublisherAccount')).length;
      try {
        clock.t = 1e12; await rt.cycle(); clock.t += 300001; await rt.cycle();
        const view = await rt.inspect();
        statuses.push(view.tenants[0].lastRefusal && view.tenants[0].lastRefusal.status);
        assert.equal(statuses[0], 500, 'the synthetic Share upstream answered the wrong login with HTTP 500');
        assert.deepEqual(outcomesOf(view), { 'dexcomshare:auth': 1 });
        // retryMs is 100 with no random extra: every retry waits 100, never 200 or 400.
        for (let n = 2; n <= 4; n++) {
          const before = logins();
          clock.t += 99; await rt.cycle(); assert.equal(logins(), before, 'retry ' + n + ' not before retryMs');
          clock.t += 1; await rt.cycle(); assert.ok(logins() > before, 'retry ' + n + ' at retryMs, not a doubled wait');
        }
        assert.deepEqual(outcomesOf(await rt.inspect()), { 'dexcomshare:auth': 4 });
        assert.deepEqual([...new Set(observed)], ['dexcomshare:auth']);
      } finally { await rt.close(); }
    });
  });

  describe('admission', function () {
    const definition = extra => ({ collections: ['entries'], sourceEndpoint: 'a-endpoint', sourceCredential: 'a-credential', sourceCredentialKind: 'login', writeCredential: 'a-write', ...extra });
    it('refuses a source the pool does not admit with its own code, never the driver index test driver', function () {
      for (const kind of ['testImpl', 'disabled', 'nocturne', 'constructor', 7]) {
        assert.throws(() => config.connectorOf(definition({ sourceKind: kind })), { code: 'CONNECTOR_SOURCE_KIND_REFUSED' }, String(kind));
        assert.throws(() => frame.create({ tenant: A, api: 'http://127.0.0.1:1/', host: 'h', endpoint: new URL('https://x.example.test/'), sourceKind: kind,
          credential: '{}', credentialKind: 'login', writeCredential: 'w', collections: ['entries'], allowHosts: ['x.example.test'] }), { code: 'CONNECTOR_SOURCE_KIND_REFUSED' }, String(kind));
      }
    });
    it('admits each vendor source with credential kind login only, and keeps the Nightscout source definition as it was', function () {
      for (const kind of ['dexcomshare', 'linkup', 'glooko', 'minimedcarelink']) {
        assert.equal(config.connectorOf(definition({ sourceKind: kind })).sourceKind, kind);
        assert.throws(() => config.connectorOf(definition({ sourceKind: kind, sourceCredentialKind: 'token' })), { code: 'CONNECTOR_CONFIG_INVALID' });
      }
      const legacy = { collections: ['entries'], sourceEndpoint: 'a', sourceCredential: 'b', sourceCredentialKind: 'token', writeCredential: 'c' };
      assert.deepEqual({ ...config.connectorOf(legacy) }, { ...legacy });
      assert.throws(() => config.connectorOf(definition({ sourceKind: 'nightscout' })), { code: 'CONNECTOR_CONFIG_INVALID' }, 'nightscout takes token or api-secret');
    });
    it('refuses a malformed login object and an endpoint that is not an https origin, before any request', async function () {
      await lab('dexcomshare');
      for (const bad of [{ accountName: 'a' }, { accountName: 'a', password: 'p', extra: 'x' }, { accountName: 1, password: 'p' }]) {
        assert.throws(() => poolFrame('dexcomshare', bad), { code: 'CONNECTOR_SOURCE_REFUSED' });
      }
      for (const endpoint of ['http://share2.dexcom.com/', 'https://share2.dexcom.com/path', 'https://share2.dexcom.com/?q=1']) {
        assert.throws(() => poolFrame('dexcomshare', undefined, { endpoint: new URL(endpoint) }), { code: 'CONNECTOR_SOURCE_REFUSED' }, endpoint);
      }
      assert.equal(seen.length, 0);
    });
    it('sends no request to a host outside the operator allow-list, including one the driver builds itself', async function () {
      await lab('linkup');
      const c = poolFrame('linkup', undefined, { allowHosts: ['elsewhere.example.test'] });
      await assert.rejects(c.run(), error => error.code === 'CONNECTOR_SOURCE_AUTH_FAILED');
      assert.equal(seen.length, 0);
    });
  });
});
