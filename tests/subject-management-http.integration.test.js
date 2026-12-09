'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const createStore = require('../lib/subject-admin/postgres');
const { catalogueDigest } = require('../lib/subject-admin/owner-policy');
const ownerPolicy = Object.freeze({ catalogue: Object.freeze(['*']) });
const { createSubjectAdmin } = require('../lib/subject-admin/component');
const createAuthority = require('../lib/tenant-authorization/postgres');
const createLegacy = require('../lib/secrets/legacy-postgres');
const { createSecrets } = require('../lib/secrets/component');
const provider = require('./fixtures/tenant-credential-provider');
const localCredentials = require('./fixtures/local-data-credentials');
const legacyVerifiers = require('../lib/secrets/legacy-verifiers');
const scope = require('../lib/storage/tenant-scope');
const request = require('supertest');
const express = require('express');
const net = require('node:net');
const { createSubjectManagementApp } = require('../lib/server/subject-management-app');
const { createTenantApp } = require('../lib/server/tenant-app');
const createResolver = require('../lib/tenant-resolution');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SUBJECT = '000000000000000000000001';
const context = { tenant: A, principal: 'manager', consumer: 'admin' };
const namespace = 'nightscout';
const credentialNamespace = 'nightscout';
const S = namespace + '.tenant_authorization_subjects';
const R = namespace + '.tenant_authorization_roles';
const L = namespace + '.tenant_authorization_subject_roles';
const C = credentialNamespace + '.legacy_credential_subjects';
const AUDIT = namespace + '.tenant_subject_admin_audit';

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'disposable NS_TEST_POSTGRES_ADMIN_URI')('separate subject management HTTP (disposable PostgreSQL)', function () {
  this.timeout(30000);
  let lab, previousMode, admin, writerURI, readerURI, store, service;
  const workers = [];
  const roots = new Map([[A, crypto.randomBytes(24).toString('hex')], [B, crypto.randomBytes(24).toString('hex')]]);
  const cryptoProvider = provider();
  const encrypted = new Map();
  let originalCredential, issuedJWT, app, resolver;
  // The api's DATA verifier over PostgreSQL verifiers and derived data keys
  // (decision deployment-signing-secret); the Vault-backed verifier is retired.
  const signing = localCredentials.signer();
  const subjectOf = verified => verified && verified.kind === 'subject' ? { kind: 'subject', subjectId: verified.subjectId } : verified;
  const dataApps = [];
  const state = {};
  let originalConnect;
  const connections = [];
  const verifierContext = tenant => ({ tenant, principal: 'verifier', consumer: 'api' });
  async function snapshot () {
    const result = {};
    for (const table of [S, L, C, AUDIT]) {
      result[table] = (await admin.query('SELECT * FROM ' + table + ' ORDER BY tenant_id, ' +
        (table === AUDIT ? 'event_id' : 'subject_id'))).rows;
    }
    return result;
  }
  async function protectedOperation (worker, tenant, credential) {
    const principal = subjectOf(await worker.verifier.verifyLegacyCredential(verifierContext(tenant), credential));
    return principal !== null && await worker.authority.authorize({ tenant, principal, permission: 'api:entries:create' });
  }
  before(async function () {
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    lab = await baseline.open();
    admin = lab.admin;
    writerURI = await lab.login('tenant_admin');
    readerURI = await lab.login('api');
    await admin.query(`INSERT INTO ${namespace}.tenant_authorization_config VALUES ($1, ARRAY['denied']), ($2, ARRAY['denied'])`, [A, B]);
    for (const tenant of [A, B]) {
      await admin.query(`INSERT INTO ${namespace}.tenant_owner_policy (tenant_id,catalogue_digest,ceiling) VALUES ($1,$2,ARRAY['*'])`,
        [tenant, catalogueDigest(ownerPolicy.catalogue)]);
      await admin.query(`INSERT INTO ${namespace}.tenant_owner_actors (tenant_id,principal,consumer,active,can_update,delegable)
        VALUES ($1,'manager','admin',true,true,ARRAY['*'])`, [tenant]);
    }
    await admin.query(`INSERT INTO ${credentialNamespace}.legacy_credential_config VALUES ($1,'root'),($2,'root')`, [A, B]);
    await admin.query(`INSERT INTO ${R} VALUES ($1,'uploader',ARRAY['api:entries:create']),
      ($2,'uploader',ARRAY['api:treatments:create']), ($2,'foreign-only',ARRAY['*'])`, [A, B]);
    // As the api composes it: subject writes prepare the subject's one-way verifiers from the root.
    store = await createStore({ connectionString: writerURI, ownerPolicy,
      prepareCredential: async (actor, subject) => (await workers[0].secrets.deriveLegacyVerifiers(verifierContext(actor.tenant), [subject])).subjects[0].verifiers });
    // Synthetic management authorization only, deliberately separate from data root/subject authority.
    service = createSubjectAdmin({ store, authorizeManagement: async actor => {
      if (state.authorityError) throw new Error('synthetic private authority detail');
      return !state.denied && actor.principal === 'manager';
    } });
    resolver = createResolver({ aliases: [{ host: 'one.example.org', tenant: A }, { host: 'two.example.org', tenant: B }] });
    app = createSubjectManagementApp({ resolver, subjectAdmin: service,
      async authenticateManagement ({ tenant, credential }) {
        state.authenticationCalls++;
        if (state.authenticationError) throw new Error('synthetic private provider detail');
        if (credential === 'synthetic-cross-tenant') return { ...context, tenant: B };
        if (credential === 'synthetic-invalid-actor') return { ...context, principal: 'bad principal' };
        if (credential !== 'synthetic-management-' + tenant) return null;
        return { tenant, principal: 'manager', consumer: 'admin' };
      }
    });
    for (let i = 0; i < 2; i++) {
      const worker = { authority: await createAuthority({ connectionString: readerURI }),
        legacy: await createLegacy({ connectionString: readerURI, localVerification: true }) };
      worker.secrets = createSecrets({ providerFor: async () => cryptoProvider,
        store: { async get (tenant, id) { return encrypted.get(tenant + ':' + id); },
          async insert (record) { encrypted.set(record.tenant + ':' + record.id, record); } },
        authorize: async () => true, audit: async () => {}, maxTokenLifetimeSeconds: 28800,
        legacyAuthorityFor: tenant => worker.legacy.read(tenant) });
      worker.verifier = localCredentials.postgres({ legacy: worker.legacy, signing }).verifier;
      workers.push(worker);
      const dataRouter = express.Router();
      dataRouter.get('/entries', (req, res) => res.json({ allowed: true }));
      dataApps.push(createTenantApp({ resolver, dataRouter,
        verifyCredential: async () => null, authorizeRequest: async () => false,
        tenantSettings: { read () {}, replace () {}, rollback () {} }, subjectPolicy: { read () {}, replace () {} },
        dataAccess: async ({ tenant, request: incoming }) => {
          const token = (incoming.get('Authorization') || '').replace(/^Bearer /, '');
          const principal = subjectOf(await worker.verifier.verifyLegacyCredential(verifierContext(tenant), { token }));
          if (!principal || !await worker.authority.authorize({ tenant, principal, permission: 'api:entries:create' })) {
            throw Object.assign(new Error('data refused'), { code: 'TENANT_DATA_FORBIDDEN' });
          }
          return { tenant, principal: principal.subjectId, consumer: 'test' };
        }
      }));
    }
    for (const tenant of [A, B]) {
      await workers[0].secrets.encrypt(verifierContext(tenant), 'root', Buffer.from(roots.get(tenant)));
    }
    const enclave = require('../lib/server/enclave')();
    enclave.setApiKey(roots.get(A));
    originalCredential = 'original-' + enclave.getSubjectHash(SUBJECT).substring(0, 16);
    for (const tenant of [A, B]) await localCredentials.seed(admin, { tenant, root: roots.get(tenant), subjects: [], signing });
    issuedJWT = localCredentials.issue(A, SUBJECT, { signing });
    // HTTP and PostgreSQL may connect only to this fixture's loopback services.
    originalConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      const host = typeof options === 'object' ? options.host : args[1];
      connections.push(host);
      assert.ok(['127.0.0.1', '::1', 'localhost'].includes(host), 'unexpected network egress: ' + host);
      return originalConnect.apply(this, args);
    };
  });
  beforeEach(async function () {
    Object.assign(state, { denied: false, authenticationError: false, authorityError: false, authenticationCalls: 0 });
    await admin.query('DELETE FROM ' + L);
    await admin.query('DELETE FROM ' + S);
    await admin.query('DELETE FROM ' + C);
    await admin.query('DELETE FROM ' + AUDIT);
    await admin.query(`INSERT INTO ${S} (tenant_id,subject_id,display_name,notes,created_at) VALUES
      ($1,$3,'Original','preserved','2026-01-01T00:00:00.000Z'),($2,$3,'Foreign','foreign notes','2026-02-01T00:00:00.000Z')`, [A, B, SUBJECT]);
    await admin.query(`INSERT INTO ${C} VALUES ($1,$3,'original'),($2,$3,'foreign')`, [A, B, SUBJECT]);
    // Provisioned subjects carry their one-way verifiers (decision deployment-signing-secret).
    for (const [tenant, prefix] of [[A, 'original'], [B, 'foreign']]) {
      const verifiers = legacyVerifiers.prepare(Buffer.from(roots.get(tenant)), [{ subjectId: SUBJECT, tokenPrefix: prefix }]).subjects[0].verifiers;
      await admin.query(`UPDATE ${C} SET verifiers=$3, verifier_token_prefix=token_prefix WHERE tenant_id=$1 AND subject_id=$2`, [tenant, SUBJECT, verifiers]);
    }
    await admin.query(`INSERT INTO ${L} VALUES ($1,$3,'uploader'),($2,$3,'uploader')`, [A, B, SUBJECT]);
  });
  after(async function () {
    if (originalConnect) net.Socket.prototype.connect = originalConnect;
    try {
      if (store) await store.close();
      for (const worker of workers) { await worker.authority.close(); await worker.legacy.close(); }
      if (lab) await lab.close();
    } finally {
      scope.setTenancyMode(previousMode);
    }
  });

  const path = '/api/v2/authorization/subjects';
  async function management (method, target = path, body, options = {}) {
    let pending = request(options.app || app)[method](target).set('Host', options.host || 'one.example.org');
    const credential = Object.hasOwn(options, 'credential') ? options.credential : 'synthetic-management-' + A;
    if (credential !== null) pending = pending.set('Authorization', 'Bearer ' + credential);
    if (body !== undefined) pending = pending.send(body);
    const response = await pending;
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['x-powered-by'], undefined);
    assert.equal(response.headers.etag, undefined);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.equal(response.headers.location, undefined);
    assert.doesNotMatch(response.text, /synthetic private|postgres:|accessToken|digest|stack/);
    return response;
  }
  async function data (index, expected, tenant = A) {
    await request(dataApps[index]).get('/api/v3/entries')
      .set('Host', tenant === A ? 'one.example.org' : 'two.example.org')
      .set('Authorization', 'Bearer ' + issuedJWT).expect(expected);
  }
  function assertResponse (response, status, error) {
    assert.equal(response.status, status, response.text);
    if (error) assert.deepEqual(response.body, { error });
  }

  it('requires explicit composition dependencies before returning the dormant Express app', function () {
    assert.throws(() => createSubjectManagementApp(), TypeError);
    assert.throws(() => createSubjectManagementApp({ resolver, subjectAdmin: service }), TypeError);
    assert.equal(typeof createSubjectManagementApp({ resolver, subjectAdmin: service,
      authenticateManagement: async () => null }).listen, 'function');
  });

  it('renames via shipping verb/body identity, preserves metadata and keeps the earlier JWT usable', async function () {
    for (let i = 0; i < workers.length; i++) await data(i, 200);
    const response = await management('put', path, { _id: SUBJECT, name: 'HTTP Renamed', roles: ['uploader'] });
    assertResponse(response, 200);
    assert.deepEqual(response.body, { subjectId: SUBJECT, name: 'HTTP Renamed', roles: ['uploader'], notes: 'preserved',
      created_at: '2026-01-01T00:00:00.000Z' });
    for (let i = 0; i < workers.length; i++) {
      await data(i, 200);
      assert.equal(await protectedOperation(workers[i], A, { apiSecret: originalCredential }), true);
    }
    const rows = await snapshot();
    assert.equal(rows[C].find(row => row.tenant_id === A).token_prefix, 'httprename');
    assert.equal(rows[S].find(row => row.tenant_id === B).display_name, 'Foreign');
    assert.equal(rows[AUDIT][0].principal, 'manager');
    assert.equal(rows[AUDIT][0].consumer, 'admin');
    assert.doesNotMatch(JSON.stringify(rows[AUDIT]), /HTTP Renamed|preserved|original-/);
  });

  it('revokes omitted roles on the next protected HTTP operation using the same earlier token', async function () {
    for (let i = 0; i < workers.length; i++) await data(i, 200);
    const response = await management('put', path, { _id: SUBJECT, name: 'Original', created_at: '' });
    assertResponse(response, 200);
    assert.deepEqual(response.body.roles, []);
    assert.equal(response.body.notes, 'preserved');
    assert.equal(response.body.created_at, '2026-01-01T00:00:00.000Z');
    for (let i = 0; i < workers.length; i++) {
      await data(i, 403);
      assert.equal(await protectedOperation(workers[i], A, { apiSecret: originalCredential }), false);
    }
    assert.equal((await admin.query('SELECT * FROM ' + L + ' WHERE tenant_id = $1', [B])).rows.length, 1);
  });

  it('deletes through HTTP and refuses the same JWT on independent serving pools without deleting a foreign twin', async function () {
    for (let i = 0; i < workers.length; i++) await data(i, 200);
    const response = await management('delete', path + '/' + SUBJECT);
    assertResponse(response, 200);
    assert.deepEqual(response.body, {});
    for (let i = 0; i < workers.length; i++) {
      await data(i, 403);
      assert.equal(await protectedOperation(workers[i], A, { apiSecret: originalCredential }), false);
    }
    const rows = await snapshot();
    for (const table of [S, L, C]) assert.deepEqual(rows[table].map(row => row.tenant_id), [B]);
    assertResponse(await management('delete', path + '/' + SUBJECT), 404, 'SUBJECT_ADMIN_NOT_FOUND');
  });

  it('uses authenticated matching tenant identity and rejects missing, duplicate, wrong-plane and cross-tenant credentials', async function () {
    const before = await snapshot();
    for (const credential of [null, 'synthetic-data-root', originalCredential, issuedJWT,
      'synthetic-management-' + B, 'synthetic-cross-tenant', 'synthetic-invalid-actor']) {
      assertResponse(await management('put', path, { _id: SUBJECT, name: 'Refused' }, { credential }), 401, 'CREDENTIAL_REFUSED');
    }
    const duplicate = await request(app).put(path).set('Host', 'one.example.org')
      .set('Authorization', ['Bearer synthetic-management-' + A, 'Bearer synthetic-management-' + A])
      .send({ _id: SUBJECT, name: 'Refused' });
    assertResponse(duplicate, 401, 'CREDENTIAL_REFUSED');
    const calls = state.authenticationCalls;
    assertResponse(await management('put', path, { _id: SUBJECT, name: 'Refused' }, { host: 'unknown.example.org' }),
      404, 'TENANT_REFUSED');
    assert.equal(state.authenticationCalls, calls);
    const proxy = await request(app).put(path).set('Host', 'one.example.org')
      .set('X-Resolved-Tenant', B).set('Authorization', 'Bearer synthetic-management-' + A)
      .send({ _id: SUBJECT, name: 'Proxy Assertion' });
    assertResponse(proxy, 400, 'TENANT_REFUSED');
    assert.equal(state.authenticationCalls, calls);
    assert.deepEqual(await snapshot(), before);
    const result = await management('put', path, { _id: SUBJECT, name: 'Foreign Managed', roles: ['uploader'] },
      { host: 'two.example.org', credential: 'synthetic-management-' + B });
    assertResponse(result, 200);
    assert.equal((await workers[1].authority.subjectSnapshot({ tenant: A, principal: { kind: 'subject', subjectId: SUBJECT } })).sub,
      'Original');
    assert.equal((await workers[1].authority.subjectSnapshot({ tenant: B, principal: { kind: 'subject', subjectId: SUBJECT } })).sub,
      'Foreign Managed');
    await data(0, 200);
    await data(1, 403, B);
  });

  it('rejects malformed encoded paths before authentication without misclassifying callback failures', async function () {
    const before = await snapshot();
    const calls = state.authenticationCalls;
    assertResponse(await management('delete', path + '/%zz', undefined, { credential: null }), 400, 'REQUEST_INVALID');
    assert.equal(state.authenticationCalls, calls);
    for (const error of [new TypeError('synthetic private provider detail'), new URIError('synthetic private provider detail'),
      Object.assign(new URIError('synthetic private provider detail'), { status: 400 })]) {
      const unavailable = createSubjectManagementApp({ resolver, subjectAdmin: service,
        authenticateManagement () { throw error; }
      });
      assertResponse(await management('delete', path + '/' + SUBJECT, undefined, { app: unavailable }),
        503, 'AUTHORITY_UNAVAILABLE');
    }
    assert.deepEqual(await snapshot(), before);
  });

  it('sanitizes prefixed and plain resolver outages as unavailable before any authentication or write', async function () {
    const before = await snapshot();
    let calls = 0;
    for (const error of [Object.assign(new Error('synthetic private resolver detail'),
      { code: 'TENANT_AUTHORITY_UNAVAILABLE' }), new Error('synthetic private resolver detail')]) {
      const unavailable = createSubjectManagementApp({
        resolver: { resolve () { throw error; } }, subjectAdmin: service,
        authenticateManagement: async () => { calls++; return context; }
      });
      assertResponse(await management('put', path, { _id: SUBJECT, name: 'Unavailable' }, { app: unavailable }),
        503, 'AUTHORITY_UNAVAILABLE');
    }
    assert.equal(calls, 0);
    assert.deepEqual(await snapshot(), before);
  });

  it('refuses body identity injection, derived tokens, malformed metadata and unavailable management authority without writes', async function () {
    const before = await snapshot();
    for (const input of [null, [], { name: 'Missing ID' }, { _id: 'bad id', name: 'Bad ID' },
      { _id: SUBJECT, name: '' }, { _id: SUBJECT, name: 'x', tenant: B },
      { _id: SUBJECT, name: 'x', principal: 'manager' }, { _id: SUBJECT, name: 'x', consumer: 'admin' },
      { _id: SUBJECT, name: 'x', accessToken: 'derived' }, { _id: SUBJECT, name: 'x', roles: ['uploader', 'uploader'] },
      { _id: SUBJECT, name: 'x', roles: 'uploader' }, { _id: SUBJECT, name: 'x', notes: null },
      { _id: SUBJECT, name: 'x', created_at: 'invalid date' }]) {
      const response = await management('put', path, input);
      assert.ok([400, 415].includes(response.status), response.text);
    }
    state.denied = true;
    assertResponse(await management('put', path, { _id: SUBJECT, name: 'Denied' }), 403, 'SUBJECT_ADMIN_FORBIDDEN');
    state.denied = false;
    state.authenticationError = true;
    assertResponse(await management('delete', path + '/' + SUBJECT), 503, 'AUTHORITY_UNAVAILABLE');
    state.authenticationError = false;
    state.authorityError = true;
    assertResponse(await management('put', path, { _id: SUBJECT, name: 'Unavailable' }), 503, 'AUTHORITY_UNAVAILABLE');
    assert.deepEqual(await snapshot(), before);
  });

  it('bounds JSON and media types and reports unsupported methods/paths with protective response headers', async function () {
    const before = await snapshot();
    assertResponse(await management('put', path, '{broken'), 415, 'REQUEST_MEDIA_TYPE');
    const malformed = await request(app).put(path).set('Host', 'one.example.org')
      .set('Authorization', 'Bearer synthetic-management-' + A).set('Content-Type', 'application/json').send('{broken');
    assertResponse(malformed, 400, 'REQUEST_INVALID');
    assert.equal(malformed.headers['cache-control'], 'no-store');
    assert.equal(malformed.headers['referrer-policy'], 'no-referrer');
    assertResponse(await management('put', path, { _id: SUBJECT, name: 'x', notes: 'x'.repeat(65536) }),
      413, 'REQUEST_TOO_LARGE');
    assertResponse(await management('delete', path + '/' + SUBJECT, { name: 'ignored?' }), 400, 'REQUEST_INVALID');
    assertResponse(await management('delete', path + '/' + SUBJECT, 'ignored text'), 415, 'REQUEST_MEDIA_TYPE');
    assertResponse(await management('delete', path + '/' + SUBJECT, []), 400, 'REQUEST_INVALID');
    for (const method of ['get', 'patch']) {
      const response = await management(method);
      assertResponse(response, 405, 'METHOD_REFUSED');
      assert.equal(response.headers.allow, 'POST, PUT');
    }
    const wrongVerb = await management('put', path + '/' + SUBJECT, { name: 'Wrong verb' });
    assertResponse(wrongVerb, 405, 'METHOD_REFUSED');
    assert.equal(wrongVerb.headers.allow, 'DELETE');
    const roles = await management('get', '/api/v2/authorization/roles');
    assertResponse(roles, 405, 'METHOD_REFUSED');
    assert.equal(roles.headers.allow, 'POST');
    for (const target of ['/api/v1/authorization/subjects', '/api/v3/entries',
      '/api/v1/tenant/settings', '/api/v1/operator/tenants/' + A + '/policy']) {
      assertResponse(await management('get', target), 404, 'NOT_FOUND');
    }
    assert.deepEqual(await snapshot(), before);
  });

  it('preserves known-role-only and metadata refusal mappings without partial changes', async function () {
    const before = await snapshot();
    for (const role of ['unknown', 'foreign-only', 'readable']) {
      assertResponse(await management('put', path, { _id: SUBJECT, name: 'Invalid Role', roles: [role] }),
        400, 'SUBJECT_ADMIN_UNKNOWN_ROLE');
    }
    assertResponse(await management('put', path, { _id: 'absent', name: 'Missing' }), 404, 'SUBJECT_ADMIN_NOT_FOUND');
    assert.deepEqual(await snapshot(), before);
    await admin.query('DELETE FROM ' + C + ' WHERE tenant_id = $1', [A]);
    const incomplete = await snapshot();
    assertResponse(await management('put', path, { _id: SUBJECT, name: 'Incomplete' }), 409, 'SUBJECT_ADMIN_METADATA_MISSING');
    assertResponse(await management('delete', path + '/' + SUBJECT), 409, 'SUBJECT_ADMIN_METADATA_MISSING');
    assert.deepEqual(await snapshot(), incomplete);
  });

  it('clears notes explicitly, accepts creation time and serializes concurrent HTTP replacement/deletion', async function () {
    let response = await management('put', path, { _id: SUBJECT, name: 'Metadata', roles: ['uploader'], notes: '',
      created_at: '2026-03-01T00:00:00.000Z' });
    assertResponse(response, 200);
    assert.equal(response.body.notes, '');
    assert.equal(response.body.created_at, '2026-03-01T00:00:00.000Z');
    const results = await Promise.all([
      management('put', path, { _id: SUBJECT, name: 'First', roles: ['uploader'], notes: 'one' }),
      management('put', path, { _id: SUBJECT, name: 'Second', notes: 'two' })
    ]);
    for (response of results) assertResponse(response, 200);
    const row = (await admin.query('SELECT display_name,notes FROM ' + S + ' WHERE tenant_id = $1', [A])).rows[0];
    assert.equal((await workers[1].legacy.read(A)).subjects[0].tokenPrefix, row.display_name.toLowerCase());
    assert.equal(row.notes, row.display_name === 'First' ? 'one' : 'two');
    assert.deepEqual((await admin.query('SELECT role_name FROM ' + L + ' WHERE tenant_id = $1', [A])).rows,
      row.display_name === 'First' ? [{ role_name: 'uploader' }] : []);
    const raced = await Promise.all([management('put', path, { _id: SUBJECT, name: 'Racing' }),
      management('delete', path + '/' + SUBJECT)]);
    assert.ok([200, 404].includes(raced[0].status));
    assertResponse(raced[1], 200);
    await data(1, 403);
  });

  it('rolls back final-audit persistence failure and sanitizes the backend failure response', async function () {
    const before = await snapshot();
    await admin.query(`ALTER TABLE ${AUDIT} ADD CONSTRAINT fail_http_control CHECK (operation = 'impossible')`);
    try {
      assertResponse(await management('put', path, { _id: SUBJECT, name: 'Rollback' }), 503, 'SUBJECT_ADMIN_STORE_UNAVAILABLE');
      assertResponse(await management('delete', path + '/' + SUBJECT), 503, 'SUBJECT_ADMIN_STORE_UNAVAILABLE');
      assert.deepEqual(await snapshot(), before);
      await data(1, 200);
    } finally { await admin.query(`ALTER TABLE ${AUDIT} DROP CONSTRAINT fail_http_control`); }
  });

  it('leaves management routes absent from both independent data apps and performs no network egress', async function () {
    const before = await snapshot();
    for (const dataApp of dataApps) {
      for (const version of [1, 2, 3]) {
        for (const credential of [issuedJWT, 'synthetic-management-' + A]) {
          for (const [method, target] of [['put', '/api/v' + version + '/authorization/subjects'],
            ['delete', '/api/v' + version + '/authorization/subjects/' + SUBJECT]]) {
            const response = await request(dataApp)[method](target).set('Host', 'one.example.org')
              .set('Authorization', 'Bearer ' + credential).send({ _id: SUBJECT, name: 'Not Mounted' });
            assert.ok([401, 403, 404, 405].includes(response.status), response.text);
          }
        }
      }
    }
    assert.deepEqual(await snapshot(), before);
    assert.ok(connections.length > 0);
    assert.ok(connections.every(host => ['127.0.0.1', '::1', 'localhost'].includes(host)));
  });
});
