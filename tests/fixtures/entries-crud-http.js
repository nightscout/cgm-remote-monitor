'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { MongoClient } = require('mongodb');
const express = require('express');
const request = require('supertest');
const shiro = require('shiro-trie');
const baseline = require('../support/postgres-baseline');
const layout = require('../../lib/storage/lean-clinical-layout');
const connect = require('../../lib/storage/postgres-connection');
const scope = require('../../lib/storage/tenant-scope');
const createAuthority = require('../../lib/tenant-authorization/postgres');
const createDataAccess = require('../../lib/server/tenant-app/data-access');
const { createTenantApp } = require('../../lib/server/tenant-app');
const createResolver = require('../../lib/tenant-resolution');
const Collection = require('../../lib/api3/generic/collection');
const configureApi3 = require('../../lib/api3');
const authentication = require('../../lib/api3/tenant-authentication');
const entriesOptions = require('../../lib/server/tenant-app/entries');
const writeClock = require('./native-write-clock');
const purifier = require('../../lib/server/purifier');
const localCredentials = require('./local-data-credentials');
const apiDefaults = require('../../lib/api3/const.json');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SUBJECT = '000000000000000000000001';
const hash = value => crypto.createHash('sha1').update(value).digest('hex');
const EVENTS = ['storage-intent-committed', 'storage-socket-create', 'storage-socket-update',
  'storage-socket-delete', 'data-received'];
const GRANTS = ['read', 'create', 'update', 'delete'].map(action => 'api:entries:' + action);

