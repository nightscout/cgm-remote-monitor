'use strict';

// Dormant persistence slice, not a registered backend or write-intent adapter.
// No schema/index creation, validation policy or commit events.
// Inserts/sets accept JSON values; BSON coercion is refused.
const { ObjectId } = require('mongodb');
const { encodeDocument, decodeDocument } = require('./postgres-identity');
const { fromMongo, and, or, cmp } = require('./filter');
const { compileFilter: strictFilter, compileSort, compileLeanSeek, Params, indexedColumns } = require('./postgres-filter');
const utils = require('../api3/storage/mongoCollection/utils');
const idForms = require('../server/object-id-forms');
const srvDates = require('../server/srv-dates');
const { RESOLVE_CAP } = require('./write-limits');
const windowMark = require('../writer-driven/window-mark');
const lateStamp = require('./late-stamp');
const treatmentKeyOrder = require('./treatment-key-order');
const TABLE = /^[a-z_][a-z0-9_]*$/;
// Filters per existence read before the clock (as FILTERS_PER_READ, R3).
const LATE_FILTERS_PER_READ = 32;

function unsupported (message) {
  const error = new TypeError('PostgreSQL entries write: unsupported ' + message);
  error.unsupported = true;
  return error;
}

function fields (value, label, scalarValues = true, fullDocument = false) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== Object.keys(value).length) {
    throw unsupported(label + ' must be a plain field map');
  }
  for (const [key, item] of Object.entries(value)) {
    // These updates address top-level members, not Mongo dotted paths or
    // operators. A literal hyphen/Unicode name is not an SQL identifier.
    if ((!fullDocument && !key.length) || /[.$\0]/.test(key) || !key.isWellFormed() || key === '_id') {
      throw unsupported(label + ' field ' + key);
    }
    if (scalarValues) jsonValue(item, label + ' value for ' + key);
  }
  return value;
}

function jsonValue (value, label, active = new Set()) {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (value.includes('\0') || !value.isWellFormed()) throw unsupported(label + ' contains nonrepresentable text');
    return;
  }
  if (typeof value === 'number') {
    // Negative zero is admitted: JSON text, and so the stored document, renders
    // it as 0, which is what single-tenant MongoDB responses show. Only
    // nonfinite numbers cannot be represented.
    if (!Number.isFinite(value)) throw unsupported(label);
    return;
  }
  if (!value || typeof value !== 'object' || active.has(value)) throw unsupported(label);

  const keys = Reflect.ownKeys(value);
  const enumerable = Object.keys(value);
  const array = Array.isArray(value);
  if (array) {
    if (keys.length !== enumerable.length + 1 || enumerable.length !== value.length) {
      throw unsupported(label + ' array shape');
    }
  } else if ((Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || keys.length !== enumerable.length) {
    throw unsupported(label + ' object shape');
  }

  active.add(value);
  for (const key of enumerable) {
    if (key.includes('\0') || !key.isWellFormed()) throw unsupported(label + ' contains nonrepresentable text in a key');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw unsupported(label + ' accessor');
    jsonValue(descriptor.value, label, active);
  }
  active.delete(value);
}

function options (value, allowed) {
  const o = value || {};
  if (Object.getPrototypeOf(o) !== Object.prototype) throw unsupported('options');
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) throw unsupported('option ' + key);
  }
  if (o.v1) throw unsupported('API v1 dialect');
  if (o.one) throw unsupported('unsorted single-record filter');
  return o;
}

function changes (set, unset) {
  const values = fields(set, 'set');
  const removed = unset === undefined || unset === null ? {} : fields(unset, 'unset', false);
  for (const key of Object.keys(removed)) {
    if (Object.hasOwn(values, key)) throw unsupported('conflicting set/unset field ' + key);
  }
  return { values, removed: Object.keys(removed) };
}

