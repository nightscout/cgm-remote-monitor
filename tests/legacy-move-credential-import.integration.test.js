'use strict';

// Legacy move gate (decision legacy-move-credentials): a site moved onto the
// multitenant deployment keeps its root secret, its subjects' original _id and
// its roles, so every access token derived the single-site way
// (lib/authorization/storage.js) authenticates on the imported tenant as the
// same subject with the same permissions. Red controls: a changed subject id
// and a changed root secret each refuse. Actual PostgreSQL and Vault, the api
// role as the shipping CLI child; synthetic secrets only.
// covers: lib/tenant-registry/provision.js, lib/tenant-registry/rest.js, lib/secrets/legacy-verifiers.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ObjectId } = require('mongodb');
const { createLab, enabled } = require('./fixtures/tenant-registry-lab');
const { createProvisioning } = require('../lib/tenant-registry/provision');
const scope = require('../lib/storage/tenant-scope');
const { optInSuite } = require('./support/opt-in');

const BIN = path.resolve(__dirname, '../bin/nightscout.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = (algorithm, value) => crypto.createHash(algorithm).update(value).digest('hex');
// Provisioning writes the tenant's connector subject and role; these checks read the import's own rows.
const { SUBJECT: { id: CONNECTOR }, ROLE: { name: CONNECTOR_ROLE } } = require('../lib/tenant-connector/connector-subject');

// The single-site source: the shipping storage derives each subject's token.
async function shippingSite (root, docs, roles) {
  const enclave = require('../lib/server/enclave')();
  enclave.setApiKey(root);
  enclave.setJWTKey(crypto.randomBytes(32).toString('hex'));
  const ctx = require('./fixtures/storage-ports')({ store: { collection: () => ({}) }, settings: {}, moment: require('moment'), language: { translate: value => value } });
  const storage = require('../lib/authorization/storage')({ authentication_collections_prefix: 'auth_', enclave }, ctx);
  storage.listRoles = (_options, callback) => callback(null, roles);
  storage.listSubjects = (_options, callback) => callback(null, docs.map(doc => ({ ...doc })));
  await new Promise((resolve, reject) => storage.reload(error => error ? reject(error) : resolve()));
  return storage.subjects.map(subject => ({ id: String(subject._id), name: subject.name, accessToken: subject.accessToken }));
}

optInSuite(enabled(), 'disposable NS_TEST_POSTGRES_ADMIN_URI and NS_VAULT_DOCKER_TEST=1 (or NS_TEST_VAULT_ADDR)')('legacy move credential import (actual PostgreSQL and Vault)', function () {
  this.timeout(180000);
  const ROOT = crypto.randomBytes(24).toString('hex');
  const OTHER_ROOT = crypto.randomBytes(24).toString('hex');
  const roles = [
    { name: 'viewer', permissions: ['api:entries:read', 'api:treatments:read'] },
    { name: 'uploader', permissions: ['api:*:read', 'api:entries:create,update'] },
    { name: 'wild', permissions: ['api:*:*'] }
  ];
  const docs = [
    { _id: new ObjectId(), name: 'Grandma Viewer', notes: 'follower phone', roles: ['viewer'] },
    { _id: new ObjectId(), name: 'Pump Uploader', roles: ['uploader'] },
    { _id: new ObjectId(), name: 'Admin Tool', roles: ['wild', 'viewer'] }
  ];
  let lab, dir, worker, provisioning, prior, source;
  const request = (host, route, headers = {}) => new Promise((resolve, reject) => {
    const req = require('node:http').request({ hostname: '127.0.0.1', port: worker.port, path: route, method: 'GET', agent: false, timeout: 5000,
      headers: { host, accept: 'application/json', ...headers } },
    res => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let parsed = text; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      resolve({ status: res.statusCode, body: parsed }); }); });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end();
  });
  const served = async host => { const until = Date.now() + 8000; while (Date.now() < until) { if ((await request(host, '/api/v3/entries')).status === 403) return; await sleep(100); } throw new Error('not served ' + host); };
  const legacyInput = (rootSecret, items = source) => ({ rootSecret, roles,
    subjects: docs.map((doc, index) => ({ id: items[index].id, name: doc.name, notes: doc.notes, roles: doc.roles })) });
  // One tenant per scenario, provisioned with the legacy site's root secret.
  async function tenant (label, root = ROOT) {
    const id = crypto.randomUUID(), host = label + '.example.test';
    assert.equal((await provisioning.provision({ id, hosts: [host], rootSecret: root })).outcome, 'created');
    return { id, host };
  }

  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    source = await shippingSite(ROOT, docs, roles);
    lab = await createLab({ servingApi: true });
    await lab.vaultRequest('sys/policies/acl/' + lab.mount + '_api', { policy: `path "${lab.mount}/decrypt/tenant-data-*" { capabilities = ["update"] }` });
    const apiToken = (await lab.vaultRequest('auth/token/create', { policies: [lab.mount + '_api'], no_default_policy: true, ttl: '1h' })).auth.client_token;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-lmove-cred-'));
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
  });
  after(async function () {
    if (worker && worker.child.exitCode === null) { worker.child.kill('SIGTERM'); await new Promise(resolve => worker.child.once('exit', resolve)); }
    if (provisioning) await provisioning.close().catch(() => {});
    if (lab) await lab.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    scope.setTenancyMode(prior);
  });

  it('LC_GATE: single-site access tokens, root SHA-1 and SHA-512, token query and socket secret authenticate as the same subject with the same permissions', async function () {
    const t = await tenant('lc-gate');
    const receipt = await provisioning.importCredentials(t.id, legacyInput(ROOT));
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.deepEqual(Object.keys(receipt).sort(), ['after', 'at', 'before', 'checked', 'next', 'tenant', 'verb', 'ok'].sort());
    assert.equal(receipt.verb, 'import-credentials'); assert.equal(receipt.tenant, t.id);
    await served(t.host);
    const expected = { 'Grandma Viewer': ['api:entries:read', 'api:treatments:read'], 'Pump Uploader': ['api:*:read', 'api:entries:create,update'],
      'Admin Tool': ['api:*:*', 'api:entries:read', 'api:treatments:read'] };
    for (const subject of source) {
      // The exchange: the unchanged access token yields a JWT for the same subject and grants.
      const exchanged = await request(t.host, '/api/v2/authorization/request/' + subject.accessToken);
      assert.equal(exchanged.status, 200, subject.name + ' ' + JSON.stringify(exchanged.body));
      assert.equal(exchanged.body.sub, subject.name);
      assert.deepEqual(exchanged.body.permissionGroups.flat().sort(), expected[subject.name].slice().sort());
      const claims = JSON.parse(Buffer.from(exchanged.body.token.split('.')[1], 'base64url'));
      assert.equal(claims.sub, subject.id, 'the JWT subject is the original _id');
      // Token query and the api-secret header carrying the token.
      assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1&token=' + subject.accessToken)).status, 200, 'token query');
      assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1', { 'api-secret': subject.accessToken })).status, 200, 'api-secret header with the access token');
    }
    // The root secret in the api-secret header, SHA-1 and SHA-512 forms.
    for (const form of [sha('sha1', ROOT), sha('sha512', ROOT)]) {
      assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1', { 'api-secret': form })).status, 200, 'root form ' + form.length);
    }
    const socket = await socketAuthority(t.id);
    for (const subject of source) {
      const actor = await socket.verify({ tenant: t.id, namespace: '/', credential: { secret: subject.accessToken } });
      assert.equal(actor.principal.subjectId, subject.id);
    }
    assert.equal((await socket.verify({ tenant: t.id, namespace: '/', credential: { secret: sha('sha1', ROOT) } })).principal.kind, 'root');
    assert.equal((await socket.verify({ tenant: t.id, namespace: '/', credential: { secret: sha('sha512', ROOT) } })).principal.kind, 'root');
    const permissionsOf = async subject => (await socket.verify({ tenant: t.id, namespace: '/', credential: { secret: subject.accessToken } })).permissions;
    assert.deepEqual(await permissionsOf(source[0]), { read: false, write: false, write_treatment: false, ack: false }, 'viewer holds entries and treatments read only');
    assert.deepEqual(await permissionsOf(source[1]), { read: true, write: false, write_treatment: false, ack: false }, 'uploader holds read-all and entries create/update');
    assert.deepEqual(await permissionsOf(source[2]), { read: true, write: true, write_treatment: true, ack: false }, 'api:*:* grants every api operation, not notifications');
  });

  it('LC_RED_SUBJECT_ID: a changed subject id refuses the single-site token', async function () {
    const t = await tenant('lc-red-id');
    const changed = source.map((subject, index) => index === 0 ? { ...subject, id: new ObjectId().toHexString() } : subject);
    assert.equal((await provisioning.importCredentials(t.id, legacyInput(ROOT, changed))).ok, true);
    await served(t.host);
    assert.equal((await request(t.host, '/api/v2/authorization/request/' + source[0].accessToken)).status, 401);
    assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1&token=' + source[0].accessToken)).status, 401);
    assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1', { 'api-secret': source[0].accessToken })).status, 401);
    assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1&token=' + source[1].accessToken)).status, 200);
    assert.equal((await request(t.host, '/api/v2/authorization/request/' + source[1].accessToken)).status, 200, 'the unchanged ids still authenticate');
    const socket = await socketAuthority(t.id);
    await assert.rejects(socket.verify({ tenant: t.id, namespace: '/', credential: { secret: source[0].accessToken } }));
  });

  it('LC_RED_ROOT: a changed root secret refuses the single-site tokens and root forms; the import refuses a root the tenant does not hold', async function () {
    const t = await tenant('lc-red-root', OTHER_ROOT);
    const refused = await provisioning.importCredentials(t.id, legacyInput(ROOT));
    assert.equal(refused.ok, false); assert.equal(refused.after, refused.before);
    assert.deepEqual(refused.checked.filter(check => !check.ok).map(check => check.name), ['root-secret']);
    assert.equal((await lab.admin.query(`SELECT count(*)::int AS n FROM "${lab.namespaces.authorization}".tenant_authorization_subjects WHERE tenant_id=$1 AND subject_id<>$2`, [t.id, CONNECTOR])).rows[0].n, 0, 'a refused import writes nothing');
    // Subjects imported under the changed root: the legacy site's tokens and root forms refuse.
    assert.equal((await provisioning.importCredentials(t.id, legacyInput(OTHER_ROOT))).ok, true);
    await served(t.host);
    assert.equal((await request(t.host, '/api/v2/authorization/request/' + source[0].accessToken)).status, 401);
    for (const form of [sha('sha1', ROOT), sha('sha512', ROOT)]) assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1', { 'api-secret': form })).status, 401);
    assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1', { 'api-secret': sha('sha1', OTHER_ROOT) })).status, 200, 'the tenant\'s own root still works');
  });

  it('LC_IMPORT: ids, names, notes and roles are stored as supplied; one audit row per subject; a rerun adds nothing; a different name for an id refuses', async function () {
    const t = await tenant('lc-import');
    const first = await provisioning.importCredentials(t.id, legacyInput(ROOT));
    assert.equal(first.ok, true); assert.equal(first.before, 'enrolled'); assert.equal(first.after, 'imported');
    const ns = lab.namespaces.authorization;
    const rows = (await lab.admin.query(`SELECT subject_id, display_name, notes FROM "${ns}".tenant_authorization_subjects WHERE tenant_id=$1 AND subject_id<>$2 ORDER BY subject_id`, [t.id, CONNECTOR])).rows;
    assert.deepEqual(rows, source.map((s, i) => ({ subject_id: s.id, display_name: s.name, notes: docs[i].notes ?? null })).sort((a, b) => a.subject_id < b.subject_id ? -1 : 1));
    const links = (await lab.admin.query(`SELECT subject_id, role_name FROM "${ns}".tenant_authorization_subject_roles WHERE tenant_id=$1 AND subject_id<>$2`, [t.id, CONNECTOR])).rows;
    assert.equal(links.length, 4);
    const storedRoles = (await lab.admin.query(`SELECT name, permissions FROM "${ns}".tenant_authorization_roles WHERE tenant_id=$1 ORDER BY name`, [t.id])).rows;
    assert.deepEqual(storedRoles.filter(role => roles.some(supplied => supplied.name === role.name)), roles.slice().sort((a, b) => a.name < b.name ? -1 : 1));
    const audit = (await lab.admin.query(`SELECT subject_id, operation, detail FROM "${ns}".tenant_subject_admin_audit WHERE tenant_id=$1 AND operation='create' AND subject_id<>$2`, [t.id, CONNECTOR])).rows;
    assert.deepEqual(audit.map(row => row.subject_id).sort(), source.map(s => s.id).sort(), 'one create audit row per subject');
    assert.ok(audit.every(row => row.detail.imported === true));
    assert.ok(!JSON.stringify(first).includes(ROOT) && !JSON.stringify(first).includes(source[0].accessToken), 'the receipt carries no secret');
    const again = await provisioning.importCredentials(t.id, legacyInput(ROOT));
    assert.equal(again.ok, true); assert.equal(again.before, 'imported');
    assert.equal((await lab.admin.query(`SELECT count(*)::int AS n FROM "${ns}".tenant_subject_admin_audit WHERE tenant_id=$1 AND operation='create' AND subject_id<>$2`, [t.id, CONNECTOR])).rows[0].n, 3, 'a rerun writes no second audit row');
    const clash = legacyInput(ROOT); clash.subjects[0] = { ...clash.subjects[0], name: 'Someone Else' };
    const refused = await provisioning.importCredentials(t.id, clash);
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.checked.filter(check => !check.ok).map(check => check.name), ['subject-ids']);
  });

  it('LC_REST: POST /v1/tenants/{id}/credential-import answers 200 with the receipt, 409 with the receipt when refused, and logs no secret', async function () {
    const t = await tenant('lc-rest');
    const logs = [];
    const api = require('../lib/tenant-registry/rest').createProvisioningApi({ provisioning, log: entry => logs.push(entry) });
    const server = require('node:http').createServer(api); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const post = async (route, body) => { const r = await fetch('http://127.0.0.1:' + server.address().port + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    try {
      const ok = await post('/v1/tenants/' + t.id + '/credential-import', legacyInput(ROOT));
      assert.equal(ok.status, 200); assert.equal(ok.body.ok, true); assert.equal(ok.body.verb, 'import-credentials');
      const refused = await post('/v1/tenants/' + t.id + '/credential-import', legacyInput(OTHER_ROOT));
      assert.equal(refused.status, 409); assert.equal(refused.body.ok, false);
      assert.equal((await post('/v1/tenants/' + t.id + '/credential-import', { rootSecret: 'short' })).body.ok, false);
      assert.ok(!JSON.stringify(logs).includes(ROOT) && !JSON.stringify([ok, refused]).includes(ROOT) && !JSON.stringify([ok, refused]).includes(OTHER_ROOT));
    } finally { await new Promise(resolve => server.close(resolve)); }
  });

  it('LC_DEFAULT_ROLES: a missing shipping default is seeded (one audit row each, listed apart from supplied roles); a supplied role wins; an unknown role refuses', async function () {
    const t = await tenant('lc-defaults');
    const site = { rootSecret: ROOT, roles: [{ name: 'careportal', permissions: ['api:treatments:read'] }],
      subjects: [{ id: source[0].id, name: docs[0].name, roles: ['readable'] }, { id: source[1].id, name: docs[1].name, roles: ['careportal'] }] };
    const unknown = await provisioning.importCredentials(t.id, { ...site, subjects: [{ id: source[2].id, name: docs[2].name, roles: ['nosuchrole'] }] });
    assert.equal(unknown.ok, false); assert.deepEqual(unknown.checked.filter(check => !check.ok).map(check => check.name), ['roles']);
    const receipt = await provisioning.importCredentials(t.id, site);
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    const names = ['admin', 'denied', 'status-only', 'readable', 'devicestatus-upload', 'activity'];
    assert.equal(receipt.checked.find(check => check.name === 'seeded-roles').detail, 'seeded shipping defaults: ' + names.join(','));
    assert.match(receipt.checked.find(check => check.name === 'written').detail, /1 supplied roles written/);
    const ns = lab.namespaces.authorization;
    const stored = (await lab.admin.query(`SELECT name, permissions FROM "${ns}".tenant_authorization_roles WHERE tenant_id=$1`, [t.id])).rows;
    assert.deepEqual(stored.find(role => role.name === 'readable').permissions, ['*:*:read']);
    assert.deepEqual(stored.find(role => role.name === 'careportal').permissions, ['api:treatments:read'], 'the supplied role wins over the default');
    const audit = (await lab.admin.query(`SELECT subject_id FROM "${ns}".tenant_subject_admin_audit WHERE tenant_id=$1 AND operation='create-role' AND subject_id<>$2`, [t.id, CONNECTOR_ROLE])).rows.map(row => row.subject_id).sort();
    assert.deepEqual(audit, [...names, 'careportal'].sort(), 'one create-role row per seeded and supplied role');
    await served(t.host);
    const readable = await request(t.host, '/api/v2/authorization/request/' + source[0].accessToken);
    assert.equal(readable.status, 200); assert.deepEqual(readable.body.permissionGroups.flat(), ['*:*:read']);
    assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1&token=' + source[0].accessToken)).status, 200);
    assert.deepEqual((await request(t.host, '/api/v2/authorization/request/' + source[1].accessToken)).body.permissionGroups.flat(), ['api:treatments:read']);
    assert.equal((await provisioning.importCredentials(t.id, site)).ok, true, 'a rerun is accepted');
  });

  it('LC_ROTATION: an import under a fresh random root makes the old tokens 401 and the new tokens authenticate as the same subject ids', async function () {
    const fresh = crypto.randomBytes(24).toString('hex');
    const t = await tenant('lc-rotate', fresh);
    const renewed = await shippingSite(fresh, docs.map((doc, index) => ({ ...doc, _id: new ObjectId(source[index].id) })), roles);
    assert.deepEqual(renewed.map(subject => subject.id), source.map(subject => subject.id));
    assert.equal((await provisioning.importCredentials(t.id, legacyInput(fresh))).ok, true);
    await served(t.host);
    for (const [index, subject] of source.entries()) {
      assert.notEqual(renewed[index].accessToken, subject.accessToken);
      assert.equal((await request(t.host, '/api/v2/authorization/request/' + subject.accessToken)).status, 401, 'old token');
      const exchanged = await request(t.host, '/api/v2/authorization/request/' + renewed[index].accessToken);
      assert.equal(exchanged.status, 200);
      assert.equal(JSON.parse(Buffer.from(exchanged.body.token.split('.')[1], 'base64url')).sub, subject.id);
    }
    assert.equal((await request(t.host, '/api/v1/entries/sgv.json?count=1', { 'api-secret': sha('sha1', ROOT) })).status, 401);
  });

  async function socketAuthority (tenantId) {
    const createLegacyAuthority = require('../lib/secrets/legacy-postgres');
    const createAuthority = require('../lib/tenant-authorization/postgres');
    const legacy = await createLegacyAuthority({ connectionString: lab.urls.api, namespace: lab.namespaces.legacy, localVerification: true });
    const authority = await createAuthority({ connectionString: lab.urls.api, namespace: lab.namespaces.authorization });
    const codec = require('../lib/tenant-authorization/legacy-data-token').create(require('./fixtures/signing-secret').DATA_REALM);
    const secrets = require('../lib/secrets/legacy-verifiers').create({ read: legacy.readVerification, verifyToken: codec.verify, usesConnection: legacy.usesConnection });
    cleanups.push(() => legacy.close(), () => authority.close());
    return require('../lib/server/realtime/authority').create({ secrets, authority, verifierContext: async tenant => ({ tenant, principal: 'verifier', consumer: 'api' }),
      admission: { allows: async tenant => tenant === tenantId } });
  }
  const cleanups = [];
  after(async function () { for (const fn of cleanups) await fn().catch(() => {}); });
});
