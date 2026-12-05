'use strict';

// Sealed device-status days in Node (decision devicestatus-tenant-day-seal;
// layout in devicestatus-sealing.js). One devicestatus_days row holds a
// tenant's documents of one UTC day as a zstd body:
//
//   line 0     {"v":3,"r":[resend_order…]}   every member has an ObjectId _id
//              (record-identity-parity); v1 and v2 bodies are refused
//   line 1..n  each document's jsonb text, as PostgreSQL printed it
//
// jsonb text never holds a raw newline, and keeping PostgreSQL's text keeps
// numbers that a JS round trip would change. Members keep their resend_order
// (decision id-tie-break amendment) so a socket first match against a sealed
// day picks the same document it picked while the day was hot.
//
// Readers union the hot rows (the existing SQL reader) with the decoded
// members of the sealed days a filter can reach, then select, order and page
// both with projection-memory-read's selectRows, which applies the SQL
// path's semantics in process. Writers thaw the sealed days a mutation can
// reach back into hot rows, run the existing SQL write, and fold back into
// one rewritten tenant-day row only the sealed days the write changed (the
// thawed days and a sealed created_at day it wrote to). Days that cross the
// hot horizon are sealed by the scheduled job (scripts/seal-devicestatus.js).
const zlib = require('node:zlib');
const { isDeepStrictEqual } = require('node:util');
const { decodeDocument, encodeDocument } = require('./postgres-identity');
const { fromMongo, and, or, cmp } = require('./filter');
const { compileFilter, Params, indexedColumns, UnsupportedQueryError } = require('./postgres-filter');
const { selectRows, matcher, sorter, unsortable, compareId } = require('./projection-memory-read');
const sealing = require('./devicestatus-sealing');
const utils = require('../api3/storage/mongoCollection/utils');
const idForms = require('../server/object-id-forms');
const metrics = require('../metrics');

const ZSTD_LEVEL = 3;
const BATCH_DAYS = 7;
const DAY_TEXT = /^(\d{4})-(\d{2})-(\d{2})/;

if (typeof zlib.zstdCompressSync !== 'function') throw new Error('Device-status sealing requires node:zlib zstd');

function memberKey (row) { return row.id_kind + ':' + row.doc._id; }
// A member's 12-byte key; null for any _id that is not ObjectId hex.
const HEX = /^[0-9a-f]{24}$/;
function objectKey (value) {
  if (value && value._bsontype === 'ObjectId' && typeof value.toHexString === 'function') return Buffer.from(value.toHexString(), 'hex');
  return null;
}

