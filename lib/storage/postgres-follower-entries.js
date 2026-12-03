'use strict';

const { fromMongo } = require('./filter');
const { compileFilter, indexedColumns, Params } = require('./postgres-filter');
const { decodeDocument } = require('./postgres-identity');

const TYPES = new Set(['sgv', 'mbg', 'cal']);
const INDEX_NAME = 'entries_tenant_follower_exception';

// PostgreSQL's immutable JSONPath datetime formatter renders the UTC whole
// second from a Julian day and seconds since midnight. Julian day 2440588
// is the Unix epoch. Add the exact millisecond suffix used by toISOString.
const iso = `(jsonb_path_query_first(
  ('"' || (2440588 + date / 86400000)::text || ' ' || (date / 1000 % 86400)::text || '"')::jsonb,
  '$.datetime("J SSSSS")') #>> '{}') || '.' || lpad((date % 1000)::text, 3, '0') || 'Z'`;

// The cache selects SGV/MBG by key presence and orders by normalized mills,
// while the storage index orders by date and type. Keep only rows that can
// violate this equivalence in the exception index. The original JSON range
// and deletion filter still decide whether an exceptional row is in scope.
const EXCEPTION = `CASE
  WHEN jsonb_typeof(doc -> 'date') = 'array' THEN true
  WHEN jsonb_typeof(doc -> 'date') IS DISTINCT FROM 'number' THEN false
  WHEN date IS NULL OR (doc ->> 'date')::numeric <> date OR date NOT BETWEEN 0 AND 4102444799999 THEN true
  WHEN (doc ? 'sgv' AND type IS DISTINCT FROM 'sgv') OR (doc ? 'mbg' AND type IS DISTINCT FROM 'mbg') THEN true
  WHEN doc ? 'mills' THEN doc -> 'mills' IS DISTINCT FROM doc -> 'date'
  WHEN NOT (doc ? 'created_at' OR doc ? 'sysTime') THEN false
  ELSE (CASE WHEN doc ? 'created_at' THEN doc ->> 'created_at' ELSE doc ->> 'sysTime' END)
       COLLATE "C" IS DISTINCT FROM (${iso}) COLLATE "C"
END`;

// The same test over lean typed columns and extras (typed-core-extras): the
// rebuilt document is never formed. A date the column could not hold stays
// in extras; dateString/sysTime equal to the date's ISO text are flags.
const leanIso = `(jsonb_path_query_first(
  ('"' || (2440588 + lean_date::bigint / 86400000)::text || ' ' || (lean_date::bigint / 1000 % 86400)::text || '"')::jsonb,
  '$.datetime("J SSSSS")') #>> '{}') || '.' || lpad((lean_date::bigint % 1000)::text, 3, '0') || 'Z'`;
// The sgv and mbg labels are InitPlan constants of the bound tenant
// (labelKeySql); a row's label is compared by its key, never decoded in SQL.
const leanException = (sgvKey, mbgKey) => `CASE
  WHEN lean_date IS NULL THEN jsonb_typeof(lean_extras -> 'date') IS NOT DISTINCT FROM 'number'
  WHEN lean_date NOT BETWEEN 0 AND 4102444799999 OR lean_date <> trunc(lean_date) THEN true
  WHEN ((lean_sgv IS NOT NULL OR lean_extras ? 'sgv') AND lean_type_key IS DISTINCT FROM ${sgvKey})
    OR (lean_extras ? 'mbg' AND lean_type_key IS DISTINCT FROM ${mbgKey}) THEN true
  WHEN lean_extras ? 'mills' THEN lean_extras -> 'mills' IS DISTINCT FROM to_jsonb(lean_date)
  WHEN lean_extras ? 'created_at' THEN (lean_extras ->> 'created_at') COLLATE "C" IS DISTINCT FROM (${leanIso}) COLLATE "C"
    OR jsonb_typeof(lean_extras -> 'created_at') IS DISTINCT FROM 'string'
  WHEN lean_extras ? 'sysTime' THEN (lean_extras ->> 'sysTime') COLLATE "C" IS DISTINCT FROM (${leanIso}) COLLATE "C"
    OR jsonb_typeof(lean_extras -> 'sysTime') IS DISTINCT FROM 'string'
  WHEN (lean_flags & 2)<>0 THEN coalesce(lean_sys_time_offset, 0) <> 0
  ELSE false
END`;

const LEAN_EXCEPTION = leanException(`'sgv'`, `'mbg'`).replace(/lean_type_key/g, 'lean_type');

