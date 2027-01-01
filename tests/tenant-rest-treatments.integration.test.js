'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { MongoClient, ObjectId } = require('mongodb');
const express = require('express');
const request = require('supertest');
const shiro = require('shiro-trie');
const baseline = require('./support/postgres-baseline');
const layout = require('../lib/storage/lean-clinical-layout');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const createAuthority = require('../lib/tenant-authorization/postgres');
const createDataAccess = require('../lib/server/tenant-app/data-access');
const { createTenantApp } = require('../lib/server/tenant-app');
const createResolver = require('../lib/tenant-resolution');
const Collection = require('../lib/api3/generic/collection');
const authentication = require('../lib/api3/tenant-authentication');
const treatmentsOptions = require('../lib/server/tenant-app/treatments');
const defaults = require('../lib/api3/const.json');
const { optInSuite } = require('./support/opt-in');
const writeClock = require('./fixtures/native-write-clock');
const storageKeys = require('../lib/storage/lean-storage-keys');
const grantsFixture = require('./fixtures/tenant-insertion-grants');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SUBJECT = '000000000000000000000001';
const time = require('./fixtures/legacy-rest-time').capture();
const BASE = time.base;
const CREATED = time.iso();
const GRANTS = ['read', 'create', 'update', 'delete'].map(action => 'api:treatments:' + action);
const EVENTS = ['storage-intent-committed', 'storage-socket-create', 'storage-socket-update',
  'storage-socket-delete', 'data-update', 'data-received'];
const hash = value => crypto.createHash('sha1').update(value).digest('hex');
// record-identity-parity: multitenant treatments hold ObjectIds only; stable synthetic ones by name.
const oid = name => new ObjectId(hash(String(name)).slice(0, 24));
const SAME_ID = oid('same-id').toHexString();
// The ObjectId the lean row generator below gives row i.
const rowId = i => new ObjectId(i.toString(16).padStart(24, '0'));
const treatment = extra => ({ _id: new ObjectId(SAME_ID), identifier: 'same-treatment', created_at: CREATED,
  eventType: 'Carb Correction', carbs: 10, utcOffset: 0, date: BASE, app: 'synthetic',
  srvCreated: BASE, srvModified: BASE, ...extra });
const submitted = extra => ({ identifier: 'same-treatment', created_at: CREATED,
  eventType: 'Carb Correction', carbs: 11, utcOffset: 0, app: 'synthetic', ...extra });
function clean (value) {
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).filter(([key]) =>
    !['_id', 'srvCreated', 'srvModified', 'lastModified'].includes(key))
    .map(([key, item]) => [key, clean(item)]));
}
const normalized = docs => docs.map(doc => clean(JSON.parse(JSON.stringify(doc))))
  .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

