'use strict';

// Realtime's resident window (C2(5) as amended 2026-11-30, A4; C3(9)) on
// PostgreSQL, read as a realtime login that inherits the window role.
//
// Equivalence oracle (kept gate): after every step the frame realtime builds
// from its resident window, brought up to date from the stamped tail, equals
// the frame of a fresh full window read at the same instant (a non-resident
// realtime projection over the same login), and the read is the one the step
// predicts (outcome and counted full-read reason). A second resident, checked
// against a full read on every read, reports no difference across the run.
// Writes go through the shipping storage writer and write clock, so the stamps
// and the delete stamp (C4(6)) are the writers' own.
//
// Effect test (kept gate, C3(9), C7(3)): pages per read for a dense looping
// tenant written time-major among 200 tenants, one loop cycle of live writes.
//
// Synthetic data only (NS_S1_LEVEL_TEST=1 with a disposable NS_TEST_POSTGRES_ADMIN_URI).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const createLab = require('./fixtures/s1-level-lab');
const { optInSuite } = require('./support/opt-in');
const { toObjectId } = require('./support/object-id');
const windowRead = require('../lib/server/realtime/window-read');
const windowRole = require('../lib/storage/realtime-window-role');
const { insertionGrants } = require('../lib/server/ordinary-deployment-grants');
const connect = require('../lib/storage/postgres-connection');
const durableReplay = require('../lib/storage/postgres-durable-replay');
const environment = require('../lib/server/tenant-app/environment');
const scope = require('../lib/storage/tenant-scope');
const dates = require('../lib/server/srv-dates');

const FRAME = windowRead.FRAME_DOMAINS;
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const iso = ms => new Date(ms).toISOString();
const PAGE_BOUND = 60;
// The lab's display settings (tests/fixtures/tenant-projection-evaluator.js).
const SETTINGS = { enable: ['bgnow', 'delta', 'direction', 'rawbg', 'iob', 'cob', 'profile', 'basal', 'pump', 'openaps', 'loop', 'timeago', 'simplealarms', 'devicestatus'],
  thresholds: { bgHigh: 200, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } };

