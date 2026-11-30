'use strict';

const { fromMongo } = require('./filter');
const { compileFilter, compileSort, Params } = require('./postgres-filter');
const { decodeDocument } = require('./postgres-identity');

// The count-only treatments and device-status routes answer from a private
// cache of the whole stored-text window (created_at between two ISO strings),
// ordered by age: the document's own mills, else its parsed created_at. For a
// row with a strict timestamp and no mills of its own that age is event_ms,
// so the newest of them are read from the event_ms index with their ties.
// Every row the index cannot order is in the exception index and joins the
// page whole, where the cache computes its age: a row whose event_ms is NULL
// (a timestamp the strict parser refuses, or an array) or that has its own
// mills. The cache then selects and orders exactly as it does over the whole
// window, because every row left out is older than a full page of rows read.
const DOMAINS = {
  treatments: {
    index: 'treatments_tenant_follower_exception',
    exception: "event_ms IS NULL OR doc ? 'mills'",
    sort: { created_at: 1 },
    // An offset moves the instant up to 23:59 away from the text, and the
    // window is a range of text. The text filter decides inside this margin.
    marginMs: 86400000
  },
  // Tenant days (devicestatus-tenant-day-seal): only hot rows are read here.
  // A sealed document has a canonical UTC created_at on a day before the
  // UTC day that holds (database now - 72 h), so its text is below a window
  // that starts at or after that day; an earlier window takes the generic
  // read, which unions the sealed days. Every stored created_at is canonical
  // (devicestatus-created-at-canonical), so its text orders as its instant:
  // the page is a range of created_at itself, with no exceptions.
  devicestatus: {
    index: 'devicestatus_tenant_created_identifier_date',
    exception: 'false',
    sort: { created_at: -1 },
    canonicalText: true,
    marginMs: 0,
    sealed: true
  }
};
const SEALED_BEFORE = "floor((extract(epoch FROM clock_timestamp()) - " + require('./devicestatus-sealing').HOT_MS / 1000 + ") / 86400)::bigint * 86400000";

function instant (text) {
  if (typeof text !== 'string') return NaN;
  const ms = new Date(text).getTime();
  return Number.isFinite(ms) && new Date(ms).toISOString() === text ? ms : NaN;
}

// Lean treatments (typed-core-extras, canonical-date-text): a stored
// created_at is the instant's ISO text, so its age is created_ms unless the
// row carries mills, and the newest page is a seek on the time index with its
// ties. Rows with their own mills are the exceptions the cache orders itself.
// The seek reads count + (exceptions found) rows with no mills test, so the
// planner reads the time index in order (C3(9)); it then drops the mills rows,
// which the exception arm already holds, and keeps at least count others.
// The exception arm itself still examines every in-window row: only an index
// on the rows with mills bounds it (catalogue request R5-S2, not in C3(5)).
// Only typed columns are read; the page is ordered in Node as compileSort would.
function leanTreatmentWindow (connection, leanLayout, native) {
  // C3(3), C3(4): the bound tenant's physical rows; the document is rebuilt in Node.
  const fromTable = '(' + require('./lean-clinical-layout').physicalRelation({ ...leanLayout, domain: 'treatments' }) + ') lean_treatments';
  return async function readLeanWindow ({ from, to, count, lower, upper }) {
    // Four-digit UTC bounds order as their instants; anything else is read whole by the cache.
    if (!/^\d{4}-/.test(from) || !/^\d{4}-/.test(to)) return null;
    const params = new Params();
    const first = params.add(lower) + '::bigint', last = params.add(upper) + '::bigint', size = params.add(count) + '::bigint';
    const inWindow = `lean_created_ms BETWEEN ${first} AND ${last} AND "isValid" IS NOT FALSE`;
    const statement = `WITH exception AS MATERIALIZED (
      SELECT id_kind${native.names}, true AS exception FROM ${fromTable} WHERE ${inWindow} AND lean_extras ? 'mills' LIMIT (${size} + 1)
    ), page AS MATERIALIZED (
      SELECT id_kind${native.names}, false AS exception, coalesce(lean_extras ? 'mills', false) AS has_mills FROM ${fromTable} WHERE ${inWindow}
      ORDER BY lean_created_ms DESC FETCH FIRST (${size} + (SELECT count(*) FROM exception)) ROWS WITH TIES
    ) SELECT * FROM exception UNION ALL SELECT id_kind${native.names}, exception FROM page WHERE NOT has_mills`;
    const { rows, labels } = await connection.readOnlyTransaction(async () => {
      const result = await connection.query(statement, params.values);
      // One label map per operation, read after the rows it decodes.
      return { rows: result.rows, labels: result.rows.length
        ? await require('./lean-clinical-decode').loadLabels((...args) => connection.query(...args), leanLayout.storageKeysNamespace) : null };
    });
    const ids = rows.map(row => row.lean_object_id);
    rows.forEach(row => native.decode('treatments', row, labels));
    if (rows.filter(row => row.exception).length > count) return null;
    // compileSort({ created_at: 1, _id: 1 }): "C" text, then tagged identity bytes.
    const order = rows.map((row, i) => ({ row, id: ids[i], at: Buffer.from(row.doc.created_at) }))
      .sort((a, b) => Buffer.compare(a.at, b.at) || Buffer.compare(a.id, b.id));
    return { docs: order.map(({ row }) => decodeDocument(row)), ordered: true };
  };
}

