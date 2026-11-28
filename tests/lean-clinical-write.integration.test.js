'use strict';
// covers: lib/storage/lean-clinical-write.js, lib/storage/postgres-entries-write.js

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Client } = require('pg');
const { ObjectId } = require('mongodb');
const createWrite = require('../lib/storage/postgres-entries-write');
const connect = require('../lib/storage/postgres-connection');
const scope = require('../lib/storage/tenant-scope');
const keys = require('../lib/storage/lean-storage-keys');
const layout = require('../lib/storage/lean-clinical-layout');
const { fromMongo } = require('../lib/storage/filter');
const { run } = require('../lib/migrations/postgres');
const { optInSuite } = require('./support/opt-in');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('lean clinical mutations', function () {
  this.timeout(30000);
  const ns = 'lean_write_' + randomBytes(6).toString('hex');
  const kn = ns + '_keys';
  const role = ns + '_app';
  const lean = { namespace: ns, storageKeysNamespace: kn };
  const clockNs = ns + '_clock';
  let admin, conn, previousMode;
  const write = domain => createWrite({ connection: conn, table: ns + '.' + domain, lean, windowDomain: domain, naturalReplace: true });
  const tx = (tenant, work) => scope.withTenant(tenant, () => conn.transaction(work));

  before(async function () {
    assert.match(new URL(uri).pathname, /test/i);
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri });
    await admin.connect();
    await run('up', { namespace: kn, catalogue: keys.catalogue, direct: true, connectionString: uri });
    await run('up', { namespace: clockNs, catalogue: require('../migrations/candidates/postgres-write-clock-v1.json'), direct: true, connectionString: uri });
    await admin.query('CREATE SCHEMA ' + ns);
    const pw = randomBytes(18).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
    for (const sql of keys.grants({ namespace: kn, role, mode: 'writer' })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + ns + ',' + clockNs + ' TO ' + role);
    await admin.query('GRANT SELECT,UPDATE(last_stamp,last_delete_stamp) ON ' + clockNs + '.tenant_write_clock TO ' + role);
    for (const tenant of [A, B]) await admin.query('INSERT INTO ' + clockNs + '.tenant_write_clock (tenant_id,last_stamp) VALUES($1,$2)', [tenant, Date.now()]);

    for (const domain of ['entries', 'treatments']) {
      for (const sql of layout.build({ domain, ...lean })) await admin.query(sql);
      const cols = require('../lib/storage/lean-clinical-codec').columns[domain].filter(c => c !== '_id');
      await admin.query('GRANT SELECT ON ' + ns + '.' + domain + ' TO ' + role);
      await admin.query(`GRANT SELECT, DELETE, INSERT(tenant,tagged_id,${cols}), UPDATE(${cols}) ON ${ns}.${domain}_rows TO ${role}`);
    }
    // The lean helpers are not executable by PUBLIC; this suite's writer is granted them.
    await admin.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ' + ns + ' TO ' + role);
    const u = new URL(uri);
    u.username = role;
    u.password = pw;
    conn = await connect({ connectionString: u.toString(), max: 3 });
  });
  after(async function () {
    if (conn) await conn.end();
    if (admin) {
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + ns + ' CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS ' + kn + ' CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS ' + clockNs + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally { await admin.end(); }
    }
    scope.setTenancyMode(previousMode);
  });
  for (const domain of ['entries', 'treatments']) it('preserves scoped identity, rank and original extra precision across ' + domain + ' edits', async function () {
    const port = write(domain);
    const hex = '123456789012345678901234';
    const doc = domain === 'entries' ? { date: 1000, type: 'sgv', device: 'synthetic', sgv: 123 } :
      { created_at: '2020-01-01T00:00:00.000Z', eventType: 'Note', insulin: 0.125 };
    // Treatments keep a resend rank; lean entries are identified by their tagged id alone.
    const [rank, physical] = domain === 'treatments' ? ['resend_order', 'resend_order'] : ['lean_tagged_id', 'tagged_id'];
    const rows = tenant => tx(tenant, async () => (await conn.query('SELECT id_kind,doc,' + rank + ' AS rank FROM ' + ns + '.' + domain + ' ORDER BY id_kind')).rows);
    await tx(A, () => port.insertMany([{ ...doc, _id: new ObjectId(hex) }, { ...doc, _id: hex }]));
    await tx(B, () => port.insertOne({ ...doc, _id: hex, marker: 'B' }));
    const before = await rows(A);
    assert.equal(before.length, 2);
    assert.equal(before[0].id_kind, 'objectid');
    await admin.query('UPDATE ' + ns + '.' + domain + '_rows SET extras=\'{"unseen":{"raw":9007199254740993.12345}}\'::jsonb WHERE ' + physical + '=$1', [before[0].rank]);
    const changed = await tx(A, () => port.updateMany(fromMongo({ _id: new ObjectId(hex) }), { set: { note: 'edited' } }));
    assert.equal(changed.modifiedCount, 1);
    assert.equal((await admin.query('SELECT extras#>>\'{unseen,raw}\' AS n FROM ' + ns + '.' + domain + '_rows WHERE ' + physical + '=$1', [before[0].rank])).rows[0].n, '9007199254740993.12345');
    await tx(A, () => port.replaceFiltered(fromMongo({ _id: hex }), { ...doc, _id: hex, revision: 1 }));
    const after = await rows(A);
    assert.deepEqual(after.map(r => [r.id_kind, r.rank]), before.map(r => [r.id_kind, r.rank]));
    assert.equal(after[1].doc.revision, 1);
    assert.equal(after[0].doc.note, 'edited');
    assert.equal((await tx(A, () => port.deleteMany(fromMongo({ _id: hex })))).deletedCount, 1);
    assert.equal((await rows(A))[0].id_kind, 'objectid');
    assert.equal((await rows(B))[0].doc.marker, 'B');
  });
  it('publishes a separate v3 history cursor for each deleted typed twin', async function () {
    const hex = 'abcd56789012345678901234';
    const doc = { date: 1000, type: 'sgv', sgv: 132 };
    const writer = write('entries');
    await tx(A, () => writer.insertMany([{ ...doc, _id: hex }, { ...doc, _id: new ObjectId(hex) }]));
    await tx(B, () => writer.insertOne({ ...doc, _id: hex }));
    const clock = require('../lib/storage/postgres-write-clock')(conn, clockNs);
    const intent = require('../lib/storage/postgres-entries-intent')({
      connection: clock, table: ns + '.entries', lean: { ...lean, domain: 'entries' }
    });
    await scope.withTenant(A, () => intent.write({ op: 'delete', form: 'mark', target: { identifier: hex } }));
    const twins = tenant => tx(tenant, async () => (await conn.query(
      'SELECT doc FROM ' + ns + '.entries WHERE "_id"=$1 ORDER BY "srvModified"', [hex])).rows.map(r => r.doc));
    const deleted = await twins(A);
    assert.equal(deleted.length, 2);
    assert(deleted.every(d => d.isValid === false));
    assert.equal(deleted[1].srvModified, deleted[0].srvModified + 1);
    const floor = (await admin.query('SELECT last_stamp FROM ' + clockNs +
      '.tenant_write_clock WHERE tenant_id=$1', [A])).rows[0].last_stamp;
    assert.equal(Number(floor), deleted[1].srvModified);
    assert.equal((await twins(B))[0].isValid, undefined);
  });

  it('returns the existing socket treatment winner and preserves its sibling', async function () {
    const clock = require('../lib/storage/postgres-write-clock')(conn, clockNs);
    const socket = await require('../lib/server/tenant-socket-order-port')({
      namespace: ns, connection: clock, logical: 'treatments', lean: { ...lean, domain: 'treatments' },
      catalogue: keys.domainCatalogue('treatments')
    });
    const input = { eventType: 'Note', created_at: '2026-11-06T00:00:00.000Z', carbs: 12 };
    const sibling = { ...input, _id: 'socket-early', date: 1000, notes: 'original' };
    const winner = { ...input, _id: 'socket-late', date: 2000, notes: 'winner' };
    await tx(A, () => write('treatments').insertMany([sibling, winner]));
    await tx(B, () => write('treatments').insertOne({ ...winner, notes: 'other tenant' }));
    const { items } = await scope.withTenant(A, () => socket.write({ op: 'create', docs: [{ ...input }] }));
    assert.equal(items[0].record._id, winner._id);
    const stored = tenant => tx(tenant, async () => (await conn.query('SELECT doc FROM ' + ns +
      ".treatments WHERE doc->>'created_at'=$1 ORDER BY resend_order", [input.created_at])).rows.map(r => r.doc));
    assert.deepEqual((await stored(A))[0], sibling);
    assert.equal((await stored(A)).length, 2);
    assert.equal((await stored(B))[0].notes, 'other tenant');
  });

  // Rows of <domain>_rows a captured statement reads, from its executed plan
  // (rolled back: the statements lock, update or delete).
  const walk = node => [node, ...(node.Plans || []).flatMap(walk)];
  async function examined (tenant, domain, statement) {
    const rollback = new Error('examined rollback');
    let plan;
    await assert.rejects(tx(tenant, async () => {
      plan = (await conn.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + statement.text, statement.values)).rows[0]['QUERY PLAN'][0].Plan;
      throw rollback;
    }), error => error === rollback);
    return walk(plan).filter(node => node['Relation Name'] === domain + '_rows')
      .reduce((sum, node) => sum + node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0)), 0);
  }
  // The same statement with its seek made vacuous (`seek OR true`, its parameters
  // still bound): the read the locked form made before it.
  const unseeked = statement => {
    const at = statement.text.indexOf('_rows" r WHERE ') + '_rows" r WHERE '.length;
    const end = statement.text.indexOf(') AS row_source CROSS JOIN LATERAL', at);
    assert(at > '_rows" r WHERE '.length && end > at, 'the statement seeks its locked rows');
    return { text: statement.text.slice(0, at) + '(' + statement.text.slice(at, end) + ') OR true' + statement.text.slice(end), values: statement.values };
  };

  // A tenant with N treatments (and another tenant beside it), and the locked
  // write statements `work` sends, captured.
  async function seededCapture (prefix, work) {
    const N = 600, base = Date.UTC(2020, 0, 1);
    const docs = Array.from({ length: N }, (_, i) => ({ _id: new ObjectId(), eventType: 'Temp Basal', rate: 1,
      created_at: new Date(base + i * 60000).toISOString(), syncIdentifier: prefix + i, ...(i % 2 ? { identifier: prefix + 'id-' + i } : {}) }));
    await tx(A, () => write('treatments').insertMany(docs.map(d => ({ ...d }))));
    await tx(B, () => write('treatments').insertMany(docs.slice(0, 50).map(d => ({ ...d, _id: new ObjectId() }))));
    await admin.query('ANALYZE ' + ns + '.treatments_rows');
    const seen = [];
    const query = conn.query;
    conn.query = function (text, values) { if (typeof text === 'string' && text.includes('AS row_source')) seen.push({ text, values }); return query.apply(this, arguments); };
    try { await work(docs); } finally { conn.query = query; }
    const rows = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + ".treatments WHERE doc->>'syncIdentifier' LIKE $1", [prefix + '%'])).rows.map(r => r.doc));
    return { N, docs, seen, rows };
  }

  it('locks only the rows a re-sent treatment\'s fallback key names, however many the tenant holds', async function () {
    this.timeout(60000);
    const key = d => fromMongo({ created_at: d.created_at, eventType: d.eventType, syncIdentifier: d.syncIdentifier });
    const { N, seen, rows } = await seededCapture('seek-', async docs => {
      const { _id, ...resent } = docs[300]; void _id;
      // A re-send matched by its fallback key (v1 POST, socket dbAdd), and one that names nothing.
      assert.equal((await tx(A, () => write('treatments').replaceFiltered(key(docs[300]), { ...resent, rate: 2 }))).matchedCount, 1);
      assert.equal((await tx(A, () => write('treatments').replaceFiltered(key({ ...docs[302], syncIdentifier: 'absent' }), { rate: 3 }))).matchedCount, 0);
    });
    assert.equal(seen.length, 2);
    for (const statement of seen) {
      assert((await examined(A, 'treatments', statement)) <= 2, 'the locked read seeks');
      // Control: without the seek the same statement reads every row the tenant holds.
      assert((await examined(A, 'treatments', unseeked(statement))) >= N, 'the control reads the tenant');
    }
    assert.equal(rows.length, N);
    assert.equal(rows.find(d => d.syncIdentifier === 'seek-300').rate, 2);
    assert.equal(rows.filter(d => d.rate === 1).length, N - 1);
  });

  it('deletes by identifier or _id joining the locked rows on their physical key', async function () {
    this.timeout(60000);
    const rollback = new Error('delete rollback');
    const drop = identifier => tx(A, async () => write('treatments').deleteEveryForm(identifier));
    // v1 / v3 DELETE: every stored form of an identifier, and of a 24-hex _id; captured, then rolled back.
    const targets = docs => ['drop-id-301', docs[304]._id.toHexString()];
    const { N, docs, seen } = await seededCapture('drop-', async docs => {
      for (const identifier of targets(docs)) {
        await assert.rejects(tx(A, async () => {
          assert.equal((await write('treatments').deleteEveryForm(identifier)).deleted, 1);
          throw rollback;
        }), error => error === rollback);
      }
    });
    assert.equal(seen.length, 2);
    const rebuilt = "e.tagged_id=CASE WHEN t.id_kind='objectid' THEN decode('01'||t.\"_id\",'hex') ELSE decode('00','hex')||convert_to(t.\"_id\",'UTF8') END";
    for (const statement of seen) {
      assert(statement.text.includes('e.tagged_id=t.lean_tagged_id'), 'joined on the physical key');
      assert((await examined(A, 'treatments', statement)) <= 4, 'the delete reads only the rows it removes');
      // Control: a key rebuilt from text is not leakproof, so under row security it is no index condition.
      const control = { text: statement.text.replace('e.tagged_id=t.lean_tagged_id', rebuilt), values: statement.values };
      const read = await examined(A, 'treatments', control);
      assert(read >= N, 'the control reads the tenant: ' + read);
    }
    for (const identifier of targets(docs)) assert.equal((await drop(identifier)).deleted, 1);
    const rows = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + ".treatments WHERE doc->>'syncIdentifier' LIKE 'drop-%'")).rows.map(r => r.doc));
    assert.equal(rows.length, N - 2);
    assert(!rows.some(d => d.identifier === 'drop-id-301' || d.syncIdentifier === 'drop-304'));
  });

  it('matches canonical sysTime and dateString equality to the stored text exactly, near date or explicit', async function () {
    const { compileFilter, compileLeanSeek, Params } = require('../lib/storage/postgres-filter');
    const ms = Date.UTC(2026, 10, 27, 10, 0, 0, 123), T = new Date(ms).toISOString(), iso = x => new Date(x).toISOString();
    // The offset's reach: sysTime and dateString within one day of date (integer, CHECKed).
    const edges = { sysTime: [-86400000, 86400000], dateString: [-86400000, 86400000] };
    const shapesOf = field => { const [low, high] = edges[field]; return [
      { date: ms }, { date: ms - high }, { date: ms - low },                // derived: offsets at the edges
      { date: ms - high - 1 }, { date: ms - low + 1 }, {},                  // explicit: one past each edge, and no date
      { date: ms, text: T.replace('Z', '+00:00') }, { date: ms + 1, text: iso(ms + 1) }, // other text, other instant
      { date: 253402300800000 + 5, text: iso(253402300800000 + 5) }         // a derived text in a six-digit year
    ]; };
    for (const field of ['sysTime', 'dateString']) {
      const shapes = shapesOf(field);
      const docs = shapes.map((shape, i) => ({ _id: 'time-' + field + '-' + i, type: 'sgv', sgv: 100 + i, ...(shape.date === undefined ? {} : { date: shape.date }),
        [field]: shape.text || T }));
      await tx(A, () => write('entries').insertMany(docs.map(d => ({ ...d }))));
      await tx(B, () => write('entries').insertMany(docs.map(d => ({ ...d }))));
      const flags = await tx(A, async () => (await conn.query('SELECT (lean_flags & $1) <> 0 AS derived FROM ' + ns + ".entries WHERE doc->>'_id' LIKE $2 ORDER BY doc->>'_id'",
        [field === 'sysTime' ? 2 : 1, 'time-' + field + '-%'])).rows.map(r => r.derived));
      assert(flags.includes(true) && flags.includes(false), 'both stored forms are present');
      for (const operand of [T, iso(ms + 1), iso(253402300800000 + 5)]) {
        const params = new Params();
        const where = compileFilter(fromMongo({ [field]: operand }), params, { leanDomain: 'entries', leanNamespace: ns, storageKeysNamespace: kn });
        const matched = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + '.entries WHERE ' + where, params.values)).rows.map(r => r.doc._id).sort());
        const all = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + ".entries WHERE doc->>'_id' LIKE $1", ['time-' + field + '-%'])).rows.map(r => r.doc));
        assert.deepEqual(matched, all.filter(d => d[field] === operand).map(d => d._id).sort(), field + ' = ' + operand);
        // The seek a locked write adds keeps every match.
        const seekParams = new Params();
        const seek = compileLeanSeek(fromMongo({ [field]: operand }), seekParams, { leanDomain: 'entries' });
        if (/^\d{4}-/.test(operand)) assert(seek, 'canonical text seeks');
        if (seek) {
          const sought = await tx(A, async () => (await conn.query('SELECT tagged_id FROM ' + ns + '.entries_rows r WHERE ' + seek, seekParams.values)).rows.length);
          assert(sought >= matched.length, 'the seek is a superset');
        }
      }
      // The explicit arm is needed: rows stored as their own text match the canonical operand too.
      assert(shapes.filter((s, i) => !flags[i] && !s.text).length >= 3);
      if (field === 'sysTime') {
        // entries-systime-text-index: the explicit arm is served by the partial index, not a tenant scan.
        await admin.query('ANALYZE ' + ns + '.entries_rows');
        const params = new Params();
        const where = compileFilter(fromMongo({ sysTime: T, type: 'sgv' }), params, { leanDomain: 'entries', leanNamespace: ns, storageKeysNamespace: kn });
        // A few rows: the planner would read the heap anyway. Off, it shows whether an index can serve each arm.
        const plan = await tx(A, async () => { await conn.query('SET LOCAL enable_seqscan = off');
          return JSON.stringify((await conn.query('EXPLAIN (FORMAT JSON) SELECT doc FROM ' + ns + '.entries WHERE ' + where, params.values)).rows[0]); });
        assert.match(plan, /entries_explicit_sys_time/, 'the explicit sysTime arm uses its partial index');
      }
    }
  });

  it('reads and mutates numeric lean IDs without affecting equal-looking string IDs', async function () {
    const createRead = require('../lib/storage/postgres-entries-read');
    const ids = [-2, 7, 10, '7', String(Number.MIN_VALUE), Number.MIN_VALUE, Number.MAX_VALUE];
    const marker = 'numeric-identity-fixture';
    for (const domain of ['entries', 'treatments']) {
      const writer = write(domain);
      const reader = createRead({ connection: conn, table: ns + '.' + domain, lean: { ...lean, domain } });
      const base = domain === 'entries' ? { date: 1000, type: 'sgv' } : { created_at: '2026-11-01T00:00:00.000Z' };
      await tx(A, () => writer.insertMany(ids.map(_id => ({ ...base, _id, marker }))));
      const docs = filter => tx(A, () => reader.findFiltered(fromMongo({ marker, ...filter }),
        { sort: { _id: 1 }, options: { normalize: false } }));
      assert.deepEqual((await docs({})).map(d => d._id), [-2, Number.MIN_VALUE, 7, 10, Number.MAX_VALUE, '5e-324', '7']);
      assert.deepEqual((await docs({ _id: { $gte: 7 } })).map(d => d._id), [7, 10, Number.MAX_VALUE]);
      assert.equal((await tx(A, () => writer.updateMany(fromMongo({ _id: 7 }), { set: { value: 'updated' } }))).modifiedCount, 1);
      assert.equal((await docs({ _id: 7 }))[0].value, 'updated');
      assert.equal((await docs({ _id: '7' }))[0].value, undefined);
    }
  });

  it('answers a dateString range as stored text compares, bounds its derived arm by date, and refuses an offset past a day', async function () {
    const { compileFilter, Params } = require('../lib/storage/postgres-filter');
    const base = Date.UTC(2022, 5, 1), day = 86400000, iso = x => new Date(x).toISOString();
    const T = iso(base + 40 * day);
    const shapes = [{ date: base + 40 * day }, { date: base + 40 * day - day }, { date: base + 40 * day + day },       // derived at the edges
      { date: base + 40 * day - day - 1 }, { date: base + 40 * day + day + 1 }, {},                                  // explicit: one past, no date
      { date: base + 40 * day, text: T.replace('Z', '+00:00') }, { date: base + 10 * day }, { date: base + 90 * day }];
    const docs = shapes.map((shape, i) => ({ _id: 'range-' + i, type: 'sgv', sgv: 100 + i, ...(shape.date === undefined ? {} : { date: shape.date }),
      dateString: shape.text || (i < 6 ? T : iso(shape.date)) }));
    await tx(A, () => write('entries').insertMany(docs.map(d => ({ ...d }))));
    await admin.query('ANALYZE ' + ns + '.entries_rows');
    const all = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + ".entries WHERE doc->>'_id' LIKE 'range-%'")).rows.map(r => r.doc));
    assert.deepEqual(all.map(d => [d._id, d.dateString]).sort(), docs.map(d => [d._id, d.dateString]).sort(), 'dateString reads back byte for byte, in and out of the bound');
    for (const [op, test] of [['$gte', (a, b) => a >= b], ['$gt', (a, b) => a > b], ['$lte', (a, b) => a <= b], ['$lt', (a, b) => a < b]]) {
      for (const operand of [T, iso(base + 41 * day), iso(base + 39 * day)]) {
        const params = new Params();
        const where = compileFilter(fromMongo({ dateString: { [op]: operand } }), params, { leanDomain: 'entries', leanNamespace: ns, storageKeysNamespace: kn });
        const matched = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + '.entries WHERE ' + where + " AND doc->>'_id' LIKE 'range-%'", params.values)).rows.map(r => r.doc._id).sort());
        assert.deepEqual(matched, all.filter(d => test(d.dateString, operand)).map(d => d._id).sort(), 'dateString ' + op + ' ' + operand);
      }
    }
    // The derived arm names the date window (the (tenant, date) index), not only the offset sum.
    const params = new Params();
    const where = compileFilter(fromMongo({ dateString: { $gte: T } }), params, { leanDomain: 'entries', leanNamespace: ns, storageKeysNamespace: kn });
    assert(params.values.includes(base + 40 * day - day), 'the window bound is the operand less one day');
    assert(/lean_date >= /.test(where), where);
    // The CHECK refuses an offset of one day and a millisecond, written directly.
    const refused = await admin.query('UPDATE ' + ns + ".entries_rows SET date_string_offset = 86400001 WHERE (flags & 1) <> 0 AND tagged_id = (SELECT tagged_id FROM " + ns + ".entries_rows WHERE (flags & 1) <> 0 AND date_string_offset IS NOT NULL LIMIT 1)").then(() => null, error => error);
    assert(refused && refused.code === '23514', 'check violation: ' + (refused && refused.message));
    await assert.doesNotReject(admin.query('UPDATE ' + ns + '.entries_rows SET date_string_offset = 86400000 WHERE tagged_id = (SELECT tagged_id FROM ' + ns + ".entries_rows WHERE (flags & 1) <> 0 AND date_string_offset IS NOT NULL LIMIT 1)"));
  });

  it('reads a numeric date list by the date index and answers it as each equality does', async function () {
    const { compileFilter, Params } = require('../lib/storage/postgres-filter');
    const base = Date.UTC(2021, 0, 1), N = 600;
    const docs = Array.from({ length: N }, (_, i) => ({ _id: 'date-in-' + i, type: 'sgv', sgv: 100, date: base + i * 300000 }));
    await tx(A, () => write('entries').insertMany(docs.map(d => ({ ...d }))));
    await tx(B, () => write('entries').insertMany(docs.slice(0, 20).map(d => ({ ...d, _id: d._id + '-b' }))));
    await admin.query('ANALYZE ' + ns + '.entries_rows');
    // xDrip4iOS: DELETE /api/v1/entries.json?find[date][$in][]=..&find[date][$in][]=..&find[type]=sgv
    const list = [base + 7 * 300000, base + 300 * 300000, base + 1, base + 300 * 300000 + 0.5];
    const params = new Params();
    const where = compileFilter(fromMongo({ date: { $in: list }, type: 'sgv' }), params, { leanDomain: 'entries', leanNamespace: ns, storageKeysNamespace: kn });
    const statement = { text: 'SELECT doc FROM ' + ns + '.entries WHERE ' + where, values: params.values };
    const found = await tx(A, async () => (await conn.query(statement.text, statement.values)).rows.map(r => r.doc._id).sort());
    assert.deepEqual(found, ['date-in-300', 'date-in-7']);
    for (const value of list) {
      const p = new Params();
      const one = compileFilter(fromMongo({ date: value, type: 'sgv' }), p, { leanDomain: 'entries', leanNamespace: ns, storageKeysNamespace: kn });
      const each = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + '.entries WHERE ' + one, p.values)).rows.map(r => r.doc._id));
      assert.deepEqual(each, found.filter(id => docs.find(d => d._id === id).date === value), 'as the equality on ' + value);
    }
    const read = await examined(A, 'entries', statement);
    assert(read <= 4, 'the list is read by the date index: ' + read);
  });

  it('answers lastModified from the typed column maxima, as the generic newest-first read does', async function () {
    const base = Date.UTC(2021, 0, 1), N = 600;
    const reader = domain => require('../lib/storage/postgres-entries-read')({ connection: conn, table: ns + '.' + domain,
      lean: { domain, namespace: ns, storageKeysNamespace: kn } });
    const generic = (domain, field) => reader(domain).findFiltered(null, { sort: { [field]: -1 }, limit: 1, projection: { [field]: 1 }, options: { normalize: false } }).then(d => d[0]);
    const C = '33333333-3333-4333-8333-333333333333';
    await admin.query('INSERT INTO ' + clockNs + '.tenant_write_clock (tenant_id,last_stamp) VALUES($1,$2) ON CONFLICT DO NOTHING', [C, Date.now()]);
    // An empty tenant answers nothing; then rows without the fields; then a history.
    for (const [domain, field] of [['entries', 'srvModified'], ['entries', 'date'], ['treatments', 'srvModified'], ['treatments', 'created_at']]) {
      assert.equal(await scope.withTenant(C, () => conn.readOnlyTransaction(() => reader(domain).getLastModified(field))), undefined);
    }
    await tx(C, () => write('entries').insertOne({ _id: 'lm-bare', type: 'note' }));
    assert.deepEqual(await scope.withTenant(C, () => reader('entries').getLastModified('date')), {});
    await tx(C, () => write('entries').insertMany(Array.from({ length: N }, (_, i) => ({ _id: 'lm-e-' + i, type: 'sgv', sgv: 90, date: base + i * 300000, srvModified: base + ((i * 7919) % N) * 1000 }))));
    await tx(C, () => write('treatments').insertMany(Array.from({ length: N }, (_, i) => ({ _id: 'lm-t-' + i, eventType: 'Note', created_at: new Date(base + ((i * 7919) % N) * 600000).toISOString(), srvModified: base + i * 1000 }))));
    await admin.query('ANALYZE ' + ns + '.entries_rows, ' + ns + '.treatments_rows');
    const seen = [];
    const query = conn.query;
    for (const [domain, field] of [['entries', 'srvModified'], ['entries', 'date'], ['treatments', 'srvModified'], ['treatments', 'created_at'], ['entries', 'sgv']]) {
      conn.query = function (text, values) { seen.push({ text, values }); return query.apply(this, arguments); };
      let fast;
      try { fast = await scope.withTenant(C, () => reader(domain).getLastModified(field)); } finally { conn.query = query; }
      const slow = await scope.withTenant(C, () => generic(domain, field));
      assert.deepEqual(fast[field], slow[field], domain + ' ' + field);
      assert.notEqual(fast[field], undefined, domain + ' ' + field + ' has a value');
    }
    // Each typed maximum is an index read, not a pass over the tenant's rows.
    for (const statement of seen.slice(0, 4)) {
      const domain = statement.text.includes('treatments_rows') ? 'treatments' : 'entries';
      const read = await examined(C, domain, statement);
      assert(read <= 4, 'lastModified reads ' + read + ' rows: ' + statement.text.slice(0, 60));
    }
  });

  it('matches a socket treatment NSCLIENT_ID re-send only on the UTC day of its created_at', async function () {
    this.timeout(60000);
    const base = Date.UTC(2021, 5, 1), N = 600;
    // AndroidAPS 2.8 history: every treatment carries the NSCLIENT_ID it was queued with.
    await tx(A, () => write('treatments').insertMany(Array.from({ length: N }, (_, i) => ({ _id: 'nsc-hist-' + i, eventType: 'Correction Bolus',
      insulin: 1, created_at: new Date(base + i * 3600000).toISOString(), NSCLIENT_ID: 'nsc-' + (base + i * 3600000) }))));
    await admin.query('ANALYZE ' + ns + '.treatments_rows');
    const original = { eventType: 'Correction Bolus', insulin: 1, created_at: new Date(base + 10 * 3600000).toISOString(), NSCLIENT_ID: 'nsc-' + (base + 10 * 3600000) };
    const seen = [];
    const query = conn.query;
    conn.query = function (text, values) { if (typeof text === 'string' && /NSCLIENT_ID/.test(JSON.stringify(values || [])) && /^SELECT/.test(text)) seen.push({ text, values }); return query.apply(this, arguments); };
    let resent, moved;
    try {
      // The clock and port are built over the recording connection.
      const clock = require('../lib/storage/postgres-write-clock')(conn, clockNs);
      const socket = await require('../lib/server/tenant-socket-order-port')({
        namespace: ns, connection: clock, logical: 'treatments', lean: { ...lean, domain: 'treatments' },
        catalogue: keys.domainCatalogue('treatments')
      });
      // The verbatim replay finds its stored record.
      resent = await scope.withTenant(A, () => socket.write({ op: 'create', docs: [{ ...original }] }));
      // The ruled narrowing: the same NSCLIENT_ID on another UTC day is stored again.
      moved = await scope.withTenant(A, () => socket.write({ op: 'create', docs: [{ ...original, created_at: new Date(base + 40 * 3600000).toISOString() }] }));
    } finally { conn.query = query; }
    assert.deepEqual([resent.items[0].outcome, String(resent.items[0]._id)], ['unchanged', 'nsc-hist-10']);
    assert.notEqual(String(moved.items[0]._id), 'nsc-hist-10');
    const stored = await tx(A, async () => (await conn.query('SELECT doc FROM ' + ns + ".treatments WHERE doc->>'NSCLIENT_ID'=$1", [original.NSCLIENT_ID])).rows.length);
    assert.equal(stored, 2);
    assert(seen.length >= 2, 'the NSCLIENT_ID first-match reads were captured');
    for (const statement of seen) {
      const read = await examined(A, 'treatments', statement);
      assert(read <= 48, 'the first match reads one day of treatments, not ' + read);
    }
  });
});
