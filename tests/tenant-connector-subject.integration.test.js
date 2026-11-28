'use strict';

// Lane LF gate (roadmap 4.10, connector subject for every tenant): a tenant
// provisioned without the legacy move's enroll runs the CONNECT_* vendor
// source its stored environment names, and writes as its connector subject
// (`nightscout-connect-writer`, role `connector-writer`), never as the root.
// Actual PostgreSQL and Vault: provisioning (lib/tenant-registry/provision.js)
// stores the subject and its token; writeEnvironment stores the environment;
// the connector registry view builds the snapshot; the secrets component
// decrypts with vcpool's authorization (lib/server/serve/vcpool-preview.js,
// registry mode, copied below); the pool polls a synthetic Dexcom Share
// upstream (TLS, in process; only the vendor host resolves, to loopback) and
// writes to a recording tenant API. Synthetic credentials and data only.
// Red at 894f48d36: provisioning stores no `connector-writer` secret, so the
// connector is refused at build (SECRETS_NOT_FOUND) and nothing is written.
// Control: the root reference is refused before any read of its record.
//
// Item 4 (decision connector-nightscout-source-single-site-parity): a tenant
// whose settings name CONNECT_SOURCE=nightscout follows a synthetic Nightscout
// source: nightscout-connect turns CONNECT_SOURCE_API_SECRET into the source's
// reader subject, created once and reused when the connector is built again;
// the readings are written as the tenant's connector subject. Red at
// 894f48d36: the environment runs no Nightscout source. Control: a reader
// deleted at the source is created again on the next build.
// covers: lib/tenant-registry/provision.js, lib/tenant-connector/connector-subject.js
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const scope = require('../lib/storage/tenant-scope');
const { createLab, enabled } = require('./fixtures/tenant-registry-lab');
const sources = require('../lib/tenant-connector/postgres-sources');
const connectorSubject = require('../lib/tenant-connector/connector-subject');
const { optInSuite } = require('./support/opt-in');

const HOST = 'share2.dexcom.com';
const NEWEST = Math.floor(Date.now() / 300000) * 300000 - 300000;
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = req => new Promise(resolve => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => resolve(b)); });
const close = s => new Promise(resolve => { s.closeAllConnections(); s.close(resolve); });