// Only deployment composition and provider I/O are fixtures. The domain
// wrappers, v1/v2 inheritance, API3 operations and authority are shipping code.
optInSuite(process.env.NS_REST_TREATMENTS_HTTP_TEST === '1' &&
  !!process.env.NS_TEST_POSTGRES_ADMIN_URI && !!process.env.CUSTOMCONNSTR_mongo,
'NS_REST_TREATMENTS_HTTP_TEST=1 with disposable PostgreSQL and MongoDB')(
  'Tenant treatments actual v1/v2/v3 HTTP differential', function () {
    this.timeout(30000);
    const name = 'treat_' + crypto.randomBytes(7).toString('hex');
    // Treatments are lean-only (C3(3)); their documents are the layout's projection of the typed rows.
    const lean = { domain: 'treatments' };
    const treatmentsView = '(' + layout.logicalProjection({ domain: 'treatments' }) + ') AS treatments';
    const workers = [];
    const local = require('./fixtures/local-data-credentials').memory();
    const roots = [A, B].map(() => crypto.randomBytes(24).toString('hex'));
    let mode, db, admin, mongo, mongoCollection, referenceApp, referenceEnv, tokens, jwt, uri;
    let mongoName = 'Current Exact Name', mongoGrants = GRANTS;
    const referenceEvents = [];
    const verifierContext = async tenant => ({ tenant, principal: 'verifier', consumer: 'api' });

    function environment () {
      const env = require('../lib/server/env')();
      env.settings.enable = ['api', 'careportal'];
      env.settings.authDefaultRoles = 'denied';
      env.enclave = { isApiKeySet: () => true };
      env.treatments_collection = name;
      return env;
    }

    function graph (env, bus, authorization, store, ports) {
      const ctx = { bus, authorization, store, ...(ports ? { storagePorts: ports } : {}),
        cache: { treatments: [] }, ddata: require('../lib/data/ddata')(),
        purifier: require('../lib/server/purifier')({}, {}), properties: express.Router() };
      // The MongoDB reference resolves its ports as a single site does.
      if (!ports) ctx.storagePorts = require('../lib/storage/ports').mongo({ ctx, env });
      ctx.wares = require('../lib/middleware')(env);
      ctx.treatments = require('../lib/server/treatments')(env, ctx);
      return ctx;
    }

    function legacy (env, ctx) {
      const v1 = require('../lib/api')(env, ctx);
      const router = express.Router();
      router.use('/v1', v1);
      router.use('/v2', require('../lib/api2')(env, ctx, v1));
      return router;
    }

    function api3 (env, ctx, options) {
      const app = express();
      require('../lib/middleware/configure-request')(app);
      app.use(...require('../lib/api3/shared/jsonParser')());
      app.use(require('../lib/api3/shared/renderer').extension2accept);
      app.setENVTruthy = key => defaults[key];
      for (const key of Object.keys(defaults)) app.set(key, defaults[key]);
      app.set('API3_DEDUP_FALLBACK_ENABLED', true);
      app.set('API3_CREATED_AT_FALLBACK_ENABLED', true);
      const col = new Collection({
        ctx, env, app, colName: 'treatments', storageColName: name,
        fallbackGetDate: doc => {
          const date = require('../lib/api3/shared/dateTools').parseToMoment(doc.created_at);
          return date && date.isValid() ? date.toDate() : null;
        },
        fallbackDateField: 'created_at', dedupFallbackFields: ['created_at', 'eventType'],
        // The MongoDB reference takes its v3 port as a single site does.
        ...(options ? { ...options, rules: ctx.storagePorts.rules }
          : { ...ctx.storagePorts.resolve({ logical: 'treatments', source: 'v3', physical: name }), rules: ctx.storagePorts.rules })
      });
      col.mapRoutes();
      return { app, col };
    }

    async function rows (tenant = A) {
      return (await admin.query(`SELECT doc FROM ${treatmentsView}
        WHERE tenant_id = $1 ORDER BY "_id", id_kind`, [tenant])).rows.map(row => row.doc);
    }

    async function grants (permissions, tenant = A) {
      await admin.query(`UPDATE nightscout.tenant_authorization_roles SET permissions = $1
        WHERE tenant_id = $2 AND name = 'writer'`, [permissions, tenant]);
    }

    async function displayName (value) {
      await admin.query(`UPDATE nightscout.tenant_authorization_subjects SET display_name = $1
        WHERE tenant_id = $2 AND subject_id = $3`, [value, A, SUBJECT]);
    }

    function http (method, path, { worker = 0, tenant = A, credential = jwt[tenant === A ? 0 : 1] } = {}) {
      let call = request(workers[worker].server)[method](path)
        .set('Host', tenant === A ? 'one.example.test' : 'two.example.test')
        .set('Accept', 'application/json').timeout({ response: 5000, deadline: 15000 });
      if (credential !== null) call = call.set('Authorization', 'Bearer ' + credential);
      return call;
    }

    async function same (method, path, body, status, headers = {}, referenceBody = body) {
      let expected = request(referenceApp)[method](path).set('Accept', 'application/json');
      let actual = http(method, path);
      for (const [key, value] of Object.entries(headers)) {
        expected = expected.set(key, value);
        actual = actual.set(key, value);
      }
      if (body !== undefined) { expected = expected.send(referenceBody); actual = actual.send(body); }
      const mongoReply = await expected.expect(status);
      const pgReply = await actual.expect(status);
      assert.deepEqual(normalized([pgReply.body]), normalized([mongoReply.body]));
      for (const header of ['warning', 'location', 'content-type', 'nightscout-write-results']) {
        assert.equal(pgReply.headers[header], mongoReply.headers[header], header);
      }
      assert.deepEqual(normalized(await rows()), normalized(await mongoCollection.find({}).toArray()));
      return pgReply;
    }

    async function seed (docs = [treatment()]) {
      await admin.query(`DELETE FROM nightscout.treatments_rows`);
      await mongoCollection.deleteMany({});
      for (const tenant of [A, B]) {
        const stored = docs.map(doc => ({ ...doc, ...(tenant === B ? { carbs: 902 } : {}) }));
        if (stored.length) {
          const connection = workers[0].connection;
          const writer = require('../lib/storage/postgres-entries-write')({ connection, table: 'treatments', lean });
          await scope.withTenant(tenant, () => connection.transaction(() => writer.insertMany(stored)));
        }
      }
      if (docs.length) await mongoCollection.insertMany(docs.map(doc => ({ ...doc })));
      for (const tenant of [A, B]) await grants(GRANTS, tenant);
      await displayName('Current Exact Name');
      mongoName = 'Current Exact Name';
      mongoGrants = GRANTS;
      referenceEnv.writeValidation = 'off';
      referenceEnv.writeResend = 'update';
      referenceEvents.length = 0;
      for (const worker of workers) {
        worker.events.length = 0;
        worker.visible.length = 0;
        for (const env of worker.envs) {
          env.writeValidation = 'off';
          env.writeResend = 'update';
        }
      }
    }

    // One api worker: its own pool (`pool`: driver options such as the api's
    // DATA_CONNECTION deadlines), the shipping tenant app and domain wiring.
    async function addWorker (pool = {}) {
      const worker = { envs: [], events: [], visible: [], ports: new Map(), collections: new Map() };
      workers.push(worker);
      worker.connection = await connect({ connectionString: uri.toString(), max: 1, ...pool });
      worker.authority = { ...await createAuthority({ connectionString: uri.toString() }) };
      // The api's DATA verifier (one-way verifiers, decision deployment-signing-secret).
      worker.secrets = local.verifier;
      const data = express.Router();
      data.use((req, res, next) => scope.withTenant(req.tenantContext.tenant, next));
      const legacyRouter = express.Router();
      for (const tenant of [A, B]) {
        const env = environment();
        worker.envs.push(env);
        const bus = new EventEmitter();
        for (const event of EVENTS) bus.on(event, value => {
          worker.events.push({ tenant, event, value });
          worker.visible.push(rows(tenant));
        });
        const options = Object.fromEntries(['v3', 'v1/internal'].map(source => [
          source, treatmentsOptions({ connection: writeClock.clocked(worker.connection), lean, env, bus, source })
        ]));
        worker.ports.set(tenant, options);
        const ctx = graph(env, bus, require('../lib/server/tenant-app/legacy-authorization')(), undefined, {
          rules: require('../lib/storage/postgres-write-rules'),
          resolve ({ logical, source }) {
            assert.equal(logical, 'treatments');
            return options[source];
          }
        });
        const mapped = api3(env, ctx, options.v3);
        worker.collections.set(tenant, mapped.col);
        data.use((req, res, next) => req.tenantContext.tenant === tenant ? mapped.app(req, res, next) : next());
        const inherited = require('../lib/api')(env, ctx);
        legacyRouter.use((req, res, next) =>
          scope.requireTenant('treatments fixture') === tenant ? inherited(req, res, next) : next());
      }
      const unavailable = async () => { throw new Error('unused owner capability'); };
      worker.server = createTenantApp({
        resolver: createResolver({ aliases: [
          { host: 'one.example.test', tenant: A }, { host: 'two.example.test', tenant: B }
        ] }),
        dataAccess: createDataAccess({ secrets: worker.secrets, authority: worker.authority, verifierContext,
          collections: ['treatments'], legacyCollections: ['treatments'] }),
        verifyCredential: async () => null, authorizeRequest: async () => false,
        tenantSettings: { read: unavailable, replace: unavailable, rollback: unavailable },
        subjectPolicy: { read: unavailable, replace: unavailable }, dataRouter: data, legacyRouter
      }).listen(0, '127.0.0.1');
      await once(worker.server, 'listening');
      assert.equal(worker.server.address().address, '127.0.0.1');
      return worker;
    }

    before(async function () {
      mode = scope.getTenancyMode();
      scope.setTenancyMode('multi');
      db = await baseline.open(); admin = db.admin;
      await writeClock.provision(admin, { tenants: [A, B] });
      uri = new URL(await db.login('api'));
      for (const tenant of [A, B]) {
        await admin.query(`INSERT INTO nightscout.tenant_authorization_config VALUES ($1, ARRAY['denied'])`, [tenant]);
        await admin.query(`INSERT INTO nightscout.tenant_authorization_subjects
          (tenant_id, subject_id, display_name) VALUES ($1, $2, 'Current Exact Name')`, [tenant, SUBJECT]);
        await admin.query(`INSERT INTO nightscout.tenant_authorization_roles VALUES ($1, 'writer', $2)`, [tenant, GRANTS]);
        await admin.query(`INSERT INTO nightscout.tenant_authorization_subject_roles VALUES ($1, $2, 'writer')`, [tenant, SUBJECT]);
      }
      for (let index = 0; index < 2; index++) await addWorker();
      for (const [index, tenant] of [A, B].entries()) {
        local.set(tenant, { root: roots[index], subjects: [{ subjectId: SUBJECT, tokenPrefix: 'synthetic' }] });
      }
      tokens = roots.map(root => 'synthetic-' + hash(hash(root) + SUBJECT).slice(0, 16));
      // Eight-hour data JWTs signed with each tenant's derived data key, as the exchange issues them.
      jwt = [A, B].map(tenant => local.jwt(tenant, SUBJECT));
      mongo = new MongoClient(process.env.CUSTOMCONNSTR_mongo);
      await mongo.connect();
      mongoCollection = mongo.db().collection(name);
      await mongoCollection.createIndex({ identifier: 1 }, {
        name: 'identifier_unique', unique: true,
        partialFilterExpression: { identifier: { $type: 'string', $gt: '' } }
      });
      const authorization = {
        endpoints: express.Router(),
        isPermitted: permission => (req, res, next) => {
          const permissions = shiro.new();
          mongoGrants.forEach(grant => permissions.add(grant));
          if (permissions.check(permission)) return next();
          res.status(403).json({ status: 403, message: 'Forbidden' });
        }
      };
      const bus = new EventEmitter();
      for (const event of EVENTS) bus.on(event, value => referenceEvents.push({ event, value }));
      const env = environment();
      referenceEnv = env;
      const ctx = graph(env, bus, authorization, {
        db: mongo.db(), collection: n => mongo.db().collection(n), ensureIndexes () {}
      });
      referenceApp = express();
      referenceApp.use((req, res, next) => {
        const permissions = shiro.new();
        mongoGrants.forEach(grant => permissions.add(grant));
        authentication.bind(req, { shiros: [permissions], ...(mongoName ? { subject: { name: mongoName } } : {}) });
        writeClock.referenceClock(A, () => scope.withTenant(A, next));
      });
      referenceApp.use('/api', legacy(env, ctx));
      referenceApp.use('/api/v3', api3(env, ctx).app);
      await seed();
      await http('get', '/api/v3/treatments/same-treatment').expect(200);
      await http('get', '/api/v1/treatments').expect(200);
    });

    beforeEach(() => seed());
    after(async function () {
      try {
        for (const worker of workers.reverse()) {
          if (worker.server) await new Promise(resolve => worker.server.close(resolve));
          if (worker.connection) await worker.connection.end();
          if (worker.authority) await worker.authority.close();
        }
        if (mongo) { await mongo.db().collection(name).drop(); await mongo.close(); }
        if (db) await db.close();
      } finally { if (mode !== undefined) scope.setTenancyMode(mode); }
    });

    it('refuses a write that reaches a read-only treatment and stores the batch\'s other item, on both backends', async function () {
      const message = 'Trying to modify read-only document';
      const mongoHttp = (method, path) => request(referenceApp)[method](path).set('Accept', 'application/json');
      for (const [backend, send, stored] of [['PostgreSQL', http, rows], ['MongoDB', mongoHttp, () => mongoCollection.find().toArray()]]) {
        await seed([treatment({ isReadOnly: true })]);
        const before = normalized(await stored());
        const single = await send('post', '/api/v1/treatments').send(submitted());
        assert.deepEqual([single.status, single.body.message], [400, message], backend);
        for (const reply of [await send('post', '/api/v3/treatments').send(submitted({ date: BASE }))
          , await send('delete', '/api/v1/treatments/' + SAME_ID)
          , await send('put', '/api/v1/treatments').send(submitted({ _id: SAME_ID }))]) {
          assert.deepEqual([reply.status, reply.body.message], [422, message], backend);
        }
        assert.deepEqual(normalized(await stored()), before, backend);
        const mixed = await send('post', '/api/v1/treatments').send([submitted(), submitted({ identifier: 'other', eventType: 'Note' })]);
        assert.equal(mixed.status, 200, backend);
        assert.equal(mixed.body[0].refused.status, 422, backend);
        assert(mixed.body[1]._id && !mixed.body[1].refused, backend);
        // A pre-bolus whose carbs record would reach the read-only one, 15 minutes on.
        const meal = submitted({ identifier: 'meal', preBolus: 15, carbs: 30, created_at: new Date(BASE - 900000).toISOString() });
        const preBolus = await send('post', '/api/v1/treatments').send(meal);
        assert.deepEqual([preBolus.status, preBolus.body.message], [400, message], backend);
        assert.equal((await stored()).filter(doc => doc.identifier === 'meal').length, 0, backend);
        await send('delete', '/api/v1/treatments?find[app]=synthetic&count=10').expect(200);
        assert.deepEqual(normalized(await stored()), before, backend);
      }
    });

    it('bounds canonical treatment pages and their ties on the Profile Switch HTTP query', async function () {
      await seed([]);
      const keys = storageKeys.functions();
      for (const tenant of [A, B]) await grantsFixture.withTenant(admin, tenant, async () => {
        const result = await admin.query('SELECT ' + keys.ensureTenantKey + '() AS tenant, ' +
          keys.internLabel + "('eventType','Profile Switch') AS profile, " + keys.internLabel + "('eventType','Note') AS note");
        const { tenant: id, profile, note } = result.rows[0];
        await admin.query('INSERT INTO nightscout' +
          ".treatments_rows (tenant, object_id, event_type, created_ms, flags) SELECT $1, " +
          "decode(lpad(to_hex(i), 24, '0'), 'hex'), CASE WHEN i % 100 = 0 THEN $2::int ELSE $3::int END, $4::bigint+i, 1 " +
          'FROM generate_series(1,1800) i', [id, profile, note, BASE]);
      });
      await admin.query('ANALYZE nightscout.treatments_rows');
      const { explain } = require('./fixtures/lean-clinical-plan');
      const params = new URLSearchParams({ 'find[eventType]': 'Profile Switch',
        'find[created_at][$gte]': new Date(BASE + 801).toISOString(), count: 10 });
      const found = await explain(workers[0].connection, A, 'treatments', () =>
        http('get', '/api/v1/treatments.json?' + params).expect(200));
      assert.equal(found.reply.body.length, 10);
      assert(found.reply.body.every(doc => doc.eventType === 'Profile Switch'));
      assert(found.indexes.some(([index, cond]) => index === 'treatments_tenant_event_time' && cond?.includes('event_type =')));
      const reportDoc = { _id: rowId(1700), boluscalc: { foods: [{ _id: 'report-food' }] } };
      await scope.withTenant(A, () => workers[0].connection.transaction(() => workers[0].connection.query(
        'UPDATE nightscout.treatments_rows SET extras=$1 WHERE object_id=$2',
        [{ boluscalc: reportDoc.boluscalc }, require('../lib/storage/lean-clinical-codec').encodeId(reportDoc._id)])));
      const reportQuery = new URLSearchParams({ 'find[boluscalc.foods._id]': 'report-food',
        'find[created_at][$gte]': new Date(BASE + 1695).toISOString(), 'find[created_at][$lt]': new Date(BASE + 1705).toISOString() });
      const reportPlan = await explain(workers[0].connection, A, 'treatments', () =>
        http('get', '/api/v1/treatments.json?' + reportQuery).expect(200));
      assert.deepEqual(reportPlan.reply.body.map(d => d._id), [reportDoc._id.toHexString()]);
      assert(reportPlan.indexes.some(([i, cond]) => i === 'treatments_tenant_time' &&
        cond?.includes('created_ms >=') && cond.includes('created_ms <')));
      assert(reportPlan.examined <= 10);
      const newest = await explain(workers[0].connection, A, 'treatments', () =>
        http('get', '/api/v1/treatments.json?count=10').expect(200));
      assert.equal(newest.reply.body.length, 10);
      assert(newest.examined <= 11, 'ten-item treatment page examined ' + newest.examined + ' physical rows');
      assert(newest.indexes.some(([index, cond]) => index === 'treatments_tenant_time' && cond?.includes('created_ms >=')));

      const day = new Date(BASE).toISOString().slice(0, 10);
      // canonical-date-text: stored created_at is the instant's ISO text.
      const historical = [
        ['earlier', day + 'T22:59:59.999Z'], ['tie-a', day + 'T23:00:00.000Z'], ['tie-b', day + 'T23:00:00.000Z']
      ].map(([name, created_at]) => ({ _id: oid(name), created_at, eventType: 'Profile Switch' }));
      const tieIds = ['tie-a', 'tie-b'].map(name => oid(name).toHexString());
      const connection = workers[0].connection;
      const writer = require('../lib/storage/postgres-entries-write')({ connection, table: 'treatments', lean });
      await scope.withTenant(A, () => connection.transaction(() => writer.insertMany(historical)));
      await mongoCollection.insertMany(Array.from({ length: 1800 }, (_, i) => ({
        _id: rowId(i + 1), created_at: new Date(BASE + i + 1).toISOString(),
        eventType: (i + 1) % 100 ? 'Note' : 'Profile Switch'
      })).concat(historical));
      for (const extra of [{}, { 'find[created_at][$lt]': day + 'T23:00:00Z' },
        { 'find[created_at][$gte]': day + 'T23:00:00+00:00', 'find[eventType]': 'Profile Switch' }]) {
        const path = '/api/v1/treatments.json?' + new URLSearchParams({ count: 10, ...extra });
        const page = await explain(connection, A, 'treatments', () => http('get', path).expect(200));
        const reference = await request(referenceApp).get(path).set('Accept', 'application/json').expect(200);
        assert.deepEqual(page.reply.body.map(d => d.created_at), reference.body.map(d => d.created_at));
        assert.deepEqual(page.reply.body.map(d => d._id).sort(), reference.body.map(d => d._id).sort());
        // Ordinary read ties in the selected catalogue use object_id order.
        const ties = page.reply.body.filter(d => tieIds.includes(d._id)).map(d => d._id);
        if (ties.length) assert.deepEqual(ties, [...tieIds].sort());
        assert(page.examined <= 11 + historical.length, 'examined ' + page.examined + ' physical treatment rows');
      }
    });

    // Decision commit-unknown-503: a COMMIT whose reply is lost answers 503
    // STORAGE_COMMIT_UNKNOWN (no server retry); the write may have committed and
    // a client resend is matched. The reply is lost for real: PostgreSQL holds
    // this worker's COMMIT for a synchronous standby that does not exist, past
    // the api's 1 s deadline (DATA_CONNECTION); other sessions commit locally.
    it('answers a v1 treatments POST whose COMMIT reply is lost with 503 STORAGE_COMMIT_UNKNOWN, and a resend is matched', async function () {
      const { DATA_CONNECTION } = require('../lib/server/serve/preview-api');
      const doc = { created_at: CREATED, eventType: 'Carb Correction', carbs: 12, app: 'synthetic', enteredBy: 'commit-unknown' };
      const reload = async (standby, commit) => {
        for (const [key, value] of [['synchronous_standby_names', standby], ['synchronous_commit', commit]]) {
          await admin.query(value === null ? `ALTER SYSTEM RESET ${key}` : `ALTER SYSTEM SET ${key} = '${value}'`);
        }
        await admin.query('SELECT pg_reload_conf()');
        for (const until = Date.now() + 5000; ; await new Promise(resolve => setTimeout(resolve, 20))) {
          if ((await admin.query("SELECT current_setting('synchronous_standby_names') AS s")).rows[0].s === (standby || '')) break;
          if (Date.now() > until) throw new Error('RELOAD_NOT_APPLIED');
        }
      };
      await admin.query('DELETE FROM nightscout.treatments_rows');
      let held;
      try {
        await reload('ec_absent_standby', 'local');
        held = await addWorker({ ...DATA_CONNECTION, options: '-c jit=off -c synchronous_commit=on' });
        const started = Date.now();
        const reply = await http('post', '/api/v1/treatments', { worker: workers.indexOf(held) }).send(doc);
        assert.equal(reply.status, 503, reply.text);
        assert.deepEqual(reply.body, { error: 'STORAGE_COMMIT_UNKNOWN' });
        assert.ok(Number(reply.headers['retry-after']) >= 1 && Number(reply.headers['retry-after']) <= 2 * 1);
        assert(Date.now() - started < 3000, 'answered at the deadline');
      } finally {
        await reload(null, null);
        if (held) {
          workers.splice(workers.indexOf(held), 1);
          await new Promise(resolve => held.server.close(resolve));
          await held.connection.end(); await held.authority.close();
        }
      }
      // Released by the reload: the unknown COMMIT did commit here.
      let stored = [];
      for (const until = Date.now() + 5000; !stored.length && Date.now() < until; await new Promise(resolve => setTimeout(resolve, 20))) {
        stored = (await rows()).filter(row => row.enteredBy === 'commit-unknown');
      }
      assert.equal(stored.length, 1, 'UNKNOWN_OUTCOME_COMMITTED');
      await http('post', '/api/v1/treatments').send(doc).expect(200);
      assert.equal((await rows()).filter(row => row.enteredBy === 'commit-unknown').length, 1, 'RESEND_MATCHED');
    });

    it('refuses new syncIdentifier arrays, preserves historical arrays and accepts scalar resends', async function () {
      const legacy = treatment({ syncIdentifier: ['legacy', 'value'] });
      await seed([legacy]);
      const route = '/api/v1/treatments';
      const single = submitted({ identifier: 'loop-scalar', syncIdentifier: 'loop-scalar' });
      const invalid = submitted({ identifier: 'never-stored', syncIdentifier: ['left', 'right'] });
      const message = 'record: syncIdentifier must be a scalar value';
      const read = await same('get', '/api/v3/treatments/' + legacy.identifier, undefined, 200);
      assert.deepEqual(read.body.result.syncIdentifier, legacy.syncIdentifier);
      const first = await same('post', route, [invalid, single], 200);
      assert.deepEqual(first.body[0].refused, { status: 400, message, rules: [{ rule: 'clinical-field', field: 'syncIdentifier' }] });
      const second = await same('post', route, [single], 200);
      assert.equal(second.body[0]._id, first.body[1]._id);
      const before = await rows();
      assert.equal(before.length, 2);
      for (const [method, path, doc] of [
        ['post', route, invalid], ['put', route, { ...invalid, _id: String(legacy._id) }],
        ['post', '/api/v3/treatments', invalid], ['put', '/api/v3/treatments/' + legacy.identifier, invalid],
        ['patch', '/api/v3/treatments/' + legacy.identifier, { syncIdentifier: invalid.syncIdentifier }]
      ]) {
        const refused = await same(method, path, doc, 400);
        assert.equal(refused.body.message, message);
      }
      assert.deepEqual(await rows(), before);
    });

    it('answers the reports page case-insensitive notes regex as single site does', async function () {
      // Client corpus: reportclient sends find[notes]=/<text>/i (endstate brief section 9).
      await seed([]);
      for (const [identifier, notes] of [['meal-upper', 'Big MEAL today'], ['meal-lower', 'meal'], ['other-note', 'snack']]) {
        await same('post', '/api/v1/treatments', submitted({ identifier, notes }), 200);
      }
      const route = '/api/v1/treatments.json?count=10&find[created_at][$gte]=' + encodeURIComponent(new Date(BASE - 1000).toISOString()) + '&';
      const hit = await same('get', route + 'find[notes]=' + encodeURIComponent('/meal/i'), undefined, 200);
      assert.deepEqual(hit.body.map(d => d.notes).sort(), ['Big MEAL today', 'meal']);
      assert.deepEqual((await same('get', route + 'find[notes]=' + encodeURIComponent('/MEAL/'), undefined, 200)).body.map(d => d.notes), ['Big MEAL today']);
      assert.deepEqual((await same('get', route + 'find[notes]=' + encodeURIComponent('/absent/i'), undefined, 200)).body, []);
    });

    it('returns the food report time range and round-trips its nested client payload', async function () {
      await seed([]);
      const boluscalc = { foods: [{ _id: 'other', carbs: 0 }, { _id: 'sample', name: 'Example', detail: { scale: null } }] };
      await same('post', '/api/v1/treatments', submitted({ identifier: 'report-entry', boluscalc }), 200);
      assert.deepEqual((await rows())[0].boluscalc, boluscalc);
      const params = new URLSearchParams({
        'find[boluscalc.foods._id]': 'sample', 'find[created_at][$gte]': new Date(BASE - 1000).toISOString(),
        'find[created_at][$lt]': new Date(BASE + 1000).toISOString(), count: 10
      });
      const route = '/api/v1/treatments.json?';
      const match = await same('get', route + params, undefined, 200);
      assert.deepEqual(match.body.map(d => d.boluscalc), [boluscalc]);
      const explicit = new URLSearchParams(params);
      explicit.delete('find[boluscalc.foods._id]');
      explicit.set('find[boluscalc.foods._id][$eq]', 'sample');
      assert.deepEqual((await same('get', route + explicit, undefined, 200)).body, match.body);
      params.set('find[boluscalc.foods._id]', 'absent');
      assert.deepEqual((await same('get', route + params, undefined, 200)).body, []);
      params.set('find[boluscalc.foods._id]', 'sample');
      params.set('find[created_at][$lt]', CREATED);
      assert.deepEqual((await same('get', route + params, undefined, 200)).body, []);
      for (const operand of ['find[boluscalc.foods._id][$ne]=other', 'find[boluscalc.0]=sample',
        'find[identifier.invalid]=sample', 'find[boluscalc.foods._id][$exists]=true']) {
        const refused = await http('get', route + operand);
        assert.equal(refused.status, 400, operand + ' ' + JSON.stringify(refused.body));
        assert.match(refused.body.message, /nested filters|invalid field path/i);
      }
    });

    it('matches scalar, array, missing and null nested values across the actual SQL and memory readers', async function () {
      const fromMongo = require('../lib/storage/filter').fromMongo;
      const projected = require('../lib/storage/postgres-projection-read');
      const variants = [undefined, null, {}, { foods: [] }, { foods: [3, false] }, { foods: [{}] },
        { foods: [{ _id: null }] }, { foods: [{ _id: 'sample' }, {}] }, { foods: [{ _id: ['sample', 7] }] },
        { foods: [[{ _id: 'sample' }]] }, [{ foods: { _id: true } }], { foods: { _id: '7' } }];
      const docs = variants.map((value, i) => treatment({ _id: oid('food-' + i), identifier: 'food-' + i,
        ...(value === undefined ? {} : { boluscalc: value }), extra: { other: { nested: i } } }));
      await seed(docs);
      const limits = { maxRows: 30, maxBytes: 100000 };
      const prepared = projected.prepare({ documents: docs, ...limits, memory: true });
      const ports = [workers[0].ports.get(A)['v1/internal'].storage, ...[false, true].map(memory =>
        projected({ tenant: A, connection: workers[0].connection, logical: 'treatments', prepared,
          ...limits, memory, totalOrder: true }))];
      for (const filter of [null, false, true, 7, '7', 'sample', 'absent'].map(value =>
        ({ 'boluscalc.foods._id': value })).concat([{ 'extra.other.nested': 4 }])) {
        const expected = (await mongoCollection.find(filter).sort({ _id: 1 }).toArray()).map(d => d._id);
        for (const port of ports) {
          const doc = await scope.withTenant(A, () => port.findFiltered(fromMongo(filter, { v1: true }),
            { v1: true, sort: { _id: 1 }, options: { normalize: false } }));
          assert.deepEqual(doc.map(d => d._id), expected, JSON.stringify(filter));
        }
      }
    });

    it('uses the profile query parser and both projection ports for numeric nested equality', async function () {
      const projected = require('../lib/storage/postgres-projection-read');
      const limits = { maxRows: 10, maxBytes: 10000 };
      const docs = [2.5, '2.5', 4].map((value, i) => ({ _id: 'profile-' + i, loopSettings: { maximumBolus: value } }));
      const prepared = projected.prepare({ documents: docs, memory: true, ...limits });
      const query = require('../lib/server/query')({ find: { 'loopSettings.maximumBolus': '2.5' } },
        { collection: 'profile', dateField: 'startDate', noDateFilter: true });
      assert.equal(query['loopSettings.maximumBolus'], 2.5);
      await mongoCollection.deleteMany({});
      await mongoCollection.insertMany(docs);
      const reference = (await mongoCollection.find(query).toArray()).map(d => d._id);
      assert.deepEqual(reference, ['profile-0']);
      const ast = require('../lib/storage/filter').fromMongo(query, { v1: true });
      for (const memory of [false, true]) {
        const port = projected({ tenant: A, connection: workers[0].connection, logical: 'profile',
          prepared, memory, totalOrder: true, ...limits });
        const found = await scope.withTenant(A, () => port.findFiltered(ast,
          { v1: true, sort: { _id: 1 }, options: { normalize: false } }));
        assert.deepEqual(found.map(d => d._id), reference);
      }
    });

    it('stores the Trio glucose string as a number through the legacy API', async function () {
      await seed([]);
      // trio-treatments-write: NightscoutTreatment.swift:22 declares glucose as String.
      const doc = { eventType: 'BG Check', created_at: new Date(BASE).toISOString(),
        id: 'trio-glucose', glucose: '110.50', units: 'mg/dL', enteredBy: 'synthetic' };
      await same('post', '/api/v1/treatments', doc, 200);
      const [row] = await rows();
      assert.equal(row.glucose, 110.5);
      assert.equal(row.id, doc.id);
    });

    it('matches the token-based ten-treatment HTTP page and its conditional header', async function () {
      const docs = Array.from({ length: 14 }, (_, i) => treatment({
        _id: oid('page-' + i), identifier: 'treatment-' + i, created_at: time.iso(i * 60000)
      }));
      docs[13].isValid = false;
      await seed(docs);
      const path = '/api/v1/treatments.json?count=10&token=' + tokens[0];
      const expected = await request(referenceApp).get(path).set('Accept', 'application/json').expect(200);
      const actual = await http('get', path, { credential: null }).expect(200);
      assert.deepEqual(actual.body, expected.body);
      assert.deepEqual(actual.body.map(doc => doc._id), docs.slice(3, 13).reverse().map(doc => doc._id.toHexString()));
      assert.equal(actual.headers['last-modified'], expected.headers['last-modified']);
      const later = new Date(BASE + 86400000).toUTCString();
      await request(referenceApp).get(path).set('If-Modified-Since', later).expect(304);
      await http('get', path, { credential: null }).set('If-Modified-Since', later).expect(304);
    });

    it('serves legacy inheritance, query defaults, created_at order, suffixes and conditional responses', async function () {
      await seed([treatment(), treatment({ _id: oid('older'), identifier: 'older', created_at: time.day(-1) + 'T00:00:00.000Z' })]);
      for (const version of [1, 2]) {
        for (const suffix of ['', '.json', '.csv', '.txt', '.xml']) {
          // Legacy treatments always answers JSON for recognized suffixes.
          const path = `/api/v${version}/treatments${suffix}`;
          if (suffix === '.xml') continue;
          const response = await same('get', path, undefined, 200);
          assert.ok(response.body.length > 0, 'default treatment list retains recent row');
          assert.equal(response.body[0].identifier, 'same-treatment');
        }
        await same('get', `/api/v${version}/treatments?count=1&find[eventType]=Carb%20Correction`, undefined, 200);
        await same('get', `/api/v${version}/treatments?find[created_at][$gte]=${time.day()}`, undefined, 200);
        await same('get', `/api/v${version}/treatments`, undefined, 304, { 'If-Modified-Since': new Date(BASE + 86400000 - 123).toUTCString() });
      }
    });

    it('preserves array/single retries, same-time distinct records, duration and temporary target unit preparation', async function () {
      await seed([]);
      for (const version of [1, 2]) {
        const batch = [
          submitted({ identifier: 'a-' + version, eventType: 'Temporary Target', targetBottom: 5.5,
            targetTop: 6.5, units: 'mmol', duration: '30' }),
          submitted({ identifier: 'b-' + version, eventType: 'Carb Correction', carbs: '20' })
        ];
        await same('post', `/api/v${version}/treatments`, batch, 200);
        const ids = (await rows()).map(doc => doc._id);
        await same('post', `/api/v${version}/treatments`, batch, 200);
        assert.deepEqual((await rows()).map(doc => doc._id), ids);
      }
      const stored = await rows();
      assert.equal(stored.length, 4);
      assert.equal(stored.find(doc => doc.identifier === 'a-1').duration, 30);
      assert.ok(stored.find(doc => doc.identifier === 'a-1').targetBottom > 90);
    });

    it('preserves preBolus storage without adding reply slots, including retries', async function () {
      await seed([]);
      const batch = [submitted({ identifier: 'prebolus', carbs: '30', insulin: '2', preBolus: '15' }),
        submitted({ identifier: 'other', eventType: 'BG Check', glucose: 100 })];
      for (let cycle = 0; cycle < 2; cycle++) {
        const reply = await same('post', '/api/v2/treatments', batch, 200);
        assert.equal(reply.body.length, 2);
        assert.equal((await rows()).length, 3);
      }
    });

    it('retains per-item validation refusals and resend slots with opt-in and default replies', async function () {
      for (const optIn of [false, true]) {
        await seed([]);
        referenceEnv.writeValidation = 'reject';
        for (const worker of workers) for (const env of worker.envs) env.writeValidation = 'reject';
        const batch = [
          submitted({ identifier: 'allowed', eventType: 'Temporary Target', duration: 30,
            units: 'mg/dl', targetTop: 110, targetBottom: 100 }),
          submitted({ identifier: 'refused', eventType: 'Temporary Target', duration: 30,
            units: 'mg/dl', targetTop: 90, targetBottom: 140 })
        ];
        const reply = await same('post', '/api/v1/treatments' + (optIn ? '?results=items' : ''), batch, 200);
        const slots = optIn ? reply.body.documents : reply.body;
        assert.equal(slots.length, 2);
        assert.equal(slots[1].refused.status, 400);
        assert.equal((await rows()).length, 1);
        if (optIn) assert.equal(reply.body.items[1].outcome, 'refused');
        await same('post', '/api/v2/treatments?results=items', [batch[1]], 400);
      }
    });

    it('keeps strict history continuation and inclusive header on tied server stamps', async function () {
      // canonical-date-text: an offset created_at is stored as its UTC instant.
      const utc = '2024-02-29T17:00:00.000Z', offset = utc;
      const receipt = Date.parse(utc) + 7200000, stamp = receipt + 1000;
      const docs = [offset, utc, utc].map((created_at, i) => treatment({
        _id: oid('time-' + i), identifier: 'time-' + i, date: Date.parse(utc), created_at,
        srvCreated: receipt, srvModified: i === 2 ? stamp + 1000 : stamp
      }));
      await seed(docs);
      const list = await same('get', '/api/v1/treatments.json?find[created_at][$gte]=1970-01-01&count=10', undefined, 200);
      assert.deepEqual(list.body.map(d => d.created_at).sort(), [offset, utc, utc].sort());
      const prefix = '/api/v3/treatments/history';
      const page = await same('get', prefix + '/' + (stamp - 1) + '?limit=1', undefined, 200);
      assert.equal(page.body.result.length, 1);
      assert.equal(page.body.result[0].srvModified, stamp);
      assert.equal(page.headers.etag, 'W/"' + stamp + '"');
      const strict = await same('get', prefix + '/' + stamp, undefined, 200);
      assert.deepEqual(strict.body.result.map(d => d.identifier), ['time-2']);
      const inclusive = await same('get', prefix, undefined, 200, { 'Last-Modified': page.headers['last-modified'] });
      assert.deepEqual(inclusive.body.result.map(d => [d.identifier, d.created_at, d.srvCreated, d.srvModified]).sort(),
        docs.map(d => [d.identifier, d.created_at, receipt, d.srvModified]).sort());
    });

    it('legacy POST and PUT feed actual API3 addressed reads, search and incremental history losslessly', async function () {
      await seed([]);
      await same('post', '/api/v1/treatments', submitted({ extension: { 'literal.dot': [1, false, null] } }), 200);
      const created = (await rows())[0];
      await same('get', '/api/v3/treatments/same-treatment', undefined, 200);
      await same('get', '/api/v3/treatments?eventType=Carb%20Correction&sort$desc=created_at', undefined, 200);
      await same('get', '/api/v3/treatments/history/' + (BASE - 1), undefined, 200);
      const referenceId = (await mongoCollection.findOne({ identifier: 'same-treatment' }))._id.toString();
      await same('put', '/api/v2/treatments', { ...submitted({ carbs: 25 }), _id: created._id }, 200,
        {}, { ...submitted({ carbs: 25 }), _id: referenceId });
      const reply = await http('get', '/api/v3/treatments/same-treatment', { worker: 1 }).expect(200);
      assert.equal(reply.body.result.carbs, 25);
      const history = await http('get', '/api/v3/treatments/history/' + (BASE - 1), { worker: 1 }).expect(200);
      const stored = (await rows())[0];
      assert.equal(history.body.result.length, 1);
      assert.equal(history.body.result[0].srvModified, stored.srvModified);
      assert.equal(history.headers.etag, 'W/"' + stored.srvModified + '"');
      assert.equal(history.headers['last-modified'], new Date(stored.srvModified).toUTCString());
    });

    it('preserves API3 POST deduplication and addressed PUT/PATCH/delete/history shipping outcomes', async function () {
      await same('post', '/api/v3/treatments', submitted(), 200);
      await same('put', '/api/v3/treatments/same-treatment', submitted({ extension: { retained: 1 } }), 200);
      await same('patch', '/api/v3/treatments/same-treatment', { carbs: 12, extension: { added: 2 } }, 200);
      assert.equal((await rows())[0].modifiedBy, 'Current Exact Name');
      assert.equal((await rows())[0].carbs, 12);
      await same('patch', '/api/v3/treatments/same-treatment', { carbs: null }, 200);
      assert(!('carbs' in (await rows())[0]), 'a null number is removed');
      await same('get', '/api/v3/treatments/history/' + BASE, undefined, 200);
      await same('delete', '/api/v3/treatments/same-treatment', undefined, 200);
      assert.equal((await rows())[0].isValid, false);
      await same('get', '/api/v3/treatments/same-treatment', undefined, 410);
      await same('delete', '/api/v3/treatments/same-treatment?permanent=true', undefined, 200);
      await same('get', '/api/v3/treatments/same-treatment', undefined, 404);
      await same('post', '/api/v3/treatments', submitted({ identifier: 'new-treatment' }), 201);
      await same('post', '/api/v3/treatments', [submitted()], 400);
    });

    it('preserves identifier collision and failed immutable/date preconditions without writes', async function () {
      await seed([treatment(), treatment({ _id: oid('second'), identifier: 'held-treatment' })]);
      const before = await rows();
      await same('patch', '/api/v3/treatments/same-treatment', { identifier: 'held-treatment' }, 409);
      await same('patch', '/api/v3/treatments/same-treatment', { identifier: 'unheld-treatment' }, 400);
      await same('put', '/api/v3/treatments/same-treatment', submitted(), 412,
        { 'If-Unmodified-Since': new Date(BASE - 1000).toUTCString() });
      assert.deepEqual(await rows(), before);
      assert.deepEqual(workers[0].events, []);
    });

    // Server-side current compatibility, not execution of a client binary.
    // These records deliberately use the same stable storage and semantic IDs
    // in both databases. Ignore only top-level server clock stamps: extension
    // members named _id/srvCreated/lastModified remain part of the comparison.
    const workflowDocument = doc => Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(doc)))
      .filter(([key]) => !['srvCreated', 'srvModified'].includes(key)));
    async function workflowRows () {
      const actual = await rows();
      const expected = await mongoCollection.find({}).sort({ identifier: 1 }).toArray();
      const ordered = docs => docs.map(workflowDocument).sort((a, b) => a.identifier.localeCompare(b.identifier));
      assert.deepEqual(ordered(actual), ordered(expected), 'whole stored documents, including IDs and nested metadata');
      assert.equal(actual.length, 1);
      assert.equal(actual[0]._id, SAME_ID);
      assert.equal(actual[0].identifier, 'same-treatment');
      return actual[0];
    }
    async function workflowRead (path, history = false) {
      const actual = await same('get', path, undefined, 200);
      const expected = await request(referenceApp).get(path).set('Accept', 'application/json').expect(200);
      const docs = reply => path.includes('/api/v3/') ? (history ? reply.body.result : [reply.body.result]) : reply.body;
      assert.deepEqual(docs(actual).map(workflowDocument), docs(expected).map(workflowDocument),
        'HTTP documents retain semantic identity and extension metadata');
      return docs(actual);
    }

    it('mixed-version edit workflow distinguishes omitted fields, nulls and replacement retries', async function () {
      await seed([treatment({ notes: 'remove-on-replace', extension: { stale: true } })]);
      const foreign = await rows(B);
      const replacement = { ...submitted({ carbs: 0, notes: null, nullableExtension: null, extension: {
        _id: 'nested-identity', srvCreated: 7, lastModified: 'extension-value',
        keep: false, remove: 'explicit-null', nested: { keep: 0, remove: 'explicit-null' }, list: [1, null]
      } }), _id: SAME_ID };
      await same('put', '/api/v2/treatments', replacement, 200);
      let stored = await workflowRows();
      // Legacy treatment preparation deliberately removes empty notes and
      // zero carbs (write-intent.js prepareTreatment), unlike extension data.
      assert.equal(Object.hasOwn(stored, 'notes'), false);
      assert.equal(Object.hasOwn(stored, 'carbs'), false);
      assert.equal(stored.nullableExtension, null, 'PUT stores an explicit extension null');
      assert.equal(stored.extension.stale, undefined, 'PUT removes omitted nested members');
      const patch = { extension: { remove: null, nested: { remove: null, added: false }, list: [] } };
      for (let retry = 0; retry < 2; retry++) {
        await same('patch', '/api/v3/treatments/same-treatment', patch, 200);
        stored = await workflowRows();
        assert.equal(stored.nullableExtension, null, 'PATCH keeps an omitted top-level extension null');
        assert.deepEqual(stored.extension, { _id: 'nested-identity', srvCreated: 7,
          lastModified: 'extension-value', keep: false, nested: { keep: 0, added: false }, list: [] });
        for (const version of [1, 2]) await workflowRead(`/api/v${version}/treatments`);
        await workflowRead('/api/v3/treatments/same-treatment');
        await workflowRead('/api/v3/treatments/history/' + (BASE - 1), true);
      }
      const whole = submitted({ carbs: 15, extension: { replaced: [null, false, 0] } });
      for (let retry = 0; retry < 2; retry++) {
        await same('put', '/api/v3/treatments/same-treatment', whole, 200);
        stored = await workflowRows();
        assert.equal(Object.hasOwn(stored, 'notes'), false, 'PUT removes omitted top-level fields');
        assert.equal(Object.hasOwn(stored, 'nullableExtension'), false);
        assert.deepEqual(stored.extension, whole.extension, 'PUT replaces the whole extension');
      }
      assert.deepEqual(await rows(B), foreign);
    });

    it('mixed-version edit workflow preserves failed conditionals and soft-delete history across retry', async function () {
      const foreign = await rows(B);
      await same('patch', '/api/v3/treatments/same-treatment', { notes: 'edited', extension: { nested: [null, 0, false] } }, 200);
      await workflowRows();
      const before = await rows();
      const expectedBefore = await mongoCollection.find({}).toArray();
      const eventsBefore = workers[0].events.length;
      await same('patch', '/api/v3/treatments/same-treatment', { notes: null }, 412,
        { 'If-Unmodified-Since': new Date(BASE - 1000).toUTCString() });
      assert.deepEqual(await rows(), before, 'failed PATCH cannot change even server stamps');
      assert.deepEqual(await mongoCollection.find({}).toArray(), expectedBefore);
      assert.equal(workers[0].events.length, eventsBefore);
      for (let retry = 0; retry < 2; retry++) {
        await same('delete', '/api/v3/treatments/same-treatment', undefined, 200);
        const stored = await workflowRows();
        assert.equal(stored.isValid, false);
        assert.equal(stored.notes, 'edited');
        assert.deepEqual(stored.extension, { nested: [null, 0, false] });
        await same('get', '/api/v3/treatments/same-treatment', undefined, 410);
        const history = await workflowRead('/api/v3/treatments/history/' + (BASE - 1), true);
        assert.equal(history.length, 1);
        assert.equal(history[0].isValid, false, 'incremental readers receive the tombstone');
      }
      assert.deepEqual(await rows(B), foreign);
    });

    it('bounds the shared edit corpus with explicit PostgreSQL nonrepresentable-text refusals', async function () {
      // postgres-entries-write.js jsonValue rejects U+0000 and unpaired
      // surrogates: PostgreSQL JSONB cannot represent them. This is an explicit
      // preview refusal, not a Mongo-equivalent response or a normalized value.
      for (const text of ['synthetic\u0000extension', 'synthetic\ud800extension']) {
        await seed();
        const before = await rows();
        const foreign = await rows(B);
        const doc = { extension: { text } };
        await request(referenceApp).patch('/api/v3/treatments/same-treatment').send(doc).expect(200);
        const refusal = await http('patch', '/api/v3/treatments/same-treatment').send(doc).expect(400);
        assert.deepEqual(refusal.body, { status: 400, message: 'Document cannot be represented by this storage' });
        assert.deepEqual(await rows(), before);
        assert.deepEqual(await rows(B), foreign);
        assert.deepEqual(workers[0].events, []);
        const reference = await mongoCollection.findOne({ identifier: 'same-treatment' });
        // BSON replaces an unpaired surrogate with U+FFFD; Mongo's accepted
        // wire value is observed separately instead of equating it to PG.
        assert.equal(reference.extension.text, text.includes('\u0000') ? text : 'synthetic\ufffdextension');
      }
    });

    it('recovers concurrent duplicate identifier uploads across workers without extra rows', async function () {
      await seed([]);
      const responses = await Promise.all([0, 1].map(worker =>
        http('post', '/api/v3/treatments', { worker }).send(submitted()).expect(res => {
          assert.ok([200, 201].includes(res.status), 'successful insert or shipping deduplication');
        })));
      assert.ok(responses.some(res => res.status === 201));
      assert.equal((await rows()).length, 1);
      assert.equal((await rows())[0].identifier, 'same-treatment');
      assert.equal((await rows(B)).length, 0);
    });

    it('uses version-specific credential carriers after domain parsing without storing secrets', async function () {
      await seed([]);
      for (const version of [1, 2]) {
        const response = await http('post', `/api/v${version}/treatments`, { credential: null }).send([
          submitted({ identifier: 'carrier-' + version, token: tokens[0] })
        ]).expect(200);
        assert.equal(response.body[0].token, undefined);
      }
      assert.ok((await rows()).every(doc => !Object.hasOwn(doc, 'token') && !Object.hasOwn(doc, 'secret')));
      const before = await rows();
      await http('post', '/api/v3/treatments?token=' + tokens[0], { credential: null }).send(submitted()).expect(401);
      assert.deepEqual(await rows(), before);
    });

    // record-identity-parity, retired-layout-test-arms-deleted: the string twin of the ObjectId (typed twins) is gone.
    it('legacy delete by query and ID removes the ObjectId record and retains missing results', async function () {
      const hex = '65a1b2c3d4e5f60718293a4b';
      await seed([treatment({ _id: new ObjectId(hex), identifier: 'object' })]);
      await same('delete', '/api/v1/treatments/' + hex, undefined, 200);
      assert.equal((await rows()).length, 0);
      await seed();
      await same('delete', '/api/v2/treatments?find[eventType]=Carb%20Correction', undefined, 200);
      assert.equal((await rows()).length, 0);
    });

    it('isolates overlapping identifiers and writes across workers and physical RLS sessions', async function () {
      const foreign = await rows(B);
      await http('patch', '/api/v3/treatments/same-treatment', { worker: 0 }).send({ carbs: 21 }).expect(200);
      await http('patch', '/api/v3/treatments/same-treatment', { worker: 1, tenant: B }).send({ carbs: 31 }).expect(200);
      assert.equal((await http('get', '/api/v3/treatments/same-treatment', { worker: 1 }).expect(200)).body.result.carbs, 21);
      assert.equal((await http('get', '/api/v3/treatments/same-treatment', { tenant: B }).expect(200)).body.result.carbs, 31);
      assert.equal(foreign[0].carbs, 902);
      await http('get', '/api/v1/treatments', { tenant: B, credential: jwt[0] }).expect(401);
      await assert.rejects(async () => workers[0].connection.query(`SELECT * FROM ${treatmentsView}`), /tenant/);
      const excluded = await scope.withTenant(A, () => workers[0].connection.query(
        `SELECT doc FROM ${treatmentsView} WHERE tenant_id = $1`, [B]));
      assert.equal(excluded.rowCount, 0);
      const conn = workers[0].connection;
      const { tenantKey } = storageKeys.functions();
      const binding = await scope.withTenant(B, () => conn.query('SELECT ' + tenantKey + '() AS id'));
      const sql = `INSERT INTO nightscout.treatments_rows (tenant, object_id) VALUES ($1, $2)`;
      const params = [binding.rows[0].id, require('../lib/storage/lean-clinical-codec').encodeId(oid('foreign-write'))];
      await assert.rejects(scope.withTenant(A, () => conn.query(sql, params)), error => error.code === '42501');
    });

    it('consults current persisted grants and exact subject names after JWT issuance, never anonymous writes', async function () {
      await displayName('Renamed Exact Subject');
      await http('patch', '/api/v3/treatments/same-treatment', { worker: 1 }).send({ carbs: 30 }).expect(200);
      assert.equal((await rows())[0].modifiedBy, 'Renamed Exact Subject');
      await grants(['api:treatments:read']);
      const before = await rows();
      for (const worker of [0, 1]) for (const version of [1, 2, 3]) {
        const denied = version === 3 ? 403 : 401;
        await http('post', `/api/v${version}/treatments`, { worker }).send(submitted()).expect(denied);
        await http('post', `/api/v${version}/treatments`, { worker, credential: null }).send(submitted()).expect(denied);
        await http('post', `/api/v${version}/treatments`, { worker, credential: 'invalid' }).send(submitted()).expect(401);
      }
      assert.deepEqual(await rows(), before);
      await grants(GRANTS);
      await displayName(null);
      await http('patch', '/api/v3/treatments/same-treatment').send({ carbs: 40 }).expect(401);
      await seed();
      const root = await request(workers[0].server).patch('/api/v3/treatments/same-treatment')
        .set('Host', 'one.example.test').set('api-secret', hash(roots[0])).send({ carbs: 40 }).expect(200);
      assert.equal(root.body.status, 200);
      assert.equal((await rows())[0].modifiedBy, undefined);
    });

    it('rolls back failures without any committed-change notification and publishes only committed data', async function () {
      const connection = workers[0].connection;
      const original = connection.transaction;
      const before = await rows();
      connection.transaction = fn => original(async () => { await fn(); throw new Error('synthetic post-write failure'); });
      try {
        await http('patch', '/api/v3/treatments/same-treatment').send({ carbs: 41 }).expect(500);
        await http('put', '/api/v1/treatments').send({ ...submitted({ carbs: 42 }), _id: SAME_ID }).expect(500);
        await http('post', '/api/v2/treatments').send(submitted({ preBolus: 15, carbs: 30 })).expect(500);
        assert.deepEqual(await rows(), before);
        assert.deepEqual(workers[0].events, []);
      } finally { connection.transaction = original; }
      await http('patch', '/api/v3/treatments/same-treatment').send({ carbs: 43 }).expect(200);
      for (const visible of await Promise.all(workers[0].visible)) assert.equal(visible[0].carbs, 43);
    });

    it('BF-256: a pre-bolus record that failed leaves the stored treatment announced alone, and the error replied', async function () {
      await seed([]);
      const connection = workers[0].connection;
      const original = connection.transaction;
      let calls = 0;
      connection.transaction = fn => (++calls === 1 ? original(fn) : Promise.reject(new Error('synthetic pre-bolus failure')));
      let res;
      try {
        res = await http('post', '/api/v2/treatments').send(submitted({ identifier: 'main-stored', preBolus: 15, carbs: 30 }));
      } finally { connection.transaction = original; }
      assert.equal(res.status, 500);
      const stored = await rows();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].identifier, 'main-stored');
      const named = workers[0].events.filter(e => e.tenant === A);
      const updates = named.filter(e => e.event === 'data-update');
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0].value.changes.map(c => c.identifier), ['main-stored']);
      assert.equal(named.filter(e => e.event === 'data-received').length, 1);
    });

    it('maps only submitted nonrepresentability and known outages, preserving internal faults as 500', async function () {
      const before = await rows();
      for (const version of [1, 2, 3]) {
        await http('post', `/api/v${version}/treatments`).send(submitted({ text: '\0' })).expect(400);
      }
      assert.deepEqual(await rows(), before);
      assert.deepEqual(workers[0].events, []);
      const connection = workers[0].connection;
      const original = connection.transaction;
      for (const [error, status] of [
        [Object.assign(new Error('synthetic unavailable'), { code: 'ECONNRESET' }), 503],
        [Object.assign(new TypeError('stored unsupported shape'), { unsupported: true }), 500]
      ]) {
        connection.transaction = async () => { throw error; };
        try {
          await http('put', '/api/v1/treatments').send({ ...submitted(), _id: SAME_ID }).expect(status);
          await http('delete', '/api/v2/treatments/' + SAME_ID).expect(status);
          await http('patch', '/api/v3/treatments/same-treatment').send({ carbs: 44 }).expect(status);
        } finally { connection.transaction = original; }
      }
      const authority = workers[0].authority;
      const snapshot = authority.subjectAuthorizationSnapshot;
      let authorityFailures = 0;
      authority.subjectAuthorizationSnapshot = async () => { authorityFailures++; throw new Error('synthetic authority unavailable'); };
      try {
        await http('put', '/api/v2/treatments').send(submitted()).expect(503);
        await http('patch', '/api/v3/treatments/same-treatment').send({ carbs: 44 }).expect(503);
        assert.equal(authorityFailures, 2, 'CURRENT_AUTHORITY_FAULT_EXERCISED_FOR_BOTH_WRITE_PATHS');
      } finally { authority.subjectAuthorizationSnapshot = snapshot; }
      assert.deepEqual(await rows(), before);
      assert.deepEqual(workers[0].events, []);
    });

    // Delta review D2 (C4(5), decision commit-unknown-503, C4(8)): a label
    // the storage cannot hold (SQLSTATE 54000) in the third chunk of a v1
    // array, after two chunks committed, is a partly stored batch: 503
    // STORAGE_COMMIT_UNKNOWN with Retry-After, so the client resends. The 400
    // applies only when nothing was committed (one chunk).
    it('answers a later-chunk 54000 after committed chunks with 503 STORAGE_COMMIT_UNKNOWN; a one-chunk refusal stays 400', async function () {
      const long = crypto.randomBytes(1500).toString('hex');
      const batch = (n, marker, bad) => Array.from({ length: n }, (_, i) => ({ created_at: new Date(BASE + 3600000 + i * 60000).toISOString(),
        eventType: i === bad ? long : 'Note', notes: marker + '-' + i, enteredBy: marker, app: 'synthetic' }));
      const stored = async marker => (await rows()).filter(row => row.enteredBy === marker).length;
      const partly = await http('post', '/api/v1/treatments').send(batch(120, 'd2-chunks', 110));
      assert.equal(partly.status, 503, partly.text);
      assert.deepEqual(partly.body, { error: 'STORAGE_COMMIT_UNKNOWN' });
      assert.ok(Number(partly.headers['retry-after']) >= 1 && Number(partly.headers['retry-after']) <= 2 * 1);
      assert.equal(await stored('d2-chunks'), 100, 'the two older chunks committed');
      const single = await http('post', '/api/v1/treatments').send(batch(10, 'd2-single', 5)).expect(400);
      assert.deepEqual(single.body, { status: 400, message: 'Document cannot be represented by this storage' });
      assert.equal(await stored('d2-single'), 0);
    });
  });