// members: [{ text, resend_order (string or number) }]
function encode (members) {
  const sorted = members.slice().sort((a, b) => {
    const x = BigInt(a.resend_order), y = BigInt(b.resend_order);
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const header = { v: 3,
    r: sorted.map(m => Number.isSafeInteger(Number(m.resend_order)) ? Number(m.resend_order) : String(m.resend_order)) };
  const raw = Buffer.from(JSON.stringify(header) + '\n' + sorted.map(m => m.text).join('\n'), 'utf8');
  const body = zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
  const ids = [], identifiers = [], devices = new Set();
  let max = null, min = null;
  for (const m of sorted) {
    const doc = JSON.parse(m.text);
    if (typeof doc._id !== 'string' || !HEX.test(doc._id)) throw new Error('DEVICE_STATUS_SEAL_IDENTITY');
    ids.push(Buffer.from(doc._id, 'hex'));
    if (typeof doc.identifier === 'string' && doc.identifier !== '') identifiers.push(doc.identifier);
    // What a device eq/$in on strings can match (restriction): the string, or
    // the string elements of an array (projection-memory-read elementwise).
    for (const device of Array.isArray(doc.device) ? doc.device : [doc.device]) if (typeof device === 'string') devices.add(device);
    const stamp = doc.srvModified;
    if (stamp != null) {
      // The API and transfer boundary admit integral epoch milliseconds.
      // Never turn an invalid stamp into an apparently exact day bound.
      if (!Number.isSafeInteger(stamp)) throw new Error('DEVICE_STATUS_SEAL_INVALID_SRV_MODIFIED');
      if (max === null || stamp > max) max = stamp;
      if (min === null || stamp < min) min = stamp;
    }
  }
  return { body, raw: raw.length, ids, identifiers: identifiers.length ? identifiers : null, devices: [...devices].sort(compareText),
    maxSrvModified: max, minSrvModified: min, count: sorted.length, members: sorted };
}

// needles (see textNeedles): a body whose text holds none of them has no
// member the filter can match, and its member lines are not returned.
// C-collation order, as PostgreSQL stores a text[] COLLATE "C" (any order is correct).
function compareText (a, b) { return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')); }

function decode (body, needles = null) {
  const text = zlib.zstdDecompressSync(body).toString('utf8');
  const lines = text.split('\n');
  const header = JSON.parse(lines[0]);
  if (header.v !== 3 || !Array.isArray(header.r) || header.r.length !== lines.length - 1) {
    throw new Error('DEVICE_STATUS_SEAL_BODY');
  }
  if (needles && !needles.some(needle => text.includes(needle))) return [];
  return lines.slice(1).map((line, i) => ({ id_kind: 'objectid', text: line, resend_order: String(header.r[i]) }));
}

// Strings every member a filter can match holds in its text (DS-PRUNE, stopgap
// C), or null when that is not known. A top-level eq/$in on string operands
// matches a member only when the field, or an element of its array, is one of
// those strings (projection-memory-read matcher: elementwise, C-collation
// equality). Such a value is written as "value" in the member's JSON text,
// whoever printed it, when it holds only printable ASCII other than '"', '\'
// and '/' (no JSON writer escapes those characters). Anything else is not
// used: an operand that may be escaped, null (matches a missing field), a
// dotted path, _id (a sealed member's _id is ObjectId, never a string).
const PLAIN = /^[\x20-\x21\x23-\x2e\x30-\x5b\x5d-\x7e]*$/;
function textNeedles (node) {
  if (!node) return null;
  if (node.op === 'and') {
    for (const child of node.nodes) { const found = textNeedles(child); if (found) return found; }
    return null;
  }
  if (node.op === 'or') {
    const parts = node.nodes.map(textNeedles);
    return parts.length && parts.every(Boolean) ? parts.flat() : null;
  }
  if (typeof node.field !== 'string' || node.field === '_id' || node.field.includes('.')) return null;
  const values = node.op === 'eq' ? [node.value] : node.op === 'in' ? node.value : null;
  if (!Array.isArray(values) || !values.length || !values.every(v => typeof v === 'string' && PLAIN.test(v))) return null;
  return values.map(v => JSON.stringify(v));
}

// Lets other work run between batches of decoded days.
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

function dayText (value) {
  if (typeof value !== 'string') return null;
  const m = DAY_TEXT.exec(value);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value.slice(0, 10) ? value.slice(0, 10) : null;
}

// The sealed days a filter can reach, as SQL over devicestatus_days. null:
// any day. Every sealed member has a canonical UTC created_at whose first ten
// characters are its day, so a lexical bound on created_at bounds the day.
//
// There is no index on ids (amendment to devicestatus-tenant-day-seal): an
// ObjectId names its creation day, so with `hinted` an ObjectId lookup first
// reads that day; the caller scans the tenant's days when one is missing
// there (bounds.hinted lists the ObjectIds asked for). An ObjectId created on
// another day than its created_at is found by that unindexed scan of the
// tenant's ids arrays ("bounded unless the hint misses",
// devicestatus-identity-day-bound). Any other _id operand matches nothing.
const objectIdDay = hex => new Date(parseInt(hex.slice(0, 8), 16) * 1000).toISOString().slice(0, 10);
function restriction (node, params, bounds = {}, hinted = false) {
  if (!node) return null;
  if (node.op === 'and') {
    const parts = node.nodes.map(n => restriction(n, params, bounds, hinted)).filter(Boolean);
    return parts.length ? '(' + parts.join(' AND ') + ')' : null;
  }
  if (node.op === 'or') {
    // An $or that cannot be restricted adds no parameter: its branches' operands are dropped.
    const mark = params.values.length;
    const parts = node.nodes.map(n => restriction(n, params, { hinted: bounds.hinted }, hinted));
    if (parts.length && parts.every(Boolean)) return '(' + parts.join(' OR ') + ')';
    params.values.length = mark;
    return null;
  }
  const { field, op, value } = node;
  if (field === 'created_at' && ['gt', 'gte', 'lt', 'lte', 'eq'].includes(op)) {
    const day = dayText(value);
    if (!day) return null;
    if (op !== 'lt' && op !== 'lte' && (!bounds.min || day > bounds.min)) bounds.min = day;
    return 'day ' + ({ gt: '>=', gte: '>=', lt: '<=', lte: '<=', eq: '=' })[op] + ' ' + params.add(day) + '::date';
  }
  if (field === '_id' && (op === 'eq' || op === 'in')) {
    const values = op === 'eq' ? [value] : value;
    const tags = [], hexes = [];
    for (const v of values) {
      const key = objectKey(v);
      if (key) { hexes.push(v.toHexString()); tags.push(key); }
    }
    if (!tags.length) return 'false';
    if (hinted && hexes.length === tags.length) {
      if (bounds.hinted) bounds.hinted.push(...hexes);
      // identityDays (C1(4)): an insert's identity read also reads the
      // created_at days of the documents it checks.
      const days = new Set([...hexes.map(objectIdDay), ...(bounds.identityDays || [])]);
      return '(day = ANY(' + params.add([...days].sort()) + '::date[]) AND ids && ' + params.add(tags) + '::bytea[])';
    }
    return 'ids && ' + params.add(tags) + '::bytea[]';
  }
  if (field === 'identifier' && (op === 'eq' || op === 'in')) {
    const values = op === 'eq' ? [value] : value;
    if (!values.every(v => typeof v === 'string' && v !== '')) return null;
    return values.length ? 'identifiers && ' + params.add(values) + '::text[]' : 'false';
  }
  // DS-PRUNE fix A: a device eq/$in on strings reads the days whose devices
  // hold one of them, and every day sealed before devices existed (NULL).
  // Not for an ObjectId lookup (hinted): its day must be read for the ids it
  // holds, whatever the other terms (devicestatus-identity-day-bound).
  if (field === 'device' && !hinted && (op === 'eq' || op === 'in')) {
    const values = op === 'eq' ? [value] : value;
    if (!Array.isArray(values) || !values.every(v => typeof v === 'string')) return null;
    return values.length ? '(devices IS NULL OR devices && ' + params.add(values) + '::text[])' : 'false';
  }
  if (field === 'srvModified' && ['gt', 'gte', 'eq'].includes(op) && typeof value === 'number' && Number.isFinite(value)) {
    return 'max_srv_modified ' + (op === 'gt' ? '>' : '>=') + ' ' + params.add(Math.floor(value)) + '::bigint';
  }
  return null;
}

// The smallest srvModified every match of a filter has, or null when some
// match may have none or any value (contract C1(5): a v3 /history page names
// one). Sealed stamps are integral (encode), so gt X starts at floor(X) + 1.
function stampFloor (node) {
  if (!node) return null;
  if (node.op === 'and') {
    const floors = node.nodes.map(stampFloor).filter(f => f !== null);
    return floors.length ? Math.max(...floors) : null;
  }
  if (node.op === 'or') {
    const floors = node.nodes.map(stampFloor);
    return floors.length && floors.every(f => f !== null) ? Math.min(...floors) : null;
  }
  if (node.field !== 'srvModified' || typeof node.value !== 'number' || !Number.isFinite(node.value)) return null;
  if (node.op === 'gt') return Math.floor(node.value) + 1;
  if (node.op === 'gte' || node.op === 'eq') return Math.ceil(node.value);
  return null;
}

// Whether a filter looks records up by identifier (any depth): the sealed
// days hold no index on identifiers, so such a lookup scans them (C1(6)).
function looksUpIdentifier (node) {
  if (!node) return false;
  if (node.op === 'and' || node.op === 'or') return node.nodes.some(looksUpIdentifier);
  return node.field === 'identifier' && (node.op === 'eq' || node.op === 'in');
}

// Whether a write's filter names ids (_id, or a nonempty identifier) or
// bounds created_at from below. An AND is bounded by any of its terms, an OR
// by all of its branches (F51: the oldest-first delete applies otherwise).
function writeBounded (node) {
  if (!node) return false;
  if (node.op === 'and') return node.nodes.some(writeBounded);
  if (node.op === 'or') return node.nodes.length > 0 && node.nodes.every(writeBounded);
  const { field, op, value } = node;
  if (field === '_id') return op === 'eq' || op === 'in';
  if (field === 'identifier') {
    const values = op === 'eq' ? [value] : op === 'in' ? value : null;
    return Array.isArray(values) && values.every(v => typeof v === 'string' && v !== '');
  }
  return field === 'created_at' && ['gt', 'gte', 'eq'].includes(op) && dayText(value) !== null;
}

const resolvedKeys = new Map();
async function storageKeys (connection, namespace) {
  if (resolvedKeys.has(namespace)) return resolvedKeys.get(namespace);
  const { rows } = await connection.query(`SELECT n.nspname FROM pg_constraint c JOIN pg_class t ON t.oid=c.confrelid
    JOIN pg_namespace n ON n.oid=t.relnamespace WHERE c.conrelid=to_regclass($1) AND c.contype='f' AND t.relname='storage_tenant_keys'`,
  ['"' + namespace + '".devicestatus_days']);
  if (rows.length !== 1) throw new Error('DEVICE_STATUS_SEAL_KEYS_UNBOUND');
  resolvedKeys.set(namespace, rows[0].nspname);
  return rows[0].nspname;
}

function create ({ connection, namespace, storageKeysNamespace, legacyPatterns = false, dottedDomain, transactional = false }) {
  // The storage-key namespace is the one devicestatus_days references; a
  // port that was not given it reads it once from the catalog.
  let n = storageKeysNamespace ? sealing.names({ namespace, storageKeysNamespace }) : null, key;
  async function bind () {
    if (!n) {
      const keys = await storageKeys(connection, namespace);
      n = sealing.names({ namespace, storageKeysNamespace: keys });
    }
    key = '(SELECT ' + n.tenantKey + ')';
  }
  if (n) key = '(SELECT ' + n.tenantKey + ')';
  const tenant = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";
  const horizon = "((statement_timestamp() AT TIME ZONE 'UTC') - interval '" + sealing.HOT_MS / 1000 + " seconds')::date";

  function membersOf (day, body, needles = null) {
    return decode(body, needles).map(m => {
      const doc = JSON.parse(m.text);
      return { id_kind: m.id_kind, doc, resend_order: m.resend_order, day };
    });
  }

  // Decoded members of the reachable sealed days that match the filter, read
  // BATCH_DAYS days at a time so the compressed bodies held at once stay
  // bounded too.
  //
  // A page whose first sort key is created_at reads days in that order and
  // stops once the days read hold enough matches: every member of a later
  // day sorts after them, whatever tie keys follow (v3 appends identifier,
  // date and _id). Any other page with a limit (v3 default order, srvModified
  // without a cursor) has to look at every reachable day, as MongoDB's sort does
  // without an index for it, but keeps only the best limit + skip members by
  // the page's own order, plus one member whose sort value the SQL path
  // refuses (an array or subdocument), so the union refuses as before. A page
  // in ascending srvModified from a cursor (history) is changedSince's.
  // Without a sort or a limit every match is returned.
  //
  // identityDays (C1(4), F49): an insert's identity read by ObjectId. The
  // members are looked for in the ObjectId's day and the created_at days of
  // the documents being inserted, and nowhere else: a miss there is not
  // scanned for, as the write's identity check is the created_at day only.
  async function candidates (ast, o = {}) {
    await bind();
    const horizon = new Date(Date.now() - sealing.HOT_MS).toISOString().slice(0, 10);
    const keys = o.sort ? Object.keys(o.sort) : [];
    const limited = Number.isSafeInteger(o.limit) && o.limit > 0;
    const timed = keys[0] === 'created_at' && limited;
    const order = !timed && limited && keys.length ? sorter(o.sort) : null;
    // A ruled fallback scan (C1(6)) is counted once, by reason, when it ends.
    let missed = null;
    if (!timed) {
      // ObjectId lookups: the creation day first, the tenant's days if needed.
      const identityDays = Array.isArray(o.identityDays) ? o.identityDays : null;
      const hp = new Params(), hb = { hinted: [], identityDays };
      const hintedWhere = restriction(ast, hp, hb, true);
      if (identityDays && !hb.hinted.length) throw new TypeError('device-status identity read needs ObjectId _id operands');
      if (hb.hinted.length) {
        if (hb.min && hb.min >= horizon) return [];
        // Every day the identity read may look at is still hot: no sealed day holds it.
        if (identityDays && [...hb.hinted.map(objectIdDay), ...identityDays].every(day => day >= horizon)) return [];
        // devicestatus-identity-day-bound: an ObjectId the hot rows already
        // hold is that record; its own day is hot, so no sealed day is read
        // (identity is not checked across days, the ruled limit).
        if (o.hotIds && hb.hinted.every(hex => o.hotIds.has(hex))) return [];
        const { rows } = await connection.query('SELECT /* devicestatus-sealed-read hinted */ day::text AS day, body, ids FROM ' + n.days +
          ' WHERE tenant=' + key + ' AND ' + hintedWhere + ' ORDER BY day', hp.values);
        const seen = new Set(rows.flatMap(row => row.ids.map(id => Buffer.from(id).toString('hex'))));
        if (hb.hinted.every(hex => seen.has(hex))) {
          const match = matcher(ast), out = [];
          for (const row of rows) for (const member of membersOf(row.day, row.body)) if (match(member)) out.push(member);
          if (looksUpIdentifier(ast)) metrics.fallbackScan('identifier');
          return out;
        }
        if (identityDays) {
          const match = matcher(ast), out = [];
          for (const row of rows) for (const member of membersOf(row.day, row.body)) if (match(member)) out.push(member);
          return out;
        }
        missed = hb.hinted.filter(hex => !seen.has(hex) && !(o.hotIds && o.hotIds.has(hex)));
      }
    }
    const params = new Params();
    const bounds = {};
    let where = restriction(ast, params, bounds);
    const floor = keys[0] === 'srvModified' && o.sort.srvModified === 1 && limited ? stampFloor(ast) : null;
    if (floor !== null && !missed && typeof o.day !== 'string') {
      if (bounds.min && bounds.min >= new Date(Date.now() - sealing.HOT_MS).toISOString().slice(0, 10)) return [];
      return changedSince(ast, o, where, params, floor);
    }
    // A first match bounded to one sealed day. No caller passes it since
    // nsclient-id-resend-removed retired the NSCLIENT_ID day bound; kept for
    // lane S (devicestatus-identity-day-bound).
    if (typeof o.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.day)) where = (where ? where + ' AND ' : '') + 'day = ' + params.add(o.day) + '::date';
    if (bounds.min && bounds.min >= horizon) return [];
    const direction = timed && o.sort.created_at === -1 ? 'DESC' : 'ASC';
    const want = limited ? o.limit + (o.skip || 0) : Infinity;
    const match = matcher(ast), needles = textNeedles(ast);
    let out = [];
    let refused = null;
    const found = missed && new Set();
    const keep = member => {
      if (found) found.add(member.doc._id);
      if (order && refused === null && order.fields.some(field => unsortable(member.doc, field))) refused = member;
      else out.push(member);
    };
    const trim = () => { out.sort(order.compare); out.length = want; };
    let last = null;
    // DS-PRUNE (stopgap C): two created_at-first steps in a row that each
    // matched fewer than half of the members they decoded mark the filter
    // selective (a checkpoint read matches no member of a day of ordinary
    // statuses): every later step reads a whole batch of days in one
    // statement, as the other pages do. One such step is not enough: a range
    // whose bound falls inside a day matches few of that day's members.
    let thin = 0, sparse = false;
    for (let step = 0; ; step++) {
      if (step) await yieldTurn();
      const p = new Params();
      p.values = params.values.slice();
      const after = last === null ? '' : ' AND day ' + (direction === 'DESC' ? '<' : '>') + ' ' + p.add(last) + '::date';
      const scope = ' WHERE tenant=' + key + (where ? ' AND ' + where : '') + after + ' ORDER BY ' + n.days + '.day ' + direction + ' LIMIT ' + BATCH_DAYS;
      if (timed && !sparse) {
        // created_at first (C4(7); C3(2)): read the batch's member counts,
        // then only the bodies of the days that can fill the page. Every
        // member of a later day sorts after them, so the page stops at the
        // day in which `want` members are collected.
        const meta = (await connection.query('SELECT /* devicestatus-sealed-read counts */ day::text AS day, count FROM ' + n.days + scope, p.values)).rows;
        let reach = 0;
        for (let need = want - out.length; reach < meta.length && need > 0;) need -= meta[reach++].count;
        const picked = meta.slice(0, reach).map(row => row.day);
        const before = out.length, decoded = meta.slice(0, reach).reduce((sum, row) => sum + row.count, 0);
        if (picked.length) {
          const b = new Params();
          const { rows } = await connection.query('SELECT /* devicestatus-sealed-read */ day::text AS day, body FROM ' + n.days +
            ' WHERE tenant=' + key + ' AND day = ANY(' + b.add(picked) + '::date[]) ORDER BY ' + n.days + '.day ' + direction, b.values);
          for (const row of rows) for (const member of membersOf(row.day, row.body, needles)) if (match(member)) keep(member);
        }
        if (out.length >= want || (meta.length < BATCH_DAYS && reach === meta.length)) break;
        last = picked.length ? picked[picked.length - 1] : meta[meta.length - 1].day;
        thin = (out.length - before) * 2 < decoded ? thin + 1 : 0;
        sparse = thin >= 2;
        continue;
      }
      const { rows } = await connection.query('SELECT /* devicestatus-sealed-read */ day::text AS day, body FROM ' + n.days + scope, p.values);
      for (const row of rows) for (const member of membersOf(row.day, row.body, needles)) if (match(member)) keep(member);
      // created_at first: every member of a later day sorts after these.
      if (timed && out.length >= want) break;
      if (order && out.length > 2 * want) trim();
      if (rows.length < BATCH_DAYS) break;
      last = rows[rows.length - 1].day;
    }
    if (order && out.length > want) trim();
    if (refused) out.push(refused);
    if (missed) metrics.fallbackScan(missed.every(hex => found.has(hex)) ? 'hint-miss' : 'absent');
    else if (!bounds.min && typeof o.day !== 'string' && looksUpIdentifier(ast)) metrics.fallbackScan('identifier');
    return out;
  }

  // A page in ascending srvModified from floor (v3 /history, contract C1(5)):
  // decode only the changed days that can hold a member of the page, whatever
  // the depth, from the epoch and after a restore. Each sealed day keeps the
  // least and greatest stamp of its members. A day whose least stamp is below
  // floor and whose greatest is not (a straddler: an old day rewritten since
  // the cursor) may hold the next member, so all of them are found first, in
  // one metadata statement. Every other changed day is read in order of its
  // least stamp and decoded only while that stamp is not above the page's
  // last value: every member of a later day sorts after the page.
  async function changedSince (ast, o, where, params, floor) {
    const and = where ? ' AND ' + where : '';
    const want = o.limit + (o.skip || 0);
    const order = sorter(o.sort);
    const match = matcher(ast);
    let out = [], refused = null;
    const metadata = async (text, extra) => {
      const p = new Params();
      p.values = params.values.slice();
      const sql = text(v => p.add(v));
      return (await connection.query(sql + and + extra(v => p.add(v)), p.values)).rows
        .map(row => ({ day: row.day, from: Math.max(Number(row.lo), floor) }));
    };
    // No day can straddle a cursor at or below the tenant's least stamp (from
    // the epoch, for one): one seek on (tenant, min_srv_modified) skips the
    // interval statement (C3(2)).
    const least = (await connection.query('SELECT /* devicestatus-sealed-read history least */ min(min_srv_modified) AS lo FROM ' + n.days +
      ' WHERE tenant=' + key)).rows[0].lo;
    const pending = least === null || floor <= Number(least) ? []
      : await metadata(add => 'SELECT /* devicestatus-sealed-read history straddlers */ day::text AS day, min_srv_modified AS lo FROM ' + n.days +
        ' WHERE tenant=' + key + ' AND max_srv_modified >= ' + add(floor) + '::bigint AND min_srv_modified < ' + add(floor) + '::bigint', () => '');
    let next = { lo: floor, day: null }, exhausted = false;
    async function more () {
      const rows = await metadata(add => 'SELECT /* devicestatus-sealed-read history days */ day::text AS day, min_srv_modified AS lo FROM ' + n.days +
        ' WHERE tenant=' + key + ' AND min_srv_modified >= ' + add(next.lo) + '::bigint' +
        (next.day === null ? '' : ' AND (min_srv_modified > ' + add(next.lo) + '::bigint OR day > ' + add(next.day) + '::date)'),
      () => ' ORDER BY min_srv_modified, day LIMIT ' + BATCH_DAYS);
      pending.push(...rows);
      if (rows.length < BATCH_DAYS) exhausted = true;
      else next = { lo: rows[rows.length - 1].from, day: rows[rows.length - 1].day };
    }
    async function decodeDay ({ day }) {
      const { rows } = await connection.query('SELECT /* devicestatus-sealed-read history body */ day::text AS day, body FROM ' + n.days +
        ' WHERE tenant=' + key + ' AND day = $1::date', [day]);
      for (const row of rows) {
        for (const member of membersOf(row.day, row.body)) {
          if (!match(member)) continue;
          // A tie key the SQL path refuses still refuses the page (as candidates).
          if (refused === null && order.fields.some(field => unsortable(member.doc, field))) refused = member;
          else out.push(member);
        }
      }
    }
    for (;;) {
      if (out.length > want) { out.sort(order.compare); out.length = want; }
      if (out.length === want) out.sort(order.compare);
      const last = out.length === want ? out[want - 1].doc.srvModified : Infinity;
      pending.sort((a, b) => a.from - b.from || (a.day < b.day ? -1 : 1));
      const nextFrom = pending.length ? pending[0].from : Infinity;
      const unread = exhausted ? Infinity : next.lo;
      if (last < Math.min(nextFrom, unread) || (nextFrom === Infinity && exhausted)) break;
      // One day at a time, in order: a straddler's late stamp can hold the
      // page's last value up until the days after it are decoded.
      if (nextFrom <= unread) await decodeDay(pending.shift());
      else await more();
    }
    if (refused) out.push(refused);
    return out;
  }

  // How many sealed members match, decoding each reachable day once and
  // keeping none of them. A filter that matches every member (an empty AND)
  // is the stored cardinalities; they include tombstones, as that filter does.
  async function countMatches (ast) {
    await bind();
    if (ast && ast.op === 'and' && !ast.nodes.length) {
      const { rows } = await connection.query('SELECT /* devicestatus-sealed-count */ COALESCE(sum(count),0)::bigint AS n FROM ' + n.days + ' WHERE tenant=' + key);
      return Number(rows[0].n);
    }
    const params = new Params();
    const bounds = {};
    const where = restriction(ast, params, bounds);
    if (bounds.min && bounds.min >= new Date(Date.now() - sealing.HOT_MS).toISOString().slice(0, 10)) return 0;
    const match = matcher(ast), needles = textNeedles(ast);
    let total = 0, last = null;
    for (let step = 0; ; step++) {
      if (step) await yieldTurn();
      const p = new Params();
      p.values = params.values.slice();
      const after = last === null ? '' : ' AND day > ' + p.add(last) + '::date';
      const { rows } = await connection.query('SELECT /* devicestatus-sealed-read count */ day::text AS day, body FROM ' + n.days +
        ' WHERE tenant=' + key + (where ? ' AND ' + where : '') + after + ' ORDER BY ' + n.days + '.day LIMIT ' + BATCH_DAYS, p.values);
      for (const row of rows) for (const member of membersOf(row.day, row.body, needles)) if (match(member)) total++;
      if (rows.length < BATCH_DAYS) return total;
      last = rows[rows.length - 1].day;
    }
  }

  // A port's connection owns its savepoints. A plain client (the seal job,
  // tests) uses its own; PostgreSQL refuses SAVEPOINT outside a transaction.
  // transactional: the caller's whole transaction fails together (restore).
  async function withSavepoint (fn) {
    if (typeof connection.withSavepoint === 'function') return connection.withSavepoint(fn);
    if (transactional) return fn();
    await connection.query('SAVEPOINT devicestatus_days');
    try {
      const result = await fn();
      await connection.query('RELEASE SAVEPOINT devicestatus_days');
      return result;
    } catch (error) {
      await connection.query('ROLLBACK TO SAVEPOINT devicestatus_days').catch(() => {});
      throw error;
    }
  }

  // Seal/edit ordering: after the write clock, in its own statement.
  async function keyShare () {
    await bind();
    await connection.query('INSERT INTO ' + n.lock + ' (tenant_id) VALUES (' + tenant + ') ON CONFLICT (tenant_id) DO NOTHING');
    await connection.query('SELECT 1 FROM ' + n.lock + ' WHERE tenant_id=' + tenant + ' FOR KEY SHARE');
  }
  async function sealLock () {
    await bind();
    await connection.query('INSERT INTO ' + n.lock + ' (tenant_id) VALUES (' + tenant + ') ON CONFLICT (tenant_id) DO NOTHING');
    await connection.query('SELECT 1 FROM ' + n.lock + ' WHERE tenant_id=' + tenant + ' FOR UPDATE');
  }

  // Move whole sealed days back into hot rows, keeping each member's
  // resend_order. The rows land in the day's partition, or the default one.
  // tenant comes from the column default (the bound tenant's key).
  async function thawDays (days) {
    await bind();
    const done = [];
    for (const day of [...new Set(days)].sort()) {
      const sealed = await connection.query('DELETE FROM ' + n.days + ' WHERE tenant=' + key + ' AND day=$1::date RETURNING body', [day]);
      if (!sealed.rows.length) continue;
      const members = decode(sealed.rows[0].body);
      await connection.query('INSERT INTO ' + n.rows + ' (doc,day,resend_order) SELECT ' +
        'd::jsonb,$1::date,o FROM unnest($2::text[],$3::bigint[]) AS m(d,o)',
      [day, members.map(m => m.text), members.map(m => m.resend_order)]);
      done.push(day);
    }
    return done;
  }

  // The ObjectId operands of a filter's _id leaves (any depth).
  function objectIdsOf (node, into = []) {
    if (!node) return into;
    if (node.op === 'and' || node.op === 'or') { node.nodes.forEach(x => objectIdsOf(x, into)); return into; }
    if (node.field === '_id' && (node.op === 'eq' || node.op === 'in')) {
      for (const v of (node.op === 'eq' ? [node.value] : node.value)) if (objectKey(v)) into.push(v.toHexString());
    }
    return into;
  }

  async function thaw (asts) {
    const days = new Set();
    for (const ast of asts) {
      // An edit of a record the hot rows hold thaws nothing (as the reader skips them).
      const asked = [...new Set(objectIdsOf(ast))];
      let hotIds;
      if (asked.length) {
        await bind();
        const { rows } = await connection.query('SELECT encode(object_id, \'hex\') AS id FROM ' + n.rows +
          ' WHERE tenant=' + key + ' AND object_id = ANY($1::bytea[])', [asked.map(hex => Buffer.from(hex, 'hex'))]);
        hotIds = new Set(rows.map(r => r.id));
      }
      for (const member of await candidates(ast, { hotIds })) days.add(member.day);
    }
    return days.size ? withSavepoint(() => thawDays([...days])) : [];
  }

  // Rewrite one tenant-day: the sealed members and the hot rows of that day
  // become one new row, verified by decoding it back, and the hot rows go.
  async function foldDay (day) {
    await bind();
    const sealed = await connection.query('DELETE FROM ' + n.days + ' WHERE tenant=' + key + ' AND day=$1::date RETURNING body', [day]);
    const hot = await connection.query('DELETE FROM ' + n.rows + ' WHERE tenant=' + key +
      ' AND day=$1::date RETURNING doc::text AS text, resend_order::text AS resend_order', [day]);
    const members = [...(sealed.rows.length ? decode(sealed.rows[0].body) : []), ...hot.rows];
    if (!members.length) return 0;
    const seen = new Set();
    for (const m of members) {
      const k = JSON.parse(m.text)._id;
      if (seen.has(k)) throw new Error('DEVICE_STATUS_SEAL_DUPLICATE_MEMBER');
      seen.add(k);
    }
    const sealedDay = encode(members);
    const check = decode(sealedDay.body);
    if (!isDeepStrictEqual(check.map(m => [m.text, m.resend_order]),
      sealedDay.members.map(m => [m.text, String(m.resend_order)]))) throw new Error('DEVICE_STATUS_SEAL_VERIFY');
    await connection.query('SELECT ' + n.keys + '.ensure_storage_tenant_key()');
    const written = await connection.query('INSERT INTO ' + n.days + ' (tenant,day,body,ids,identifiers,devices,max_srv_modified,min_srv_modified,count) VALUES (' +
      key + ',$1::date,$2,$3::bytea[],$4::text[],$5::text[],$6,$7,$8) RETURNING body',
    [day, sealedDay.body, sealedDay.ids, sealedDay.identifiers, sealedDay.devices, sealedDay.maxSrvModified, sealedDay.minSrvModified, sealedDay.count]);
    if (!Buffer.from(written.rows[0].body).equals(sealedDay.body)) throw new Error('DEVICE_STATUS_SEAL_VERIFY');
    return sealedDay.count;
  }

  // Rewrite exactly the given days (C1(3): a write rewrites only the sealed
  // days it changes; routine folds run in the seal job).
  async function foldDays (list) {
    const days = [...new Set(list)].sort();
    if (!days.length) return { days: 0, documents: 0 };
    return withSavepoint(async () => {
      let documents = 0, folded = 0;
      for (const day of days) { const count = await foldDay(day); documents += count; if (count) folded++; }
      return { days: folded, documents };
    });
  }

  // Of the given created_at days, those that already have a sealed row and
  // now hold hot rows too (a late arrival, or a row an edit moved there): one
  // primary-key probe of devicestatus_days. A day without a sealed row stays
  // hot until the seal job; a write that changes no sealed day folds nothing.
  async function writtenSealedDays (list) {
    const days = [...new Set(list)];
    if (!days.length) return [];
    await bind();
    const { rows } = await connection.query('SELECT d.day::text AS day FROM ' + n.days + ' d WHERE d.tenant=' + key +
      ' AND d.day = ANY($1::date[]) AND EXISTS (SELECT FROM ' + n.rows + ' r WHERE r.tenant=' + key + ' AND r.day=d.day)', [days]);
    return rows.map(r => r.day);
  }

  // The seal job's step for one tenant (scripts/seal-devicestatus.js): every
  // day before the hot horizon that holds hot rows. The caller owns the
  // transaction.
  async function sealDue () {
    await sealLock();
    const { rows } = await connection.query('SELECT DISTINCT day::text AS day FROM ' + n.rows + ' WHERE tenant=' + key +
      ' AND day < ' + horizon + ' ORDER BY 1');
    return foldDays(rows.map(r => r.day));
  }
  async function sealTenant () {
    return (await sealDue()).documents;
  }

  // Logical export and restore see one SQL-visible table: every sealed day
  // of the tenant is thawed inside their snapshot or maintenance transaction.
  async function thawAll () {
    await bind();
    const { rows } = await connection.query('SELECT day::text AS day FROM ' + n.days + ' WHERE tenant=' + key + ' ORDER BY day');
    return withSavepoint(() => thawDays(rows.map(r => r.day)));
  }

  // Both sides of each maximum come from the same statement snapshot, even
  // if the seal job is moving rows. The route asks for these two fields only.
  async function getLastModified (field) {
    await bind();
    if (field === 'srvModified') {
      const { rows } = await connection.query(`WITH latest AS MATERIALIZED (
        SELECT greatest(
          (SELECT max("srvModified") FROM ${n.rows} WHERE tenant=${key}),
          (SELECT max(max_srv_modified) FROM ${n.days} WHERE tenant=${key})
        ) AS stamp)
        SELECT stamp FROM latest WHERE stamp IS NOT NULL
          OR EXISTS (SELECT FROM ${n.rows} WHERE tenant=${key})
          OR EXISTS (SELECT FROM ${n.days} WHERE tenant=${key})`);
      if (!rows.length) return undefined;
      return { srvModified: rows[0].stamp === null ? null : Number(rows[0].stamp) };
    }
    if (field !== 'created_at') throw new UnsupportedQueryError('device-status lastModified field');
    const { rows } = await connection.query('SELECT ' +
      '(SELECT max(created_at) FROM ' + n.rows + ' WHERE tenant=' + key + ') AS hot,' +
      '(SELECT body FROM ' + n.days + ' WHERE tenant=' + key + ' ORDER BY day DESC LIMIT 1) AS body');
    let latest = rows[0].hot;
    if (rows[0].body) {
      for (const member of decode(rows[0].body)) {
        const at = JSON.parse(member.text).created_at;
        if (latest === null || at > latest) latest = at;
      }
    }
    return latest === null ? undefined : { created_at: latest };
  }

  async function sealedCount () {
    await bind();
    const { rows } = await connection.query('SELECT COALESCE(sum(count),0)::int AS n FROM ' + n.days + ' WHERE tenant=' + key);
    return rows[0].n;
  }

  return { getLastModified, sealedCount, candidates, countMatches, thaw, foldDays, writtenSealedDays, foldDay, keyShare, sealLock, sealDue, sealTenant, thawAll, names: async () => { await bind(); return n; }, legacyPatterns, dottedDomain };
}

// ---------------------------------------------------------------- readers

const FIND_MANY = new Set(['filter', 'logicalOperator', 'onlyValid', 'sort', 'limit', 'skip', 'projection', 'options']);
const ONE_ORDER = { identifier: -1, _id: -1 };

function unionReader ({ hot, store, connection, table }) {
  const { documentProjector, refuseCommon } = require('./postgres-entries-read').internals;
  const snapshot = fn => typeof connection.readOnlyTransaction === 'function' ? connection.readOnlyTransaction(fn) : fn();

  function finish (rows, o) {
    const project = rows.length ? documentProjector(o.projection) : null;
    const docs = rows.map(row => project(decodeDocument({ id_kind: row.id_kind, doc: row.doc })));
    if (!o.options || o.options.normalize !== false) docs.forEach(utils.normalizeDoc);
    return docs;
  }
  // Hot first, then sealed: a document the sealer moves in between is seen
  // twice (and kept once), never missed. A snapshot read sees it once.
  function merge (hotRows, sealed) {
    const seen = new Set(hotRows.map(memberKey));
    return [...hotRows, ...sealed.filter(row => !seen.has(memberKey(row)))];
  }
  const pageOf = o => ({ limit: o.limit ? o.limit + (o.skip || 0) : o.limit, skip: 0 });
  // sealed: options for the sealed days only (identityDays, see candidates).
  async function select (ast, o, readHot, sealed = {}) {
    refuseCommon({ projection: o.projection });
    return snapshot(async () => {
      const hotDocs = await readHot({ ...o, ...pageOf(o), projection: undefined, options: { normalize: false } });
      const hotIds = new Set(hotDocs.map(doc => String(doc._id)));
      const members = await store.candidates(ast, { ...o, ...sealed, hotIds });
      if (!members.length) return finish(hotDocs.slice(o.skip || 0, o.limit ? (o.skip || 0) + o.limit : undefined).map(encodeDocument), o);
      const found = selectRows(merge(hotDocs.map(encodeDocument), members), ast,
        { sort: o.sort, limit: o.limit, skip: o.skip }, store.legacyPatterns, store.dottedDomain);
      return finish(found, o);
    });
  }

  // Insertion order (resend_order) or identity order, without a sort.
  async function natural (ast, o, resend, sealedDay) {
    refuseCommon({ projection: o.projection });
    return snapshot(async () => {
      const sealed = await store.candidates(ast, sealedDay ? { day: sealedDay } : {});
      if (!sealed.length) return hot.findNatural(ast, o, { resend });
      const params = new Params();
      const where = compileFilter(ast, params, { legacyPatterns: store.legacyPatterns, dottedDomain: store.dottedDomain, columns: indexedColumns(table) });
      const from = table.split('.').map(part => '"' + part + '"').join('.');
      const { rows } = await connection.query('SELECT id_kind, doc, resend_order::text AS resend_order FROM ' + from + ' WHERE ' + where, params.values);
      const all = merge(rows, sealed);
      const order = resend
        ? (a, b) => { const x = BigInt(a.resend_order), y = BigInt(b.resend_order); return x < y ? -1 : x > y ? 1 : 0; }
        : compareId;
      all.sort(order);
      const start = o.skip || 0;
      return finish(all.slice(start, o.limit ? start + o.limit : undefined), o);
    });
  }

  return {
    getLastModified: field => snapshot(() => store.getLastModified(field)),
    findNatural: (ast, opts = {}, { resend = false, sealedDay } = {}) => natural(ast || null, opts, resend, sealedDay),
    findFiltered: (ast, opts) => select(ast || null, opts || {}, o => hot.findFiltered(ast || null, o)),
    findOne (identifier, projection, options) {
      const ast = fromMongo(utils.filterForOne(identifier));
      return select(ast, { sort: ONE_ORDER, limit: 1, projection, options }, o => hot.findFiltered(ast, o));
    },
    async findMany (args) {
      if (!args || Object.keys(args).some(k => !FIND_MANY.has(k)) || !Array.isArray(args.filter)) return hot.findMany(args);
      const ast = fromMongo(utils.parseFilter(args.filter, args.logicalOperator || 'and', args.onlyValid));
      const o = { sort: args.sort, limit: args.limit, skip: args.skip, projection: args.projection, options: args.options };
      return select(ast, o, page => hot.findMany({ ...args, limit: page.limit, skip: 0, projection: undefined, options: { normalize: false } }));
    },
    async count (ast, opts) {
      return snapshot(async () => {
        const n = await hot.count(ast, opts);
        if (ast === null || ast === undefined) return n;
        return n + await store.countMatches(ast);
      });
    },
    select
  };
}

// ---------------------------------------------------------------- writers

function unionWriter ({ hot, reader, hotReader, store }) {
  const byIdentifier = (identifier, storedId) => {
    if (typeof identifier !== 'string') throw new UnsupportedQueryError('non-string identifier');
    return storedId !== undefined ? fromMongo({ _id: storedId }) : fromMongo(utils.filterForOne(identifier));
  };
  const everyForm = (identifier, resolved) => {
    if (typeof identifier !== 'string') throw new UnsupportedQueryError('non-string identifier');
    const ids = idForms.isHexId(identifier) ? idForms.idForms(identifier) : [identifier];
    const ast = or(cmp('eq', 'identifier', identifier), and(cmp('in', '_id', ids),
      cmp('in', 'identifier', [null, '', 0, false])));
    return Array.isArray(resolved) ? and(ast, cmp('in', '_id', resolved)) : ast;
  };
  const anyOr = filterDef => fromMongo(utils.parseFilter(filterDef, 'or'));

  // The created_at days a write can place a document on (inserted or
  // replacement documents, an upsert's equality seed, a set created_at): the
  // only days besides the thawed ones a write may have to rewrite (C1(3)).
  // Every stored created_at is canonical text (the hot rows' CHECK), so its
  // prefix is the row's day; a value that is not stays out (the row is refused).
  const createdAtOf = value => {
    const at = value && typeof value === 'object' ? value.created_at : undefined;
    return dayText(at instanceof Date ? (Number.isFinite(at.getTime()) ? at.toISOString() : null) : at);
  };
  const seedOf = node => !node ? [] : node.op === 'and' ? node.nodes.flatMap(seedOf)
    : node.field === 'created_at' && node.op === 'eq' ? [{ created_at: node.value }] : [];
  const writtenDays = values => [...new Set(values.map(createdAtOf).filter(Boolean))];

  async function mutate (asts, fn, written = []) {
    await store.keyShare();
    const thawed = await store.thaw(asts.filter(Boolean));
    const days = writtenDays(written);
    const settle = async () => store.foldDays([...thawed, ...await store.writtenSealedDays(days)]);
    let result;
    try { result = await fn(); } catch (error) {
      // A refused duplicate leaves the transaction usable; fold as on success.
      if (error && error.code === 11000) await settle();
      throw error;
    }
    await settle();
    return result;
  }
  const ids = async (ast, cap) => (await reader.select(ast, { sort: { _id: 1 }, limit: cap + 1, options: { normalize: false } },
    o => hotReader.findFiltered(ast, o))).map(doc => doc._id);

  const wrapped = {
    validateDocument: hot.validateDocument,
    validatePatch: hot.validatePatch,
    insertOne: (...a) => mutate([], () => hot.insertOne(...a), [a[0]]),
    insertMany: (...a) => mutate([], () => hot.insertMany(...a), Array.isArray(a[0]) ? a[0] : []),
    updateOne: (identifier, set, unset, storedId) => mutate([byIdentifier(identifier, storedId)], () => hot.updateOne(identifier, set, unset, storedId), [set]),
    deleteOne: identifier => mutate([byIdentifier(identifier)], () => hot.deleteOne(identifier)),
    updateMany: (ast, change, opts) => mutate([ast], () => hot.updateMany(ast, change, opts), [change && change.set]),
    deleteMany: (ast, opts) => mutate([ast], () => hot.deleteMany(ast, opts)),
    replaceOne: (identifier, doc, storedId) => mutate([byIdentifier(identifier, storedId),
      doc && doc._id !== undefined ? fromMongo({ _id: doc._id }) : null], () => hot.replaceOne(identifier, doc, storedId), [doc]),
    replaceFiltered: (ast, doc, opts) => mutate([ast], () => hot.replaceFiltered(ast, doc, opts), [doc]),
    bulkUpsert: (ops, opts) => mutate(Array.isArray(ops) ? ops.map(op => op && (op.remove || op.filter)) : [], () => hot.bulkUpsert(ops, opts),
      Array.isArray(ops) ? ops.flatMap(op => op && !op.remove ? [op.doc, op.setOnInsert, ...seedOf(op.filter)] : []) : []),
    updateEveryForm: (identifier, set, resolved) => mutate([everyForm(identifier, resolved)], () => hot.updateEveryForm(identifier, set, resolved), [set]),
    deleteEveryForm: (identifier, resolved) => mutate([everyForm(identifier, resolved)], () => hot.deleteEveryForm(identifier, resolved)),
    deleteManyOr: (filterDef, resolved) => mutate([Array.isArray(resolved) ? and(anyOr(filterDef), cmp('in', '_id', resolved)) : anyOr(filterDef)],
      () => hot.deleteManyOr(filterDef, resolved)),
    async resolveOne (identifier) {
      const ast = byIdentifier(identifier);
      return (await reader.select(ast, { sort: ONE_ORDER, limit: 1, options: { normalize: false } }, o => hotReader.findFiltered(ast, o))).map(doc => doc._id);
    },
    async resolveEveryForm (identifier, cap) {
      if (!Number.isInteger(cap) || cap < 1) throw new TypeError('resolve needs a positive cap');
      const found = await ids(everyForm(identifier), cap);
      return found.length > cap ? null : found;
    },
    async findByIds (list) {
      const { RESOLVE_CAP } = require('./write-limits');
      if (Array.isArray(list) && list.length > RESOLVE_CAP) throw new UnsupportedQueryError('resolved identity limit of ' + RESOLVE_CAP + ' exceeded');
      const ast = cmp('in', '_id', list);
      const docs = await reader.select(ast, { sort: { _id: 1 }, limit: RESOLVE_CAP + 1, options: { normalize: false } }, o => hotReader.findFiltered(ast, o));
      if (docs.length > RESOLVE_CAP) throw new UnsupportedQueryError('resolved identity limit of ' + RESOLVE_CAP + ' exceeded');
      return docs;
    },
    async resolveOr (filterDef, cap) {
      if (!Number.isInteger(cap) || cap < 1) throw new TypeError('resolve needs a positive cap');
      const found = await ids(anyOr(filterDef), cap);
      return found.length > cap ? null : found;
    }
  };
  for (const name of Object.keys(hot)) {
    if (!Object.hasOwn(wrapped, name)) wrapped[name] = () => { throw new UnsupportedQueryError('device-status write ' + name); };
  }
  return wrapped;
}

// Lifecycle helpers (tenant-lifecycle index.js, logical-restore.js): whether a
// namespace holds the tenant-day layout, and every sealed day thawed for an
// operation that reads or rewrites the tenant's device status through SQL.
async function present (connection, namespace) {
  const { rows } = await connection.query('SELECT to_regclass($1) IS NOT NULL AS present', ['"' + namespace + '".devicestatus_days']);
  return rows[0].present === true;
}

module.exports = { present, create, encode, decode, restriction, objectIdDay, unionReader, unionWriter, objectKey, writeBounded, ZSTD_LEVEL };