// Only service I/O and deployment composition are fixtures. Every CRUD route,
// parser, purifier, permission check and intent is the shipping implementation.
// pool: extra data-connection options (the api's own timeouts, say).
// tenants: how many tenants the lab serves (A, B, then synthetic UUIDs).
module.exports = function crudHTTP ({ legacy = false, pool = {}, tenants: tenantCount = 2 } = {}) {
  const TENANTS = [A, B];
  while (TENANTS.length < tenantCount) {
    TENANTS.push('33333333-3333-4333-8333-' + String(TENANTS.length).padStart(12, '0'));
  }
  const hostOf = tenant => tenant === A ? 'one.example.test' : tenant === B ? 'two.example.test'
    : 't' + TENANTS.indexOf(tenant) + '.example.test';
  const name = 'crud_' + crypto.randomBytes(8).toString('hex');
  // Entries are lean-only (C3(3)).
  const lean = { domain: 'entries' };
  const roots = TENANTS.map(() => crypto.randomBytes(24).toString('hex'));
  // The api's DATA verifier over one-way verifiers prepared from each root
  // (decision deployment-signing-secret); no secrets component on DATA.
  const credentials = localCredentials.memory();
  const workers = [];
  const lab = { A, B, tenants: TENANTS, SUBJECT, GRANTS, workers, name,
    // Entries have no SQL view: their documents are the layout's projection of the typed rows.
    table: '(' + layout.logicalProjection({ domain: 'entries' }) + ') AS entries', lean,
    mongoEvents: [], mongoGrants: GRANTS, mongoName: 'Current Exact Name' };
  let mode, mongo, admin, db;

  lab.open = async function () {
    mode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    db = lab.db = await baseline.open();
    admin = lab.admin = db.admin;
    const url = await db.login('api');
    lab.role = db.roleOf(url);
    await writeClock.provision(admin, { tenants: TENANTS });
    for (const tenant of TENANTS) {
      await admin.query(`INSERT INTO nightscout.tenant_authorization_config VALUES ($1, ARRAY['denied'])`, [tenant]);
      await admin.query(`INSERT INTO nightscout.tenant_authorization_subjects
        (tenant_id, subject_id, display_name) VALUES ($1, $2, 'Current Exact Name')`, [tenant, SUBJECT]);
      await admin.query(`INSERT INTO nightscout.tenant_authorization_roles VALUES ($1, 'writer', $2)`, [tenant, GRANTS]);
      await admin.query(`INSERT INTO nightscout.tenant_authorization_subject_roles VALUES ($1, $2, 'writer')`, [tenant, SUBJECT]);
    }

    for (let index = 0; index < 2; index++) {
      const worker = { events: [], visible: [], collections: new Map(), environments: new Map(), legacy: new Map() };
      workers.push(worker);
      worker.connection = await connect({ connectionString: url, max: 1, ...pool });
      worker.authority = { ...await createAuthority({ connectionString: url }) };
      worker.secrets = credentials.verifier;
      const data = express.Router();
      data.use((req, res, next) => scope.withTenant(req.tenantContext.tenant, next));
      for (const tenant of TENANTS) {
        const routes = express.Router();
        const bus = new EventEmitter();
        for (const event of EVENTS) bus.on(event, value => {
          worker.events.push({ tenant, event, value });
          // Use an independent connection, not an already-owned transaction.
          worker.visible.push(lab.rows(tenant));
        });
        const app = {
          get: (path, handler) => handler === undefined ? apiDefaults[path] : routes.get(path, handler),
          setENVTruthy: () => undefined
        };
        for (const method of ['post', 'put', 'patch', 'delete']) app[method] = routes[method].bind(routes);
        const env = legacy ? { entries_collection: name, settings: { enable: [], deNormalizeDates: false },
          extendedSettings: {}, DISPLAY_UNITS: 'mg/dl', name: 'synthetic', version: 'test' } : {};
        const col = new Collection({
          ctx: { bus, purifier: purifier({}, {}) }, env, app, colName: 'entries', storageColName: 'entries',
          fallbackGetDate: doc => new Date(doc.srvModified), fallbackDateField: 'date',
          dedupFallbackFields: ['date', 'type'],
          ...entriesOptions({ connection: writeClock.clocked(worker.connection), lean, env, bus })
        });
        col.mapRoutes();
        worker.collections.set(tenant, col);
        worker.environments.set(tenant, env);
        if (legacy) {
          const port = entriesOptions({ connection: writeClock.clocked(worker.connection), lean, env, bus, source: 'v1/internal' });
          const ctx = { bus, purifier: purifier({}, {}), ddata: require('../../lib/data/ddata')(),
            storagePorts: { rules: require('../../lib/storage/postgres-write-rules'), resolve: selection => selection.logical === 'entries' ? port : null } };
          ctx.cache = require('../../lib/server/cache')(env, ctx);
          worker.legacy.set(tenant, require('../../lib/server/tenant-app/legacy-domains')({ env, ctx, domains: ['entries'] }));
        }
        data.use((req, res, next) => req.tenantContext.tenant === tenant ? routes(req, res, next) : next());
      }
      const unavailable = async () => { throw new Error('unused owner capability'); };
      worker.server = createTenantApp({
        resolver: createResolver({ aliases: TENANTS.map(tenant => ({ host: hostOf(tenant), tenant })) }),
        dataAccess: createDataAccess({ secrets: worker.secrets, authority: worker.authority,
          legacyCollections: legacy ? ['entries'] : [],
          verifierContext: async tenant => ({ tenant, principal: 'verifier', consumer: 'api' }) }),
        verifyCredential: async () => null, authorizeRequest: async () => false,
        tenantSettings: { read: unavailable, replace: unavailable, rollback: unavailable },
        dataRouter: data,
        ...(legacy ? { legacyRouter: (req, res, next) => worker.legacy.get(scope.currentTenant())(req, res, next) } : {})
      }).listen(0, '127.0.0.1');
      await once(worker.server, 'listening');
      assert.equal(worker.server.address().address, '127.0.0.1');
    }
    for (const [index, tenant] of TENANTS.entries()) {
      credentials.set(tenant, { root: roots[index], subjects: [{ subjectId: SUBJECT, tokenPrefix: 'synthetic' }] });
    }
    lab.credentials = roots.map(root => 'synthetic-' + hash(hash(root) + SUBJECT).slice(0, 16));
    lab.rootCredentials = roots.map(hash);
    mongo = new MongoClient(process.env.CUSTOMCONNSTR_mongo);
    await mongo.connect();
    lab.mongoCollection = mongo.db().collection(name);
    const app = express();
    app.use((req, res, next) => {
      const grants = shiro.new();
      lab.mongoGrants.forEach(grant => grants.add(grant));
      authentication.bind(req, { shiros: [grants], ...(lab.mongoName ? { subject: { name: lab.mongoName } } : {}) });
      writeClock.referenceClock(A, () => scope.withTenant(A, next));
    });
    const bus = new EventEmitter();
    for (const event of EVENTS) bus.on(event, value => lab.mongoEvents.push({ event, value }));
    const api = configureApi3({
      entries_collection: name, api3: { API3_SECURITY_ENABLE: true, API3_DEDUP_FALLBACK_ENABLED: true }
    }, require('./storage-ports')({ store: { db: mongo.db(), collection: n => mongo.db().collection(n), ensureIndexes () {} },
      purifier: purifier({}, {}), bus }));
    lab.mongoCol = api.get('collections').entries;
    app.use(api);
    lab.mongoApp = app;
    if (legacy) {
      const env = { entries_collection: name, settings: { enable: [], deNormalizeDates: false },
        extendedSettings: {}, DISPLAY_UNITS: 'mg/dl', name: 'synthetic', version: 'test' };
      const ctx = { store: { collection: n => mongo.db().collection(n) },
        bus, purifier: purifier({}, {}), ddata: require('../../lib/data/ddata')(),
        authorization: require('../../lib/server/tenant-app/legacy-authorization')(),
        wares: require('../../lib/middleware')(env) };
      require('./storage-ports')(ctx, env);
      ctx.cache = require('../../lib/server/cache')(env, ctx);
      ctx.entries = require('../../lib/server/entries')(env, ctx);
      const v1 = require('../../lib/api')(env, ctx, { domains: ['entries'], apiEnabled: true });
      const v2 = require('../../lib/api2')(env, ctx, v1, { compatibilityOnly: true });
      const reference = express();
      reference.use((req, res, next) => {
        const grants = shiro.new();
        lab.mongoGrants.forEach(grant => grants.add(grant));
        authentication.bind(req, { shiros: [grants], subject: { name: lab.mongoName } });
        req.tenantAuthenticate = async () => ({ tenant: A, principal: SUBJECT, consumer: 'api' });
        writeClock.referenceClock(A, () => scope.withTenant(A, next));
      });
      reference.use('/api/v1', v1);
      reference.use('/api/v2', v2);
      lab.mongoLegacyApp = reference;
      lab.mongoLegacyContext = ctx;
    }
  };
  lab.rows = async (tenant = A) =>
    (await admin.query(`SELECT doc FROM ${lab.table} WHERE tenant_id = $1 ORDER BY "_id", id_kind`, [tenant])).rows.map(row => row.doc);
  lab.grants = async (permissions, tenant = A) =>
    admin.query(`UPDATE nightscout.tenant_authorization_roles SET permissions = $1 WHERE tenant_id = $2 AND name = 'writer'`,
      [permissions, tenant]);
  lab.displayName = async value => admin.query(`UPDATE nightscout.tenant_authorization_subjects
    SET display_name = $1 WHERE tenant_id = $2 AND subject_id = $3`, [value, A, SUBJECT]);
  lab.http = (method, path, { worker = 0, tenant = A, credential = lab.credentials[0] } = {}) => {
    let call = request(workers[worker].server)[method]('/api/v3' + path)
      .set('Host', hostOf(tenant))
      .timeout({ response: 5000, deadline: 15000 });
    if (credential !== null) call = call.set('api-secret', credential);
    return call;
  };
  lab.reference = (method, path) => request(lab.mongoApp)[method](path);
  lab.legacyHttp = (method, path, { worker = 0, tenant = A, credential = lab.credentials[0] } = {}) => {
    let call = request(workers[worker].server)[method](path)
      .set('Host', hostOf(tenant))
      .set('Accept', 'application/json').timeout({ response: 5000, deadline: 15000 });
    if (credential !== null) call = call.set('api-secret', credential);
    return call;
  };
  lab.legacyReference = (method, path) => request(lab.mongoLegacyApp)[method](path).set('Accept', 'application/json');
  lab.seed = async docs => {
    await admin.query('DELETE FROM nightscout.entries_rows');
    await lab.mongoCollection.deleteMany({});
    for (const tenant of TENANTS) for (const doc of docs) {
      const stored = { ...doc, ...(tenant === B ? { sgv: 902 } : {}) };
      const connection = workers[0].connection;
      const writer = require('../../lib/storage/postgres-entries-write')({ connection, lean });
      await scope.withTenant(tenant, () => connection.transaction(() => writer.insertOne(stored)));
    }
    if (docs.length) await lab.mongoCollection.insertMany(docs.map(doc => ({ ...doc })));
    await lab.grants(GRANTS);
    await lab.displayName('Current Exact Name');
    lab.mongoGrants = GRANTS;
    lab.mongoName = 'Current Exact Name';
    lab.mongoEvents.length = 0;
    lab.mongoCol.autoPruneDays = undefined;
    for (const worker of workers) {
      if (legacy) for (const graph of worker.legacy.values()) graph.context.cache.invalidate('entries');
      worker.events.length = 0;
      worker.visible.length = 0;
      for (const col of worker.collections.values()) {
        col.autoPruneDays = undefined;
        col.nextAutoPrune = new Date(0);
      }
      if (legacy) lab.mongoLegacyContext.cache.invalidate('entries');
    }
  };
  lab.close = async () => {
    try {
      for (const worker of workers.reverse()) {
        if (worker.server) await new Promise(resolve => worker.server.close(resolve));
        if (worker.connection) await worker.connection.end();
        if (worker.authority) await worker.authority.close();
      }
      if (mongo) {
        await mongo.db().collection(name).drop();
        await mongo.close();
      }
      if (db) await db.close();
    } finally { if (mode !== undefined) scope.setTenancyMode(mode); }
  };
  return lab;
};
