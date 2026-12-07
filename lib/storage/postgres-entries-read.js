// Read-only entries methods over PostgreSQL, mirroring the answers of
// lib/api3/storage/mongoCollection/find.js findMany/findFiltered/findOne and
// modify.js count for the subset lib/storage/postgres-filter.js supports.
//
// Dormant: not registered as a storage backend, creates no schema and holds
// no write path. Every query goes through the tenant-bound transaction of
// lib/storage/postgres-connection.js, so an unbound caller is refused before
// SQL is sent, and rows are decoded by lib/storage/postgres-identity.js so an
// ObjectId _id and its same-spelling string stay distinct.

'use strict';

const { EXCEPTION: entryException } = require('./postgres-follower-entries');

const { decodeDocument } = require('./postgres-identity');
const { fromMongo } = require('./filter');
const treatmentKeyOrder = require('./treatment-key-order');
const { compileFilter: strictFilter, compileSort, leanValue, bound, canonicalBound, Params, indexedColumns, UnsupportedQueryError } = require('./postgres-filter');
const utils = require('../api3/storage/mongoCollection/utils');
// The identifier bound's array arm (postgres-filter.js); no index serves it (C3(5), 2026-12-07).
const IDENTIFIER_ARRAYS = "jsonb_typeof(doc -> 'identifier') = 'array'";

const LATEST_TIME_DOMAINS = new Set(['devicestatus', 'treatments', 'entries']);
const TIME_COMPARISONS = Object.freeze({ gt: '>', gte: '>=', lt: '<', lte: '<=' });
const TABLE_PART = /^[a-z_][a-z0-9_]*$/;
const PROJECTION_PART = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FIND_OPTIONS = new Set(['sort', 'limit', 'skip', 'projection', 'options', 'readOptions', 'v1']);
const FIND_MANY_ARGUMENTS = new Set(['filter', 'logicalOperator', 'onlyValid', 'sort', 'limit', 'skip', 'projection', 'options']);
// The order find.js findOne/findOneFilter read in: a record with its own
// identifier first, then of two copies stored by _id the ObjectId one.
const ONE_ORDER = { identifier: -1, _id: -1 };

function unsupported (message) {
  return new UnsupportedQueryError(message);
}

function emptyProjection (projection) {
  return projection === undefined || projection === null
    || (typeof projection === 'object' && !Array.isArray(projection) && !Object.keys(projection).length);
}

function projectionPaths (projection) {
  if (emptyProjection(projection)) return null;
  if (Object.getPrototypeOf(projection) !== Object.prototype) throw unsupported('projection');

  const entries = Object.entries(projection);
  for (const [field, include] of entries) {
    if (field.split('.').some(part => !PROJECTION_PART.test(part))
      || include !== 1) throw unsupported('projection');
  }

  return entries.map(([field]) => field);
}

function includePaths (value, paths) {
  if (Array.isArray(value)) return value.map(item => includePaths(item, paths));
  if (!value || typeof value !== 'object') return value;

  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (paths.includes(key)) {
      result[key] = item;
      continue;
    }

    const nested = paths.filter(path => path.startsWith(key + '.'))
      .map(path => path.slice(key.length + 1));
    if (nested.length) result[key] = includePaths(item, nested);
  }
  return result;
}

// A query has one projection, not one per returned row. Keep the prepared
// field paths local to that read; no request or document is retained.
function documentProjector (projection) {
  const paths = projectionPaths(projection);
  if (!paths) return doc => doc;
  const fields = paths.filter(field => field !== '_id');
  return doc => {
    const projected = includePaths(doc, fields);
    if (Object.hasOwn(doc, '_id')) projected._id = doc._id;
    return projected;
  };
}

function projectDocument (doc, projection) {
  return documentProjector(projection)(doc);
}

function refuseCommon (o) {
  if (o.v1) throw unsupported('API v1 dialect');
  if (o.readOptions !== undefined) throw unsupported('driver readOptions');
  projectionPaths(o.projection);
}

// All ordinary reads use BSON kind and value to break a requested tie.
const leanCodec = require('./lean-clinical-codec');
const leanDecode = require('./lean-clinical-decode');
const leanLayout = require('./lean-clinical-layout');
const ID_ORDER = compileSort({ _id: 1 }, new Params()).orderBy;

