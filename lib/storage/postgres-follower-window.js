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
  // Sealing keeps created_at in the row and moves mills to the day body, so
  // only unsealed rows are read. A sealed row is older than the UTC day that
  // holds (database now - 48 h); with a UTC ("Z") timestamp its text is then
  // below a window that starts at or after that day. A sealed row whose text
  // carries an offset can still be inside the window, so offsets are
  // exceptions here: the exception index keeps such a row after sealing.
  devicestatus: {
    index: 'devicestatus_tenant_follower_exception',
    exception: "event_ms IS NULL OR doc ? 'mills' OR created_at NOT LIKE '%Z'",
    sort: { created_at: -1 },
    // "Z" texts order as their instants except inside one second.
    marginMs: 999,
    sealed: true
  }
};
const SEALED_BEFORE = "floor((extract(epoch FROM clock_timestamp()) - 172800) / 86400)::bigint * 86400000";

function instant (text) {
  if (typeof text !== 'string') return NaN;
  const ms = new Date(text).getTime();
  return Number.isFinite(ms) && new Date(ms).toISOString() === text ? ms : NaN;
}

// Lean treatments (typed-core-extras): a canonical created_at is its own age
// unless the row carries mills, so the newest page is a seek on the typed time
// index with its ties. Non-canonical text and rows with their own mills are the
// exceptions the cache orders itself. Only typed columns are read; the
// document is rebuilt in Node and the page ordered there as compileSort would.
function leanTreatmentWindow (connection, fromTable, native) {
  const atypical = require('./lean-clinical-layout').treatmentTimeException('', true);
  return async function readLeanWindow ({ from, to, count, lower, upper }) {
    // Four-digit UTC bounds order as their instants; anything else is read whole by the cache.
    if (!/^\d{4}-/.test(from) || !/^\d{4}-/.test(to)) return null;
    const params = new Params();
    const textFrom = params.add(from) + '::text', textTo = params.add(to) + '::text';
    const first = params.add(lower) + '::bigint', last = params.add(upper) + '::bigint', size = params.add(count) + '::bigint';
    const visible = '"isValid" IS NOT FALSE';
    const canonical = `NOT ${atypical} AND (lean_flags & 1)<>0 AND lean_created_ms BETWEEN ${first} AND ${last} AND ${visible}`;
    const statement = `WITH exception AS MATERIALIZED (
      (SELECT id_kind${native.names}, true AS exception FROM ${fromTable}
        WHERE ${atypical} AND lean_created_at_text COLLATE "C" BETWEEN ${textFrom} AND ${textTo} AND ${visible} LIMIT (${size} + 1))
      UNION ALL
      (SELECT id_kind${native.names}, true FROM ${fromTable} WHERE ${canonical} AND lean_extras ? 'mills' LIMIT (${size} + 1))
    ), page AS MATERIALIZED (
      SELECT id_kind${native.names}, false AS exception FROM ${fromTable} WHERE ${canonical} AND NOT coalesce(lean_extras ? 'mills', false)
      ORDER BY lean_created_ms DESC FETCH FIRST (${size}) ROWS WITH TIES
    ) SELECT * FROM exception UNION ALL SELECT * FROM page`;
    const { rows } = await connection.readOnlyTransaction(() => connection.query(statement, params.values));
    const ids = rows.map(row => row.lean_tagged_id);
    rows.forEach(row => native.decode('treatments', row));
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
  if (domain.sealed) parts[parts.length - 1] += '_rows';
  const fromTable = parts.map(part => '"' + part + '"').join('.');
  const lean = leanLayout && logical === 'treatments' ? leanTreatmentWindow(connection, fromTable, native) : null;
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
    const first = params.add(lower - domain.marginMs) + '::bigint';
    const last = params.add(upper + domain.marginMs) + '::bigint';
    const size = params.add(count) + '::bigint';
    const start = domain.sealed ? params.add(lower) + '::bigint' : null;
    // The newest rows are read in index order under conditions the planner can
    // estimate. The document filter and the exception test, which it cannot,
    // would be answered with a sort of the whole range. When that page is full
    // and holds a row they drop (an exception, an array form of a deleted
    // record, a text outside the window) the filtered range is read instead.
    const scan = `event_ms BETWEEN ${first} AND ${last} AND "isValid" IS NOT FALSE${domain.sealed ? ' AND block_id IS NULL' : ''}`;
    const source = fromTable;
    const ordinary = `NOT COALESCE(${domain.exception}, false) AND ${where}`;
    const statement = `WITH exception AS MATERIALIZED (
      SELECT id_kind, doc${native.names}, "_id", ${domain.sealed ? 'block_id IS NOT NULL' : 'false'} AS sealed
      FROM ${source} WHERE (${domain.exception}) AND created_at >= ${text} AND ${where}
      LIMIT (${size} + 1)
    ), newest AS MATERIALIZED (
      SELECT id_kind, doc${native.names}, "_id", event_ms, (${ordinary}) AS matches FROM ${source}
      WHERE ${scan} ORDER BY event_ms DESC FETCH FIRST (${size}) ROWS WITH TIES
    ), refill AS MATERIALIZED (
      SELECT 1 FROM newest HAVING count(*) >= ${size} AND bool_or(matches IS NOT TRUE)
    ), page AS (
      SELECT id_kind, doc${native.names}, "_id" FROM newest WHERE matches AND NOT EXISTS (SELECT 1 FROM refill)
      UNION ALL
      (SELECT id_kind, doc${native.names}, "_id" FROM ${source}
        WHERE EXISTS (SELECT 1 FROM refill) AND ${scan} AND ${ordinary}
        ORDER BY event_ms DESC FETCH FIRST (${size}) ROWS WITH TIES)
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
    // More exceptions than a page could fill it; a sealed one has left its
    // mills in the day body; an array timestamp is refused by the cache's read.
    if (exceptions.length > count || exceptions.some(row => row.sealed || typeof row.doc.created_at !== 'string')) return null;
    return { docs: rows.map(decodeDocument), ordered: true };
  };
}

module.exports = { followerWindow, DOMAINS };
