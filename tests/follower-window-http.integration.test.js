'use strict';

// Header-authenticated count-only v1 treatments and device-status reads over
// the actual preview route graph on PostgreSQL, compared with (1) the same
// graph with the page disabled, which reads the whole cache window, and (2)
// the shipping v1 handlers over MongoDB with the same private cache
// acquisition. Only deployment composition and provider I/O are fixtures.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Client } = require('pg');
const { MongoClient, ObjectId } = require('mongodb');
const express = require('express'), request = require('supertest'), shiro = require('shiro-trie');
const scope = require('../lib/storage/tenant-scope');
const connect = require('../lib/storage/postgres-connection');
const previewWith = require('./fixtures/preview-domains-environment');
const postgresDomains = require('../lib/server/serve/postgres-domains');
const environment = require('../lib/server/tenant-app/environment');
const snapshot = require('../lib/server/tenant-app/snapshot');
const { run } = require('../lib/migrations/postgres');
const dataAccess = require('../lib/server/tenant-app/data-access');
const { createTenantApp } = require('../lib/server/tenant-app');
const authentication = require('../lib/api3/tenant-authentication');
const { encodeDocument } = require('../lib/storage/postgres-identity');
const { grant, withTenant } = require('./fixtures/tenant-insertion-grants');
const writeClock = require('./fixtures/native-write-clock');
const days = require('../lib/storage/devicestatus-days');
const { upsertLean } = require('./fixtures/lean-seed');
const { optInSuite } = require('./support/opt-in');

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222',
  EMPTY = '33333333-3333-4333-8333-333333333333';
const TENANTS = [A, B, EMPTY];
const HOSTS = { [A]: 'a.example.test', [B]: 'b.example.test', [EMPTY]: 'c.example.test' };
const SUBJECT = '000000000000000000000001';
const domains = ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity'];
const GRANTS = domains.flatMap(d => ['read', 'create', 'update', 'delete'].map(a => 'api:' + d + ':' + a));
const hash = value => crypto.createHash('sha1').update(value).digest('hex');
// record-identity-parity: treatments and device status hold ObjectIds only; stable synthetic ones by name.
const oid = name => new ObjectId(hash(String(name)).slice(0, 24));
const hex = name => oid(name).toHexString();
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const walk = node => [node, ...(node.Plans || []).flatMap(walk)];

