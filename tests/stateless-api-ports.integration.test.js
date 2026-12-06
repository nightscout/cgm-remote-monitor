'use strict';
// covers: lib/server/serve/preview-domains.js, lib/storage/tenant-scope.js, lib/storage/postgres-connection.js
// The api builds one storage port per collection and source for the process. A port holds no
// tenant: each call takes its tenant from the tenant scope when it runs. On PostgreSQL, under a
// NOSUPERUSER NOBYPASSRLS login:
//   - a port call with no tenant bound is refused with TENANT_SCOPE_UNBOUND before any statement;
//   - the same port instance serves two tenants, each reading and writing only its own rows,
//     over APIv3, APIv1 and a forwarded socket write.
// Replaces tests/api-tenant-lru.integration.test.js: the per-tenant service cache it exercised is removed.
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const shiro = require('shiro-trie');
const { optInSuite } = require('./support/opt-in');
const createLab = require('./fixtures/tenant-commit-clock-port');
const scope = require('../lib/storage/tenant-scope');
const connect = require('../lib/storage/postgres-connection');
const authentication = require('../lib/api3/tenant-authentication');
const { and } = require('../lib/storage/filter');

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_TEST_POSTGRES_ADMIN_URI')('per-process api storage ports on PostgreSQL', function () {
  this.timeout(60000);
  const lab = createLab({ replicas: 0 }), A = lab.A, B = lab.B;
  let connection, statements = [], graph, app, graphConfig, graphConnection;
  const now = Date.now();
  const doc = (identifier, sgv, at = now) => ({ identifier, type: 'sgv', sgv, date: at, created_at: new Date(at).toISOString(), device: 'synthetic-ports', app: 'synthetic-ports', utcOffset: 0 });
  const call = (tenant, method, url) => request(app)[method](url).set('x-synthetic-tenant', tenant).set('Accept', 'application/json');
  const operation = (tenant, data) => ({ tenant, source: 'socket', namespace: '/', event: 'dbAdd',
    actor: { tenant, permissions: { read: true, write: true, write_treatment: true } }, args: [{ collection: 'entries', data }] });
  const port = async (tenant, logical, source) => (await scope.withTenant(tenant, () => graph.socketContextFor(operation(tenant, {}))))
    .ctx.storagePorts.resolve({ logical, source });

  before(async function () {
    await lab.open(); console.log('STATELESS_PORTS_POSTGRES_VERSION ' + lab.version);
    connection = await connect({ connectionString: lab.appURI, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 5000, application_name: 'stateless-api-ports' });
    // Every statement the api's ports issue passes through this wrapper.
    const counted = { ...connection, query: (text, values) => { statements.push(String(text?.text || text)); return connection.query(text, values); } };
    graphConfig = { domains: lab.domains, namespaces: { ...lab.namespaces, storageKeys: lab.storageKeys }, legacyEnabled: true, contextEnabled: true,
      socketForwarding: true, bindings: { has: tenant => tenant === A || tenant === B } };
    graphConnection = require('../lib/storage/postgres-write-clock')(counted, lab.namespaces.clock);
    graph = await require('../lib/server/serve/preview-domains')({ config: graphConfig, connection: graphConnection, exchange: async () => null });
    app = appFor(graph);
  });
  // Shipping routers, storage and clock; request authentication is a synthetic fixture port.
  function appFor (selected) {
    const built = express();
    built.use(express.json());
    built.use((req, res, next) => {
      const tenant = req.get('x-synthetic-tenant');
      scope.withTenant(tenant, () => {
        req.tenantContext = { tenant };
        const rights = shiro.new(); rights.add('*');
        req.tenantAuthenticate = async () => authentication.bind(req, { shiros: [rights] });
        authentication.bind(req, { shiros: [rights] });
        next();
      });
    });
    built.use('/api/v3', selected.data);
    built.use(['/api/v1', '/api/v2'], selected.legacyRouter);
    built.use((error, req, res, next) => { void next; res.status(503).json({ error: error.code || 'PORTS_TEST_FAILED', detail: error.message }); });
    return built;
  }
  after(async function () { if (connection) await connection.end(); await lab.close(); });
  beforeEach(async function () { await lab.reset(); statements = []; });

  it('refuses a port call with no tenant bound, typed, before any statement', async function () {
    for (const [logical, source] of [['entries', 'v3'], ['entries', 'v1/internal'], ['entries', 'socket'], ['food', 'v3'], ['food', 'v1/internal'], ['treatments', 'socket']]) {
      const selected = await port(A, logical, source);
      statements = [];
      assert.equal(scope.currentTenant(), undefined);
      await assert.rejects(async () => selected.storage.findFiltered(and(), {}), error => {
        assert.equal(error.code, scope.UNBOUND, logical + ':' + source); assert.equal(error.code, 'TENANT_SCOPE_UNBOUND');
        assert.match(error.message, /no tenant bound/); return true;
      });
      assert.deepEqual(statements, [], 'UNBOUND_CALL_MUST_NOT_REACH_POSTGRESQL ' + logical + ':' + source);
    }
  });
  it('control: the same call inside a tenant scope reaches PostgreSQL', async function () {
    const selected = await port(A, 'food', 'v1/internal');
    assert.deepEqual(await scope.withTenant(A, () => selected.storage.findFiltered(and(), {})), []);
    assert(statements.length > 0, 'BOUND_CALL_MUST_REACH_POSTGRESQL');
  });
  it('serves two tenants from one port instance, each with only its own rows (v3, v1 and socket)', async function () {
    for (const [logical, source] of [['entries', 'v3'], ['entries', 'v1/internal'], ['entries', 'socket']]) {
      assert.equal(await port(A, logical, source), await port(B, logical, source), 'ONE_PORT_PER_PROCESS ' + logical + ':' + source);
    }
    await call(A, 'post', '/api/v3/entries').send(doc('ports-a', 123)).expect(201);
    await call(B, 'post', '/api/v1/entries').send([{ ...doc('ports-b', 234), _id: '111111111111111111111102' }]).expect(200);
    const execute = require('../lib/server/tenant-socket-write-executor').createExecutor({ contextForOperation: graph.socketContextFor });
    await execute(operation(A, { ...doc('ports-socket', 125, now + 60000), _id: '111111111111111111111103' }));
    const sgvs = response => (response.body.result || response.body).map(row => row.sgv).sort();
    assert.deepEqual(sgvs(await call(A, 'get', '/api/v3/entries').expect(200)), [123, 125]);
    assert.deepEqual(sgvs(await call(B, 'get', '/api/v3/entries').expect(200)), [234]);
    assert.deepEqual(sgvs(await call(A, 'get', '/api/v1/entries?count=10').expect(200)), [123, 125]);
    assert.deepEqual(sgvs(await call(B, 'get', '/api/v1/entries?count=10').expect(200)), [234]);
    assert.deepEqual(sgvs(await call(B, 'get', '/api/v2/entries?count=10').expect(200)), [234]);
    // The same instance, called directly under each binding.
    const shared = await port(A, 'entries', 'v3');
    const direct = async tenant => (await scope.withTenant(tenant, () => shared.storage.findFiltered(and(), {}))).map(row => row.sgv).sort();
    assert.deepEqual(await direct(A), [123, 125]); assert.deepEqual(await direct(B), [234]);
    const rows = (await lab.admin.query('SELECT tenant_id, doc->>\'sgv\' AS sgv FROM "' + lab.namespaces.entries + '".entries ORDER BY 2')).rows;
    assert.deepEqual(rows.map(row => [row.tenant_id, Number(row.sgv)]), [[A, 123], [A, 125], [B, 234]]);
    // An update for one tenant leaves the other's rows and history untouched.
    await call(A, 'put', '/api/v3/entries/ports-a').send(doc('ports-a', 124)).expect(200);
    assert.deepEqual(sgvs(await call(B, 'get', '/api/v3/entries/history/' + (lab.initial - 1)).expect(200)), [234]);
  });
  // C3(4): label keys are tenant-scoped ids. The shared ports keep none; each tenant's map is on
  // its registry record, for the lifecycle generation its request runs in.
  it('keeps label keys per tenant on the registry record: no binding statement for a known label, none shared between tenants', async function () {
    const records = { [A]: {}, [B]: {} }, generations = { [A]: '1', [B]: '1' };
    const keyed = await require('../lib/server/serve/preview-domains')({
      config: { ...graphConfig, tenantRecord: tenant => records[tenant] }, connection: graphConnection, exchange: async () => null,
      currentGeneration: tenant => generations[tenant] });
    const keyedApp = appFor(keyed);
    let n = 0;
    const post = async tenant => {
      statements = [];
      await request(keyedApp).post('/api/v3/entries').set('x-synthetic-tenant', tenant).set('Accept', 'application/json')
        .send(doc('keys-' + (++n), 100 + n, now + n * 300000)).expect(201);
      return statements.filter(text => /binding AS MATERIALIZED/.test(text)).length;
    };
    assert.equal(await post(A), 1, 'the first write interns its labels');
    assert.equal(await post(A), 0, 'KNOWN_LABELS_RUN_NO_BINDING_STATEMENT');
    assert.equal(await post(B), 1, 'TENANT_B_MUST_NOT_USE_TENANT_A_KEYS');
    assert.equal(await post(B), 0);
    assert.notEqual(records[A].labelKeys, records[B].labelKeys);
    assert(records[A].labelKeys.labels.size > 0); assert.equal(records[A].labelKeys.generation, '1');
    for (const [text, id] of records[A].labelKeys.labels) assert.notEqual(records[B].labelKeys.labels.get(text), id, 'label keys are issued per tenant');
    generations[A] = '2';
    assert.equal(await post(A), 1, 'A_GENERATION_CHANGE_DROPS_THE_MAP');
    assert.equal(await post(B), 0, 'another tenant keeps its map');
    records[A] = {}; // the registry record was dropped and read again
    assert.equal(await post(A), 1, 'A_NEW_RECORD_STARTS_EMPTY');
    const count = async tenant => (await request(keyedApp).get('/api/v3/entries').set('x-synthetic-tenant', tenant).set('Accept', 'application/json').expect(200)).body.result.length;
    assert.deepEqual([await count(A), await count(B)], [4, 3], "each tenant reads only its own rows");
  });
  it('refuses a tenant the registry view does not hold', async function () {
    const unknown = '33333333-3333-4333-8333-333333333333';
    const response = await call(unknown, 'get', '/api/v1/entries?count=1').expect(503);
    assert.equal(response.body.detail, 'Unknown preview tenant');
    await assert.rejects(scope.withTenant(unknown, () => graph.socketContextFor(operation(unknown, {}))), /Unknown preview tenant/);
  });
});
