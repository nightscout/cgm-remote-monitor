'use strict';
// covers: lib/storage/lean-clinical-layout.js
// covers: lib/storage/lean-clinical-read.js

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const codec = require('../lib/storage/lean-clinical-codec');
const layout = require('../lib/storage/lean-clinical-layout');
const keys = require('../lib/storage/lean-storage-keys');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
// record-identity-parity: lean rows are keyed by an ObjectId; a named synthetic record gets a stable one.
const oid = name => new ObjectId(require('node:crypto').createHash('sha1').update(String(name)).digest('hex').slice(0, 24));
const hex = name => oid(name).toHexString();
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';

optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('lean clinical physical layout', function () {
  this.timeout(30000);
  const ns = 'lean_' + randomBytes(8).toString('hex'), kn = ns + '_keys', role = ns + '_writer';
  const opts = domain => ({ domain, namespace: ns, storageKeysNamespace: kn });
  const f = keys.functions(kn);
  let admin, connection;

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build(opts(domain))) await admin.query(sql);
    }
    const password = randomBytes(24).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ' TO ' + role);
    await admin.query('GRANT SELECT ON ALL TABLES IN SCHEMA ' + ns + ' TO ' + role);
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role); // lean helpers are not PUBLIC
    await admin.query('GRANT INSERT,UPDATE,DELETE ON ' + ns + '.entries_rows,' + ns + '.treatments_rows TO ' + role);
    const url = new URL(uri); url.username = role; url.password = password;
    connection = new Client({ connectionString: url.toString() });
    await connection.connect();
  });
  after(async function () {
    if (connection) await connection.end();
    if (admin) {
      try {
        for (const suffix of ['', '_entries', '_treatments']) await admin.query('DROP SCHEMA IF EXISTS ' + ns + suffix + ' CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS ' + kn + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally { await admin.end(); }
    }
  });

  async function bound (tenant, work) {
    await connection.query('BEGIN');
    try {
      await connection.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      const value = await work();
      await connection.query('COMMIT');
      return value;
    } catch (error) { await connection.query('ROLLBACK'); throw error; }
  }
  async function insert (domain, doc) {
    const row = codec.encode(domain, doc);
    const cols = codec.columns[domain], labels = layout.labels[domain];
    const names = cols.map(c => c === '_id' ? 'object_id' : c);
    const values = cols.map((col, i) => Object.hasOwn(labels, col)
      ? f.internLabel + "('" + labels[col] + "',$" + (i + 1) + ')' : '$' + (i + 1));
    await connection.query('SELECT ' + f.ensureTenantKey + '()');
    await connection.query('INSERT INTO ' + ns + '.' + domain + '_rows (' + names.join(',') + ') VALUES (' + values.join(',') + ')',
      cols.map(col => row[col]));
  }

  // The view computes these columns from the typed columns and extras. Each must
  // equal its definition over the rebuilt document, so filters keep their meaning.
  it('computes the view columns from typed columns and extras exactly as from the rebuilt document', async function () {
    const instant = (domain, key) => ns + '.' + domain + "_lean_instant_ms(doc->'" + key + "')";
    const value = (key, type, sql) => `CASE WHEN jsonb_typeof(doc->'${key}')='${type}' THEN (doc->>'${key}')::${sql} END`;
    const entryInstant = `coalesce(${value('date', 'number', 'double precision')},${instant('entries', 'date')})`;
    const iso = '2026-01-01T00:00:00.000Z', ms = Date.parse(iso);
    const shapes = {
      entries: [{ date: ms, dateString: iso, sysTime: iso, sgv: 100, srvModified: ms, isValid: false },
        { date: ms, dateString: '2026-01-01T01:00:00+01:00', sysTime: '2026-01-01T00:00:00.5Z', mbg: 7.5 },
        { date: ms + 0.5, dateString: iso, sgv: 1000000, created_at: iso, isValid: true },
        // entries-date-always-present: the shapes with a text date or no instant at all are refused by the codec.
        { dateString: iso, sysTime: 'not a date', srvModified: 1.5 },
        { date: ms, dateString: new Date(ms + 999).toISOString(), sysTime: new Date(ms - 250).toISOString(), sgv: 99 },
        { date: ms + 1000, type: 'sgv', sysTime: new Date(ms + 1500).toISOString() },
        { date: ms, type: 'sgv', device: 'caf\u00e9 \u2603', direction: 'Flat', srvCreated: ms, srvModified: ms, utcOffset: -300,
          notes: 'q"\n\u0001', nested: { b: [1, { c: null }], a: null }, empty: {}, n: -0.000001 }],
      treatments: [{ created_at: iso, date: ms, timestamp: iso, duration: 30, isValid: false },
        { created_at: '2026-01-01T00:00:00.001Z', date: ms + 1, duration: 'x' },
        { date: 12.5 }, { created_at: ms }, { created_at: '+275760-09-13T00:00:00.000Z' },
        { isValid: true, srvModified: 2.5 }, {},
        { created_at: iso, date: ms, timestamp: iso, eventType: 'Meal Bolus', enteredBy: 'x', insulin: 0.1, carbs: 1e21, rate: 1e-7,
          absolute: 2, srvCreated: ms + 1, srvModified: ms + 2, identifier: 'id' }]
    };
    const expected = {
      entries: [['"srvModified"', `coalesce(${value('srvModified', 'number', 'numeric')},NULL)`], ['"isValid"', value('isValid', 'boolean', 'boolean')],
        ['sgv', value('sgv', 'number', 'numeric')], ['mbg', value('mbg', 'number', 'numeric')],
        ['created_at', value('created_at', 'string', 'text') + ' COLLATE "C"'],
        ...['dateString', 'sysTime'].map(f => ['"' + f + '"', `CASE WHEN jsonb_typeof(doc->'${f}')='string' AND (${entryInstant} = ${instant('entries', f)}
          AND jsonb_typeof(doc->'date')='number') IS NOT TRUE THEN doc->>'${f}' END`]),
        ['event_ms', `coalesce(${entryInstant},${instant('entries', 'dateString')},${instant('entries', 'sysTime')})`]],
      treatments: [['"srvModified"', value('srvModified', 'number', 'numeric')], ['"isValid"', value('isValid', 'boolean', 'boolean')],
        ['duration', value('duration', 'number', 'numeric')], ['date', value('date', 'number', 'numeric')],
        ['event_ms', instant('treatments', 'created_at')]]
    };
    // The replay's byte size of a physical row is checked against octet_length(doc::text)
    // by the document round-trip gate (lean-clinical-roundtrip.integration).
    const C = '55555555-5555-4555-8555-555555555555';
    for (const domain of ['entries', 'treatments']) {
      await bound(C, async () => {
        const ids = shapes[domain].map((doc, i) => hex(domain + '-view-shape-' + i));
        for (const [i, doc] of shapes[domain].entries()) await insert(domain, { _id: new ObjectId(ids[i]), ...doc });
        const cols = expected[domain].map(([col, def], i) => `${col} IS NOT DISTINCT FROM (${def}) AS c${i}, ${col}::text AS v${i}, (${def})::text AS d${i}`);
        const { rows } = await connection.query('SELECT "_id", ' + cols.join(', ') + ' FROM ' + ns + '.' + domain + ' WHERE "_id" = ANY($1::text[])', [ids]);
        assert.equal(rows.length, shapes[domain].length);
        for (const row of rows) expected[domain].forEach(([col], i) => assert.ok(row['c' + i], domain + ' ' + row._id + ' ' + col + ': ' + row['v' + i] + ' vs ' + row['d' + i]));
      });
    }
  });

  it('decides the follower entries exception from typed columns as the document form does', async function () {
    const { EXCEPTION, LEAN_EXCEPTION } = require('../lib/storage/postgres-follower-entries');
    const D = '66666666-6666-4666-8666-666666666666';
    const ms = Date.UTC(2026, 0, 1, 12), iso = new Date(ms).toISOString();
    const shapes = [{ date: ms, type: 'sgv', sgv: 100 }, { date: ms, type: 'mbg', sgv: 100 }, { date: ms, type: 'mbg', mbg: 90 },
      { date: ms, type: 'sgv', mbg: 90 }, { date: ms + 0.5, type: 'sgv', sgv: 1 }, // entries-date-always-present: no dateless or text-date shapes
      { date: -5, type: 'sgv' }, { date: ms, type: 'sgv', mills: ms }, { date: ms, type: 'sgv', mills: ms + 1 },
      { date: ms, type: 'sgv', created_at: iso }, { date: ms, type: 'sgv', created_at: '2026-01-01T13:00:00+01:00' },
      { date: ms, type: 'sgv', created_at: 5 }, { date: ms, type: 'sgv', sysTime: iso }, { date: ms, type: 'sgv', sysTime: 'x' },
      { date: ms, type: 'sgv', created_at: iso, sysTime: 'x' }, { date: ms, type: 'cal' }, { date: ms, sgv: null },
      { date: ms, type: 'sgv', sysTime: new Date(ms + 400).toISOString() }, { date: ms, type: 'sgv', dateString: new Date(ms + 400).toISOString() }];
    await bound(D, async () => {
      const ids = shapes.map((doc, i) => hex('exception-' + i));
      // resend-match-declared-typed-key: the shapes share (date, type), so each is stored and decided alone.
      const rows = [];
      for (const [i, doc] of shapes.entries()) {
        await insert('entries', { _id: new ObjectId(ids[i]), ...doc });
        rows.push(...(await connection.query('SELECT "_id", (' + EXCEPTION + ') AS document, lean FROM (' +
          'SELECT "_id", doc, type, floor(date)::bigint AS date, (' + LEAN_EXCEPTION + ') AS lean FROM ' + ns +
          '.entries WHERE "_id" = $1) document_layout', [ids[i]])).rows);
        await connection.query('DELETE FROM ' + ns + '.entries_rows WHERE object_id = decode($1, \'hex\')', [ids[i]]);
      }
      assert.equal(rows.length, shapes.length);
      for (const row of rows) assert.equal(row.lean, row.document, row._id);
      assert(rows.some(row => row.lean) && rows.some(row => !row.lean));
    });
  });

  it('seeks and orders adjacent fractional entry dates exactly in both serving queries', async function () {
    const at = Date.UTC(2026, 0, 2);
    const step = 2 ** -12;
    const { fromMongo } = require('../lib/storage/filter');
    const read = require('../lib/storage/postgres-entries-read');
    const clock = i => 100 + i;
    const target = ns + '.entries';
    const tenant = '77777777-7777-4777-8777-777777777777';
    await bound(tenant, async () => {
      for (const [i, date] of [at - step, at, at + step, at + 2 * step, at + 3 * step].entries()) {
        await insert('entries', { _id: oid('edge-' + i), date, type: 'sgv', srvModified: clock(i) });
      }
      await connection.query('INSERT INTO ' + target + "_rows (object_id,date) SELECT decode(lpad(to_hex(n), 24, '0'), 'hex')," +
        '$1::float8 - 300000 * n FROM generate_series(1,5000) n', [at]);
    });
    await admin.query('ANALYZE ' + target + '_rows');
    const plans = [];
    const query = async (sql, params) => {
      const result = await connection.query('EXPLAIN (FORMAT JSON, COSTS OFF) ' + sql, params);
      const inspect = plan => {
        // The ordered seeks; the date IS NULL exception branch now also carries the bounds.
        if (plan['Index Name'] === 'entries_tenant_date_type' && /date >=/.test(plan['Index Cond']) &&
          !/\(date IS NULL\)/.test(plan['Index Cond'])) plans.push(plan['Index Cond']);
        (plan.Plans || []).forEach(inspect);
      };
      inspect(result.rows[0]['QUERY PLAN'][0].Plan);
      return connection.query(sql, params);
    };
    const store = read({ connection: { query, readOnlyTransaction: fn => bound(tenant, fn) }, table: target,
      latestTimeDomain: 'entries', lean: opts('entries') });
    const from = at + step, to = at + 3 * step;
    const expected = [[hex('edge-3'), at + 2 * step, clock(3)], [hex('edge-2'), from, clock(2)]];
    const raw = { normalize: false };
    const find = await store.findFiltered(fromMongo({ date: { $gte: from, $lt: to } }), { limit: 3, sort: { date: -1 }, options: raw });
    const search = await store.findMany({
      filter: [{ field: 'date', operator: 'gte', value: from }, { field: 'date', operator: 'lt', value: to }],
      limit: 3, skip: 0, sort: { date: -1, identifier: -1, created_at: -1, _id: -1 }, options: raw
    });
    for (const result of [find, search]) assert.deepEqual(result.map(doc => [String(doc._id), doc.date, doc.srvModified]), expected);
    assert.equal(plans.length, 2);
    assert(plans.every(cond => /date </.test(cond)), 'indexed inclusive/exclusive bounds');
    await bound(tenant, async () => {
      const { rows } = await connection.query('SELECT doc,date FROM ' + target + ' WHERE "_id"=$1', [hex('edge-2')]);
      assert.equal(rows[0].date, from);
      assert.equal(rows[0].doc.date, from);
    });
  });

  for (const domain of ['entries', 'treatments']) {
    it('reconstructs exact ' + domain + ' JSON and typed Node rows under the bound tenant, including a locked physical row', async function () {
      const iso = '2026-01-01T00:00:00.000Z', ms = Date.parse(iso);
      const id = '010000000000000000000001', second = '010000000000000000000002';
      const docs = [
        { _id: new ObjectId(id), identifier: 'free-text', srvModified: ms + 10, srvCreated: ms + 10,
          ...(domain === 'entries' ? { date: ms, sysTime: iso, dateString: iso, type: 'sgv', sgv: 113, device: 'A' }
            : { created_at: iso, date: ms, timestamp: iso, eventType: 'Note', enteredBy: 'A', duration: 0, insulin: null }) },
        // record-identity-parity: the string twin of the same hex is a retired shape; the second row has its own ObjectId.
        { _id: new ObjectId(second), srvModified: null, srvCreated: ms, isValid: false, extension: { keep: [null, false, 0] },
          ...(domain === 'entries' ? { date: ms, dateString: '2026-01-02T12:15:00-06:00', type: false, sgv: 11.25 }
            : { created_at: '2026-01-02T18:15:00.000Z', date: ms, timestamp: null, insulin: false }) }
      ];
      const view = ns + '.' + domain, table = view + '_rows';
      await bound(A, async () => {
        for (const doc of docs) await insert(domain, doc);
        for (const doc of docs) {
          const id = codec.encodeId(doc._id);
          const source = await connection.query('SELECT * FROM (' + layout.nodeProjection(opts(domain)) + ') native WHERE "_id"=$1', [id]);
          assert.deepEqual(codec.decode(domain, source.rows[0]), doc);
          const logical = (await connection.query('SELECT * FROM ' + view + ' WHERE lean_object_id=$1', [id])).rows[0];
          assert.deepEqual(logical.doc, { ...doc, _id: String(doc._id) });
          assert.equal(logical.tenant_id, A);
          const key = domain === 'entries' ? 'lean_type_key' : 'lean_event_type_key';
          assert.equal(logical[key], source.rows[0][key]);
          if (typeof doc[domain === 'entries' ? 'type' : 'eventType'] === 'string') assert(Number.isInteger(logical[key]));
          assert.equal('resend_order' in logical, domain === 'treatments');
          assert.ok(logical.resend_order !== null && !('received_ms' in logical));
          const projected = Object.fromEntries(codec.columns[domain].map(col =>
            [col, logical[col === '_id' ? 'lean_object_id' : 'lean_' + col]]));
          assert.deepEqual(codec.decode(domain, projected), doc);
          const one = layout.logicalProjection({ ...opts(domain), rowAlias: 'target' });
          const locked = await connection.query('SELECT located.doc FROM ' + table + ' target CROSS JOIN LATERAL (' + one +
            ') located WHERE target.object_id=$1 FOR UPDATE OF target', [id]);
          assert.deepEqual(locked.rows, [{ doc: logical.doc }]);
        }
        // PostgreSQL JSONB can represent a nested number beyond JavaScript precision.
        const precise = '{"v":9007199254740993.076543210976543210,"nested":[null,false]}';
        await connection.query("UPDATE " + table + " SET extras=jsonb_set(coalesce(extras,'{}'::jsonb),'{precise}',$2::jsonb) WHERE object_id=$1",
          [codec.encodeId(new ObjectId(second)), precise]);
        assert.equal((await connection.query("SELECT (doc->'precise')=$2::jsonb AS equal FROM " + view + ' WHERE lean_object_id=$1',
          [codec.encodeId(new ObjectId(second)), precise])).rows[0].equal, true);
      });
      // The same public ID and identifier are independent under another UUID.
      const other = { _id: new ObjectId(id), identifier: 'free-text', ...(domain === 'entries' ? { date: ms, device: 'B' } : { enteredBy: 'B' }) }; // entries-date-always-present
      await bound(B, async () => {
        assert.equal((await connection.query('SELECT count(*)::int n FROM ' + view)).rows[0].n, 0);
        await insert(domain, other);
        assert.deepEqual((await connection.query('SELECT tenant_id,doc FROM ' + view)).rows,
          [{ tenant_id: B, doc: { ...other, _id: id } }]);
      });
      const { tenant, label_key } = await bound(A, async () => (await connection.query(
        'SELECT tenant,' + (domain === 'entries' ? 'device' : 'entered_by') + ' AS label_key FROM ' + table + ' WHERE object_id=$1',
        [codec.encodeId(new ObjectId(id))])).rows[0]);
      await assert.rejects(bound(B, () => connection.query('INSERT INTO ' + table + '(tenant,object_id) VALUES($1,$2)',
        [tenant, codec.encodeId(oid('forged-tenant'))])), /row-level security/);
      await assert.rejects(bound(B, () => connection.query('INSERT INTO ' + table + '(object_id,' +
        (domain === 'entries' ? 'device' : 'entered_by') + ') VALUES($1,$2)', [codec.encodeId(oid('forged-label')), label_key])), /row-level security/);
      assert.equal((await connection.query('SELECT count(*)::int n FROM ' + view)).rows[0].n, 0);
    });
  }

  it('matches document-backed replay, exact window byte admission and follower pages across mixed layouts', async function () {
    const tenant = '33333333-3333-4333-8333-333333333333';
    const scope = require('../lib/storage/tenant-scope');
    const replay = require('../lib/storage/postgres-durable-replay');
    const policy = require('../lib/storage/clinical-working-set-policy').create({ extendedSettings: {} }, Date.UTC(2026, 0, 2));
    const at = policy.at, iso = n => new Date(at + n).toISOString();
    const first = new ObjectId('111111111111111111111111'), second = new ObjectId('111111111111111111111112');
    // record-identity-parity: the second record was the string twin of the first; it is now its own ObjectId.
    const examples = {
      entries: [{ _id: first, type: 'sgv', date: at, dateString: iso(0), sysTime: iso(0), sgv: 103, srvModified: 7 },
        { _id: second, type: 'sgv', date: at - 1, sgv: 100, srvModified: 7 }],
      treatments: [{ _id: first, eventType: 'Note', created_at: iso(0), timestamp: iso(0), srvModified: 7, insulin: false },
        { _id: second, eventType: 'Note', created_at: '2026-01-01T04:00:00.000Z', srvModified: 7, note: { state: null } }]
    };
    const domains = Object.fromEntries(Object.keys(examples).map(domain => [domain, ns + '.' + domain]));
    const original = {};
    const identity = require('../lib/storage/postgres-identity');
    for (const [domain, docs] of Object.entries(examples)) {
      const namespace = ns + '_' + domain;
      original[domain] = namespace + '.' + domain;
      await run('up', { direct: true, connectionString: uri, namespace,
        catalogue: domain === 'entries' ? require('../migrations/candidates/postgres-entries-v1.json')
          : require('../migrations/candidates/postgres-treatments-v1.json') });
      await admin.query('GRANT USAGE ON SCHEMA ' + namespace + ' TO ' + role);
      await admin.query('GRANT SELECT ON ALL TABLES IN SCHEMA ' + namespace + ' TO ' + role);
      for (const value of docs) {
        const { id_kind, doc } = identity.encodeDocument(value);
        await admin.query('INSERT INTO ' + original[domain] + '(tenant_id,id_kind,doc) VALUES($1,$2,$3::jsonb)', [tenant, id_kind, doc]);
      }
    }
    const precise = '{"precise":9007199254740993.125000000000000000}';
    await admin.query("UPDATE " + original.entries + " SET doc=doc||$1::jsonb WHERE doc->>'_id'=$2", [precise, first.toHexString()]);
    const clockTable = ns + '.clock', checkpointTable = ns + '.checkpoint', lifecycleTable = ns + '.generation';
    await admin.query('CREATE TABLE ' + clockTable + '(tenant_id uuid, last_stamp bigint, last_delete_stamp bigint)');
    await admin.query('CREATE TABLE ' + lifecycleTable + '(tenant_id uuid, generation bigint)');
    await admin.query('CREATE TABLE ' + checkpointTable + '(tenant_id uuid, consumer text, checkpoint bigint, projection jsonb, contract_digest text)');
    const workTable = ns + '.work';
    await admin.query('CREATE TABLE ' + workTable + '(tenant_id uuid, consumer text, work_version int, ' +
      'work_observed bigint[], work_completed bigint[], window_mark_version bigint, window_mark_full boolean, ' +
      'window_mark_profile boolean, window_mark_entries bigint, window_mark_devicestatus text, window_mark_treatments text)');
    await admin.query('INSERT INTO ' + clockTable + ' VALUES($1,7,0)', [tenant]);
    await admin.query('INSERT INTO ' + lifecycleTable + ' VALUES($1,1)', [tenant]);
    await admin.query('GRANT SELECT ON ALL TABLES IN SCHEMA ' + ns + ' TO ' + role);
    await admin.query('GRANT UPDATE ON ' + checkpointTable + ' TO ' + role);
    await bound(tenant, async () => {
      for (const [domain, docs] of Object.entries(examples)) for (const doc of docs) await insert(domain, doc);
      await connection.query("UPDATE " + domains.entries + "_rows SET extras=$2::jsonb WHERE object_id=$1",
        [codec.encodeId(first), precise]);
    });
    let refusedRawRows, nativeRows = 0;
    const transport = {
      snapshotTransaction: fn => bound(tenant, fn), readOnlyTransaction: fn => bound(tenant, fn),
      async query (sql, values) {
        const result = await connection.query(sql, values);
        for (const row of result.rows) if (Buffer.isBuffer(row.lean_object_id)) {
          assert.equal(row.doc ?? null, null);
          assert.equal(row.doc_text ?? null, null);
          ++nativeRows;
        }
        if (typeof sql === 'object' && sql.text.includes('level-window-read')) refusedRawRows = result.rows;
        return result;
      }
    };
    const bytes = await bound(tenant, async () => {
      let total = 0;
      for (const name of Object.values(domains)) total += (await connection.query('SELECT sum(octet_length(doc::text))::int n FROM ' + name)).rows[0].n;
      return total;
    });
    const page = { from: at - 2 * 86400000, to: at + 1, type: 'sgv', count: 2, includeHeader: true };
    const range = { from: iso(-2 * 86400000), to: iso(1), count: 2 };
    const fromEntries = require('../lib/storage/postgres-follower-entries').followerEntries;
    const fromTreatments = require('../lib/storage/postgres-follower-window').followerWindow;
    const snapshot = lean => scope.withTenant(tenant, async () => {
      const consumer = 'reader-' + (lean.join('-') || 'document');
      const selected = Object.fromEntries(Object.keys(domains).map(d => [d, lean.includes(d) ? domains[d] : original[d]]));
      const config = { connection: transport, domains: selected, leanDomains: lean, storageKeysNamespace: kn, clockTable, checkpointTable, projectionVersion: 'test',
        pageSize: 1, maxRows: 8, level: { lifecycleTable } };
      for (const suffix of ['', '-catch']) await admin.query('INSERT INTO ' + checkpointTable + ' VALUES($1,$2,0,NULL,NULL)', [tenant, consumer + suffix]);
      const handle = replay({ ...config, consumer });
      const initialNativeRows = nativeRows;
      await assert.rejects(handle.window({ maxRows: 8, maxBytes: bytes - 1, policy }), /REPLAY_SNAPSHOT_BYTE_BOUND/);
      assert.equal(refusedRawRows.length, 1);
      assert.equal(refusedRawRows[0].domain, null);
      assert.equal(refusedRawRows[0].lean_object_id ?? null, null);
      const window = await handle.window({ maxRows: 8, maxBytes: bytes, policy });
      assert.equal(window.rows.length, 4);
      assert.equal(nativeRows - initialNativeRows, 2 * lean.length);
      const resident = replay({ ...config, consumer, level: { lifecycleTable, work: { table: workTable, consumer: 'evaluator-completed' } } });
      const stored = await resident.window({ maxRows: 8, maxBytes: bytes, policy, stored: true });
      assert.equal(stored.residentMode, 'full');
      assert.equal(stored.rowTextBytes, Buffer.byteLength(JSON.stringify(stored.rows)));

      const entriesPage = await fromEntries(transport, selected.entries, lean.includes('entries') && opts('entries'))(page);
      assert.equal(entriesPage.docs.length, 2);
      const treatmentsPage = await fromTreatments(transport, selected.treatments, lean.includes('treatments') && opts('treatments'))(range);
      assert.equal(treatmentsPage.docs.length, 2);
      const component = require('../lib/data/tenant-projection-evaluator')({
        tenant, replay: handle, env: require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow', 'delta', 'direction'] } }),
        language: require('../lib/language')(), includeFrame: true, connection: transport, dbstats: async () => ({}),
        maxRows: 8, maxBytes: 100000
      });
      let clinical;
      try { clinical = JSON.stringify(await component.evaluate({ at })); }
      finally { component.close(); }
      return { window, clinical, stored: stored.rows, rowTextBytes: stored.rowTextBytes, reconciled: await handle.reconcile({ maxRows: 8, maxBytes: 100000 }),
        caught: await replay({ ...config, consumer: consumer + '-catch' }).catchUp(), entriesPage, treatmentsPage };
    });
    const mode = scope.getTenancyMode();
    const wall = require('./lib/views-replay/clock');
    wall.install(); wall.pin(at);
    scope.setTenancyMode('multi');
    try {
      const reference = await snapshot([]);
      assert.deepEqual(await snapshot(['entries']), reference);
      assert.deepEqual(await snapshot(['entries', 'treatments']), reference);
    } finally { wall.uninstall(); scope.setTenancyMode(mode); }
  });

  it('uses the treatment time index for canonical evaluator and follower ranges under RLS', async function () {
    const tenant = '44444444-4444-4444-8444-444444444444';
    const at = Date.UTC(2026, 0, 2), hour = 3600000;
    const table = ns + '.treatments';
    const history = n => n.toString(16).padStart(24, '0');
    await bound(tenant, async () => {
      await connection.query('SELECT ' + f.ensureTenantKey + '()');
      await connection.query('INSERT INTO ' + table + "_rows (object_id,created_ms,flags) SELECT decode(lpad(to_hex(n), 24, '0'), 'hex')," +
        '$1::bigint - n::bigint * 7200000,1 FROM generate_series(0,16000) n', [at]);
      await insert('treatments', { _id: oid('offset'), created_at: '2026-01-01T20:00:00.000Z', eventType: 'Note' });
      await insert('treatments', { _id: oid('own-mills'), created_at: new Date(at - 120000).toISOString(), mills: at - 60000 });
    });
    await admin.query('ANALYZE ' + table + '_rows');
    const worker = require('../lib/storage/clinical-working-set-policy'), { Params } = require('../lib/storage/postgres-filter');
    const policy = worker.create({ extendedSettings: {} }, at), params = new Params();
    const rule = worker.sql('treatments', policy, params, { lean: true, namespace: ns, storageKeysNamespace: kn });
    // Lean evaluator branches read typed columns and extras, never the rebuilt document.
    for (const where of rule.branches) assert.doesNotMatch(where, /\bdoc\b/, where);
    const plans = [];
    async function explain (sql, values) {
      // The operation's label map (lean-clinical-decode) reads no clinical rows.
      if (sql === require('../lib/storage/lean-clinical-decode').labelMapSql(kn)) return;
      const result = await connection.query('EXPLAIN (FORMAT JSON, COSTS OFF) ' + sql, values);
      const scans = [];
      function visit (plan) {
        if (plan['Index Name'] === 'treatments_tenant_time') scans.push(plan['Index Cond'] || '');
        for (const child of plan.Plans || []) visit(child);
      }
      visit(result.rows[0]['QUERY PLAN'][0].Plan);
      plans.push(scans);
    }
    await bound(tenant, async () => {
      const data = rule.branches.map(where => 'SELECT "_id" FROM ' + table + ' WHERE ' + where).join(' UNION ALL ');
      await explain(data, params.values);
      const found = (await connection.query(data, params.values)).rows.map(row => row._id);
      assert(found.includes(hex('offset')) && found.includes(hex('own-mills')) && found.includes(history(0)));
      assert(!found.includes(history(16000)));
    });
    const follower = require('../lib/storage/postgres-follower-window').followerWindow({
      readOnlyTransaction: fn => bound(tenant, fn),
      async query (sql, values) { await explain(sql, values); return connection.query(sql, values); }
    }, table, opts('treatments'));
    const page = await follower({ from: new Date(at - hour).toISOString(), to: new Date(at).toISOString(), count: 2 });
    assert.deepEqual(page.docs.map(doc => String(doc._id)).sort(), [history(0), hex('own-mills')].sort());
    assert.equal(plans.length, 2);
    for (const conditions of plans) {
      assert(conditions.some(cond => /created_ms >=/.test(cond)), 'typed time range: ' + JSON.stringify(conditions));
    }
  });

  it('reproduces ECMAScript ISO years and milliseconds over the admitted date range', async function () {
    const values = [-8640000000000000, -62167219200001, -62167219200000, -1, 0, 951782400999, 253402300800000, 8640000000000000];
    const result = await connection.query('SELECT ' + ns + '.entries_lean_iso_ms(ms) AS iso FROM unnest($1::bigint[]) ms', [values]);
    assert.deepEqual(result.rows.map(row => row.iso), values.map(ms => new Date(ms).toISOString()));
  });
});