// windowDomain: the logical clinical domain of this table, for the resident
// window marks (lib/writer-driven/window-mark.js). With the switch on, each
// statement that changes rows also returns the stored window time of what it
// changed, and the writer notes it for the transaction's pending mark. A
// writer without a domain, or a value it cannot state exactly, notes an
// unbounded change. With the switch off no statement differs.
// naturalReplace (INC-P): a replacement whose filter reaches several rows
// replaces the earliest stored (lowest resend_order), as MongoDB's
// replaceOne replaces the first record it finds, which for records equal in
// the filtered fields is insertion order. Only for a table that carries
// resend_order; without it the replacement stays refused as ambiguous.
// The same holds for a merge upsert (INC-P2): MongoDB's updateOne updates the
// first record it finds, so with the option the earliest stored is updated;
// without it a merge upsert reaching several rows stays refused.
// keyOrder (treatments, resend parity 2026-11-23): with naturalReplace, a
// filter that pins created_at and eventType (the fallback key) takes the row
// MongoDB's treatments index finds first (lib/storage/treatment-key-order.js:
// identifier, then date, descending, then insertion order), not simply the
// earliest stored.
module.exports = function postgresEntriesWrite ({ connection, table = 'entries', legacyPatterns = false, dottedDomain, windowDomain, naturalReplace = false, keyOrder = false, lean, objectKeyed: sealedLayout = false } = {}) {
  // Resident window notes (lib/writer-driven/window-mark.js); outside a
  // marked write clock transaction they are no-ops.
  const timed = windowDomain !== undefined ? windowMark.TIMED[windowDomain] : undefined;
  const wt = timed ? timed.column + '::text' : null;
  // One changed row, or a set of them: the lowest time and whether any had none.
  function noteRow (value) { if (timed) windowMark.note(windowDomain, value); else noteAny(); }
  function noteAny () { if (windowDomain === undefined) windowMark.unbounded(); else windowMark.note(windowDomain, null); }
  function noteSet (count, lowest, anyNull) {
    if (!Number(count)) return windowMark.touch();
    if (!timed) return noteAny();
    if (anyNull !== false || lowest === null || lowest === undefined) return windowMark.note(windowDomain, null);
    windowMark.note(windowDomain, lowest);
  }
  const lowestOf = (relation, value) => `(SELECT min(${value})::text FROM ${relation})`;
  if (!connection || typeof connection.query !== 'function') {
    throw new TypeError('PostgreSQL entries write requires a tenant-bound connection');
  }
  const parts = typeof table === 'string' ? table.split('.') : [];
  if (!parts.length || parts.length > 2 || !parts.every(part => TABLE.test(part))) {
    throw new TypeError('PostgreSQL entries write requires a plain table name');
  }
  const from = parts.map(part => `"${part}"`).join('.');
  const tableName = parts[parts.length - 1];
  if (lean && (parts.length !== 2 || parts[0] !== lean.namespace || (lean.domain && lean.domain !== tableName)
    || !['entries', 'treatments'].includes(tableName))) {
    throw new TypeError('Lean storage requires a selected, qualified clinical table');
  }
  const columns = lean ? null : indexedColumns(table, { objectKeyed: sealedLayout === true });
  const objectKeyed = !!columns && columns._id === 'object-id';
  const compileFilter = (ast, params) => strictFilter(ast, params, {
    legacyPatterns, dottedDomain, columns, leanDomain: lean ? tableName : undefined, leanNamespace: lean?.namespace, storageKeysNamespace: lean?.storageKeysNamespace
  });
  const physical = lean && require('./lean-clinical-write')(connection, tableName, lean);
  const indexName = physical ? tableName + '_rows' : tableName;
  // A lean table's locked read seeks the physical rows the filter implies
  // (an index range) before rebuilding and testing them.
  const lockedFrom = (ast, params) => physical ? physical.lockedWhere(compileLeanSeek(ast, params, { leanDomain: tableName, storageKeysNamespace: lean.storageKeysNamespace })) : from;
  const rowLock = physical ? ' FOR UPDATE OF row_source' : ' FOR UPDATE';

  function document (doc) {
    if (!doc || Object.getPrototypeOf(doc) !== Object.prototype
      || Reflect.ownKeys(doc).length !== Object.keys(doc).length) throw unsupported('document');
    const { _id, ...rest } = doc;
    fields(rest, 'document', true, true);
    if (_id !== undefined) encodeDocument({ _id });
    return { _id, rest };
  }

  function duplicate (error) {
    if (error.code !== '23505' || (error.table !== indexName && !(tableName === 'devicestatus' && error.table === 'devicestatus_rows'))
      || (parts.length === 2 && error.schema !== parts[0])) return error;
    const index = error.constraint === indexName + '_pkey' ? '_id_'
      : ['identifier_unique', tableName + '_identifier_unique'].includes(error.constraint) ? 'identifier_unique'
        : error.constraint === 'entries_tenant_date_type' ? 'date_type' : null;
    if (!index) return error;
    const mapped = new Error('duplicate key error index: ' + index + ' ', { cause: error });
    mapped.code = 11000;
    mapped.keyPattern = index === '_id_' ? { _id: 1 } : index === 'date_type' ? { date: 1, type: 1 } : { identifier: 1 };
    // entries-key-collision-replies: an edit that moves a record onto another
    // record's (date, type) is refused with 409.
    if (index === 'date_type') mapped.status = 409;
    return mapped;
  }

  async function recoverable (fn) {
    if (typeof connection.withSavepoint !== 'function') throw unsupported('connection without savepoints');
    try { return await connection.withSavepoint(fn); } catch (error) {
      const mapped = duplicate(error);
      // A statement refused as a duplicate changed no row: its savepoint is rolled back.
      if (mapped.code === 11000) windowMark.touch();
      throw mapped;
    }
  }

  async function insert (doc) {
    lateStamp.translateFields(doc);
    const { _id, rest } = document(doc);
    const id = _id === undefined ? new ObjectId() : _id;
    const row = encodeDocument({ ...rest, _id: id });
    if (physical) {
      const inserted = await physical.insertRows([row], timed);
      noteRow(timed ? inserted.rows[0].lowest : null);
      return id;
    }
    const inserted = await connection.query(`INSERT INTO ${from} (tenant_id, id_kind, doc)` +
      " VALUES (NULLIF(current_setting('app.current_tenant_id', true), '')::uuid, $1, $2::jsonb)" + (wt ? ` RETURNING ${wt} AS window_time` : ''),
    [row.id_kind, JSON.stringify(row.doc)]);
    noteRow(wt ? inserted.rows[0]?.window_time : null);
    return id;
  }

  // The row MongoDB's unsorted replaceOne/updateOne reaches first (naturalReplace).
  // Lean entries carry no resend rank: their first match is the lowest tagged identity.
  const naturalOrderBy = ast => keyOrder && treatmentKeyOrder.applies(ast) ? treatmentKeyOrder.ORDER_BY
    : physical && tableName === 'entries' ? 'lean_object_id ASC' : 'resend_order ASC';

  // one: the identifier sort's first row; 'natural': the row MongoDB finds
  // first (naturalReplace; MongoDB's updateOne over records equal in the filter).
  function targets (ast, params, one) {
    const where = compileFilter(ast, params);
    const natural = one === 'natural';
    const order = one && !natural ? compileSort({ identifier: -1, _id: -1 }, params) : null;
    const limit = natural ? 1 : params.add(RESOLVE_CAP + 1);
    const lockOrder = order ? order.orderBy : natural ? naturalOrderBy(ast) : 'tenant_id, id_kind, "_id"';
    return `locked AS (SELECT tenant_id, id_kind, "_id", doc${physical ? ', stored_extras, lean_object_id' : objectKeyed ? ', object_id' : ''}${timed ? ', ' + timed.column + ' AS window_time' : ''} FROM ${lockedFrom(ast, params)} WHERE ${where}` +
      ` ORDER BY ${lockOrder} LIMIT ${limit}${rowLock}),` +
      ` targets AS (SELECT *, ${order ? `COALESCE(bool_or(${order.unsortable || 'false'}) OVER (), false)` : 'false'} AS unsortable FROM locked` +
      (order ? ` ORDER BY ${order.orderBy} LIMIT 1` : '') + ')';
  }

  // Row locks preserve fields across concurrent updates. The identity includes
  // the stored kind and tenant even when the legacy textual IDs are equal.
  // Device status (record-identity-parity): the 12-byte key its primary key serves.
  const identity = objectKeyed ? 'e.object_id = t.object_id'
    : 'e.tenant_id = t.tenant_id AND e.id_kind = t.id_kind AND e."_id" = t."_id"';

  async function update (ast, change, one, historyAllocator) {
    lateStamp.translateFields(change.values);
    const params = new Params();
    const selected = targets(ast, params, one);
    let next = `(t.doc - ${params.add(change.removed)}::text[]) || ${params.add(JSON.stringify(change.values))}::jsonb`;
    let source = 'targets';
    if (historyAllocator) {
      // A single DELETE can mark several typed identities. An exclusive
      // millisecond cursor must be able to reach each one at a page boundary.
      source = '(SELECT *, row_number() OVER (ORDER BY id_kind, "_id") - 1 AS stamp_offset FROM targets)';
      const first = params.add(change.values.srvModified);
      next = `(${next}) || jsonb_build_object('srvModified', ${first}::bigint + t.stamp_offset)`;
    }
    if (physical) {
      const data = await connection.query(`WITH ${selected} SELECT id_kind, ` +
        `t.doc - ARRAY(SELECT jsonb_object_keys(t.stored_extras)) AS typed_doc, (t.doc IS DISTINCT FROM (${next})) AS changed,` +
        (timed ? ' t.window_time::text AS window_time,' : '') +
        (historyAllocator ? ` (${next})->>'srvModified' AS next_stamp,` : '') +
        ` (SELECT count(*) FROM locked) AS target_count, t.unsortable FROM ${source} AS t`, params.values);
      if (data.rows.some(r => Number(r.target_count) > RESOLVE_CAP)) throw unsupported('write target limit of ' + RESOLVE_CAP + ' exceeded');
      if (data.rows.some(r => r.unsortable)) throw unsupported('identifier sort over an array or subdocument');
      const changed = await physical.patch(data.rows, change, timed, historyAllocator);
      if (!changed.length) windowMark.touch();
      else {
        for (const row of data.rows) if (row.changed) noteRow(row.window_time);
        for (const row of changed) noteRow(row.window_time);
      }
      if (historyAllocator && data.rows.length > 1) historyAllocator.next(change.values.srvModified + data.rows.length - 1);
      return { matchedCount: data.rows.length, modifiedCount: changed.length, acknowledged: true };
    }
    const cap = params.add(RESOLVE_CAP);
    const targetCount = '(SELECT count(*) FROM locked)';
    // Compare with the locked version, not e's potentially pre-wait snapshot.
    const result = await connection.query(`WITH ${selected}, changed AS (` +
      `UPDATE ${from} AS e SET doc = ${next} FROM ${source} AS t WHERE ${identity} AND ${targetCount} <= ${cap} AND NOT t.unsortable` +
      ` AND t.doc IS DISTINCT FROM (${next}) RETURNING ${timed ? 't.window_time AS window_before, e.' + timed.column + ' AS window_after' : '1'})` +
      ' SELECT (SELECT count(*) FROM targets) AS matched, (SELECT count(*) FROM changed) AS modified,' +
      (timed ? ` ${lowestOf('changed', 'LEAST(window_before, window_after)')} AS window_lowest,` +
        ' (SELECT bool_or(window_before IS NULL OR window_after IS NULL) FROM changed) AS window_null,' : '') +
      ` ${targetCount} > ${cap} AS over_cap,` +
      ' (SELECT bool_or(unsortable) FROM targets) AS unsortable', params.values);
    if (result.rows[0].over_cap) throw unsupported('write target limit of ' + RESOLVE_CAP + ' exceeded');
    if (result.rows[0].unsortable) throw unsupported('identifier sort over an array or subdocument');
    const matchedCount = Number(result.rows[0].matched);
    noteSet(result.rows[0].modified, result.rows[0].window_lowest, result.rows[0].window_null);
    if (historyAllocator && matchedCount > 1) {
      // The tenant clock and these data rows commit together. The allocator
      // also refuses overflow here, rolling the whole mutation back.
      historyAllocator.next(change.values.srvModified + matchedCount - 1);
    }
    return { matchedCount, modifiedCount: Number(result.rows[0].modified), acknowledged: true };
  }

  async function remove (ast, one) {
    const params = new Params();
    const selected = targets(ast, params, one);
    const cap = params.add(RESOLVE_CAP);
    const targetCount = '(SELECT count(*) FROM locked)';
    const result = await connection.query(`WITH ${selected}, removed AS (DELETE FROM ${physical ? physical.rows : from} AS e` +
      ` USING targets AS t WHERE ${physical ? physical.deleteIdentity : identity} AND ${targetCount} <= ${cap} AND NOT t.unsortable RETURNING ${timed ? 't.window_time AS window_before' : '1'})` +
      ' SELECT (SELECT count(*) FROM removed) AS deleted,' +
      (timed ? ` ${lowestOf('removed', 'window_before')} AS window_lowest, (SELECT bool_or(window_before IS NULL) FROM removed) AS window_null,` : '') +
      ` ${targetCount} > ${cap} AS over_cap,` +
      ' (SELECT bool_or(unsortable) FROM targets) AS unsortable', params.values);
    if (result.rows[0].over_cap) throw unsupported('write target limit of ' + RESOLVE_CAP + ' exceeded');
    if (result.rows[0].unsortable) throw unsupported('identifier sort over an array or subdocument');
    noteSet(result.rows[0].deleted, result.rows[0].window_lowest, result.rows[0].window_null);
    return Number(result.rows[0].deleted);
  }

  function byIdentifier (identifier, storedId) {
    if (typeof identifier !== 'string') throw unsupported('non-string identifier');
    if (storedId !== undefined) {
      encodeDocument({ _id: storedId });
      return fromMongo({ _id: storedId });
    }
    return fromMongo(utils.filterForOne(identifier));
  }

  function requiredFilter (ast) {
    if (ast === undefined || ast === null) throw new TypeError('$: filter node must be an object');
    return ast;
  }

  function checkedFilter (ast) {
    compileFilter(requiredFilter(ast), new Params());
    return ast;
  }

  function everyForm (identifier, resolved) {
    if (typeof identifier !== 'string') throw unsupported('non-string identifier');
    const ids = idForms.isHexId(identifier) ? idForms.idForms(identifier) : [identifier];
    const ast = or(cmp('eq', 'identifier', identifier), and(cmp('in', '_id', ids),
      cmp('in', 'identifier', [null, '', 0, false])));
    if (resolved === undefined || resolved === null) return ast;
    if (!Array.isArray(resolved)) throw unsupported('resolved identities');
    return and(ast, cmp('in', '_id', resolved));
  }

  async function selected (ast, limit, sorted = true) {
    const params = new Params();
    const where = compileFilter(ast, params);
    const order = sorted ? compileSort({ identifier: -1, _id: -1 }, params) : null;
    const result = await connection.query('SELECT id_kind, doc' +
      (order ? `, bool_or(${order.unsortable || 'false'}) OVER () AS unsortable` : '') +
      ` FROM ${from} WHERE ${where}` + (order ? ` ORDER BY ${order.orderBy}` : '') +
      (limit ? ` LIMIT ${params.add(limit)}` : ''), params.values);
    if (result.rows.some(row => row.unsortable)) throw unsupported('identifier sort over an array or subdocument');
    lateStamp.recordRead(from, ast, result.rows);
    return result.rows.map(decodeDocument);
  }

  // MongoDB seeds an upserted document from the filter's equality clauses
  // only. A `$ne` clause (softDeleted.visible's isValid, INC-P2) adds nothing
  // to the seed; any other operator stays refused.
  function equalitySeed (ast, replacement = false) {
    const entries = [];
    const seen = new Set();
    function visit (node) {
      if (node.op === 'and') return node.nodes.forEach(visit);
      if (replacement && (node.op !== 'eq' || node.field !== '_id')) return;
      if (node.op === 'ne') return;
      if (node.op !== 'eq') throw unsupported('upsert insertion requires conjunctive equality filter');
      if (seen.has(node.field)) throw unsupported('repeated upsert equality field');
      seen.add(node.field);
      entries.push([node.field, node.value]);
    }
    visit(ast);
    const seed = Object.fromEntries(entries);
    document(seed);
    return seed;
  }

  // The declared entries key an op filter names (resend-match-declared-typed-key):
  // exactly `date` (a finite number) and `type` (a string) equal, with at most
  // the visible-record clause softDeleted adds. Anything else is null.
  function entriesKey (ast) {
    if (!physical || tableName !== 'entries' || !ast || ast.op !== 'and') return null;
    let date, type, extra = 0;
    for (const n of ast.nodes) {
      if (n.op === 'eq' && n.field === 'date' && typeof n.value === 'number' && Number.isFinite(n.value) && date === undefined) date = n.value;
      else if (n.op === 'eq' && n.field === 'type' && typeof n.value === 'string' && type === undefined) type = n.value;
      else if (n.op === 'ne' && n.field === 'isValid' && n.value === false) extra++;
      else return null;
    }
    if (date === undefined || type === undefined || extra > 1) return null;
    return and(cmp('eq', 'date', date), cmp('eq', 'type', type));
  }

  // S1: an entries merge upsert on its declared key. One INSERT ... ON
  // CONFLICT (tenant, date, type); on a held key the op's changes apply to the
  // row holding it, whether live or deleted (entries-key-collision-replies:
  // the unique key leaves no second row beside a deleted one; the merge's
  // isValid removal revives it). The write clock still stamps srvModified.
  async function keyedMerge (op, key) {
    const seed = equalitySeed(key);
    const doc = { ...seed, ...op.onInsert, ...op.doc };
    op.patch.removed.forEach(field => { delete doc[field]; });
    lateStamp.translateFields(doc);
    const { _id, rest } = document(doc);
    const id = _id === undefined ? new ObjectId() : _id;
    const added = await physical.insertKeyed(encodeDocument({ ...rest, _id: id }), timed);
    if (added.inserted) { noteRow(timed ? added.window : null); return { upsertedCount: 1, upsertedId: id }; }
    const updated = await update(key, op.patch, false);
    if (updated.matchedCount !== 1) throw new Error('Entries key conflict without one holder: ' + updated.matchedCount);
    return updated;
  }

  function sameId (left, right) {
    const a = encodeDocument({ _id: left }), b = encodeDocument({ _id: right });
    return a.id_kind === b.id_kind && a.doc._id === b.doc._id;
  }

  async function replace (ast, doc, upsert) {
    lateStamp.translateFields(doc);
    const incoming = document(doc);
    const params = new Params();
    const where = compileFilter(ast, params);
    // Lock before choosing/replacing so omitted fields really disappear and
    // the stored identity cannot be changed by a replacement.
    const found = await connection.query(`SELECT id_kind, doc${wt ? ', ' + wt + ' AS window_time' : ''} FROM ${lockedFrom(ast, params)} WHERE ${where}` +
      (naturalReplace ? ` ORDER BY ${naturalOrderBy(ast)} LIMIT 1` : ' ORDER BY id_kind, "_id" LIMIT 2') + rowLock, params.values);
    if (found.rows.length > 1) throw unsupported('ambiguous replacement filter');
    const rows = found.rows.map(decodeDocument);
    const stored = rows[0];
    if (!stored) {
      if (!upsert) return { matchedCount: 0, modifiedCount: 0, acknowledged: true };
      const seed = equalitySeed(ast, true);
      if (seed._id !== undefined && incoming._id !== undefined && !sameId(seed._id, incoming._id)) {
        throw unsupported('replacement changes upsert _id');
      }
      const id = await insert({ ...doc, _id: incoming._id === undefined ? seed._id : incoming._id });
      return { matchedCount: 0, modifiedCount: 0, acknowledged: true, upsertedCount: 1, upsertedId: id };
    }
    if (incoming._id !== undefined && !sameId(incoming._id, stored._id)) throw unsupported('replacement changes stored _id');
    const row = encodeDocument({ ...doc, _id: stored._id });
    const byKey = objectKeyed ? 'object_id = decode($3, \'hex\') AND $2::text = \'objectid\'' : 'id_kind = $2 AND "_id" = $3';
    const reply = physical ? await physical.replace(row, timed) : await connection.query(`UPDATE ${from} SET doc = $1::jsonb WHERE ${byKey}` +
      ' AND doc IS DISTINCT FROM $1::jsonb' + (wt ? ` RETURNING ${wt} AS window_time` : ''), [JSON.stringify(row.doc), row.id_kind, String(stored._id)]);
    if (!reply.rowCount) windowMark.touch();
    else { noteRow(wt ? found.rows[0].window_time : null); noteRow(wt ? reply.rows[0]?.window_time : null); }
    return { matchedCount: 1, modifiedCount: reply.rowCount, acknowledged: true, upsertedCount: 0, upsertedId: null };
  }

  // NS_CLOCK_LATE_STAMP (late-stamp.js). Before the clock row is held, a batch
  // that only inserts new rows is inserted by one statement under the clock.
  // Only when the batch's own filters, _ids and identifiers name no stored row
  // (read before the clock, validated under it) and no earlier row of the same
  // batch: exactly when the per-operation path would insert every row and
  // match none. Anything else takes the clock and runs the per-operation path.
  async function storedAny (asts) {
    let any = false;
    for (let start = 0; start < asts.length && !any; start += LATE_FILTERS_PER_READ) {
      const chunk = asts.slice(start, start + LATE_FILTERS_PER_READ);
      const params = new Params();
      const where = compileFilter(chunk.length === 1 ? chunk[0] : or(...chunk), params);
      const result = await connection.query(`SELECT id_kind, doc FROM ${from} WHERE ${where} LIMIT 1`, params.values);
      chunk.forEach(ast => lateStamp.recordRead(from, ast, result.rows));
      any = result.rows.length > 0;
    }
    return any;
  }

  function uniqueKeys (rows, asts) {
    const ids = new Set(), identifiers = new Set(), explicit = [], named = [];
    for (const row of rows) {
      const key = row.id_kind + ':' + row.doc._id;
      if (ids.has(key)) return false;
      ids.add(key);
      if (row.explicit !== undefined) explicit.push(row.explicit);
      const identifier = row.doc.identifier;
      if (typeof identifier === 'string' && identifier !== '') {
        if (identifiers.has(identifier)) return false;
        identifiers.add(identifier);
        named.push(identifier);
      }
    }
    if (explicit.length) asts.push(cmp('in', '_id', explicit));
    if (named.length) asts.push(cmp('in', 'identifier', named));
    return true;
  }

  async function insertSet (rows) {
    const returned = timed ? timed.column : '1';
    rows.forEach(row => lateStamp.translateFields(row.doc));
    const payload = physical ? null : JSON.stringify(rows.map(row => ({ k: row.id_kind, d: row.doc })));
    let result;
    try {
      result = physical ? await physical.insertRows(rows, timed) : await connection.query(`WITH inserted AS (INSERT INTO ${from} (tenant_id, id_kind, doc)` +
        " SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid, x.e->>'k', x.e->'d'" +
        ` FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x(e, ord) ORDER BY x.ord RETURNING ${returned} AS w)` +
        ' SELECT count(*) AS n, min(w)::text AS lowest, bool_or(w IS NULL) AS any_null FROM inserted', [payload]);
    } catch (error) { throw duplicate(error); }
    if (Number(result.rows[0].n) !== rows.length) throw new Error('Late-stamp insert wrote ' + result.rows[0].n + ' of ' + rows.length + ' rows');
    noteSet(result.rows[0].n, result.rows[0].lowest, result.rows[0].any_null);
  }

  // Under the clock: insert set-based unless a concurrent commit overlapped.
  async function lateInsert (rows) {
    if (await lateStamp.lock()) return false;
    await insertSet(rows.map(({ id_kind, doc }) => ({ id_kind, doc })));
    return true;
  }

  async function deferBulk (batch) {
    if (!lateStamp.unlocked() || !batch.ops.length || batch.ops.some(op => !op.remove && op.merge)) return null;
    const { matcher } = require('./projection-memory-read');
    const rows = [], asts = [];
    const reply = { upsertedIds: {}, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    for (let index = 0; index < batch.ops.length; index++) {
      const op = batch.ops[index];
      const ast = op.remove || op.ast;
      let match;
      try { match = matcher(ast); } catch { return null; }
      if (rows.some(row => match(row))) return null;
      asts.push(ast);
      if (op.remove) continue;
      const incoming = document(op.doc);
      let seed;
      try { seed = equalitySeed(op.ast, true); } catch { return null; }
      if (seed._id !== undefined && incoming._id !== undefined && !sameId(seed._id, incoming._id)) return null;
      const chosen = incoming._id === undefined ? seed._id : incoming._id;
      const id = chosen === undefined ? new ObjectId() : chosen;
      rows.push(Object.assign(encodeDocument({ ...incoming.rest, _id: id }), { explicit: chosen }));
      reply.upsertedIds[index] = id;
      reply.upsertedCount++;
    }
    if (!uniqueKeys(rows, asts) || await storedAny(asts) || !await lateInsert(rows)) return null;
    return reply;
  }

  async function deferMany (docs) {
    if (!lateStamp.unlocked() || !docs.length) return null;
    const ids = [];
    const rows = docs.map(doc => {
      const { _id, rest } = document(doc);
      const id = _id === undefined ? new ObjectId() : _id;
      ids.push(id);
      return Object.assign(encodeDocument({ ...rest, _id: id }), { explicit: _id });
    });
    const asts = [];
    if (!uniqueKeys(rows, asts) || (asts.length && await storedAny(asts)) || !await lateInsert(rows)) return null;
    const result = { inserted: 0, insertedIds: {} };
    ids.forEach((id, index) => { docs[index]._id = id; result.insertedIds[index] = id; result.inserted++; });
    return result;
  }

  function prepareBulk (ops, opts) {
    const o = options(opts, ['mode', 'ordered']);
    const mode = o.mode || 'replace';
    if (mode !== 'replace' && mode !== 'merge') throw unsupported('bulk mode ' + mode);
    if (!Array.isArray(ops)) throw unsupported('bulk operations');
    return { ordered: o.ordered !== false, ops: ops.map(op => {
      if (!op || Object.getPrototypeOf(op) !== Object.prototype) throw unsupported('bulk operation');
      const allowed = op.remove ? ['remove'] : ['filter', 'doc', 'setOnInsert', 'unset', 'merge'];
      if (Object.keys(op).some(key => !allowed.includes(key))) throw unsupported('bulk operation fields');
      const ast = checkedFilter(op.remove || op.filter);
      if (op.remove) return { remove: ast };
      const { _id, rest } = document(op.doc);
      const merge = mode === 'merge' || op.merge === true;
      if (op.merge !== undefined && typeof op.merge !== 'boolean') throw unsupported('merge flag');
      if (!merge && (op.setOnInsert || op.unset)) throw unsupported('replacement insert/unset fields');
      const onInsert = op.setOnInsert === undefined ? {} : op.setOnInsert;
      document(onInsert);
      if (merge && _id !== undefined) throw unsupported('merge _id outside setOnInsert');
      const patch = changes(rest, op.unset);
      if (Object.keys(onInsert).some(key => Object.hasOwn(rest, key) || patch.removed.includes(key))) {
        throw unsupported('conflicting setOnInsert field');
      }
      return { ast, doc: op.doc, patch, onInsert, merge };
    }) };
  }

  return {
    validateDocument: document,
    validatePatch: doc => fields(doc, 'patch'),

    async insertOne (doc, opts) {
      const o = options(opts, ['normalize']);
      document(doc);
      await lateStamp.lock();
      const id = await recoverable(() => insert(doc));
      if (o.normalize !== false) delete doc._id;
      else doc._id = id;
      return doc.identifier || id.toString();
    }

    , async insertMany (docs, opts) {
      const o = options(opts, ['ordered']);
      if (!Array.isArray(docs)) throw unsupported('insert documents');
      docs.forEach(document);
      const late = await deferMany(docs);
      if (late) return late;
      await lateStamp.lock();
      const result = { inserted: 0, insertedIds: {} };
      const writeErrors = [];
      for (let index = 0; index < docs.length; index++) {
        try {
          const id = await recoverable(() => insert(docs[index]));
          docs[index]._id = id;
          result.insertedIds[index] = id;
          result.inserted++;
        } catch (error) {
          if (error.code !== 11000) throw error;
          writeErrors.push({ index, code: error.code, errmsg: error.message, keyPattern: error.keyPattern });
          if (o.ordered !== false) break;
        }
      }
      if (writeErrors.length) {
        const error = new Error('PostgreSQL collection insert batch failed');
        Object.assign(error, { code: 11000, writeErrors, result: { ...result, insertedCount: result.inserted } });
        throw error;
      }
      return result;
    }

    , async updateOne (identifier, setFields, unsetFields, storedId) {
      await lateStamp.lock();
      const ast = byIdentifier(identifier, storedId), patch = changes(setFields, unsetFields);
      const result = await update(ast, patch, storedId === undefined);
      return { updated: result.modifiedCount };
    }

    , async deleteOne (identifier) {
      await lateStamp.lock();
      return { deleted: await remove(byIdentifier(identifier), true) };
    }

    , async updateMany (ast, change, opts) {
      options(opts, ['v1', 'one']);
      if (!change || Object.keys(change).some(key => key !== 'set' && key !== 'unset')) throw unsupported('changes');
      const patch = changes(change.set === undefined || change.set === null ? {} : change.set, change.unset);
      if (!Object.keys(patch.values).length && !patch.removed.length) throw new TypeError('updateMany requires a non-empty set or unset');
      await lateStamp.lock();
      return update(requiredFilter(ast), patch, false);
    }

    , async deleteMany (ast, opts) {
      options(opts, ['v1', 'one']);
      await lateStamp.lock();
      const deleted = await remove(requiredFilter(ast), false);
      return { acknowledged: true, deletedCount: deleted, deleted };
    }

    , async replaceOne (identifier, doc, storedId) {
      document(doc);
      const ast = byIdentifier(identifier, storedId);
      await lateStamp.lock();
      // Identifier fallback is a disjunction, not an insertion seed.
      return recoverable(async function () {
        const found = await selected(ast, 1);
        const filter = found.length ? fromMongo({ _id: found[0]._id })
          : fromMongo({ _id: storedId === undefined ? (doc._id === undefined ? new ObjectId() : doc._id) : storedId });
        return (await replace(filter, doc, true)).matchedCount;
      });
    }

    , async replaceFiltered (ast, doc, opts) {
      const o = options(opts, ['upsert']);
      checkedFilter(ast);
      document(doc);
      await lateStamp.lock();
      const reply = await recoverable(() => replace(ast, doc, !!o.upsert));
      if (!o.upsert) { delete reply.upsertedCount; delete reply.upsertedId; }
      return reply;
    }

    , async bulkUpsert (ops, opts) {
      const batch = prepareBulk(ops, opts);
      const late = await deferBulk(batch);
      if (late) return late;
      await lateStamp.lock();
      const reply = { upsertedIds: {}, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      const errors = [];
      for (let index = 0; index < batch.ops.length; index++) {
        const op = batch.ops[index];
        try {
          const result = await recoverable(async function () {
            if (op.remove) { await remove(op.remove, false); return {}; }
            if (!op.merge) return replace(op.ast, op.doc, true);
            const key = entriesKey(op.ast);
            if (key) return keyedMerge(op, key);
            const updated = await update(op.ast, op.patch, naturalReplace ? 'natural' : false);
            if (updated.matchedCount > 1) throw unsupported('ambiguous merge upsert filter');
            if (updated.matchedCount) return updated;
            const seed = equalitySeed(op.ast);
            if (seed._id !== undefined && op.onInsert._id !== undefined && !sameId(seed._id, op.onInsert._id)) {
              throw unsupported('merge changes upsert _id');
            }
            const doc = { ...seed, ...op.onInsert, ...op.doc };
            op.patch.removed.forEach(key => { delete doc[key]; });
            return { upsertedCount: 1, upsertedId: await insert(doc) };
          });
          for (const key of ['matchedCount', 'modifiedCount', 'upsertedCount']) reply[key] += result[key] || 0;
          if (result.upsertedCount) reply.upsertedIds[index] = result.upsertedId;
        } catch (error) {
          if (error.code !== 11000) throw error;
          errors.push({ index, code: error.code, errmsg: error.message, keyPattern: error.keyPattern });
          if (batch.ordered) break;
        }
      }
      if (errors.length) {
        const error = new Error('PostgreSQL entries bulk write failed');
        error.code = 11000;
        error.writeErrors = errors;
        error.result = reply;
        throw error;
      }
      return reply;
    }

    , async updateEveryForm (identifier, setFields, resolved) {
      const patch = changes(setFields);
      const mayMarkMany = setFields.isValid === false && Number.isSafeInteger(setFields.srvModified) &&
        (!Array.isArray(resolved) || resolved.length > 1);
      await lateStamp.lock();
      const allocator = mayMarkMany && srvDates.allocationContext();
      const ast = everyForm(identifier, resolved);
      return { updated: (await update(ast, patch, false, allocator)).modifiedCount };
    }

    , async deleteEveryForm (identifier, resolved) {
      await lateStamp.lock();
      return { deleted: await remove(everyForm(identifier, resolved), false) };
    }

    , async resolveOne (identifier) {
      return (await selected(byIdentifier(identifier), 1)).map(doc => doc._id);
    }

    , async resolveEveryForm (identifier, cap) {
      if (!Number.isInteger(cap) || cap < 1) throw new TypeError('resolve needs a positive cap');
      if (cap > RESOLVE_CAP) throw unsupported('resolved identity limit of ' + RESOLVE_CAP + ' exceeded');
      const docs = await selected(everyForm(identifier), cap + 1, false);
      return docs.length > cap ? null : docs.map(doc => doc._id);
    }

    , async findByIds (ids) {
      if (Array.isArray(ids) && ids.length > RESOLVE_CAP) {
        throw unsupported('resolved identity limit of ' + RESOLVE_CAP + ' exceeded');
      }
      const docs = await selected(cmp('in', '_id', ids), RESOLVE_CAP + 1, false);
      if (docs.length > RESOLVE_CAP) throw unsupported('resolved identity limit of ' + RESOLVE_CAP + ' exceeded');
      return docs;
    }

    , async resolveOr (filterDef, cap) {
      if (!Number.isInteger(cap) || cap < 1) throw new TypeError('resolve needs a positive cap');
      if (cap > RESOLVE_CAP) throw unsupported('resolved identity limit of ' + RESOLVE_CAP + ' exceeded');
      const docs = await selected(fromMongo(utils.parseFilter(filterDef, 'or')), cap + 1, false);
      return docs.length > cap ? null : docs.map(doc => doc._id);
    }

    , async deleteManyOr (filterDef, resolved) {
      const ast = fromMongo(utils.parseFilter(filterDef, 'or'));
      await lateStamp.lock();
      return { deleted: await remove(Array.isArray(resolved) ? and(ast, cmp('in', '_id', resolved)) : ast, false) };
    }
  };
};