function followerWindow (connection, table, leanLayout) {
  const parts = typeof table === 'string' ? table.split('.') : [];
  const domain = Object.hasOwn(DOMAINS, parts.at(-1)) ? DOMAINS[parts.at(-1)] : null;
  if (!domain || parts.length > 2 || parts.some(part => !/^[a-z_][a-z0-9_]*$/.test(part))) {
    throw new TypeError('A follower window requires the treatments or device-status table');
  }
  const logical = parts.at(-1);
  const native = require('./lean-clinical-read').plan(leanLayout ? [logical] : []);
  const fromTable = parts.map(part => '"' + part + '"').join('.');
  const lean = leanLayout && logical === 'treatments' ? leanTreatmentWindow(connection, leanLayout, native) : null;
  return async function readFollowerWindow ({ from, to, count }) {
    const lower = instant(from), upper = instant(to);
    if (!Number.isSafeInteger(count) || count < 1 || !(lower <= upper) ||
        typeof connection.readOnlyTransaction !== 'function') return null;
    if (lean) return lean({ from, to, count, lower, upper });

    const params = new Params();
    // The cache's own storage filter and order, over the rows read here.
    // Compiled over the document alone: a comparison on the created_at column
    // would offer the planner the window's text range in place of the page.
    const where = compileFilter(fromMongo({ created_at: { $gte: from, $lte: to }, isValid: { $ne: false } }), params,
      { columns: null, legacyPatterns: true });
    const order = compileSort({ ...domain.sort, _id: 1 }, params).orderBy;
    const text = params.add(from) + '::text';
    const first = domain.canonicalText ? null : params.add(lower - domain.marginMs) + '::bigint';
    const last = domain.canonicalText ? null : params.add(upper + domain.marginMs) + '::bigint';
    const size = params.add(count) + '::bigint';
    const start = domain.sealed ? params.add(lower) + '::bigint' : null;
    // The newest rows are read in index order under conditions the planner can
    // estimate. The document filter and the exception test, which it cannot,
    // would be answered with a sort of the whole range. When that page is full
    // and holds a row they drop (an exception, an array form of a deleted
    // record, a text outside the window) the filtered range is read instead.
    const age = domain.canonicalText ? 'created_at' : 'event_ms';
    const scan = domain.canonicalText
      ? `created_at BETWEEN ${text} AND ${params.add(to)}::text AND "isValid" IS NOT FALSE`
      : `event_ms BETWEEN ${first} AND ${last} AND "isValid" IS NOT FALSE`;
    const source = fromTable;
    const ordinary = `NOT COALESCE(${domain.exception}, false) AND ${where}`;
    const statement = `WITH exception AS MATERIALIZED (
      SELECT id_kind, doc${native.names}, "_id", false AS sealed
      FROM ${source} WHERE (${domain.exception}) AND created_at >= ${text} AND ${where}
      LIMIT (${size} + 1)
    ), newest AS MATERIALIZED (
      SELECT id_kind, doc${native.names}, "_id", ${age}, (${ordinary}) AS matches FROM ${source}
      WHERE ${scan} ORDER BY ${age} DESC FETCH FIRST (${size}) ROWS WITH TIES
    ), refill AS MATERIALIZED (
      SELECT 1 FROM newest HAVING count(*) >= ${size} AND bool_or(matches IS NOT TRUE)
    ), page AS (
      SELECT id_kind, doc${native.names}, "_id" FROM newest WHERE matches AND NOT EXISTS (SELECT 1 FROM refill)
      UNION ALL
      (SELECT id_kind, doc${native.names}, "_id" FROM ${source}
        WHERE EXISTS (SELECT 1 FROM refill) AND ${scan} AND ${ordinary}
        ORDER BY ${age} DESC FETCH FIRST (${size}) ROWS WITH TIES)
    )
    SELECT id_kind, doc${native.names}, exception, sealed, generic FROM (
      SELECT id_kind, doc${native.names}, "_id", true AS exception, sealed, false AS generic FROM exception
      UNION ALL SELECT id_kind, doc${native.names}, "_id", false, false, false FROM page
      UNION ALL SELECT NULL, NULL${native.from(null)}, NULL, NULL, NULL, true WHERE ${domain.sealed ? `${start} < ${SEALED_BEFORE}` : 'false'}
    ) AS rows ORDER BY generic DESC, ${order}`;

    const { rows } = await connection.readOnlyTransaction(() => connection.query(statement, params.values));
    if (rows[0]?.generic) return null;
    for (const row of rows) native.decode(logical, row);
    const exceptions = rows.filter(row => row.exception);
    // More exceptions than a page could fill it; an array timestamp is
    // refused by the cache's read.
    if (exceptions.length > count || exceptions.some(row => typeof row.doc.created_at !== 'string')) return null;
    return { docs: rows.map(decodeDocument), ordered: true };
  };
}

module.exports = { followerWindow, DOMAINS };
