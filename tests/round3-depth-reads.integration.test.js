'use strict';
// covers: lib/storage/postgres-filter.js, lib/storage/postgres-entries-read.js

// Maintainer 2026-11-28, read-side only before the freeze: v1 entries
// find[dateString][$gte/$lte] (Trio NightscoutAPI.swift:77, NightscoutKit
// NightscoutClient.swift:302) reads a (tenant, date) window and rechecks the
// text; v3 treatments sort$desc=created_at pages through (tenant, created_ms).
// Each: the answer equals the whole-tenant answer, and the rows read stay
// flat from a 2-day to a deep tenant, where the control (the bound made
// vacuous, or the generic order) reads the tenant.
// Round 4 (C3(2), C4(7)): the v3 search that names no sort pages entries and
// treatments through the same (tenant, date) indexes, flat at 2 / 14 / 2,190
// days, answering exactly as the generic order does, ties and skip included.
// Delta review D1 (C4(7), C3(2)): a tenant with more rows without a usable
// created_at than the page end still pages in the generic order.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const keys = require('../lib/storage/lean-storage-keys');
const layout = require('../lib/storage/lean-clinical-layout');
const encoder = require('../lib/storage/catalogue-encoder');
const { fromMongo } = require('../lib/storage/filter');
const { selectRows } = require('../lib/storage/projection-memory-read');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const SHALLOW = '33333333-3333-4333-8333-333333333333', DEEP = '44444444-4444-4444-8444-444444444444';
const MID = '55555555-5555-4555-8555-555555555555', HISTORIC = '66666666-6666-4666-8666-666666666666';
const SPARSE = '77777777-7777-4777-8777-777777777777', UNTIMED = '88888888-8888-4888-8888-888888888888';
const DAY = 86400000, FIVE = 300000;
const NOW = Math.floor(Date.now() / FIVE) * FIVE;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('round-3 depth-bound client reads', function () {
  this.timeout(300000);
  const ns = 'r3dr_' + randomBytes(5).toString('hex'), kn = ns + '_keys', role = ns + '_app';
  const lean = domain => ({ domain, namespace: ns, storageKeysNamespace: kn });
  let admin, conn, previousMode;
  const DAYS = { [SHALLOW]: 2, [MID]: 14, [DEEP]: 400, [HISTORIC]: 2190 };
  const TENANTS = [...Object.keys(DAYS), SPARSE, UNTIMED];
  const docs = Object.fromEntries(TENANTS.map(tenant => [tenant, { entries: [], treatments: [] }]));

  function entriesOf (days) {
    const out = [];
    for (let t = NOW - days * DAY; t <= NOW; t += FIVE) {
      const i = out.length;
      const doc = { _id: new ObjectId(Math.floor(t / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex')), type: 'sgv', sgv: 100 + i % 50, date: t };
      // Loop's fractional date (text kept in extras), a +offset spelling and a sysTime-only entry, among canonical ones.
      if (i % 97 === 1) { doc.date = t + 0.25; doc.dateString = new Date(t).toISOString(); }
      else if (i % 89 === 2) doc.dateString = new Date(t).toISOString().replace('Z', '+00:00');
      else if (i % 83 === 3) doc.sysTime = new Date(t).toISOString();
      else doc.dateString = new Date(t).toISOString();
      out.push(doc);
      if (i < 4) {
        // Date ties (other types) whose identifier order is not their _id order; one has none.
        doc.identifier = 'e-' + (9 - i);
        for (const [k, type] of ['mbg', 'cal'].entries()) {
          out.push({ _id: new ObjectId(Math.floor(t / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex')), type, date: t,
            dateString: new Date(t).toISOString(), ...(k && i % 2 ? {} : { identifier: 'e-' + (k ? 'a' : 'b') + i }), ...(type === 'mbg' ? { mbg: 120 } : {}) });
        }
      }
    }
    return out;
  }
  function treatmentsOf (days) {
    const out = [];
    for (let t = NOW - days * DAY; t <= NOW; t += 36 * 60000) {
      const i = out.length;
      out.push({ _id: new ObjectId(Math.floor(t / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex')),
        created_at: new Date(t - (t % (i % 3 === 0 ? 120000 : 1))).toISOString(), // ties every third record
        eventType: ['Temp Basal', 'Correction Bolus', 'Carb Correction'][i % 3], identifier: 'tr-' + i, insulin: i % 5 ? 0.5 : undefined });
      if (i < 4) {
        // created_at ties among the oldest, identifiers out of _id order, one without an identifier.
        for (const k of [0, 1]) {
          out.push({ _id: new ObjectId(Math.floor(t / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex')),
            created_at: out.at(-1 - k).created_at, eventType: 'Note', ...(k && i % 2 ? {} : { identifier: 'ta-' + (9 - i) + k }) });
        }
      }
    }
    return out.map(d => JSON.parse(JSON.stringify(d), (k, v) => k === '_id' ? new ObjectId(v) : v));
  }
  // 20 canonical treatments, 30 without created_at whose identifiers run down
  // in insertion order (they sort first ascending), and 30 with a boolean
  // created_at whose identifiers run up and _ids run down in insertion order
  // (they sort first descending): an unordered LIMIT over the rows without
  // created_ms takes the wrong ones.
  function sparseTreatments () {
    const t0 = NOW - DAY, out = [];
    for (let i = 0; i < 20; i++) out.push({ _id: new ObjectId(), created_at: new Date(t0 + i * 60000).toISOString(), eventType: 'Note', identifier: 'c-' + String(i).padStart(2, '0') });
    for (let i = 29; i >= 0; i--) out.push({ _id: new ObjectId(), eventType: 'Note', identifier: 'n-' + String(i).padStart(2, '0') });
    const down = Array.from({ length: 30 }, () => new ObjectId()).reverse();
    for (let i = 0; i < 30; i++) out.push({ _id: down[i], created_at: true, eventType: 'Note', identifier: 'b-' + String(i).padStart(2, '0') });
    return out;
  }

  // Exception 5 (P2): 20 canonical treatments and 3,000 without a usable
  // created_at (missing, boolean, number), _ids in no order of their keys.
  function untimedTreatments () {
    const t0 = NOW - DAY, out = [];
    for (let i = 0; i < 20; i++) out.push({ _id: new ObjectId(), created_at: new Date(t0 + i * 60000).toISOString(), eventType: 'Note', identifier: 'u-c-' + i });
    for (let i = 0; i < 3000; i++) {
      const doc = { _id: new ObjectId(randomBytes(12).toString('hex')), eventType: 'Note', identifier: 'u-' + String((i * 7919) % 3000).padStart(4, '0') };
      if (i % 3 === 1) doc.created_at = i % 2 === 0;
      else if (i % 3 === 2) doc.created_at = (i * 37) % 500;
      out.push(doc);
    }
    return out;
  }

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    const pw = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ' TO ' + role);
    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build(lean(domain))) await admin.query(sql);
      await admin.query('GRANT SELECT ON ' + ns + '.' + domain + ', ' + ns + '.' + domain + '_rows TO ' + role);
    }
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role);
    for (const tenant of TENANTS) {
      const days = DAYS[tenant];
      const key = (await admin.query('INSERT INTO ' + kn + '.storage_tenant_keys (tenant_id) VALUES ($1) RETURNING tenant_key', [tenant])).rows[0].tenant_key;
      const labels = new Map();
      const label = (kind, value) => labels.get(kind + '\0' + value);
      docs[tenant].entries = days ? entriesOf(days) : [];
      docs[tenant].treatments = days ? treatmentsOf(days) : tenant === UNTIMED ? untimedTreatments() : sparseTreatments();
      for (const [kind, value] of [['type', 'sgv'], ['type', 'mbg'], ['type', 'cal'], ['eventType', 'Note'], ['eventType', 'Temp Basal'], ['eventType', 'Correction Bolus'], ['eventType', 'Carb Correction']]) {
        labels.set(kind + '\0' + value, (await admin.query('INSERT INTO ' + kn + '.storage_labels (tenant_id, kind, value) VALUES ($1,$2,$3) RETURNING label_key', [tenant, kind, value])).rows[0].label_key);
      }
      for (const domain of ['entries', 'treatments']) {
        const heap = encoder.heaps[domain];
        const rows = docs[tenant][domain].map(d => heap.encode(d, { tenantKey: key, label }));
        for (let i = 0; i < rows.length; i += 2000) {
          const chunk = rows.slice(i, i + 2000);
          await admin.query('INSERT INTO ' + heap.heap(ns) + ' (' + heap.columns.join(',') + ') SELECT * FROM unnest(' +
            heap.columns.map((c, j) => '$' + (j + 1) + '::' + (c === 'object_id' ? 'bytea' : c === 'extras' ? 'jsonb' : ['date', 'insulin', 'carbs', 'duration', 'rate', 'absolute'].includes(c) ? 'float8' : ['srv_modified', 'srv_created', 'created_ms'].includes(c) ? 'bigint' : ['identifier'].includes(c) ? 'text' : 'int') + '[]').join(',') + ')',
          heap.columns.map((c, j) => chunk.map(r => c === 'extras' && r[j] !== null ? JSON.stringify(r[j]) : r[j])));
        }
      }
    }
    await admin.query('VACUUM ANALYZE ' + ns + '.entries_rows, ' + ns + '.treatments_rows');
    const u = new URL(uri); u.username = role; u.password = pw;
    conn = await connect({ connectionString: u.toString(), max: 2 });
  });
  after(async function () {
    if (conn) await conn.end();
    if (admin) {
      try {
        for (const schema of [ns, kn]) await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally { await admin.end(); }
    }
    scope.setTenancyMode(previousMode);
  });

  // The rows of `domain`_rows each statement of `work` reads (EXPLAIN ANALYZE of exactly what it sent).
  async function measured (tenant, domain, work, rewrite = text => text) {
    const sent = [];
    const reader = require('../lib/storage/postgres-entries-read')({
      connection: { query: (text, values) => { sent.push({ text: rewrite(text), values }); return conn.query(rewrite(text), values); },
        readOnlyTransaction: fn => fn() },
      table: ns + '.' + domain, lean: lean(domain)
    });
    const reply = await scope.withTenant(tenant, () => conn.transaction(() => work(reader)));
    let examined = 0;
    for (const s of sent.filter(x => x.text.includes(domain))) {
      const plan = await scope.withTenant(tenant, () => conn.transaction(async () =>
        (await conn.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + s.text, s.values)).rows[0]['QUERY PLAN'][0].Plan));
      const walk = n => [n, ...(n.Plans || []).flatMap(walk)];
      for (const n of walk(plan)) if (n['Relation Name'] === domain + '_rows') examined += n['Actual Loops'] * (n['Actual Rows'] + (n['Rows Removed by Filter'] || 0));
    }
    return { reply, examined };
  }
  const ids = list => list.map(d => String(d._id));
  const plain = list => list.map(d => ({ ...d, _id: String(d._id) }));

  it('reads v1 entries find[dateString][$gte/$lte] by the date window, answering as the whole tenant does', async function () {
    const read = { $gte: [], window: [] };
    const iso = ms => new Date(ms).toISOString();
    for (const tenant of [SHALLOW, DEEP]) {
      // Trio: dateString >= now - 1 h, count 1600; NightscoutKit: a $gte/$lte window.
      for (const [op, filter] of [['$gte', { $gte: iso(NOW - 3600000) }], ['window', { $gte: iso(NOW - DAY - 7200000), $lte: iso(NOW - DAY - 3600000) }]]) {
        const ast = fromMongo({ dateString: filter });
        const { reply, examined } = await measured(tenant, 'entries', r => r.findFiltered(ast, { sort: { date: -1 }, limit: 1600, options: { normalize: false } }));
        const expected = selectRows(plain(docs[tenant].entries).map(doc => ({ id_kind: 'objectid', doc })), ast, { sort: { date: -1 }, limit: 1600 }).map(r => r.doc._id);
        assert.deepEqual(ids(reply), expected, 'parity ' + op + ' ' + tenant);
        read[op].push(examined);
        if (tenant === DEEP && op === '$gte') {
          // Control: the window made vacuous reads the tenant.
          const control = await measured(tenant, 'entries', r => r.findFiltered(ast, { sort: { date: -1 }, limit: 1600, options: { normalize: false } }),
            text => text.replace(/lean_date >= (\$\d+)::double precision/, (m, p) => '(lean_date >= ' + p + '::double precision OR true)'));
          assert.deepEqual(ids(control.reply), expected);
          assert(control.examined >= docs[DEEP].entries.length, 'control reads the tenant: ' + control.examined);
        }
      }
    }
    // The asked range plus the one-day window: flat from 2 days to 400.
    assert(read.$gte[1] <= read.$gte[0] + 50 && read.window[1] <= read.window[0] + 50, JSON.stringify(read));
    console.log('DEPTH_READ dateString', JSON.stringify(read));
  });

  // C3(2), F52 (round 5): a lean entries read sorted by date that no fast
  // path takes (v1's default four-day window with another term, K4's
  // find[device]&count=5) reads the (tenant, date, type) index in its order
  // and stops at its limit. The control states the NULLS placement the
  // NOT NULL column does not need: the read sorts the whole window.
  it('reads a lean entries date sort in the date index order and stops at its limit', async function () {
    const read = {};
    for (const tenant of [SHALLOW, HISTORIC]) {
      for (const direction of [-1, 1]) {
        const ast = fromMongo({ date: { $gte: NOW - 4 * DAY }, sgv: { $gte: 40 } });
        const work = r => r.findFiltered(ast, { sort: { date: direction }, limit: 5, options: { normalize: false } });
        const { reply, examined } = await measured(tenant, 'entries', work);
        const expected = selectRows(plain(docs[tenant].entries).map(doc => ({ id_kind: 'objectid', doc })), ast, { sort: { date: direction }, limit: 5 }).map(r => r.doc._id);
        assert.deepEqual(ids(reply), expected, 'parity ' + direction + ' ' + tenant);
        read[tenant + direction] = examined;
        assert(examined <= 30, 'index order with an early stop: ' + examined);
        if (tenant === HISTORIC) {
          const nulls = direction === -1 ? 'DESC NULLS LAST' : 'ASC NULLS FIRST';
          const control = await measured(tenant, 'entries', work, text => text.replace(/lean_date (DESC|ASC)/, 'lean_date ' + nulls));
          assert.deepEqual(ids(control.reply), expected);
          const window = docs[tenant].entries.filter(d => d.date >= NOW - 4 * DAY).length;
          assert(control.examined >= window, 'control sorts the window: ' + control.examined + ' of ' + window);
        }
      }
    }
    console.log('DEPTH_READ entries date sort', JSON.stringify(read));
  });

  it('pages v3 treatments sort$desc=created_at through (tenant, created_ms), answering as the generic order does', async function () {
    const read = [];
    const sort = { created_at: -1, identifier: -1, _id: -1 };
    for (const tenant of [SHALLOW, DEEP]) {
      const args = { filter: [], limit: 10, skip: 0, sort, onlyValid: true, options: { normalize: false } };
      const { reply, examined } = await measured(tenant, 'treatments', r => r.findMany(args));
      const ast = fromMongo({ isValid: { $ne: false } });
      const expected = selectRows(plain(docs[tenant].treatments).map(doc => ({ id_kind: 'objectid', doc })), ast, { sort, limit: 10 }).map(r => r.doc._id);
      assert.deepEqual(ids(reply), expected, 'parity ' + tenant);
      read.push(examined);
      if (tenant === DEEP) {
        // Control: the generic read (an ORDER BY over every row's type rank) reads the tenant.
        const generic = await measured(tenant, 'treatments', r => r.findFiltered(ast, { sort, limit: 10, options: { normalize: false } }));
        assert.deepEqual(ids(generic.reply), expected);
        assert(generic.examined >= docs[DEEP].treatments.length, 'generic order reads the tenant: ' + generic.examined);
      }
    }
    assert(read[1] <= read[0] + 20, JSON.stringify(read));
    console.log('DEPTH_READ treatments', JSON.stringify(read));
  });

  // C4(7) order, C3(2) bound: the search that names no sort (parseSort's
  // declared { date|created_at, identifier, _id }).
  for (const [domain, field] of [['entries', 'date'], ['treatments', 'created_at']]) {
    it('pages the v3 ' + domain + ' search that names no sort through (tenant, ' + field + '), flat at 2 / 14 / 2,190 days, in the generic order', async function () {
      const read = {};
      const ast = fromMongo({ isValid: { $ne: false } });
      // Page ends inside the oldest ties (three rows per tied value), past them, and descending.
      const pages = [[0, 10, 1], [0, 1, 1], [1, 2, 1], [2, 3, 1], [4, 4, 1], [3, 5, 1], [10, 10, 1], [0, 10, -1], [2, 3, -1]];
      for (const tenant of [SHALLOW, MID, HISTORIC]) {
        const all = plain(docs[tenant][domain]).map(doc => ({ id_kind: 'objectid', doc }));
        for (const [skip, limit, dir] of pages) {
          const sort = { [field]: dir, identifier: dir, _id: dir };
          const args = { filter: [], limit, skip, sort, onlyValid: true, options: { normalize: false } };
          const { reply, examined } = await measured(tenant, domain, r => r.findMany(args));
          const expected = selectRows(all, ast, { sort, skip, limit }).map(r => r.doc._id);
          assert.deepEqual(ids(reply), expected, 'parity ' + tenant + ' ' + [skip, limit, dir]);
          if (tenant === SHALLOW) {
            // The current (generic) order agrees on the same page.
            const generic = await scope.withTenant(tenant, () => conn.transaction(() => require('../lib/storage/postgres-entries-read')({
              connection: conn, table: ns + '.' + domain, lean: lean(domain) }).findFiltered(ast, { sort, skip, limit, options: { normalize: false } })));
            assert.deepEqual(ids(generic), expected, 'generic ' + [skip, limit, dir]);
          }
          if (skip === 0 && limit === 10 && dir === 1) read[DAYS[tenant]] = examined;
        }
      }
      if (domain === 'entries') {
        // Ties reached: the first page holds an identifier-less row before identified ones at one date.
        assert(docs[SHALLOW].entries.filter(d => d.date === docs[SHALLOW].entries[0].date).length === 3);
      }
      // Red control: without the early stop the same page reads the tenant.
      const control = await measured(HISTORIC, domain, r => r.findMany({ filter: [], limit: 10, skip: 0,
        sort: { [field]: 1, identifier: 1, _id: 1 }, onlyValid: true, options: { normalize: false } }),
      text => text.replace(/FETCH FIRST \(\$\d+::bigint \+ \$\d+::bigint\) ROWS WITH TIES/, ''));
      assert(control.examined >= docs[HISTORIC][domain].length, 'control reads the tenant: ' + control.examined);
      assert(read[14] <= read[2] + 20 && read[2190] <= read[2] + 20, JSON.stringify(read));
      console.log('DEPTH_READ no-sort ' + domain, JSON.stringify(read), 'control', control.examined);
    });
  }
  // D1: the rows without a usable created_at are ranked by the full order
  // before their limit, on the no-sort search page and on the v1 latest page.
  it('pages treatments in the generic order when more rows than the page end have no usable created_at', async function () {
    const ast = fromMongo({ isValid: { $ne: false } });
    const all = plain(docs[SPARSE].treatments).map(doc => ({ id_kind: 'objectid', doc }));
    const generic = (sort, skip, limit) => scope.withTenant(SPARSE, () => conn.transaction(() => require('../lib/storage/postgres-entries-read')({
      connection: conn, table: ns + '.treatments', lean: lean('treatments') }).findFiltered(ast, { sort, skip, limit, options: { normalize: false } })));
    for (const dir of [1, -1]) {
      for (const [skip, limit] of [[0, 5], [3, 4], [0, 10], [28, 4]]) {
        const sort = { created_at: dir, identifier: dir, _id: dir };
        const { reply } = await measured(SPARSE, 'treatments', r => r.findMany({ filter: [], limit, skip, sort, onlyValid: true, options: { normalize: false } }));
        const expected = selectRows(all, ast, { sort, skip, limit }).map(r => r.doc._id);
        assert.deepEqual(ids(await generic(sort, skip, limit)), expected, 'generic ' + [skip, limit, dir]);
        assert.deepEqual(ids(reply), expected, 'no-sort page ' + [skip, limit, dir]);
      }
    }
    // v1 latest (sort created_at: -1 only): the boolean created_at rows sort first.
    for (const limit of [5, 10]) {
      const sort = { created_at: -1 };
      const reply = await scope.withTenant(SPARSE, () => conn.transaction(() => require('../lib/storage/postgres-entries-read')({
        connection: { query: (t, v) => conn.query(t, v), readOnlyTransaction: fn => fn() }, table: ns + '.treatments', lean: lean('treatments'),
        latestTimeDomain: 'treatments' }).findFiltered(ast, { sort, limit, options: { normalize: false } })));
      const expected = selectRows(all, ast, { sort: { created_at: -1, _id: 1 }, limit }).map(r => r.doc._id);
      assert.deepEqual(ids(await generic(sort, 0, limit)), expected, 'generic latest ' + limit);
      assert.deepEqual(ids(reply), expected, 'latest page ' + limit);
    }
  });
  // Effect test (kept gate, C7(3); P2, exception 5): the v1 latest page's arm
  // over rows without a usable created_at reads its LIMIT from the partial
  // index treatments_tenant_untimed, so its pages do not grow from 60 such
  // rows (SPARSE) to 3,000 (UNTIMED). Pages of that arm (the second branch of
  // the candidates), as the app login under row-level security, generic plan.
  it('bounds the v1 latest page\'s arm over rows without a usable created_at at 60 and 3,000 such rows (P2)', async function () {
    const ast = fromMongo({ isValid: { $ne: false } });
    const report = {};
    for (const tenant of [SPARSE, UNTIMED]) {
      const all = plain(docs[tenant].treatments).map(doc => ({ id_kind: 'objectid', doc }));
      for (const limit of [10, 50]) {
        const sent = [];
        const reply = await scope.withTenant(tenant, () => conn.transaction(() => require('../lib/storage/postgres-entries-read')({
          connection: { query: (t, v) => { sent.push({ text: t, values: v }); return conn.query(t, v); }, readOnlyTransaction: fn => fn() },
          table: ns + '.treatments', lean: lean('treatments'), latestTimeDomain: 'treatments' })
          .findFiltered(ast, { sort: { created_at: -1 }, limit, options: { normalize: false } })));
        const expected = selectRows(all, ast, { sort: { created_at: -1, _id: 1 }, limit }).map(r => r.doc._id);
        assert.deepEqual(ids(reply), expected, 'latest page ' + tenant + ' ' + limit);
        const page = sent.find(s => /created_ms IS NULL/.test(s.text));
        assert(page, 'the untimed arm ran');
        const plan = await scope.withTenant(tenant, () => conn.transaction(async () => {
          await conn.query("SET LOCAL plan_cache_mode = 'force_generic_plan'");
          const run = async () => (await conn.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + page.text, page.values)).rows[0]['QUERY PLAN'][0].Plan;
          await run();
          return run();
        }));
        const walk = n => [n, ...(n.Plans || []).flatMap(walk)];
        const append = walk(plan).find(n => n['Subplan Name'] === 'CTE candidates').Plans.find(n => n['Node Type'] === 'Append') ||
          walk(walk(plan).find(n => n['Subplan Name'] === 'CTE candidates')).find(n => n['Node Type'] === 'Append');
        const arm = append.Plans[1];
        const pages = arm['Shared Hit Blocks'] + arm['Shared Read Blocks'];
        const indexes = [...new Set(walk(arm).map(n => n['Index Name']).filter(Boolean))];
        report[(tenant === SPARSE ? 60 : 3000) + '/' + limit] = { pages, indexes };
        // Index descent plus at most one heap page per row of the LIMIT (30 at limit 10).
        assert(pages <= limit + 20, 'the untimed arm read ' + pages + ' pages at ' + (tenant === SPARSE ? 60 : 3000) + ' rows, limit ' + limit + ' ' + JSON.stringify(indexes));
      }
    }
    console.log('UNTIMED_ARM_PAGES', JSON.stringify(report));
  });
});