module.exports = function postgresEntriesRead ({ connection, table = 'entries', naturalOrder = false, legacyPatterns = false, dottedDomain, indexedHistory = false, keyOrder = false, latestTimeDomain, lean, objectKeyed = false } = {}) {
  const columns = indexedColumns(table, { objectKeyed: objectKeyed === true });
  const compileFilter = (ast, params) => strictFilter(ast, params, { legacyPatterns, dottedDomain, columns: lean ? null : columns, leanDomain: lean?.domain, leanNamespace: lean?.namespace, storageKeysNamespace: lean?.storageKeysNamespace });
  if (!connection || typeof connection.query !== 'function') {
    throw new TypeError('PostgreSQL entries read requires a tenant-bound connection');
  }
  const parts = typeof table === 'string' ? table.split('.') : [];
  if (!parts.length || parts.length > 2 || !parts.every(part => TABLE_PART.test(part))) {
    throw new TypeError('PostgreSQL entries read requires a plain table name');
  }
  const from = parts.map(part => `"${part}"`).join('.');

  if (lean && (table !== lean.namespace + '.' + lean.domain || !Object.hasOwn(leanCodec.columns, lean.domain))) {
    throw new TypeError('Lean clinical reads require the bound domain table');
  }
  // Lean (C3(3), C3(4)): every read selects the bound tenant's physical rows
  // through physicalRelation, never the view, and the document is rebuilt in
  // Node from the typed columns, extras and one label map per operation.
  const rowsTable = lean && '"' + lean.namespace + '"."' + lean.domain + '_rows"';
  const source = lean ? '(' + leanLayout.physicalRelation(lean) + ') lean_rows' : from;
  const tenantKey = lean && leanDecode.tenantKeySql(lean.storageKeysNamespace);
  const lateral = alias => leanLayout.physicalRelation({ ...lean, rowAlias: alias });
  const selectedColumns = lean ? 'id_kind' + require('./lean-clinical-read').plan([lean.domain]).from(lean.domain) : 'id_kind, doc';
  const identityOrder = lean ? compileSort({ _id: 1 }, new Params(), { lean: true }).orderBy : ID_ORDER;

  // Physical connections select the explicit read-only port. Query-only
  // projection facades keep the transaction owned by their source.
  function query (text, values) {
    return typeof connection.readOnlyTransaction === 'function'
      ? connection.readOnlyTransaction(() => connection.query(text, values))
      : connection.query(text, values);
  }
  function snapshot (fn) {
    return typeof connection.readOnlyTransaction === 'function' ? connection.readOnlyTransaction(fn) : fn();
  }

  function conjuncts (node) {
    return node?.op === 'and' ? node.nodes.flatMap(conjuncts) : [node];
  }

  function latestTimeRange (ast, o) {
    const numeric = latestTimeDomain === 'entries';
    const field = numeric ? 'date' : 'created_at';
    if (latestTimeDomain !== parts.at(-1) || !LATEST_TIME_DOMAINS.has(latestTimeDomain) ||
        !Number.isSafeInteger(o.limit) || o.limit < 1 || o.skip || o.sort?.[field] !== -1 || Object.keys(o.sort).length !== 1) return null;
    if (numeric) {
      // Additional predicates can have a more selective access path of their
      // own. Keep those lookups on the original planner path.
      const terms = conjuncts(ast);
      const bounds = terms.filter(n => n?.field === 'date');
      const admitsBound = lean ? Number.isFinite : Number.isSafeInteger;
      if (!bounds.length || !bounds.every(n => Object.hasOwn(TIME_COMPARISONS, n.op) && admitsBound(n.value))) return null;
      return terms.every(n => n.field === 'date' || (n.field === 'type' && n.op === 'eq' && typeof n.value === 'string') ||
        (n.field === 'isValid' && n.op === 'ne' && n.value === false)) ? { numeric, bounds } : null;
    }
    // The string-time shortcut substitutes only the standard tombstone
    // exclusion and one or two comparisons on created_at.
    if (ast?.op !== 'and' || ast.nodes.length < 2 || ast.nodes.length > 3) return null;
    const visible = ast.nodes.at(-1);
    if (visible.field !== 'isValid' || visible.op !== 'ne' || visible.value !== false) return null;
    const bounds = ast.nodes.slice(0, -1);
    return bounds.every(n => n.field === field && typeof n.value === 'string' && Object.hasOwn(TIME_COMPARISONS, n.op))
      ? { numeric, bounds, visible } : null;
  }

  // Numeric millisecond cursors can match a JSON number or an element of an
  // array. The partial index contains both. Exact integer stamps have a native
  // int8 key so PostgreSQL can seek on the cursor under tenant RLS. Other
  // numbers and arrays share its NULL range and retain the document predicate.
  function historyCursor (args) {
    if (!(indexedHistory || lean) || args.skip || args.onlyValid || args.sort?.srvModified !== 1 ||
        !Object.hasOwn(args.sort, 'srvModified') || Object.keys(args.sort).length !== 1 || args.filter.length !== 1) return null;
    const [term] = args.filter;
    return term.field === 'srvModified' && ['gt', 'gte'].includes(term.operator) &&
      Number.isSafeInteger(term.value) ? term : null;
  }

  async function historyPage (cursor, limit, where, filterValues, readGeneric) {
    const indexedTypes = "jsonb_typeof(doc->'srvModified') IN ('number', 'array')";
    const params = new Params();
    params.values = filterValues;
    const stamp = params.add(cursor.value);
    const size = params.add(limit);
    const page = `WITH ordinary AS (
      SELECT id_kind, doc, history_ms FROM ${from}
      WHERE ${indexedTypes} AND history_ms ${TIME_COMPARISONS[cursor.operator]} ${stamp}::bigint
      ORDER BY history_ms LIMIT (${size}::bigint + 1)
    )
    SELECT id_kind, doc, history_ms FROM ordinary
    UNION ALL
    (SELECT NULL, NULL, NULL FROM ${from}
     WHERE ${indexedTypes} AND history_ms IS NULL AND ${where} LIMIT 1)
    ORDER BY history_ms`;
    const { rows } = await connection.query(page, params.values);
    // The original query owns selection and order within a stored tie.
    // Look one past the page to detect a split tie, including at limit=1.
    if (rows.some((r, i) => r.history_ms === null || (i > 0 && rows[i - 1].history_ms === r.history_ms))) {
      return readGeneric();
    }
    return { rows: rows.slice(0, limit) };
  }

  async function leanHistoryPage (cursor, limit, where, filterValues, readGeneric) {
    const params = new Params();
    params.values = filterValues;
    const stamp = params.add(cursor.value);
    const size = params.add(limit);
    // Seek on int8 on the bound key. A tie at the page edge or a matching
    // exceptional JSON stamp uses the complete order.
    const page = `WITH candidates AS MATERIALIZED (
      (SELECT r.* FROM ${rowsTable} r WHERE r.tenant = ${tenantKey} AND r.srv_modified ${TIME_COMPARISONS[cursor.operator]} ${stamp}::bigint
       ORDER BY r.srv_modified LIMIT (${size}::bigint + 1))
      UNION ALL
      (SELECT r.* FROM ${rowsTable} r CROSS JOIN LATERAL (${lateral('r')}) visible
       WHERE r.tenant = ${tenantKey} AND r.srv_modified IS NULL AND ${where} LIMIT 1)
    ) SELECT ${selectedColumns} FROM candidates candidate CROSS JOIN LATERAL (${lateral('candidate')}) p ORDER BY p.lean_srv_modified`;
    const { rows } = await connection.query(page, params.values);
    if (rows.some((r, i) => r.lean_srv_modified === null || (i && rows[i - 1].lean_srv_modified === r.lean_srv_modified))) {
      return readGeneric();
    }
    return { rows: rows.slice(0, limit) };
  }

  // API v3 search by clinical date: { date, identifier, created_at, _id } in
  // one direction (sort=date or sort$desc=date). The first key decides the
  // page except inside a date tie, so the page is read in the order of the
  // native date column with its ties, and only those rows take the complete
  // cross-type sort. The column equals the document's date for an integral
  // number. A matching row whose date is anything else (absent, null, text,
  // boolean, subdocument, array, fraction) can sort anywhere and sends the
  // read to the original query: the first kind is the NULL range of the date
  // index, the rest are in the follower exception index. A matching array
  // identifier is found through its partial index. An array or subdocument in
  // identifier or created_at has no index; it refuses the read when it is
  // among the rows read, where it could decide a tie. A lean search that names
  // no sort ({ date, identifier, _id }, C4(7)) pages the same way (C3(2)).
  function datePage (o) {
    const keys = o.sort && typeof o.sort === 'object' ? Object.keys(o.sort) : [];
    const chain = keys.join();
    return (indexedHistory || lean) && parts.at(-1) === 'entries' && Number.isSafeInteger(o.limit) && o.limit > 0 &&
      (chain === 'date,identifier,created_at,_id' || (lean && chain === 'date,identifier,_id')) && [1, -1].includes(o.sort.date) &&
      keys.every(key => o.sort[key] === o.sort.date) && typeof connection.readOnlyTransaction === 'function';
  }

  async function searchPage (ast, o, where, order, sortedValues, skip, limit, readGeneric) {
    const params = new Params();
    params.values = sortedValues;
    // Without an exception every matching row holds its date in the column,
    // so a date bound of the filter is also a bound of the index range.
    const range = conjuncts(ast).filter(n => n?.field === 'date' && Object.hasOwn(TIME_COMPARISONS, n.op) && Number.isSafeInteger(n.value))
      .map(n => ` AND date ${TIME_COMPARISONS[n.op]} ${params.add(n.value)}::bigint`).join('');
    const first = params.add(skip) + '::bigint';
    const last = params.add(skip + limit) + '::bigint';
    const page = `WITH bad AS MATERIALIZED (
      (SELECT 1 FROM ${from} WHERE date IS NULL AND ${where} LIMIT 1)
      UNION ALL (SELECT 1 FROM ${from} WHERE (${entryException}) AND (date IS NULL OR doc -> 'date' <> to_jsonb(date)) AND ${where} LIMIT 1)
      UNION ALL (SELECT 1 FROM ${from} WHERE ${IDENTIFIER_ARRAYS} AND ${where} LIMIT 1)
    ), candidates AS MATERIALIZED (
      SELECT id_kind, doc, "_id" FROM ${from} WHERE date IS NOT NULL${range} AND ${where}
      ORDER BY date ${o.sort.date === 1 ? 'ASC' : 'DESC'} FETCH FIRST (${last}) ROWS WITH TIES
    )
    SELECT id_kind, doc, n FROM (SELECT id_kind, doc, row_number() OVER (ORDER BY ${order.orderBy}) AS n FROM candidates) AS ranked
    WHERE n > ${first} AND n <= ${last}
    UNION ALL
    SELECT NULL, NULL, 0 WHERE EXISTS (SELECT 1 FROM bad)
      OR EXISTS (SELECT 1 FROM candidates WHERE jsonb_typeof(doc -> 'identifier') IN ('array', 'object')
        OR jsonb_typeof(doc -> 'created_at') IN ('array', 'object'))
    ORDER BY n`;
    const found = await connection.query(page, params.values);
    return found.rows.length && found.rows[0].doc === null ? readGeneric() : found;
  }

  async function leanDatePage (ast, o, where, order, values, skip, limit, search, readGeneric) {
    const params = new Params();
    params.values = values.slice();
    const size = params.add(limit);
    const offset = params.add(skip);
    const visibleRows = rowsTable + ' r CROSS JOIN LATERAL (' + lateral('r') + ') visible';
    // Read in physical date order through the last page boundary including
    // every tie. Use the public tie breakers only on that bounded set.
    const direction = o.sort.date === 1 ? 'ASC' : 'DESC';
    const seek = conjuncts(ast).filter(n => n?.field === 'date' && Object.hasOwn(TIME_COMPARISONS, n.op) &&
      Number.isFinite(n.value)).map(n => ' AND r.date ' + TIME_COMPARISONS[n.op] + ' ' + params.add(n.value) + '::double precision').join('');
    const tieOrder = order.orderBy + (Object.hasOwn(o.sort, '_id') ? '' : ', ' + identityOrder);
    const page = `WITH candidates AS MATERIALIZED (
      (SELECT r.* FROM ${visibleRows} WHERE r.tenant = ${tenantKey} AND r.date IS NOT NULL${seek} AND ${where}
       ORDER BY r.date ${direction} FETCH FIRST (${size}::bigint + ${offset}::bigint) ROWS WITH TIES)
      ${search ? 'UNION ALL (SELECT r.* FROM ' + visibleRows + ' WHERE r.tenant = ' + tenantKey + ' AND r.date IS NULL AND ' + where + ' LIMIT 1)' : ''}
    ) SELECT result.*, guard.missing FROM (SELECT ${search ? 'EXISTS (SELECT FROM candidates WHERE date IS NULL)' : 'false'} AS missing) guard
      LEFT JOIN LATERAL (
        SELECT ${selectedColumns}, row_number() OVER (ORDER BY ${tieOrder}) AS position
        FROM candidates r CROSS JOIN LATERAL (${lateral('r')}) visible WHERE r.date IS NOT NULL ORDER BY position
        LIMIT ${size} OFFSET ${offset}
      ) result ON true ORDER BY result.position`;
    const { rows } = await connection.query(page, params.values);
    if (rows[0].missing) return readGeneric();
    return { rows: rows.filter(r => r.lean_object_id !== null) };
  }

  // search: API v3 (`sort$desc=created_at`), whose sort appends tie keys
  // after created_at; the page keeps every row tied at its last created_ms
  // (WITH TIES) and orders the candidates by the full sort, so the answer is
  // the generic read's, through (tenant, created_ms) (treatments_tenant_time).
  // The search that names no sort ({ created_at, identifier, _id }, C4(7))
  // pages the same way in either direction and with skip (C3(2)).
  function treatmentTimePage (ast, o, search = false) {
    const keys = o.sort ? Object.keys(o.sort) : [];
    const declared = search && keys.join() === 'created_at,identifier,_id' && [1, -1].includes(o.sort.created_at) &&
      keys.every(key => o.sort[key] === o.sort.created_at);
    if (lean?.domain !== 'treatments' || (!search && latestTimeDomain !== 'treatments') || !Number.isSafeInteger(o.limit) ||
      o.limit < 1 || (o.skip && !declared) || (o.sort?.created_at !== -1 && !declared) || keys[0] !== 'created_at' ||
      (!search && keys.length !== 1)) return null;
    const bounds = [], other = [];
    for (const n of conjuncts(ast)) {
      if (!n) continue;
      if (n.field === 'created_at' && Object.hasOwn(TIME_COMPARISONS, n.op) && typeof n.value === 'string') bounds.push(n);
      else if ((n.field === 'eventType' && n.op === 'eq' && typeof n.value === 'string') ||
        (n.field === 'isValid' && n.op === 'ne' && n.value === false) || (n.op === 'eq' && n.field?.includes('.'))) other.push(n);
      else return null;
    }
    return { bounds, other, declared };
  }

  async function leanTreatmentPage (ast, spec, o, limit, skip, readGeneric) {
    const table = rowsTable;
    const logical = lateral('r');
    const params = new Params();
    const ordinary = compileFilter(spec.other.length ? { op: 'and', nodes: spec.other } : null, params);
    const bounds = spec.bounds.map(n => ' AND r.created_ms ' + (n.op === 'gt' || n.op === 'gte' ? '>=' : '<') +
      ' ' + params.add(canonicalBound(n)) + '::bigint').join('');
    // A row without a usable created_at (missing, null, number, boolean,
    // object, array: created_ms IS NULL) sorts by type, before or after the
    // text; its arm is ranked by the full order before its limit, or the limit
    // would keep an arbitrary subset (delta review D1). The v1 arm ranks by
    // the base-column keys treatments_tenant_untimed holds (the same order),
    // so it reads its LIMIT from the index (exception 5).
    const exact = compileFilter(ast, params);
    const order = compileSort(o.sort, params, { lean: true, leanDomain: 'treatments', leanNamespace: lean.namespace });
    const size = params.add(limit);
    if (!spec.declared) {
      const page = `WITH candidates AS MATERIALIZED (
      (SELECT r.* FROM ${table} r CROSS JOIN LATERAL
        (SELECT r.extras AS lean_extras, r.event_type AS lean_event_type_key) keys
       WHERE r.tenant = ${tenantKey} AND r.created_ms IS NOT NULL AND ${ordinary}${bounds}
       ORDER BY r.created_ms DESC FETCH FIRST (${size}::bigint) ROWS WITH TIES)
      UNION ALL
      (SELECT r.* FROM ${table} r CROSS JOIN LATERAL (${logical}) visible
       WHERE r.tenant = ${tenantKey} AND r.created_ms IS NULL AND ${exact}
       ORDER BY ${leanLayout.untimedOrder('r.').map(key => key + ' DESC').join(', ')}, r.object_id ASC LIMIT ${size})
    ) SELECT ${selectedColumns}, bool_or(${order.unsortable || 'false'}) OVER () AS unsortable
      FROM candidates r CROSS JOIN LATERAL (${logical}) visible
      ORDER BY ${order.orderBy}, ${identityOrder} LIMIT ${size}`;
      return connection.query(page, params.values);
    }
    // The no-sort search: every row through the page end (skip + limit) in
    // created_ms order with its ties, and the rows without created_ms, which
    // the full order places by type; the full order then pages them. created_ms
    // orders as the canonical text only in four-digit years, so a matching row
    // outside them sends the read to the generic order.
    const offset = params.add(skip);
    const direction = o.sort.created_at === 1 ? 'ASC' : 'DESC';
    const page = `WITH candidates AS MATERIALIZED (
      (SELECT r.* FROM ${table} r CROSS JOIN LATERAL
        (SELECT r.extras AS lean_extras, r.event_type AS lean_event_type_key) keys
       WHERE r.tenant = ${tenantKey} AND r.created_ms IS NOT NULL AND ${ordinary}${bounds}
       ORDER BY r.created_ms ${direction} FETCH FIRST (${size}::bigint + ${offset}::bigint) ROWS WITH TIES)
      UNION ALL
      (SELECT r.* FROM ${table} r CROSS JOIN LATERAL (${logical}) visible
       WHERE r.tenant = ${tenantKey} AND r.created_ms IS NULL AND ${exact}
       ORDER BY ${order.orderBy} LIMIT (${size}::bigint + ${offset}::bigint))
    ) SELECT result.*, guard.other FROM (SELECT EXISTS (SELECT FROM ${table} r WHERE r.tenant = ${tenantKey} AND r.created_ms < -62167219200000)
        OR EXISTS (SELECT FROM ${table} r WHERE r.tenant = ${tenantKey} AND r.created_ms >= 253402300800000) AS other) guard
      LEFT JOIN LATERAL (
        SELECT ${selectedColumns}, bool_or(${order.unsortable || 'false'}) OVER () AS unsortable,
          row_number() OVER (ORDER BY ${order.orderBy}) AS position
        FROM candidates r CROSS JOIN LATERAL (${logical}) visible ORDER BY position LIMIT ${size} OFFSET ${offset}
      ) result ON true ORDER BY result.position`;
    const { rows } = await connection.query(page, params.values);
    if (rows[0].other) return readGeneric();
    return { rows: rows.filter(r => r.lean_object_id !== null) };
  }

  async function select (ast, o, { natural = false, resend = false, latest = false, history = null, search = false } = {}) {
    const params = new Params();
    const where = compileFilter(ast, params);
    const range = latest ? latestTimeRange(ast, o) : null;
    const treatmentPage = (latest || (search && !history)) && treatmentTimePage(ast, o, !latest);
    const filterParamCount = params.values.length;
    const order = compileSort(o.sort, params, { lean: !!lean, leanDomain: lean?.domain, leanNamespace: lean?.namespace });
    const sortedValues = params.values.slice();
    const limit = o.limit === undefined || o.limit === null ? 0 : bound('limit', o.limit);
    const skip = o.skip ? bound('skip', o.skip) : 0;
    // MongoDB's unsorted order is its storage order; a page of it has no
    // PostgreSQL equivalent, so a bounded read must say what it is ordered by.
    if (!order && !natural && (limit || skip)) throw unsupported('limit or skip without a sort');

    // A complete read returns every matching row, so a row-local sort guard
    // has exactly the same refusal behavior without a WindowAgg/materialization.
    // Pages still need the whole-set guard, including rows outside the page.
    const fullRead = !limit && !skip;
    const sortGuard = order && order.unsortable
      ? fullRead ? order.unsortable : `bool_or(${order.unsortable}) OVER ()` : null;
    let text = `SELECT ${selectedColumns}${sortGuard ? `, ${sortGuard} AS unsortable` : ''}` +
      ` FROM ${source} WHERE ${where}`;
    if (order) {
      text += ' ORDER BY ' + order.orderBy;
      if (!Object.hasOwn(o.sort, '_id')) text += ', ' + identityOrder;
    } else if (natural) {
      const resendOrder = keyOrder && treatmentKeyOrder.applies(ast) ? (lean
        ? treatmentKeyOrder.orderBy(field => leanValue(lean.domain, field, lean.namespace)) : treatmentKeyOrder.ORDER_BY)
        : lean?.domain === 'entries' ? identityOrder : 'resend_order ASC';
      text += ' ORDER BY ' + (resend ? resendOrder : identityOrder);
    }
    if (limit) text += ` LIMIT ${params.add(limit)}`;
    if (skip) text += ` OFFSET ${params.add(skip)}`;

    // One read-only snapshot per request: the page, any fallback read and the
    // label map are statements of the same transaction (C3(9)). Query-only
    // projection facades keep the transaction owned by their source.
    const { rows, labels } = await snapshot(async () => {
      let result;
      if (lean && history && typeof connection.readOnlyTransaction === 'function') {
        result = await leanHistoryPage(history, limit, where, params.values.slice(0, filterParamCount),
          () => connection.query(text, params.values));
      } else if (history && typeof connection.readOnlyTransaction === 'function') {
        result = await historyPage(history, limit, where, params.values.slice(0, filterParamCount),
          () => connection.query(text, params.values));
      } else if (treatmentPage && (!treatmentPage.declared || typeof connection.readOnlyTransaction === 'function')) {
        result = await leanTreatmentPage(ast, treatmentPage, o, limit, skip, () => connection.query(text, params.values));
      } else if (lean?.domain === 'entries' && typeof connection.readOnlyTransaction === 'function' &&
          (range?.numeric || (search && datePage(o)))) {
        result = await leanDatePage(ast, o, where, order, sortedValues, skip, limit, search,
          () => connection.query(text, params.values));
      } else if (!lean && search && datePage(o)) {
        result = await searchPage(ast, o, where, order, sortedValues, skip, limit, () => connection.query(text, params.values));
      } else if (!lean && range && typeof connection.readOnlyTransaction === 'function') {
        const probeParams = new Params();
        probeParams.values = params.values.slice(0, filterParamCount);
        const sortKey = range.numeric ? 'date' : 'created_at COLLATE "C"';
        const keyType = range.numeric ? 'bigint' : 'text';
        const scalarFilter = range.numeric ? where : compileFilter(range.visible, probeParams);
        const scalarRange = range.bounds.map(n =>
          `${sortKey} ${TIME_COMPARISONS[n.op]} ${probeParams.add(n.value)}::${keyType}`).join(' AND ');
        const pageLimit = probeParams.add(limit) + '::bigint';
        // created_at is a declared single value, so a text time key has no
        // exceptions. For entries, fractions and legacy NULL keys still need
        // the original numeric sort; the follower partial index covers those.
        const exception = range.numeric
          ? `(${entryException}) AND (date IS NULL OR doc -> 'date' <> to_jsonb(date))`
          : 'false';
        const ordinaryRange = `NOT EXISTS (SELECT 1 FROM bad) AND ${scalarRange}`;
        // Reading the date index in order gives the right page when all its
        // candidates pass the original filter. Refill from the filtered range
        // if the raw window includes another type, tombstone or other mismatch.
        const raw = range.numeric ? `, raw_page AS MATERIALIZED (
          SELECT id_kind, doc, "_id", date AS sort_time, (${where}) AS matches
          FROM ${from} WHERE ${ordinaryRange} ORDER BY date DESC FETCH FIRST (${pageLimit}) ROWS WITH TIES
        ), refill AS (SELECT 1 FROM raw_page WHERE matches IS NOT TRUE LIMIT 1)` : '';
        const probe = `WITH bad AS MATERIALIZED (
          SELECT id_kind, doc FROM ${from}
          WHERE ${exception} AND ${where} LIMIT 1
        )${raw}, newest AS (
          ${range.numeric ? 'SELECT id_kind, doc, "_id", sort_time FROM raw_page WHERE NOT EXISTS (SELECT 1 FROM refill) UNION ALL' : ''}
          (SELECT id_kind, doc, "_id", ${sortKey} AS sort_time FROM ${from}
          WHERE ${ordinaryRange} AND ${scalarFilter}${range.numeric ? ' AND EXISTS (SELECT 1 FROM refill)' : ''}
          ORDER BY sort_time DESC FETCH FIRST (${pageLimit}) ROWS WITH TIES)
        )
        SELECT * FROM (
          SELECT id_kind, doc, NULL::text AS "_id", NULL::${keyType} AS sort_time, ${!range.numeric} AS unsortable, ${range.numeric} AS use_generic FROM bad
          UNION ALL
          (SELECT id_kind, doc, "_id", sort_time, false, false FROM newest
            ORDER BY sort_time DESC, ${ID_ORDER} LIMIT ${pageLimit})
        ) page ORDER BY sort_time DESC, ${ID_ORDER}`;
        const page = await connection.query(probe, probeParams.values);
        result = page.rows.some(row => row.use_generic) ? await connection.query(text, params.values) : page;
      } else result = await connection.query(text, params.values);
      // One label map per operation, read after the rows it decodes.
      const labels = lean && result.rows.length && !result.rows.some(row => row.unsortable)
        ? await leanDecode.loadLabels((...args) => connection.query(...args), lean.storageKeysNamespace) : null;
      return { rows: result.rows, labels };
    });
    // A page must report an unsupported sort value even when it was off-page.
    if (rows.some(row => row.unsortable)) throw unsupported('sort over an array or subdocument value');
    // Preserve empty-result refusal behavior for findMany's legacy caller.
    const project = rows.length ? documentProjector(o.projection) : null;
    const decoded = lean ? rows.map(row => leanDecode.decode(lean.domain, row, labels, leanDecode.PREFIXED)) : rows.map(decodeDocument);
    const docs = project ? decoded.map(project) : [];
    if (!o.options || o.options.normalize !== false) docs.forEach(utils.normalizeDoc);
    return docs;
  }

  return {
    async findNatural (ast, opts = {}, { resend = false } = {}) {
      if (naturalOrder !== true || opts.sort) throw unsupported('natural read order');
      for (const key of Object.keys(opts)) {
        if (!FIND_OPTIONS.has(key)) throw unsupported(`find option '${key}'`);
      }
      refuseCommon(opts);
      return select(ast || null, opts, { natural: true, resend });
    },

    async findMany (args) {
      if (!args || Object.getPrototypeOf(args) !== Object.prototype ||
          Object.keys(args).some(key => !FIND_MANY_ARGUMENTS.has(key))) {
        throw unsupported('findMany arguments');
      }
      if (!Array.isArray(args.filter)) throw unsupported('findMany filter definition');
      if (args.filter.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
          typeof item.field !== 'string' || item.field === '__proto__')) {
        throw unsupported('findMany filter definition');
      }
      if (args.logicalOperator !== undefined && !['and', 'or'].includes(args.logicalOperator)) {
        throw unsupported('findMany logical operator');
      }
      if (args.onlyValid !== undefined && typeof args.onlyValid !== 'boolean') {
        throw unsupported('findMany validity filter');
      }
      if (!Number.isSafeInteger(args.limit) || args.limit < 1) {
        throw unsupported('findMany limit');
      }
      if (!Number.isSafeInteger(args.skip) || args.skip < 0) {
        throw unsupported('findMany skip');
      }
      if (args.sort === undefined || args.sort === null) throw unsupported('findMany sort');
      if (args.options !== undefined &&
          (!args.options || Object.getPrototypeOf(args.options) !== Object.prototype ||
            Object.keys(args.options).some(key => key !== 'normalize') ||
            (args.options.normalize !== undefined && typeof args.options.normalize !== 'boolean'))) {
        throw unsupported('findMany options');
      }

      const filter = utils.parseFilter(args.filter, args.logicalOperator || 'and', args.onlyValid);
      return select(fromMongo(filter), {
        sort: args.sort,
        limit: args.limit,
        skip: args.skip,
        projection: args.projection,
        options: args.options
      }, { history: historyCursor(args), search: true });
    }

    , async findFiltered (ast, opts) {
      const o = opts || { };
      for (const key of Object.keys(o)) {
        if (!FIND_OPTIONS.has(key)) throw unsupported(`find option '${key}'`);
      }
      refuseCommon(o);
      return select(ast || null, o, { latest: true });
    }

    , async findOne (identifier, projection, options) {
      refuseCommon({ projection });
      return select(fromMongo(utils.filterForOne(identifier)), { sort: ONE_ORDER, limit: 1, projection, options });
    }

    , async count (ast, opts) {
      const o = opts || { };
      if (o.v1) throw unsupported('API v1 dialect');
      const params = new Params();
      // modify.count passes its AST to toMongo, which refuses a missing filter.
      if (ast === null || ast === undefined) throw new TypeError('$: filter node must be an object');
      const where = compileFilter(ast, params);
      const { rows } = await query(`SELECT count(*) AS n FROM ${source} WHERE ${where}`, params.values);
      return Number(rows[0].n);
    }

    // GET /api/v3/lastModified (AndroidAPS on every sync): the greatest value of
    // srvModified, and of the fallback date field, as the generic sort
    // {[field]: -1} limit 1 answers. Those fields are declared epochs, or
    // canonical created_at text (declared-types-trusted, canonical-date-text),
    // so their typed columns hold every value and the (tenant, column)
    // indexes give the maximum. Any other field keeps the generic read.
    , ...(lean ? { async getLastModified (field) {
      const column = field === 'srvModified' ? 'srv_modified'
        : lean.domain === 'entries' && field === 'date' ? 'date'
          : lean.domain === 'treatments' && field === 'created_at' ? 'created_ms' : null;
      const generic = async () => (await select(null, { sort: { [field]: -1 }, limit: 1,
        projection: { [field]: 1 }, options: { normalize: false } }, { latest: true }))[0];
      if (!column) return generic();
      const rows = rowsTable;
      const bound = 'tenant = ' + tenantKey + ' AND ';
      // created_at text sorts by its instant only in four-digit years.
      const canonical = column === 'created_ms' ? ' AND created_ms >= -62167219200000 AND created_ms < 253402300800000' : '';
      // Signed and five-digit years sort below every four-digit year, so
      // they decide only when no four-digit year is stored. The existence
      // tests run only when there is no maximum.
      const { rows: [found] } = await query(`SELECT m.value::text AS value,` +
        ` CASE WHEN m.value IS NULL THEN EXISTS (SELECT FROM ${rows} WHERE ${bound}true) ELSE true END AS stored,` +
        (canonical ? ` CASE WHEN m.value IS NULL THEN EXISTS (SELECT FROM ${rows} WHERE ${bound}(created_ms < -62167219200000 OR created_ms >= 253402300800000)) ELSE false END` : ' false') +
        ` AS other FROM (SELECT (SELECT ${column} FROM ${rows} WHERE ${bound}${column} IS NOT NULL${canonical} ORDER BY ${column} DESC LIMIT 1) AS value) m`);
      if (!found.stored) return undefined;
      if (found.other) return generic();
      if (found.value === null) return {};
      const value = Number(found.value);
      return { [field]: column === 'created_ms' ? new Date(value).toISOString() : value };
    } } : {})
  };
};

// Shared with the evaluator's in-process projection reads (projection-memory-read.js).
module.exports.internals = Object.freeze({ projectDocument, documentProjector, refuseCommon });