optInSuite(enabled(), 'disposable NS_TEST_POSTGRES_ADMIN_URI and NS_VAULT_DOCKER_TEST=1')('connector subject for every provisioned tenant (actual PostgreSQL and Vault)', function () {
  this.timeout(120000);
  const A = randomUUID();
  let lab, provisioning, previous, ns, view, reader, root, upstream, tenantApi, logins = 0, writes = [], reads = [], restore = [], TLS;

  before(async function () {
    previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-subject-'));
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
      if (req.method === 'POST' || req.method === 'PUT') { writes.push({ url: req.url, apiSecret: req.headers['api-secret'], host: req.headers.host }); return json(res, 200, JSON.parse(body)); }
      return json(res, 200, []);
    }); s.listen(0, '127.0.0.1', () => resolve(s)); });

    lab = await createLab();
    provisioning = require('../lib/tenant-registry/provision').createProvisioning(lab.provisioningOptions());
    // Provisioned only: no enroll, no credential import, no secret entry.
    const created = await provisioning.provision({ id: A, hosts: ['subject-a.example.test'], issueRootSecret: true });
    assert.equal(created.outcome, 'created'); root = created.rootSecret;
    assert.equal((await provisioning.writeEnvironment(A, 'clinical', { ENABLE: 'connect careportal' })).outcome, 'applied');
    assert.equal((await provisioning.writeEnvironment(A, 'delivery', { CONNECT_SOURCE: 'dexcomshare', CONNECT_SHARE_ACCOUNT_NAME: 'synthetic-share-account',
      CONNECT_SHARE_PASSWORD: 'synthetic-share-password', CONNECT_SHARE_SERVER: HOST + ':' + upstream.address().port })).outcome, 'applied');

    ns = { settings: lab.namespaces.settings, registry: lab.namespaces.registry, secrets: lab.namespaces.secrets, control: lab.namespaces.control };
    const name = 'lf_reader_' + lab.id, password = randomBytes(16).toString('hex');
    await lab.admin.query(`CREATE ROLE "${name}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    reader = name;
    const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = name; url.password = password;
    for (const sql of sources.grants({ namespaces: ns, reader: name })) await lab.admin.query(sql);
    // vcpool's Vault token: decrypt on the data keys of this lab's mount, nothing else.
    const policy = lab.mount + '_lf_vcpool';
    await lab.vaultRequest('sys/policies/acl/' + policy, { policy: 'path "' + lab.mount + '/decrypt/*" { capabilities = ["update"] }' });
    const vcpoolToken = (await lab.vaultRequest('auth/token/create', { policies: [policy], no_default_policy: true, ttl: '1h' })).auth.client_token;
    view = await require('../lib/tenant-connector/registry-view').open({ config: { maxTenants: 100, maxSources: 100, registry: { namespace: ns.registry, refreshMs: 60000 },
      definitions: { connectionString: url.toString(), namespaces: ns }, registryVault: { ...lab.vault, getToken: async () => vcpoolToken } }, schedule: () => null, cancel: () => {} });
  });
  after(async function () {
    if (view) await view.close();
    if (provisioning) await provisioning.close().catch(() => {});
    if (lab) {
      if (reader) { await lab.admin.query(`DROP OWNED BY "${reader}"`).catch(() => {}); await lab.admin.query(`DROP ROLE "${reader}"`).catch(() => {}); }
      await lab.close();
    }
    for (const s of [upstream, tenantApi]) if (s) await close(s);
    for (const undo of restore) undo();
    scope.setTenancyMode(previous);
  });

  // vcpool's secrets (vcpool-preview.js, registry branch): decrypt only, never the root, only the snapshot's references.
  function vcpoolSecrets () {
    return require('../lib/secrets/component').createSecrets({ maxTokenLifetimeSeconds: 1, audit: async () => {},
      store: { insert: async () => { throw new Error('read only'); },
        get: async (tenant, id) => {
          reads.push(id);
          const row = (await lab.admin.query(`SELECT tenant_id, id, format, ciphertext FROM "${ns.secrets}".secret_records WHERE tenant_id=$1 AND id=$2`, [tenant, id])).rows[0];
          return row && { tenant: row.tenant_id, id: row.id, format: row.format, ciphertext: row.ciphertext };
        } },
      providerFor: async tenant => view.authority(tenant).provider,
      authorize: async (identity, action) => {
        if (action.id === require('../lib/tenant-connector/config').ROOT_REF) return false;
        const selected = view.authority(identity.tenant);
        return !!selected && identity.principal === 'vcpool' && identity.consumer === 'tenant-connector' &&
          action.operation === 'decrypt' && selected.refs.has(action.id);
      } });
  }

  it('LF_CONNECTOR_SUBJECT: a provisioned tenant runs its environment vendor source and writes as its connector subject, never as the root', async function () {
    const selected = view.current().get(A + '/environment');
    assert.ok(selected, 'the stored environment runs a vendor source');
    assert.equal(selected.connector.sourceKind, 'dexcomshare');
    const secrets = vcpoolSecrets(), clock = { t: 1e12 };
    const member = { configured: { mode: 'standalone', members: 1, ordinal: 0 }, slice: async () => ({ eligible: true, includes: () => true }), heartbeat: async () => ({}),
      inspect: async () => ({ kind: 'vcpool', configured: { mode: 'standalone', members: 1, ordinal: 0, rule: null }, observed: null }) };
    const activity = require('../lib/tenant-activity/eligibility').create({ read: async () => ({ state: 'active' }) });
    const rt = require('../lib/tenant-connector/runtime').create({ member, activity, log: () => {}, now: () => clock.t, random: () => 0, observe: () => {},
      config: { tenants: view.tenants, currentTenants: view.current, api: 'http://127.0.0.1:' + tenantApi.address().port + '/',
        sources: { allowHosts: [HOST], allowInsecureHttp: false }, egress: { proxy: null }, cycleMs: 100, pollIntervalMs: 300000, retryMs: 100 },
      decrypt: (tenant, id) => secrets.decrypt(tenant.binding, { tenant: tenant.id, id }) });
    try {
      await rt.cycle(); clock.t += 300001; await rt.cycle();
      const status = (await rt.inspect()).tenants[0];
      assert.equal(status.status, 'polling', JSON.stringify(status));
      assert.ok(logins >= 1, 'the vendor was polled');
      assert.ok(writes.some(row => row.url.startsWith('/api/v1/entries')), 'the readings were written to the tenant');
      const token = connectorSubject.token(root);
      const presented = createHash('sha1').update(token).digest('hex');
      assert.ok(writes.every(row => row.apiSecret === presented), 'every write presents the connector subject token');
      assert.notEqual(presented, createHash('sha1').update(root).digest('hex'));
      // The api finds the subject by the presented credential's fingerprints (legacy-verifiers selectorFor).
      const verifiers = (await lab.admin.query(`SELECT verifiers FROM "${lab.namespaces.legacy}".legacy_credential_subjects WHERE tenant_id=$1 AND subject_id='nightscout-connect-writer'`, [A])).rows[0].verifiers;
      const { fingerprints } = require('../lib/secrets/legacy-verifiers').selectorFor({ apiSecret: presented });
      assert.ok(fingerprints.some(value => verifiers.includes(value)), 'the presented credential matches the connector subject');
      assert.equal(reads.includes('root'), false, 'the root record is never read');
      assert.ok(reads.includes('connector-writer'));
      const subjects = (await lab.admin.query(`SELECT s.subject_id, s.display_name, l.role_name, r.permissions FROM "${lab.namespaces.authorization}".tenant_authorization_subjects s
        JOIN "${lab.namespaces.authorization}".tenant_authorization_subject_roles l USING (tenant_id, subject_id)
        JOIN "${lab.namespaces.authorization}".tenant_authorization_roles r ON r.tenant_id = l.tenant_id AND r.name = l.role_name WHERE s.tenant_id = $1`, [A])).rows;
      assert.deepEqual(subjects, [{ subject_id: 'nightscout-connect-writer', display_name: 'nightscout-connect-writer', role_name: 'connector-writer', permissions: ['api:*:read', 'api:*:create'] }]);
    } finally { await rt.close(); }
  });

  it('LF_NO_ROOT (control): vcpool\'s authorization refuses the root reference before its record is read', async function () {
    const secrets = vcpoolSecrets(), before = reads.length;
    await assert.rejects(secrets.decrypt({ tenant: A, principal: 'vcpool', consumer: 'tenant-connector' }, { tenant: A, id: 'root' }), { code: 'SECRETS_FORBIDDEN' });
    assert.equal(reads.length, before, 'no record read for the root');
    // The same path reads the connector token: the refusal is the root's, not the lab's.
    const token = await secrets.decrypt({ tenant: A, principal: 'vcpool', consumer: 'tenant-connector' }, { tenant: A, id: 'connector-writer' });
    assert.equal(token.toString('utf8'), connectorSubject.token(root));
  });

  it('LF_ENROLL_IDEMPOTENT: enroll\'s credential import and secret entry keep the provisioned subject and token', async function () {
    const imported = await provisioning.importCredentials(A, { rootSecret: root, ...connectorSubject.withSubject({ roles: [], subjects: [] }) });
    assert.equal(imported.ok, true, JSON.stringify(imported.checked));
    assert.equal(imported.before, 'enrolled', 'the provisioned connector subject is not a carried subject');
    assert.match(imported.checked.find(row => row.name === 'written').detail, /^0 subjects .* 1 subjects already present$/);
    const entered = await provisioning.enterSecret(A, connectorSubject.WRITE_REF, connectorSubject.token(root));
    assert.equal(entered.code, 'TENANT_SECRET_EXISTS', 'enroll accepts the existing reference (credentials.js)');
  });
  describe('a Nightscout source in the tenant settings (item 4)', function () {
    const B = randomUUID(), HOST_B = 'subject-b.example.test', SOURCE_SECRET = 'synthetic-source-api-secret';
    let source, rootB, readers, creations, dataReads;
    const sha1 = value => createHash('sha1').update(value).digest('hex');
    before(async function () {
      readers = new Map(); creations = 0; dataReads = [];
      source = await new Promise(resolve => { const s = http.createServer(async (req, res) => {
        const body = await readBody(req), url = new URL(req.url, 'http://source');
        if (url.pathname === '/api/v1/verifyauth') return json(res, 200, { status: 200, message: { canRead: false } });
        if (url.pathname === '/api/v2/authorization/subjects') {
          if (req.headers['api-secret'] !== sha1(SOURCE_SECRET)) return json(res, 401, {});
          if (req.method === 'POST') {
            const subject = JSON.parse(body); creations++;
            readers.set(subject.name, { ...subject, _id: 'reader' + creations, accessToken: 'nightscoutc-' + randomBytes(8).toString('hex') });
            return json(res, 200, {});
          }
          return json(res, 200, [...readers.values()]);
        }
        const request = /^\/api\/v2\/authorization\/request\/(.+)$/.exec(url.pathname);
        if (request) {
          if (![...readers.values()].some(r => r.accessToken === request[1])) return json(res, 401, {});
          return json(res, 200, { token: 'jwt-' + request[1], iat: 1, exp: 3601 });
        }
        const bearer = (req.headers.authorization || '').replace(/^Bearer jwt-/, '');
        if (![...readers.values()].some(r => r.accessToken === bearer)) return json(res, 401, {});
        dataReads.push(url.pathname);
        if (url.pathname === '/api/v1/entries.json') {
          return json(res, 200, [0, 5].map((n, i) => { const ms = NEWEST - n * 60000; return { type: 'sgv', sgv: 120 + i, date: ms, dateString: new Date(ms).toISOString(), direction: 'Flat' }; }));
        }
        return json(res, 200, []);
      }); s.listen(0, '127.0.0.1', () => resolve(s)); });
      const created = await provisioning.provision({ id: B, hosts: [HOST_B], issueRootSecret: true });
      assert.equal(created.outcome, 'created'); rootB = created.rootSecret;
      assert.equal((await provisioning.writeEnvironment(B, 'clinical', { ENABLE: 'connect careportal' })).outcome, 'applied');
      assert.equal((await provisioning.writeEnvironment(B, 'delivery', { CONNECT_SOURCE: 'nightscout', CONNECT_SOURCE_ENDPOINT: 'http://127.0.0.1:' + source.address().port,
        CONNECT_SOURCE_API_SECRET: SOURCE_SECRET })).outcome, 'applied');
      await view.refresh();
    });
    after(async function () { if (source) await close(source); });

    // One vcpool build: a fresh runtime builds the tenant's connector and polls once.
    async function build () {
      const secrets = vcpoolSecrets(), clock = { t: 2e12 };
      const member = { configured: { mode: 'standalone', members: 1, ordinal: 0 }, slice: async () => ({ eligible: true, includes: id => id === B }), heartbeat: async () => ({}),
        inspect: async () => ({ kind: 'vcpool', configured: { mode: 'standalone', members: 1, ordinal: 0, rule: null }, observed: null }) };
      const activity = require('../lib/tenant-activity/eligibility').create({ read: async () => ({ state: 'active' }) });
      const current = () => new Map([...view.current()].filter(([key]) => key.startsWith(B + '/')));
      const rt = require('../lib/tenant-connector/runtime').create({ member, activity, log: () => {}, now: () => clock.t, random: () => 0, observe: () => {},
        config: { tenants: current(), currentTenants: current, api: 'http://127.0.0.1:' + tenantApi.address().port + '/',
          sources: { allowHosts: ['127.0.0.1'], allowInsecureHttp: true }, egress: { proxy: null }, cycleMs: 100, pollIntervalMs: 300000, retryMs: 100 },
        decrypt: (tenant, id) => secrets.decrypt(tenant.binding, { tenant: tenant.id, id }) });
      try {
        await rt.cycle(); clock.t += 300001; await rt.cycle();
        return (await rt.inspect()).tenants.find(row => row.tenant === B);
      } finally { await rt.close(); }
    }

    it('LF_NIGHTSCOUT_SOURCE: follows a synthetic Nightscout source, creating the reader once and reusing it on rebuild; writes as the connector subject', async function () {
      const selected = view.current().get(B + '/environment');
      assert.ok(selected, 'the stored environment runs a Nightscout source');
      assert.equal(selected.connector.sourceKind, 'nightscout');
      const first = await build();
      assert.equal(first && first.status, 'polling', JSON.stringify(first));
      assert.equal(creations, 1, 'the reader subject was created at the source');
      assert.deepEqual([...readers.values()].map(r => [r.name, r.roles]), [['nightscout-connect-reader', ['readable']]]);
      const mine = () => writes.filter(row => row.host === HOST_B);
      assert.ok(mine().some(row => row.url.startsWith('/api/v1/entries')), 'the readings were written to the tenant');
      assert.ok(mine().every(row => row.apiSecret === sha1(connectorSubject.token(rootB))), 'written as the connector subject');
      assert.ok(mine().every(row => row.apiSecret !== sha1(rootB) && row.apiSecret !== sha1(SOURCE_SECRET)), 'never as the root or the source secret');
      const second = await build();
      assert.equal(second && second.status, 'polling', JSON.stringify(second));
      assert.equal(creations, 1, 'a rebuild reuses the reader');
      assert.equal(reads.includes('root'), false, 'the root record is never read');
    });

    it('LF_NIGHTSCOUT_READER_RECREATED (control): a reader deleted at the source is created again on the next build', async function () {
      readers.clear();
      const before = creations;
      const rebuilt = await build();
      assert.equal(rebuilt && rebuilt.status, 'polling', JSON.stringify(rebuilt));
      assert.equal(creations, before + 1);
      assert.ok(dataReads.length > 0);
    });
  });
});