optInSuite(process.env.NS_S1_LEVEL_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_S1_LEVEL_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')(
  'realtime resident window: the stamped tail read equals the full read (A4)', function () {
    this.timeout(600000);
    let lab, login, connection, captured, previous;
    before(async function () {
      previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
      lab = createLab({ tenants: 2 });
      // Device status in the layout serving selects (sealed: hot rows and days).
      lab.base.catalogues.devicestatus = require('../lib/server/tenant-socket-order-port').catalogues.devicestatus;
      await lab.open();
      const base = lab.base, admin = lab.admin, password = crypto.randomBytes(24).toString('hex');
      for (const sql of insertionGrants({ namespace: base.namespaces.devicestatus, domain: 'devicestatus', role: base.readerRole, mode: 'reader',
        catalogue: base.catalogues.devicestatus, storageKeysNamespace: base.storageKeys })) await admin.query(sql);
      login = base.name + '_realtime'; const role = base.name + '_realtime_window';
      await admin.query(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      await admin.query(`CREATE ROLE "${login}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
      for (const sql of windowRole.grants({ namespaces: base.namespaces, storageKeysNamespace: base.storageKeys, role, member: login })) await admin.query(sql);
      // Realtime's own grants: the write clock and the lifecycle generation (no work row).
      await admin.query(`GRANT USAGE ON SCHEMA "${base.namespaces.clock}" TO "${login}"`);
      await admin.query(`GRANT SELECT ON "${base.namespaces.clock}".tenant_write_clock TO "${login}"`);
      await admin.query(`GRANT USAGE ON SCHEMA ${lab.lifecycleTable.split('.')[0]} TO "${login}"`);
      await admin.query(`GRANT SELECT ON ${lab.lifecycleTable} TO "${login}"`);
      const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = login; url.password = password;
      const raw = await connect({ connectionString: url.toString(), max: 4, statement_timeout: 60000, application_name: 'rt-incremental-test' });
      captured = [];
      connection = new Proxy(raw, { get (target, key) {
        if (key === 'query') return (...args) => { captured.push({ text: typeof args[0] === 'string' ? args[0] : args[0].text, values: args[1] }); return target.query(...args); };
        const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
      } });
    });
    after(async function () {
      await connection?.end().catch(() => {});
      if (lab) {
        for (const name of [login, lab.base.name + '_realtime_window']) { await lab.admin.query(`DROP OWNED BY "${name}"`).catch(() => {}); await lab.admin.query(`DROP ROLE IF EXISTS "${name}"`).catch(() => {}); }
        await lab.close();
      }
      scope.setTenancyMode(previous);
    });

    // ---- realtime handles over the login: stamped (resident) and non-resident (the reference)
    const handle = level => durableReplay({ connection, checkpointTable: lab.base.replayNamespace + '.tenant_consumer_checkpoint',
      clockTable: lab.base.namespaces.clock + '.tenant_write_clock', domains: Object.fromEntries(FRAME.map(logical => [logical, lab.base.tables[logical]])),
      leanDomains: FRAME.filter(logical => lab.base.lean(logical)), storageKeysNamespace: lab.base.storageKeys,
      consumer: 'realtime-window', projectionVersion: 'clinical-current-rows-v1', pageSize: 100, maxRows: 10000,
      level: { lifecycleTable: lab.lifecycleTable.replace(/"/g, ''), ...level } });
    const projectionOf = (replay, tenant, env = lab.base.env) => windowRead.projection({ replay, current: { tenant, identity: lab.IDENTITY, env },
      maxRows: 10000, maxBytes: 8388608, language: lab.base.language });

    // ---- writes: the shipping storage writer over the lab's write clock
    function writers () {
      const make = require('../lib/storage/postgres-entries-write');
      const out = { clock: lab.writer };
      for (const logical of ['entries', 'treatments', 'profile']) out[logical] = make({ connection: lab.writer, table: lab.base.tables[logical], lean: lab.base.lean(logical), legacyPatterns: true, windowDomain: logical });
      out.devicestatus = make({ connection: lab.writer, table: lab.base.tables.devicestatus, legacyPatterns: true, windowDomain: 'devicestatus', objectKeyed: true });
      return out;
    }
    const keyed = logical => ['entries', 'treatments', 'devicestatus'].includes(logical);
    const named = (logical, doc) => keyed(logical) ? { ...doc, _id: toObjectId(doc._id) } : doc;
    const idOf = (logical, id) => keyed(logical) ? String(toObjectId(id)) : id;
    const stamped = (doc, modified) => ({ ...doc, srvModified: modified, srvCreated: modified });
    const tx = (w, tenant, fn, options) => scope.withTenant(tenant, () => w.clock.transaction(() => fn(() => dates.next()), options));
    const insert = (w, tenant, logical, docs) => tx(w, tenant, async m => { for (const doc of [].concat(docs)) await w[logical].insertOne(stamped(named(logical, doc), m()), { normalize: false }); });
    const replace = (w, tenant, logical, input) => { const doc = named(logical, input);
      return tx(w, tenant, m => w[logical].replaceOne(String(doc._id), stamped(doc, m()), doc._id)); };
    const patch = (w, tenant, logical, id, fields) => tx(w, tenant, m => w[logical].updateOne(idOf(logical, id), { ...fields, srvModified: m() }, undefined));
    const removeOne = (w, tenant, logical, id) => tx(w, tenant, () => w[logical].deleteOne(idOf(logical, id)), { history: false });
    const removeMany = (w, tenant, logical, filter) => tx(w, tenant, () => w[logical].deleteMany(require('../lib/storage/filter').fromMongo(filter), {}), { history: false });

    // A looping tenant's window: two days of readings, a day of loop statuses,
    // 60 h of temp basals, boluses, two profile switches, device age events
    // inside and outside their look-backs, one profile.
    const sgv = (id, value, date) => ({ _id: id, type: 'sgv', sgv: value, date, dateString: iso(date), direction: 'Flat', device: 'synthetic-cgm', noise: 1 });
    const status = (id, t) => ({ _id: id, created_at: iso(t), device: 'loop://synthetic', uploaderBattery: 80,
      loop: { timestamp: iso(t), iob: { iob: 1.2, timestamp: iso(t) }, cob: { cob: 10, timestamp: iso(t) },
        predicted: { startDate: iso(t), values: Array.from({ length: 72 }, (_, i) => 110 + (i % 13)) } },
      pump: { clock: iso(t), reservoir: 120, battery: { percent: 70 } } });
    function looping (tag, at) {
      const entries = [], statuses = [], treatments = [];
      for (let t = at - 2 * DAY - 30 * MIN; t <= at - 5 * MIN; t += 5 * MIN) entries.push(sgv(tag + '-sgv-' + t, 100 + ((t / (5 * MIN)) % 40), t));
      for (let t = at - DAY - 30 * MIN; t <= at - 5 * MIN; t += 5 * MIN) statuses.push(status(tag + '-ds-' + t, t));
      for (let t = at - 60 * HOUR - HOUR; t <= at - 30 * MIN; t += 30 * MIN) treatments.push({ _id: tag + '-tb-' + t, eventType: 'Temp Basal', created_at: iso(t), duration: 30, absolute: 0.8, enteredBy: 'synthetic' });
      for (let t = at - 50 * HOUR; t <= at - 2 * HOUR; t += 6 * HOUR) treatments.push({ _id: tag + '-bolus-' + t, eventType: 'Meal Bolus', created_at: iso(t), insulin: 2.5, carbs: 30, enteredBy: 'synthetic' });
      treatments.push({ _id: tag + '-switch-old', eventType: 'Profile Switch', created_at: iso(at - 20 * DAY), duration: 0, profile: 'Default' });
      treatments.push({ _id: tag + '-switch', eventType: 'Profile Switch', created_at: iso(at - 10 * DAY), duration: 0, profile: 'Default' });
      treatments.push({ _id: tag + '-site', eventType: 'Site Change', created_at: iso(at - 20 * DAY) });
      treatments.push({ _id: tag + '-sensor-old', eventType: 'Sensor Start', created_at: iso(at - 100 * DAY) });
      const profile = [{ _id: tag + '-profile', defaultProfile: 'Default', startDate: iso(at - 30 * DAY), mills: at - 30 * DAY, units: 'mg/dl',
        store: { Default: { dia: 4, timezone: 'UTC', units: 'mg/dl', carbratio: [{ time: '00:00', value: 10 }], sens: [{ time: '00:00', value: 40 }],
          basal: [{ time: '00:00', value: 1 }], target_low: [{ time: '00:00', value: 90 }], target_high: [{ time: '00:00', value: 120 }] } } }];
      return { entries, statuses, treatments, profile };
    }
    async function seed (w, tenant, tag, at) {
      const docs = looping(tag, at);
      for (const [logical, list] of [['entries', docs.entries], ['treatments', docs.treatments], ['profile', docs.profile], ['devicestatus', docs.statuses]]) {
        for (let i = 0; i < list.length; i += 100) await insert(w, tenant, logical, list.slice(i, i + 100));
      }
      return docs;
    }

    describe('equivalence oracle', function () {
      let w, tenant, T0, rt, checked, rtReplay, checkedReplay, reference;
      before(async function () {
        await lab.reset();
        w = writers(); tenant = lab.tenants[0];
        T0 = Math.floor(Date.now() / MIN) * MIN;
        await seed(w, tenant, 'a', T0);
        rtReplay = handle({ stamped: true, checkMs: 86400000 }); rt = projectionOf(rtReplay, tenant);
        checkedReplay = handle({ stamped: true, checkMs: 0 }); checked = projectionOf(checkedReplay, tenant);
        reference = handle({});
      });
      after(() => { rt?.close(); checked?.close(); });
      const stats = () => rtReplay.residentStats();
      // One read by each, at one instant: the resident frames equal the fresh full read's.
      async function step (at, expected, label) {
        const before = stats();
        const mine = await rt.acquire({ at });
        const after = stats();
        const fresh = projectionOf(reference, tenant);
        const full = await fresh.acquire({ at }); fresh.close();
        assert.deepEqual(mine.frame, full.frame, label + ': the resident frame equals the full read\'s');
        assert.equal(mine.checkpoint, full.checkpoint, label + ': read at the same clock floor');
        const checkedRead = await checked.acquire({ at });
        assert.deepEqual(checkedRead.frame, full.frame, label + ': the self-checked resident frame equals the full read\'s');
        assert.equal(checkedReplay.residentStats().differences, 0, label + ': the self-check finds no difference');
        const outcome = ['full', 'tail', 'unchanged'].find(key => after[key] !== before[key]);
        const reasons = Object.keys(after.reasons).filter(key => after.reasons[key] !== (before.reasons[key] || 0));
        assert.deepEqual({ outcome, reasons }, expected, label + ': the read is the predicted one');
        return mine;
      }

      it('first load reads in full; appends, a backfill and edits read the tail', async function () {
        let read = await step(T0, { outcome: 'full', reasons: ['no-resident'] }, 'first load');
        assert.ok(read.frame.sgvs.length > 500 && read.frame.devicestatus.length > 0 && read.frame.treatments.length > 100, 'a full looping window');
        read = await step(T0 + 10000, { outcome: 'unchanged', reasons: [] }, 'no write');
        // Appends to each domain, one transaction each.
        await insert(w, tenant, 'entries', sgv('a-new-1', 123, T0 + MIN));
        await insert(w, tenant, 'treatments', { _id: 'a-tb-new', eventType: 'Temp Basal', created_at: iso(T0 + MIN), duration: 30, absolute: 0.3 });
        await insert(w, tenant, 'devicestatus', status('a-ds-new', T0 + MIN));
        read = await step(T0 + 2 * MIN, { outcome: 'tail', reasons: [] }, 'appends');
        assert.equal(read.frame.sgvs.at(-1).mgdl, 123);
        // A 30 h old backfill.
        await insert(w, tenant, 'entries', sgv('a-late', 250, T0 - 30 * HOUR + 1000));
        await step(T0 + 3 * MIN, { outcome: 'tail', reasons: [] }, 'backfill');
        // Edits: a PATCH of a reading, a PUT replacement of a treatment, an
        // edit that moves a bolus out of the 60 h window, and an edit that
        // turns the newest profile switch temporary so the older one takes over.
        await patch(w, tenant, 'entries', 'a-new-1', { sgv: 130 });
        await replace(w, tenant, 'treatments', { _id: 'a-tb-new', eventType: 'Temp Basal', created_at: iso(T0 + MIN), duration: 30, absolute: 0.5 });
        const firstBolus = T0 - 50 * HOUR;
        await patch(w, tenant, 'treatments', 'a-bolus-' + firstBolus, { created_at: iso(T0 - 70 * HOUR) });
        await patch(w, tenant, 'treatments', 'a-switch', { duration: 30 });
        read = await step(T0 + 4 * MIN, { outcome: 'tail', reasons: [] }, 'edits');
        assert.equal(read.frame.sgvs.at(-1).mgdl, 130);
        // Device age events: a Site Change 40 d old enters (62 d look-back), one 70 d old does not.
        await insert(w, tenant, 'treatments', [{ _id: 'a-site-40', eventType: 'Site Change', created_at: iso(T0 - 40 * DAY) }, { _id: 'a-site-70', eventType: 'Site Change', created_at: iso(T0 - 70 * DAY) }]);
        await step(T0 + 5 * MIN, { outcome: 'tail', reasons: [] }, 'device age events');
        // A profile replaced.
        const profile = looping('a', T0).profile[0];
        await replace(w, tenant, 'profile', { ...profile, store: { Default: { ...profile.store.Default, dia: 5 } } });
        await step(T0 + 6 * MIN, { outcome: 'tail', reasons: [] }, 'profile replaced');
      });

      it('a soft delete reads the tail; a physical delete reads in full by its delete stamp', async function () {
        // v3 DELETE without permanent: isValid false and a new srvModified.
        await patch(w, tenant, 'treatments', 'a-tb-new', { isValid: false });
        let read = await step(T0 + 7 * MIN, { outcome: 'tail', reasons: [] }, 'soft delete');
        assert.ok(!read.frame.treatments.some(row => row._id === idOf('treatments', 'a-tb-new')), 'the soft-deleted treatment left the frame');
        // v1 DELETE of one treatment (or a socket dbRemove: the same storage call).
        const bolus = 'a-bolus-' + (T0 - 2 * HOUR);
        const present = read.frame.treatments.filter(row => row.eventType === 'Meal Bolus').map(row => row._id);
        assert.ok(present.includes(idOf('treatments', bolus)), 'the bolus to delete is displayed');
        await removeOne(w, tenant, 'treatments', bolus);
        read = await step(T0 + 8 * MIN, { outcome: 'full', reasons: ['delete'] }, 'physical delete of a treatment');
        assert.ok(!read.frame.treatments.some(row => row._id === idOf('treatments', bolus)), 'the deleted treatment left the frame at once');
        // v1 DELETE entries by date $in.
        const dates2 = [T0 - 10 * MIN, T0 - 15 * MIN];
        await removeMany(w, tenant, 'entries', { date: { $in: dates2 } });
        read = await step(T0 + 9 * MIN, { outcome: 'full', reasons: ['delete'] }, 'physical delete of readings');
        assert.ok(!read.frame.sgvs.some(row => dates2.includes(row.mills)));
        // A delete that matched nothing stamps nothing.
        await removeOne(w, tenant, 'treatments', 'a-never-stored');
        await step(T0 + 10 * MIN, { outcome: 'unchanged', reasons: [] }, 'a delete that matched nothing');
      });

      it('time alone ages rows out without a read; a restore reads in full', async function () {
        // Past the two-day edge of the oldest readings, with no write.
        await step(T0 + 40 * MIN, { outcome: 'unchanged', reasons: [] }, 'time-only aging');
        await lab.restore(tenant);
        await step(T0 + 41 * MIN, { outcome: 'full', reasons: ['generation'] }, 'restore generation');
        await insert(w, tenant, 'entries', sgv('a-after-restore', 140, T0 + 41 * MIN));
        await step(T0 + 42 * MIN, { outcome: 'tail', reasons: [] }, 'after restore');
      });

      it('a writer holding the clock row is not shown until it commits', async function () {
        let release, held; const ready = new Promise(resolve => { held = resolve; }), barrier = new Promise(resolve => { release = resolve; });
        const holding = tx(w, tenant, async m => {
          await w.entries.insertOne(stamped(named('entries', sgv('a-held', 66, T0 + 43 * MIN)), m()), { normalize: false });
          held(); await barrier;
        });
        try {
          await ready;
          const read = await step(T0 + 44 * MIN, { outcome: 'unchanged', reasons: [] }, 'held writer');
          assert.ok(!read.frame.sgvs.some(row => row.mgdl === 66), 'an uncommitted write is not shown');
        } finally { release(); await holding; }
        const read = await step(T0 + 45 * MIN, { outcome: 'tail', reasons: [] }, 'after the held writer commits');
        assert.ok(read.frame.sgvs.some(row => row.mgdl === 66));
      });

      it('a settings identity change reads in full under the new settings', async function () {
        // Realtime creates a new projection for a new settings identity (runtime.js).
        const env2 = environment({ settings: SETTINGS, extendedSettings: { devicestatus: { days: 2 } } });
        const replay = handle({ stamped: true, checkMs: 86400000 }), next = projectionOf(replay, tenant, env2);
        try {
          const mine = await next.acquire({ at: T0 + 46 * MIN });
          const fresh = projectionOf(reference, tenant, env2); const full = await fresh.acquire({ at: T0 + 46 * MIN }); fresh.close();
          assert.deepEqual(mine.frame, full.frame);
          assert.deepEqual(replay.residentStats().reasons, { 'no-resident': 1 });
          await insert(w, tenant, 'devicestatus', status('a-ds-env2', T0 + 46 * MIN));
          const tail = await next.acquire({ at: T0 + 47 * MIN });
          const fresh2 = projectionOf(reference, tenant, env2); const full2 = await fresh2.acquire({ at: T0 + 47 * MIN }); fresh2.close();
          assert.deepEqual(tail.frame, full2.frame);
          assert.equal(replay.residentStats().tail, 1);
        } finally { next.close(); }
      });
    });

    // ---- P3 (DIAG A2): the window statement binds the tenant's label keys,
    // read once per operation in the same snapshot, instead of looking each
    // label up inside the statement. Effect: storage_labels pages per window
    // read. Equivalence: the window's rows are the clinical-window filter
    // applied in memory to every stored row of the tenant (the same AST,
    // clinical-working-set-policy select), with one age-event label never stored.
    describe('label keys bound once per window read (P3)', function () {
      it('the full window read touches at most 10 label pages and selects exactly the filter\'s rows', async function () {
        await lab.reset();
        const w = writers(), A = lab.tenants[0], T0 = Math.floor(Date.now() / MIN) * MIN;
        await seed(w, A, 'p', T0);
        // Every age-event arm but Insulin Change, which this tenant never stored.
        await insert(w, A, 'treatments', ['Sensor Change', 'Sensor Stop', 'Pump Battery Change'].map((eventType, i) =>
          ({ _id: 'p-age-' + i, eventType, created_at: iso(T0 - (5 + i) * DAY) })));
        const policy = require('../lib/storage/clinical-working-set-policy').create(lab.base.env, T0);
        captured.length = 0;
        const read = await scope.withTenant(A, () => handle({}).window({ maxRows: 10000, maxBytes: 8388608, policy }));
        const statement = captured.find(c => /level-window-read/.test(c.text));
        // Every stored row of the tenant, through the evaluator reader's full scan.
        await lab.base.provision('p3-all', A);
        const reader = await connect({ connectionString: lab.evaluatorURI, max: 2, statement_timeout: 60000, application_name: 'p3-reference' });
        const all = durableReplay({ connection: reader, checkpointTable: lab.base.replayNamespace + '.tenant_consumer_checkpoint',
          clockTable: lab.base.namespaces.clock + '.tenant_write_clock', domains: Object.fromEntries(FRAME.map(logical => [logical, lab.base.tables[logical]])),
          leanDomains: FRAME.filter(logical => lab.base.lean(logical)), storageKeysNamespace: lab.base.storageKeys,
          consumer: 'p3-all', projectionVersion: 'current-rows-v1', pageSize: 500, maxRows: 10000 });
        const stored = await scope.withTenant(A, () => all.reconcile({ maxRows: 10000, maxBytes: 33554432 })).finally(() => reader.end());
        const { encodeDocument } = require('../lib/storage/postgres-identity');
        const expected = require('../lib/storage/clinical-working-set-policy').select(stored.rows.map(row => ({ domain: row.domain, ...encodeDocument(row.document) })), policy);
        const ids = rows => rows.map(row => row.domain + ':' + String(row.document ? row.document._id : row.doc._id)).sort();
        assert.ok(read.rows.some(row => row.document.eventType === 'Sensor Change') && read.rows.some(row => row.document.eventType === 'Profile Switch'), 'the arms are read');
        assert.deepEqual(ids(read.rows), ids(expected), 'the window rows are exactly the filter\'s');
        // Pages on storage_labels and its indexes in the window statement, as the window login, warm.
        const admin = lab.admin;
        await admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        let labelPages = 0, total = 0;
        try {
          await admin.query(`SET LOCAL ROLE "${login}"`);
          await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [A]);
          await admin.query("SET LOCAL plan_cache_mode = 'force_generic_plan'");
          await admin.query('PREPARE p3_window AS ' + statement.text);
          const args = statement.values.map(v => v === null ? 'NULL' : Array.isArray(v) ? `'{${v.join(',')}}'` : `'${String(v).replace(/'/g, "''")}'`);
          const run = async () => (await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE p3_window(${args.join(',')})`)).rows[0]['QUERY PLAN'][0];
          await run();
          const plan = await run();
          total = plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'];
          (function walk (node) {
            if (/Scan/.test(node['Node Type']) && (node['Relation Name'] === 'storage_labels' || /^storage_labels/.test(node['Index Name'] || ''))) {
              labelPages += node['Shared Hit Blocks'] + node['Shared Read Blocks'];
              return;
            }
            for (const child of node.Plans || []) walk(child);
          })(plan.Plan);
        } finally { await admin.query('ROLLBACK'); }
        console.log('WINDOW_LABEL_PAGES ' + JSON.stringify({ labelPages, windowPages: total, rows: read.rows.length }));
        assert.ok(labelPages <= 10, 'label pages per window read: ' + labelPages);
      });
    });

    // ---- effect test (C3(9), C7(3)): pages per read on the shape that showed the cost
    describe('pages per write for a dense looping tenant among 200 tenants (effect test)', function () {
      const COHORT = 200;
      it('one loop cycle reads at most ' + PAGE_BOUND + ' pages; a lone write as well', async function () {
        await lab.reset();
        const w = writers(), A = lab.tenants[0], base = lab.base, admin = lab.admin, T0 = Math.floor(Date.now() / MIN) * MIN;
        await seed(w, A, 'e', T0);
        const key = (await admin.query(`SELECT tenant_key FROM "${base.storageKeys}".storage_tenant_keys WHERE tenant_id=$1`, [A])).rows[0].tenant_key;
        // Time-major interleave: A's rows are rewritten among the same rows of
        // COHORT other tenants in time order, so each heap page holds many
        // tenants' rows (DIAG's interleave; the stamps are A's own).
        await admin.query(`INSERT INTO "${base.storageKeys}".storage_tenant_keys(tenant_id) SELECT gen_random_uuid() FROM generate_series(1,$1)`, [COHORT]);
        const cohort = `(SELECT tenant_key FROM "${base.storageKeys}".storage_tenant_keys WHERE tenant_key<>${key} ORDER BY tenant_key DESC LIMIT ${COHORT})`;
        const keys = cohort + ` UNION ALL SELECT ${key}`;
        const columns = async relation => (await admin.query(`SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) c FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped AND attgenerated='' AND attidentity='' AND attname<>'tenant'`, [relation])).rows[0].c;
        const relations = [[`"${base.namespaces.entries}".entries_rows`, 'date'], [`"${base.namespaces.treatments}".treatments_rows`, 'created_ms'],
          [`"${base.namespaces.devicestatus}".devicestatus_rows`, "(doc->>'created_at')"]];
        for (const [relation, order] of relations) {
          const c = relation.endsWith('devicestatus_rows') ? 'doc,day' : await columns(relation);
          const temp = 'effect_' + crypto.randomBytes(4).toString('hex');
          await admin.query(`CREATE TEMP TABLE ${temp} AS SELECT * FROM ${relation} WHERE tenant=$1`, [key]);
          await admin.query(`DELETE FROM ${relation} WHERE tenant=$1`, [key]);
          // Cohort copies get their own ObjectIds; A's rows keep theirs.
          const expr = x => x === 'object_id' ? `CASE WHEN k.tenant_key=${key} THEN t.object_id ELSE substring(decode(md5(k.tenant_key::text||encode(t.object_id,'hex')),'hex') for 12) END`
            : x === 'doc' ? `CASE WHEN k.tenant_key=${key} THEN t.doc ELSE jsonb_set(t.doc,'{_id}',to_jsonb(encode(substring(decode(md5(k.tenant_key::text||(t.doc->>'_id')),'hex') for 12),'hex'))) END` : 't.' + x;
          await admin.query(`INSERT INTO ${relation} (tenant,${c}) SELECT k.tenant_key,${c.split(',').map(expr).join(',')} FROM ${temp} t CROSS JOIN (${keys}) k ORDER BY ${order.startsWith('(') ? '(t.doc->>\'created_at\')' : 't.' + order}, k.tenant_key`);
        }
        for (const [relation] of relations) await admin.query(`VACUUM ANALYZE ${relation}`);
        await admin.query(`VACUUM ANALYZE "${base.namespaces.devicestatus}".devicestatus_rows_default`).catch(() => {});

        const replay = handle({ stamped: true, checkMs: 86400000 }), rt = projectionOf(replay, A);
        try {
          await rt.acquire({ at: T0 });
          // One cohort round between A's writes: A's new rows land among other tenants' rows.
          let round = 0;
          const cohortRound = async () => {
            round++;
            const relation = `"${base.namespaces.entries}".entries_rows`, c = await columns(relation);
            const expr = x => x === 'object_id' ? `substring(decode(md5(random()::text||k.tenant_key::text),'hex') for 12)` : x === 'date' ? `t.date + ${round}` : 't.' + x;
            await admin.query(`INSERT INTO ${relation} (tenant,${c}) SELECT k.tenant_key,${c.split(',').map(expr).join(',')} FROM (SELECT * FROM ${relation} WHERE tenant=$1 ORDER BY date DESC LIMIT 1) t CROSS JOIN ${cohort} k`, [key]);
          };
          // Pages of every statement of one realtime read, as the window login
          // under the tenant binding with the generic plan the read uses.
          async function pagesOfRead (at) {
            captured.length = 0;
            const before = replay.residentStats();
            await rt.acquire({ at });
            const after = replay.residentStats();
            const statements = captured.filter(s => /realtime-window-head|realtime-window-tail|storage_labels/.test(s.text));
            let pages = 0; const per = {};
            for (const s of statements) {
              const name = /realtime-window-head/.test(s.text) ? 'head' : /realtime-window-tail/.test(s.text) ? 'tail' : /level-window-read/.test(s.text) ? 'full' : 'labels';
              const measured = await explain(s.text, s.values, A);
              per[name] = (per[name] || 0) + measured; pages += measured;
            }
            return { pages, per, tail: after.tail - before.tail, full: after.full - before.full };
          }
          async function explain (text, values, tenant) {
            await admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            try {
              await admin.query(`SET LOCAL ROLE "${login}"`);
              await admin.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
              await admin.query("SET LOCAL plan_cache_mode = 'force_generic_plan'");
              const name = 'effect_' + crypto.randomBytes(4).toString('hex');
              await admin.query(`PREPARE ${name} AS ${text}`);
              const args = (values || []).map(v => v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
              const run = async () => (await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ${name}${args.length ? '(' + args.join(',') + ')' : ''}`)).rows[0]['QUERY PLAN'][0];
              // The second execution: the first call of the lean layout's SQL
              // helpers in a backend also counts its catalog lookups (measured
              // 250 against 47 pages for one tail); a pooled realtime
              // connection runs warm.
              await run();
              const plan = await run();
              await admin.query(`DEALLOCATE ${name}`);
              return plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'];
            } finally { await admin.query('ROLLBACK'); }
          }
          // A lone write.
          await cohortRound();
          await insert(w, A, 'entries', sgv('e-live-1', 123, T0 + MIN));
          const lone = await pagesOfRead(T0 + MIN);
          // One loop cycle: a reading, a temp basal and a loop status, each among cohort writes.
          await cohortRound();
          await insert(w, A, 'entries', sgv('e-live-2', 125, T0 + 2 * MIN));
          await cohortRound();
          await insert(w, A, 'treatments', { _id: 'e-tb-live', eventType: 'Temp Basal', created_at: iso(T0 + 2 * MIN), duration: 30, absolute: 0.4 });
          await cohortRound();
          await insert(w, A, 'devicestatus', status('e-ds-live', T0 + 2 * MIN));
          const cycle = await pagesOfRead(T0 + 2 * MIN);
          // The full read it replaces, on the same shape (a signal, reported).
          captured.length = 0;
          const fresh = projectionOf(handle({}), A); await fresh.acquire({ at: T0 + 2 * MIN }); fresh.close();
          const fullStatement = captured.find(s => /level-window-read/.test(s.text));
          const fullPages = await explain(fullStatement.text, fullStatement.values, A);
          console.log('REALTIME_TAIL_PAGES ' + JSON.stringify({ cohort: COHORT, lone, cycle, cyclePerWrite: cycle.pages / 3, fullWindowRead: fullPages }));
          assert.equal(lone.tail, 1, 'a lone write is a tail read'); assert.equal(cycle.tail, 1, 'a loop cycle is one tail read');
          assert.ok(lone.pages <= PAGE_BOUND, 'a lone write reads ' + lone.pages + ' pages (bound ' + PAGE_BOUND + ')');
          assert.ok(cycle.pages <= PAGE_BOUND, 'a loop cycle reads ' + cycle.pages + ' pages (bound ' + PAGE_BOUND + ')');
        } finally { rt.close(); }
      });
    });
  });