optInSuite(process.env.NS_FOLLOWER_WINDOW_HTTP_TEST === '1' &&
  !!process.env.NS_TEST_POSTGRES_ADMIN_URI && !!process.env.CUSTOMCONNSTR_mongo,
'NS_FOLLOWER_WINDOW_HTTP_TEST=1 with disposable PostgreSQL and MongoDB')(
  'count-only v1 treatments and device status: bounded page HTTP differential', function () {
    this.timeout(120000);
    const name = 'fw_' + crypto.randomBytes(6).toString('hex');
    const auth = name + '_auth', role = name + '_app';
    // Treatments are lean-only and device status is sealed (C3(3)): both are keyed by the storage keys.
    const keys = name + '_keys';
    const namespaces = { ...Object.fromEntries(domains.map(d => [d, name + '_' + d])), storageKeys: keys };
    const table = { treatments: `"${name}_treatments".treatments_rows`, devicestatus: `"${name}_devicestatus".devicestatus` };
    const lean = { domain: 'treatments', namespace: namespaces.treatments, storageKeysNamespace: keys };
    const local = require('./fixtures/local-data-credentials').memory();
    const roots = Object.fromEntries(TENANTS.map(t => [t, crypto.randomBytes(24).toString('hex')]));
    // Two days of device status: the window ends after every sealed day (72 h hot horizon).
    // The api's one storage environment (fixtures/preview-domains-environment.js).
    const storageEnvironment = settings => build => { const env = build({ extendedSettings: { devicestatus: { days: 2 } } }); Object.assign(env.settings, settings); return env; };
    let mode, admin, connection, authority, mongo, app, control, denormalized, reference, emptyReference, versions;
    let seen = [];
    let now;
    const iso = offset => new Date(now + offset).toISOString();

    // Requests use the live clock. Other corpus suites can run for minutes
    // between registration and execution, aging the fixture past a window edge.
    beforeEach(() => { now = Date.now(); });

    function referenceApp (suffix) {
      const env = storageEnvironment()(environment);
      env.treatments_collection = name + suffix + '_treatments';
      env.devicestatus_collection = name + suffix + '_devicestatus';
      const db = mongo.db();
      const ctx = { bus: new EventEmitter(), store: { db, collection: n => db.collection(n), ensureIndexes () {} },
        ddata: require('../lib/data/ddata')(), purifier: require('../lib/server/purifier')({}, {}),
        authorization: require('../lib/server/tenant-app/legacy-authorization')(),
        wares: require('../lib/middleware')(env) };
      require('./fixtures/storage-ports')(ctx, env);
      ctx.cache = require('../lib/server/cache')(env, ctx);
      ctx.treatments = require('../lib/server/treatments')(env, ctx);
      ctx.devicestatus = require('../lib/server/devicestatus')(env, ctx);
      const unused = { list (query, done) { done(null, []); }, last (done) { done(null, []); } };
      const frames = snapshot({ tenant: A, env, language: require('../lib/language')(),
        ports: { ...Object.fromEntries(['entries', 'activity', 'profile', 'food'].map(l => [l, { tenant: A, store: unused }])),
          treatments: { tenant: A, store: ctx.treatments }, devicestatus: { tenant: A, store: ctx.devicestatus },
          stats: { tenant: A, read: async () => ({ dataSize: 0, indexSize: 0 }) } } });
      const v1 = require('../lib/api')(env, ctx, { domains: ['treatments', 'devicestatus'], apiEnabled: true });
      const server = express();
      server.use((req, res, next) => {
        const grants = shiro.new();
        GRANTS.forEach(item => grants.add(item));
        authentication.bind(req, { shiros: [grants], subject: { name: 'synthetic' } });
        req.tenantAuthenticate = async () => ({ tenant: A, principal: SUBJECT, consumer: 'api' });
        scope.withTenant(A, next);
      });
      // The private acquisition every tenant request makes, over MongoDB.
      server.use(async (req, res, next) => {
        try {
          const logical = /^\/api\/v1\/(treatments|devicestatus)/.exec(req.path)[1];
          const frame = await frames.loadRaw(logical);
          Object.assign(ctx, { cache: frame.cache, ddata: frame.ddata });
          next();
        } catch (error) { next(error); }
      });
      server.use('/api/v1', v1);
      return { server, env, collections: { treatments: db.collection(env.treatments_collection), devicestatus: db.collection(env.devicestatus_collection) } };
    }

    const call = (target, tenant, path, headers = {}) => {
      let test = request(target).get(path).set('Accept', 'application/json');
      if (target !== reference.server && target !== emptyReference.server) {
        test = test.set('Host', HOSTS[tenant]).set('api-secret', hash(roots[tenant]));
      }
      for (const [key, value] of Object.entries(headers)) test = test.set(key, value);
      return test;
    };

    // The page, the whole-window read and MongoDB give one answer.
    async function same (path, { tenant = A, headers, status, tieOrder = true, targets = { app, control } } = {}) {
      const expected = await call(tenant === EMPTY ? emptyReference.server : reference.server, tenant, path, headers);
      const whole = await call(targets.control, tenant, path, headers);
      seen = [];
      const actual = await call(targets.app, tenant, path, headers);
      const statements = seen.slice();
      if (status !== undefined) assert.equal(actual.status, status, path);
      assert.equal(actual.status, whole.status, 'status as the whole-window read ' + path);
      assert.equal(actual.text, whole.text, 'representation as the whole-window read ' + path);
      for (const header of ['last-modified', 'content-type', 'etag']) {
        assert.equal(actual.headers[header], whole.headers[header], header + ' ' + path);
      }
      assert.equal(actual.status, expected.status, 'status as MongoDB ' + path);
      assert.equal(actual.headers['last-modified'], expected.headers['last-modified'], 'Last-Modified as MongoDB ' + path);
      const order = docs => tieOrder || !Array.isArray(docs) ? docs
        : docs.slice().sort((a, b) => (b.mills || 0) - (a.mills || 0) || String(a._id).localeCompare(String(b._id)));
      assert.deepEqual(order(actual.body), order(expected.body), 'body as MongoDB ' + path);
      return { actual, statements };
    }

    async function seed (logical, docs, { tenant = A, other = [] } = {}) {
      await admin.query(`DELETE FROM ${table[logical]}`);
      if (logical === 'devicestatus') await admin.query(`TRUNCATE "${name}_devicestatus".devicestatus_days`);
      for (const [target, list] of [[tenant, docs], [B, other]]) {
        if (logical === 'treatments') {
          if (list.length) await withTenant(admin, target, () => upsertLean(admin, lean, list));
          continue;
        }
        await withTenant(admin, target, async () => {
          for (const doc of list) {
            const row = encodeDocument({ ...doc });
            await admin.query(`INSERT INTO ${table[logical]} (tenant_id,id_kind,doc) VALUES ($1,$2,$3)`, [target, row.id_kind, row.doc]);
          }
        });
      }
      await reference.collections[logical].deleteMany({});
      if (docs.length) await reference.collections[logical].insertMany(docs.map(doc => ({ ...doc })));
    }

    const usedPage = statements => statements.some(text => /WITH exception AS MATERIALIZED/.test(text));
    // The whole-window read of a lean treatment selects typed rows of treatments_rows.
    const usedWhole = (statements, logical) => statements.some(text => !/WITH exception AS MATERIALIZED/.test(text) &&
      (logical === 'devicestatus' ? text.includes('."devicestatus"') && /^SELECT id_kind, doc/.test(text)
        : text.includes('FROM "' + namespaces.treatments + '".treatments_rows') && /^SELECT id_kind, lean_object_id/.test(text)));

    async function examined (read, relation) {
      const result = await scope.withTenant(A, () => connection.withTenant(A, () =>
        connection.rawQuery('EXPLAIN (ANALYZE, FORMAT JSON) ' + read.text, read.params)));
      // Hot device-status rows are read through their day partitions.
      const nodes = walk(result.rows[0]['QUERY PLAN'][0].Plan).filter(node => relation.some(name => node['Relation Name'] === name ||
        (name === 'devicestatus_rows' && node['Relation Name']?.startsWith('devicestatus_rows_'))));
      assert(nodes.length, 'the plan reads ' + relation);
      const sum = list => list.reduce((total, node) => total + node['Actual Loops'] *
        (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0) + (node['Rows Removed by Index Recheck'] || 0)), 0);
      // Rows examined by one arm (CTE) of the page statement, when it has that arm.
      const arm = name => {
        const root = walk(result.rows[0]['QUERY PLAN'][0].Plan).find(node => node['Subplan Name'] === 'CTE ' + name);
        return root ? sum(walk(root).filter(node => nodes.includes(node))) : undefined;
      };
      return { rows: sum(nodes), arms: { exception: arm('exception'), page: arm('page') },
        indexes: [...new Set(nodes.map(node => node['Index Name']).filter(Boolean))] };
    }

    before(async () => {
      mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
      const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
      admin = new Client({ connectionString: uri }); await admin.connect();
      mongo = new MongoClient(process.env.CUSTOMCONNSTR_mongo); await mongo.connect();
      versions = { postgres: (await admin.query('SHOW server_version')).rows[0].server_version,
        mongodb: (await mongo.db().admin().serverInfo()).version };
      console.log('FOLLOWER_WINDOW_SERVERS ' + JSON.stringify(versions));
      const config = { domains, legacyEnabled: true, contextEnabled: true, socketForwarding: {},
        bindings: new Map(TENANTS.map(t => [t, {}])), namespaces };
      const catalogues = postgresDomains.cataloguesFor(config);
      await run('up', { direct: true, connectionString: uri, namespace: keys, catalogue: require('../lib/storage/lean-storage-keys').catalogue });
      const bound = d => ['entries', 'treatments', 'devicestatus'].includes(d) ? { storageKeysNamespace: keys } : {};
      for (const d of domains) await run('up', { direct: true, connectionString: uri, namespace: namespaces[d], catalogue: catalogues[d], ...bound(d) });
      await run('up', { direct: true, connectionString: uri, namespace: auth, catalogue: require('../lib/tenant-authorization/postgres-candidate.json') });
      const secret = crypto.randomBytes(24).toString('hex');
      await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${secret}'`);
      for (const d of domains) {
        await admin.query(`GRANT USAGE ON SCHEMA "${namespaces[d]}" TO "${role}"`);
        await grant(admin, { namespace: namespaces[d], role, domain: d, catalogue: catalogues[d], ...bound(d) });
      }
      await admin.query(`GRANT USAGE ON SCHEMA "${auth}" TO "${role}"`);
      await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${auth}" TO "${role}"`);
      for (const tenant of TENANTS) {
        await admin.query(`INSERT INTO "${auth}".tenant_authorization_config VALUES ($1, ARRAY['denied'])`, [tenant]);
        await admin.query(`INSERT INTO "${auth}".tenant_authorization_subjects (tenant_id,subject_id,display_name) VALUES ($1,$2,'synthetic')`, [tenant, SUBJECT]);
        await admin.query(`INSERT INTO "${auth}".tenant_authorization_roles VALUES ($1,'writer',$2)`, [tenant, GRANTS]);
        await admin.query(`INSERT INTO "${auth}".tenant_authorization_subject_roles VALUES ($1,$2,'writer')`, [tenant, SUBJECT]);
        local.set(tenant, { root: roots[tenant], subjects: [{ subjectId: SUBJECT, tokenPrefix: 'synthetic' }] });
      }
      await writeClock.provision(admin, { connectionString: uri, namespace: name + '_clock', role, tenants: TENANTS });
      const login = new URL(uri); login.username = role; login.password = secret;
      connection = await connect({ connectionString: login.toString(), max: 1 });
      const query = connection.query.bind(connection);
      connection.rawQuery = query;
      connection.query = async (...args) => {
        const input = args[0];
        seen.push(typeof input === 'string' ? input : input.text);
        seen.params = seen.params || [];
        seen.params.push(args[1] || input.values);
        return query(...args);
      };
      authority = await require('../lib/tenant-authorization/postgres')({ connectionString: login.toString(), namespace: auth, connection });
      const options = { config, connection: require('../lib/storage/postgres-write-clock')(connection, name + '_clock'), exchange: async () => null };
      // Control: the same graph without the page, so the cache reads its whole window.
      const whole = source => source.replace(': rawCache ? windowPage(rawCache, query) : undefined;', ': undefined;');
      const graph = await previewWith(storageEnvironment())(options), wholeGraph = await previewWith(storageEnvironment(), whole)(options);
      // The same pair for a deployment that de-normalizes dates (a frozen environment is not switched in place).
      const denormal = { deNormalizeDates: true };
      const denormalGraph = await previewWith(storageEnvironment(denormal))(options), denormalWhole = await previewWith(storageEnvironment(denormal), whole)(options);
      const access = dataAccess({ authority, readConnection: connection, secrets: local.verifier,
        verifierContext: async tenant => ({ tenant, principal: 'verifier', consumer: 'api' }), collections: domains, legacyCollections: domains });
      const unavailable = async () => { throw new Error('owner service outside fixture'); };
      const tenantApp = legacyRouter => createTenantApp({
        resolver: { resolve: async req => Object.keys(HOSTS).find(t => HOSTS[t] === req.hostname) },
        verifyCredential: unavailable, authorizeRequest: unavailable,
        tenantSettings: { read: unavailable, replace: unavailable, rollback: unavailable },
        subjectPolicy: { read: unavailable, replace: unavailable }, dataRouter: express.Router(), legacyRouter, dataAccess: access,
        operationWindow: { run: async (tenant, fn) => scope.withTenant(tenant, fn) } });
      app = tenantApp(graph.legacyRouter);
      control = tenantApp(wholeGraph.legacyRouter);
      denormalized = { app: tenantApp(denormalGraph.legacyRouter), control: tenantApp(denormalWhole.legacyRouter) };
      reference = referenceApp('_a');
      emptyReference = referenceApp('_empty');
      for (const collection of Object.values(reference.collections)) await collection.createIndex({ created_at: 1 });
    });

    after(async () => {
      try {
        if (connection) await connection.end();
        if (authority) await authority.close();
        if (mongo) {
          for (const lab of [reference, emptyReference]) for (const collection of Object.values(lab?.collections || {})) await collection.drop().catch(() => {});
          await mongo.close();
        }
        if (admin) {
          for (const schema of [...Object.values(namespaces), auth, name + '_clock', keys]) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          await admin.query(`DROP ROLE IF EXISTS "${role}"`);
          await admin.end();
        }
      } finally { scope.setTenancyMode(mode); }
    });

    const note = (id, offset, extra = {}) => ({ _id: oid(id), eventType: 'Note', notes: id, created_at: iso(offset), ...extra });
    const status = (id, offset, extra = {}) => ({ _id: oid(id), device: 'synthetic', uploaderBattery: 50, created_at: iso(offset), ...extra });
    const counts = ['', '?count=', '?count=1', '?count=3', '?count=10', '?count=24', '?count=25', '?count=200'];
    // Spellings the handlers read in their own way; these keep the whole window.
    const spellings = ['?count=0', '?count=010', '?count=1e1', '?count=-5', '?count=%205', '?count=abc', '?count=2&count=3'];

    for (const [logical, make] of [['treatments', note], ['devicestatus', status]]) {
      const path = '/api/v1/' + logical + '.json';

      it(logical + ': ordinary rows, every count, another tenant with the same ids, and an empty tenant', async () => {
        const docs = Array.from({ length: 24 }, (_, i) => make('row-' + i, -(i + 1) * 17 * MIN));
        docs.push({ ...make('unused', 0), _id: new ObjectId('5f0000000000000000000001'), created_at: iso(-3 * MIN) });
        await seed(logical, docs, { other: [make('row-0', -5 * MIN, { notes: 'other tenant', uploaderBattery: 1 })] });
        for (const count of counts) {
          const { actual, statements } = await same(path + count, { status: 200 });
          assert(usedPage(statements), 'the page statement answered ' + count);
          const asked = Number(count.split('=')[1]) || (logical === 'treatments' ? 100 : 10);
          assert.equal(actual.body.length, Math.min(asked, 25));
          // With fewer rows than the count the handler reads storage itself, as before.
          if (asked <= 25) assert(!usedWhole(statements, logical), 'no whole-window read for ' + count);
        }
        for (const count of spellings) {
          const { statements } = await same(path + count);
          assert(!usedPage(statements), 'the handler keeps its own reading of ' + count);
        }
        const other = await call(app, B, path + '?count=5').expect(200);
        assert.equal(other.body.length, 1);
        assert.equal(other.text, (await call(control, B, path + '?count=5')).text);
        const { actual } = await same(path + '?count=5', { tenant: EMPTY, status: 200 });
        assert.deepEqual(actual.body, []);
      });

      it(logical + ': equal times inside the page and across its boundary', async () => {
        const tied = iso(-40 * MIN);
        const docs = [make('newest', -10 * MIN), make('tie-c', 0, { created_at: tied }), make('tie-b', 0, { created_at: tied }),
          make('tie-a', 0, { created_at: tied }), make('older', -90 * MIN), make('oldest', -120 * MIN)];
        await seed(logical, docs);
        // Equal times order by ObjectId.
        const ids = ['newest', ...['tie-a', 'tie-b', 'tie-c'].map(hex).sort(), ...['older', 'oldest'].map(hex)];
        for (const count of [1, 2, 3, 4, 5, 6]) {
          const address = path + '?count=' + count;
          const whole = await call(control, A, address).expect(200);
          seen = [];
          const actual = await call(app, A, address).expect(200);
          assert.equal(actual.text, whole.text);
          assert.deepEqual(actual.body.map(row => row._id), ids.slice(0, count).map(id => id.length === 24 ? id : hex(id)));
          assert(usedPage(seen) && !usedWhole(seen, logical));
          // Compare complete tied cohorts with the single-site records.
          if (count === 1 || count >= 4) await same(address, { status: 200, tieOrder: false });
        }
        // devicestatus-created-at-canonical, C3(3): a stored device status and a lean treatment have only the
        // canonical created_at, so the same instant cannot be written three ways (that arm is retired).
      });

      it(logical + ': timestamps and mills the event index cannot order', async () => {
        const day = iso(-2 * HOUR).slice(0, 10);
        const base = [make('plain-1', -20 * MIN), make('plain-2', -50 * MIN), make('plain-3', -80 * MIN), make('plain-4', -110 * MIN)];
        const cases = {
          'own mills, newest': make('x', -100 * MIN, { mills: now - MIN }),
          'own mills, oldest in the window': make('x', -15 * MIN, { mills: now - 20 * HOUR }),
          'own mills, expired': make('x', -15 * MIN, { mills: now - 5 * DAY }),
          'own mills, future': make('x', -15 * MIN, { mills: now + DAY }),
          'own mills as text': make('x', -100 * MIN, { mills: String(now - 30 * MIN) }),
          'own mills null with a date': make('x', -100 * MIN, { mills: null, date: now - 30 * MIN }),
          'own mills null': make('x', -100 * MIN, { mills: null }),
          'own mills not a number': make('x', -15 * MIN, { mills: 'soon' }),
          'own mills equal to a plain row': make('x', -100 * MIN, { mills: now - 50 * MIN }),
          'no zone': make('x', 0, { created_at: iso(-35 * MIN).replace('Z', '') }),
          'space separator': make('x', 0, { created_at: iso(-35 * MIN).replace('T', ' ') }),
          'offset without a colon': make('x', 0, { created_at: iso(-35 * MIN).replace('Z', '+0000') }),
          'four fraction digits': make('x', 0, { created_at: iso(-35 * MIN).replace('Z', '4Z') }),
          'not a time': make('x', 0, { created_at: day + 'Tnoon' }),
          'not a time, with a date': make('x', 0, { created_at: day + 'Tnoon', date: now - 30 * MIN }),
          'no fraction': make('x', 0, { created_at: iso(-35 * MIN).replace(/\.\d{3}Z$/, 'Z') }),
          'offset, text inside the window': make('x', 0, { created_at: new Date(now - 35 * MIN + 2 * HOUR).toISOString().replace('Z', '+02:00') }),
          'offset, instant ahead of its text': make('x', 0, { created_at: new Date(now - 35 * MIN - 5 * HOUR).toISOString().replace('Z', '-05:00') }),
          'offset, text after the window, instant inside': make('x', 0, { created_at: new Date(now - 35 * MIN + 9 * HOUR).toISOString().replace('Z', '+09:00') }),
          'offset, instant after now, text inside': make('x', 0, { created_at: new Date(now - 6 * HOUR).toISOString().replace('Z', '-08:00') }),
          'future': make('x', 3 * HOUR),
          'number': make('x', 0, { created_at: now - 35 * MIN }),
          'array': make('x', 0, { created_at: [iso(-35 * MIN)] }),
          'deleted': make('x', -5 * MIN, { isValid: false }),
          'deleted, own mills': make('x', -100 * MIN, { mills: now - MIN, isValid: false }),
          'isValid true': make('x', -5 * MIN, { isValid: true })
        };
        // devicestatus-created-at-canonical, C3(3): a stored device status and a lean treatment have only the
        // canonical created_at, so the non-canonical timestamp arms are gone.
        const canonical = doc => typeof doc.created_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(doc.created_at);
        for (const label of Object.keys(cases)) if (!canonical(cases[label])) delete cases[label];
        // Q-S9b (recorded difference): a device status carrying its own mills orders by created_at in the
        // page, not by mills as the whole-window cache does, so those arms are gone as well.
        if (logical === 'devicestatus') for (const label of Object.keys(cases)) if (cases[label].mills != null) delete cases[label];
        const fallbacks = [];
        for (const [label, doc] of Object.entries(cases)) {
          await seed(logical, [...base, doc]);
          for (const count of [1, 2, 3, 5]) {
            // The whole-window read on PostgreSQL refuses an array timestamp
            // (500) where MongoDB answers; the page keeps that refusal.
            if (label === 'array') {
              const whole = await call(control, A, path + '?count=' + count), actual = await call(app, A, path + '?count=' + count);
              assert.deepEqual([actual.status, actual.text], [whole.status, whole.text]);
              continue;
            }
            const { statements } = await same(path + '?count=' + count).catch(error => { error.message = label + ': ' + error.message; throw error; });
            if (usedWhole(statements, logical) && count < 4 && !fallbacks.includes(label)) fallbacks.push(label);
          }
        }
        console.log('FOLLOWER_WINDOW_WHOLE_READS ' + JSON.stringify({ logical, cases: Object.keys(cases).length, wholeWindow: fallbacks }));
        assert.deepEqual(fallbacks, []);
        // More exceptions than the page: the whole window decides. Treatments only (Q-S9b: device status has no exceptions).
        if (logical === 'devicestatus') return;
        await seed(logical, [...base, ...Array.from({ length: 4 }, (_, i) => make('own-' + i, -100 * MIN, { mills: now - (i + 1) * 7 * MIN }))]);
        assert(usedWhole((await same(path + '?count=2')).statements, logical));
        assert(!usedWhole((await same(path + '?count=4')).statements, logical));
      });

      it(logical + ': Last-Modified, 304 and de-normalized dates', async () => {
        const docs = [make('plain-1', -20 * MIN, { utcOffset: 120 }), make('plain-2', -50 * MIN, { utcOffset: -300 }), make('plain-3', -80 * MIN)];
        await seed(logical, docs);
        const newest = new Date(now - 20 * MIN);
        for (const since of [new Date(newest.getTime() + MIN), newest, new Date(newest.getTime() - HOUR)]) {
          const { actual } = await same(path + '?count=2', { headers: { 'If-Modified-Since': since.toUTCString() } });
          if (logical === 'treatments') assert.equal(actual.status, since.getTime() >= newest.getTime() - 999 ? 304 : 200);
        }
        reference.env.settings.deNormalizeDates = true;
        try {
          const { actual } = await same(path + '?count=3', { status: 200, targets: denormalized });
          assert.equal(actual.body[0].created_at, new Date(now - 20 * MIN + 120 * MIN).toISOString().replace('Z', '+02:00'));
          assert.equal(Object.hasOwn(actual.body[0], 'utcOffset'), false);
        } finally { reference.env.settings.deNormalizeDates = false; }
      });
    }

    it('device status: sealed days stay with the whole-window read', async function () {
      const ns = `"${name}_devicestatus"`;
      // Tenant days seal UTC days before the day that holds (now - 72 h).
      const cutoff = Math.floor((now - require('../lib/storage/devicestatus-sealing').HOT_MS) / DAY) * DAY;
      const recent = Array.from({ length: 6 }, (_, i) => status('recent-' + i, -(i + 1) * 31 * MIN));
      // Cover three closed UTC days, the six newest sealed rows in the last
      // hour before the cutoff.
      const old = [1, 2, 3, 4, 5, 6, 25 * 6, 26 * 6, 49 * 6].map((tensBeforeCutoff, i) => ({
        _id: oid('old-' + i), device: 'synthetic', uploaderBattery: 40,
        created_at: new Date(cutoff - tensBeforeCutoff * 10 * MIN).toISOString(), openaps: { iob: { iob: i } }
      }));
      await seed('devicestatus', [...recent, ...old]);
      const sealAll = () => withTenant(admin, A, () => days.create({ connection: admin, namespace: name + '_devicestatus' }).sealTenant());
      assert.equal(await sealAll(), 9);
      const sealed = async () => (await admin.query(`SELECT COALESCE(sum(count),0)::int AS n FROM ${ns}.devicestatus_days`)).rows[0].n;
      assert.equal(await sealed(), 9);
      // Inside the window: one statement, unsealed rows only.
      for (const count of [1, 6]) {
        const { statements } = await same('/api/v1/devicestatus.json?count=' + count, { status: 200 });
        assert(usedPage(statements) && !usedWhole(statements, 'devicestatus'));
      }
      // A page longer than the window crosses into sealed days: the handler's
      // own storage read unions the sealed days, as before. The handler's
      // four-day query reaches them only when the cutoff is less than
      // four days back, i.e. before the last hour of a UTC day.
      if (cutoff - HOUR > now - 4 * DAY) {
        const crossing = await same('/api/v1/devicestatus.json?count=12', { status: 200 });
        assert.deepEqual(crossing.actual.body.map(doc => doc._id), [...recent, ...old.slice(0, 6)].map(doc => doc._id.toHexString()));
        assert.deepEqual(crossing.actual.body[8].openaps, { iob: { iob: 2 } });
      }

      // A window that starts before the newest day sealing may have closed is not paged.
      const port = require('../lib/server/tenant-app/devicestatus')({ connection, source: 'v1/internal', table: name + '_devicestatus.devicestatus',
        catalogue: require('../migrations/candidates/postgres-devicestatus-socket-order-v1.json'), bus: new EventEmitter(), env: storageEnvironment()(environment) });
      const read = from => scope.withTenant(A, () => connection.withTenant(A, () => port.storage.readFollowerWindow({ from, to: iso(0), count: 3 })));
      assert.equal(await read(new Date(cutoff - 1).toISOString()), null);
      assert.equal((await read(new Date(cutoff).toISOString())).docs.length, 3);
      // devicestatus-created-at-canonical, retired-layout-test-arms-deleted: the offset created_at
      // ('infinity' day) arm is gone; a stored device status has only the canonical created_at.
    });

    it('reads a page, not the window: rows examined and statements before and after', async () => {
      const report = { ...versions };
      for (const [logical, relation, spacing, window] of [['treatments', ['treatments_rows'], 375652, 60 * HOUR],
        ['devicestatus', ['devicestatus_rows', 'devicestatus_days'], 5 * MIN, 48 * HOUR]]) {
        await seed(logical, []);
        const rows = logical === 'treatments' ? 6900 : 2000;
        const at = i => new Date(now - 60000 - i * spacing).toISOString();
        for (const tenant of [A, B]) {
          if (logical === 'treatments') {
            const treatments = Array.from({ length: rows }, (_, i) => ({ _id: new ObjectId(i.toString(16).padStart(24, '0')), device: 'synthetic',
              eventType: 'Temp Basal', duration: 30, created_at: at(i) }));
            for (let from = 0; from < rows; from += 1000) await withTenant(admin, tenant, () => upsertLean(admin, lean, treatments.slice(from, from + 1000)));
            continue;
          }
          await withTenant(admin, tenant, () => admin.query(`INSERT INTO ${table[logical]} (tenant_id,id_kind,doc)
            SELECT $1,'objectid',jsonb_build_object('_id',lpad(to_hex(i),24,'0'),'device','synthetic','eventType','Temp Basal','duration',30,'created_at',
              to_char(to_timestamp(($2::bigint - 60000 - i::bigint*$3::bigint)/1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            FROM generate_series(0,$4::int) i`, [tenant, now, spacing, rows - 1]));
        }
        if (logical === 'devicestatus') await withTenant(admin, A, () => days.create({ connection: admin, namespace: name + '_devicestatus' }).sealTenant());
        await admin.query('ANALYZE ' + (logical === 'devicestatus' ? `"${name}_devicestatus".devicestatus_rows` : table[logical]));
        const inWindow = Math.floor((window - 60000) / spacing) + 1;
        report[logical] = { rowsPerTenant: rows, rowsInWindow: inWindow, pages: [] };
        for (const count of [1, 10, 100]) {
          const path = '/api/v1/' + logical + '.json?count=' + count;
          const measure = async target => {
            seen = []; seen.params = [];
            const response = await call(target, A, path).expect(200);
            const index = seen.findIndex(text => /^(SELECT id_kind, doc|SELECT id_kind, lean_object_id|WITH exception)/.test(text));
            assert(index >= 0, 'the clinical read ' + path);
            const reads = seen.filter(text => /^(SELECT id_kind, doc|SELECT id_kind, lean_object_id|WITH exception)/.test(text)).length;
            return { response, statements: seen.length, clinicalReads: reads,
              ...(await examined({ text: seen[index], params: seen.params[index] }, relation)) };
          };
          const before = await measure(control), after = await measure(app);
          assert.equal(after.response.text, before.response.text);
          assert.deepEqual(after.response.body.map(doc => doc._id), Array.from({ length: count }, (_, i) => i.toString(16).padStart(24, '0')));
          assert(before.rows >= inWindow, 'the whole-window read examined ' + before.rows);
          // Device status reads a page. The lean treatments page arm reads count rows and its last tie (C3(9));
          // its exception arm (extras ? 'mills') reads only rows that carry mills through the partial index
          // treatments_tenant_mills_time (C3 Open, admitted 2026-11-30; effect test, C7(3)): none in this
          // fixture, so the statement examines at most count + 1 rows, planned as the app login under RLS.
          assert(after.rows <= count + 1, 'the page examined ' + after.rows + ' for count=' + count);
          if (logical === 'treatments') assert.equal(after.arms.exception, 0, 'the mills exception arm examined ' + after.arms.exception + ' for count=' + count);
          assert.equal(after.statements, before.statements, 'statements per request');
          assert.equal(after.clinicalReads, 1);
          report[logical].pages.push({ count, before: { rowsExamined: before.rows, statements: before.statements, indexes: before.indexes },
            after: { rowsExamined: after.rows, arms: after.arms, statements: after.statements, indexes: after.indexes } });
        }
      }
      console.log('FOLLOWER_WINDOW_BOUND ' + JSON.stringify(report));
    });
  });