function followerEntries (connection, table, leanLayout) {
  const native = require('./lean-clinical-read').plan(leanLayout ? ['entries'] : []);
  const payload = leanLayout ? 'NULL::jsonb AS doc' + native.from('entries') : 'doc';
  const parts = table.split('.');
  if (parts.length > 2 || parts.some(part => !/^[a-z_][a-z0-9_]*$/.test(part)) || parts.at(-1) !== 'entries') {
    throw new TypeError('Follower entries require the entries table');
  }
  // Lean (C3(3), C3(4)): the bound tenant's physical rows, no document rebuilt in SQL.
  const layout = leanLayout && require('./lean-clinical-layout');
  const fromTable = leanLayout ? '(' + layout.physicalRelation({ ...leanLayout, domain: 'entries' }) + ') lean_entries'
    : parts.map(part => '"' + part + '"').join('.');
  const label = value => layout.labelKeySql(leanLayout.storageKeysNamespace, 'type', value);
  const exceptionSql = leanLayout ? leanException(label('sgv'), label('mbg')) : EXCEPTION;
  const sgvType = leanLayout ? 'lean_type_key = ' + label('sgv') : "type = 'sgv'";
  const columns = indexedColumns(table);
  return async function readFollowerEntries ({ from, to, type, count, includeHeader = false }) {
    if ((type !== null && !TYPES.has(type)) || !Number.isSafeInteger(count) || count < 1 ||
        !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to ||
        typeof connection.readOnlyTransaction !== 'function') return null;

    const params = new Params();
    const leanOptions = leanLayout ? { leanDomain: 'entries', leanNamespace: leanLayout.namespace, storageKeysNamespace: leanLayout.storageKeysNamespace } : { columns };
    const visible = compileFilter(fromMongo({ isValid: { $ne: false } }), params, leanOptions);
    const window = compileFilter(fromMongo({ date: { $gte: from, $lte: to } }), params, leanOptions);
    const typeFilter = type === null ? '' : leanLayout?.storageKeysNamespace
      ? 'AND ' + compileFilter(fromMongo({ type }), params, leanOptions) : `AND type = ${params.add(type)}::text`;
    const lower = params.add(from), upper = params.add(to), limit = params.add(count + 1);
    const dateType = leanLayout ? 'double precision' : 'bigint';
    const inWindow = `date BETWEEN ${lower}::${dateType} AND ${upper}::${dateType} AND ${visible}`;
    // The base route tests If-Modified-Since against its last SGV, even for
    // an MBG/cal page. Both selections must see the same statement snapshot.
    const headerColumn = includeHeader ? ', false AS header' : '';
    const headerRead = includeHeader ? `UNION ALL
    (SELECT id_kind, ${payload}, date, false AS fallback, true AS header FROM ${fromTable}
      WHERE NOT EXISTS (SELECT 1 FROM follower_exception) AND ${sgvType} AND ${inWindow}
      ORDER BY date DESC LIMIT 1)` : '';
    const text = `WITH follower_exception AS MATERIALIZED (
      SELECT true FROM ${fromTable}
      WHERE (${exceptionSql}) AND ${window} AND ${visible} LIMIT 1
    )
    SELECT null::text AS id_kind, null::jsonb AS doc${native.from(null)}, null::${dateType} AS date, true AS fallback${headerColumn} FROM follower_exception
    UNION ALL
    (SELECT id_kind, ${payload}, date, false AS fallback${headerColumn} FROM ${fromTable}
      WHERE NOT EXISTS (SELECT 1 FROM follower_exception)
        ${typeFilter} AND ${inWindow}
      ORDER BY date DESC LIMIT ${limit})
    ${headerRead}
    ORDER BY ${includeHeader ? 'header DESC, ' : ''}date DESC`;

    const { rows, labels } = await connection.readOnlyTransaction(async () => {
      const result = await connection.query(text, params.values);
      // One label map per operation, read after the rows it decodes.
      return { rows: result.rows, labels: leanLayout && result.rows.length && !result.rows[0].fallback
        ? await require('./lean-clinical-decode').loadLabels((...args) => connection.query(...args), leanLayout.storageKeysNamespace) : null };
    });
    if (rows[0]?.fallback) return null;
    for (const row of rows) native.decode('entries', row, labels);
    const header = includeHeader && rows[0]?.header ? decodeDocument(rows.shift()) : null;
    // A sparse typed row without its value would be skipped by the cache.
    if (type !== null && type !== 'cal' && rows.some(row => !Object.hasOwn(row.doc, type))) return null;
    // Equal dates, including the page boundary, need the original cache's
    // stable sort over the full ascending storage result.
    for (let i = 1; i < rows.length; i++) if (rows[i - 1].date === rows[i].date) return null;
    const docs = rows.slice(0, count).reverse().map(decodeDocument);
    return includeHeader ? { docs, header } : docs;
  };
}

module.exports = { followerEntries, INDEX_NAME, EXCEPTION, LEAN_EXCEPTION };
