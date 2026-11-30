// PostgreSQL compiler for a bounded subset of the storage filter AST
// (lib/storage/filter.js, strict dialect), sort specifications and cursor
// bounds, over a typed-identity table: (tenant_id, id_kind, "_id", doc jsonb)
// as stored by lib/storage/postgres-identity.js.
//
// Not the held-back toSql adapter. It answers only shapes whose MongoDB answer
// it reproduces exactly, and refuses everything else before a query is run
// (UnsupportedQueryError) rather than approximating it. Differential evidence
// against a live mongod: tests/postgres-entries-read.test.js.
//
// Supported:
//   * top-level fields, plus scalar equality on v1 nested document paths;
//   * operands null, finite numbers, strings and booleans, plus ObjectId
//     operands on _id, compared with the stored id_kind;
//   * eq ne gt gte lt lte in nin with MongoDB's type brackets, null-and-missing
//     rule and one level of array-element matching;
//   * exists; type 'string'/2, 'bool'/8, 'null'/10, 'number'; nottype 'array'.
// Refused: general PCRE, raw v1 ASTs, nested paths outside the v1 scalar
// equality rule, Date/RegExp/array/object/other driver operands, ObjectId operands
// outside _id, type/nottype on _id, other $type aliases.
//
// Every operand and field name is a bind parameter; the only identifiers in
// the SQL text are fixed column names.
//
// Index bound (option `columns`, from INDEXED_COLUMNS by table): an eq/in on a
// field with a generated column that leads a (tenant_id, column) index is
// compiled as `<index bound> AND <the exact form above>`. The bound is a
// superset of the exact match, so answers are unchanged; it only lets the
// planner read an index range instead of every row the tenant holds.
//   text: the column is the value when it is a string, else NULL. A string
//     element of an array leaves it NULL, so the bound is `c = p OR c IS NULL`.
//   window-text: an array stores its greatest string element (COLLATE "C"),
//     so a match is `c >= p` (an equal string, or an array reaching p).
//   window-number: the floor of a number, or of an array's greatest number,
//     so a match is `c >= floor(p)`.
//   A gt/gte on a window column takes the same bound (its operand, the floor).
//   identifier: like text, but the NULL arm is narrowed to array values,
//     `c = p OR (c IS NULL AND jsonb_typeof(doc -> 'identifier') = 'array')`,
//     which the partial index of migration 0098_<table>_identifier_arrays
//     (identifier-array-index-sql.js) serves. Rows that simply hold no
//     identifier (all v1-written history) are not read.
// Every bound also admits arrays (or `c IS NULL`), so a table whose column
// leaves arrays NULL is still answered exactly, with or without the index.

'use strict';

const dotted = require('./dotted-equality');
const { singleValue } = require('../server/clinical-fields');
const { validate, GROUP } = require('./filter');
const { ID_KIND_ORDER } = require('./postgres-identity');

const FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Fixed-width four-digit UTC text, the form toISOString gives a canonical instant.
const CANONICAL_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// The reach of a derived sysTime or dateString from date (lean-clinical-codec, TEXT_REACH).
const TEXT_REACH = 86400000;
const SQL_OP = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' };
const TYPE_ALIAS = new Map([['string', 'string'], [2, 'string'], ['bool', 'boolean'], [8, 'boolean'],
  ['null', 'null'], [10, 'null'], ['number', 'number']]);
// API3 adds four stable tie-breakers after one requested scalar field.
const MAX_SORT_KEYS = 5;

// The SQL write projection accepts exactly these explicit-zone civil times.
// Date.parse also rolls some invalid dates forward. Validate the civil day
// first so such a public string still uses the exceptional text lookup.
const EXPLICIT_TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]{1,3})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/;
function instantOperand (value) {
  if (value.length > 29 || !EXPLICIT_TIME.test(value) || value.startsWith('0000')) return null;
  const day = value.slice(0, 10);
  const midnight = Date.parse(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// MongoDB's sort order across the JSON types a jsonb document can hold.
const RANK = { null: 1, number: 2, string: 3, object: 4, array: 5, objectid: 7, boolean: 8 };

class UnsupportedQueryError extends TypeError {
  constructor (message) {
    super('PostgreSQL entries read: unsupported ' + message);
    this.name = 'UnsupportedQueryError';
    this.unsupported = true;
  }
}

function unsupported (message) {
  return new UnsupportedQueryError(message);
}

function isObjectId (v) {
  return !!v && typeof v === 'object' && v._bsontype === 'ObjectId' && typeof v.toHexString === 'function';
}

// The 12-byte physical key of a lean or device-status row (record-identity-parity):
// only an ObjectId operand can match one; any other operand matches nothing.
function identityKey (value) {
  if (isObjectId(value)) return Buffer.from(value.toHexString(), 'hex');
  return null;
}

// The JSON type a scalar operand is compared as, or a refusal.
function operandKind (v, field) {
  if (v === null) return 'null';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw unsupported(`non-finite number operand on '${field}'`);
    return 'number';
  }
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  if (isObjectId(v)) {
    if (field !== '_id') throw unsupported(`ObjectId operand on '${field}' (only _id keeps its kind)`);
    return 'objectid';
  }
  throw unsupported(`operand type on '${field}' (${Object.prototype.toString.call(v)})`);
}

function topLevel (field) {
  if (!FIELD.test(field)) throw unsupported(`field path '${field}' (top-level fields only)`);
  return field;
}

class Params {
  constructor () { this.values = []; }
  add (value) {
    this.values.push(value);
    return '$' + this.values.length;
  }
}

// Generated columns that lead a (tenant_id, column) index, per table name, as
// created by migrations/candidates/postgres-<table>-v1.json (and the
// socket-order successors). A table under another name gets no bound.
const INDEXED_COLUMNS = Object.freeze({
  entries: Object.freeze({ sysTime: 'entry-time', type: 'text', dateString: 'entry-time', identifier: 'identifier', date: 'window-number' }),
  treatments: Object.freeze({ created_at: 'window-text', eventType: 'text', identifier: 'identifier' }),
  devicestatus: Object.freeze({ created_at: 'window-text', identifier: 'identifier' }),
  activity: Object.freeze({ created_at: 'text', identifier: 'identifier' }),
  profile: Object.freeze({ identifier: 'identifier' }),
  food: Object.freeze({ identifier: 'identifier' })
});

// All other top-level fields are owned wholly by extras, including isValid.
const commonPromoted = ['_id', 'identifier', 'srvCreated', 'srvModified', 'utcOffset'];
const promoted = {
  entries: new Set([...commonPromoted, 'date', 'type', 'direction', 'sgv', 'device', 'sysTime', 'dateString']),
  treatments: new Set([...commonPromoted, 'eventType', 'enteredBy', 'duration', 'insulin', 'rate', 'absolute',
    'carbs', 'created_at', 'date', 'timestamp'])
};

// The first instant whose fixed-width four-digit UTC text is at or past a
// string operand (past it for gt and lte): the lexical boundary as an instant.
function canonicalBound (n) {
  let low = -62167219200000, high = 253402300800000;
  const strict = n.op === 'gt' || n.op === 'lte';
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const stamp = new Date(mid).toISOString();
    if (stamp < n.value || (strict && stamp === n.value)) low = mid + 1;
    else high = mid;
  }
  return low;
}

// A promoted lean field's JSON value: its typed column (or derived form), else
// the value extras kept because the column could not hold it. The same value
// the rebuilt document carries, without rebuilding it.
const LEAN_COLUMNS = {
  entries: { identifier: 'identifier', srvModified: 'srv_modified', utcOffset: 'utc_offset', date: 'date', sgv: 'sgv',
    type: 'type', direction: 'direction', device: 'device' },
  treatments: { identifier: 'identifier', srvModified: 'srv_modified', utcOffset: 'utc_offset', eventType: 'event_type',
    enteredBy: 'entered_by', duration: 'duration', insulin: 'insulin', rate: 'rate', absolute: 'absolute', carbs: 'carbs' }
};
function leanValue (domain, field, namespace) {
  const extra = `(lean_extras -> '${field}')`;
  const flag = (bit, expr) => `CASE WHEN (lean_flags & ${bit})<>0 THEN ${expr} END`;
  const iso = col => namespace ? `to_jsonb(${require('./lean-storage-keys').quote(namespace)}.${domain}_lean_iso_ms(${col}))` : null;
  let typed = Object.hasOwn(LEAN_COLUMNS[domain], field) ? `to_jsonb(lean_${LEAN_COLUMNS[domain][field]})` : null;
  if (field === 'srvCreated') typed = `to_jsonb(coalesce(lean_srv_created, ${flag(8, 'lean_srv_modified')}))`;
  else if (domain === 'entries' && (field === 'dateString' || field === 'sysTime')) {
    if (!namespace) return null;
    typed = flag(field === 'dateString' ? 1 : 2, iso('(lean_date::bigint + coalesce(lean_' + (field === 'dateString' ? 'date_string' : 'sys_time') + '_offset, 0))'));
  } else if (domain === 'treatments' && field === 'created_at') {
    if (!namespace) return null;
    typed = flag(1, iso('lean_created_ms'));
  } else if (domain === 'treatments' && field === 'date') typed = flag(2, 'to_jsonb(lean_created_ms)');
  else if (domain === 'treatments' && field === 'timestamp') {
    if (!namespace) return null;
    typed = flag(4, iso('lean_created_ms'));
  }
  return typed ? `coalesce(${typed}, ${extra})` : null;
}



// labelKeys: the bound tenant's label map (lean-clinical-decode labelMap),
// read in the caller's snapshot. With it a lean label leaf binds the label's
// key as a parameter (null for a label the tenant never stored, which matches
// no row); the statement text does not depend on the labels (P3).
function compileFilter (ast, params, { legacyPatterns = false, columns = null, leanDomain, leanNamespace, storageKeysNamespace, dottedDomain, labelKeys } = {}) {
  if (ast === null || ast === undefined) return 'true';
  if (ast && typeof ast === 'object' && (ast.explicit || ast.implicit || 'operand' in ast)) {
    throw unsupported('API v1 dialect node');
  }
  try { validate(ast); } catch (error) {
    if (dottedDomain && /invalid field path '[^']*\./.test(error.message)) throw dotted.refusal();
    throw error;
  }
  return node(ast, true);

  // `bounded`: whether leaves carry their own index bound. Inside an $or
  // whose bound was hoisted (hoistedOr) they do not.
  function node (n, bounded) {
    if (GROUP.has(n.op)) {
      if (!n.nodes.length) return 'true';
      if (n.op === 'or' && bounded) {
        const hoisted = hoistedOr(n.nodes);
        if (hoisted) return hoisted;
      }
      return '(' + n.nodes.map(x => node(x, bounded)).join(n.op === 'and' ? ' AND ' : ' OR ') + ')';
    }
    if (dottedDomain && n.field.includes('.')) {
      const parts = n.field.split('.');
      if (n.op !== 'eq' || (n.value !== null && !['string', 'boolean', 'number'].includes(typeof n.value)) ||
          (typeof n.value === 'number' && !Number.isFinite(n.value)) ||
          (typeof n.value === 'string' && (!n.value.isWellFormed() || n.value.includes('\0'))) || parts[0] === '_id' ||
          promoted[dottedDomain]?.has(parts[0])) throw dotted.refusal();
      return dotted.sql(leanDomain ? 'lean_extras' : 'doc', params.add(parts), equal('path.value', n.value, n.field));
    }
    const field = topLevel(n.field);
    return field === '_id' ? idLeaf(n) : leaf(n, field, bounded);
  }

  // An $or of one filter per document (a v1 batch's target, on-deleted and
  // server-date reads) bounded once: for each indexed column every branch
  // bounds (a positive eq/in in the branch's top-level AND), one bound over
  // the union of their operands, ANDed with the branches' exact forms. Each
  // branch implies its own bound, which implies the union, so the answer is
  // unchanged. Bounding each branch instead gives the planner one index arm
  // per branch (two for a nullable column): a 288-document fallback-key batch
  // was 577 bitmap index scans, planned in 85-125 ms and run in 35-65 ms on
  // an empty tenant (measured, PostgreSQL 16, R3). With no column common to
  // every branch, each branch keeps its own bound, as before.
  function hoistedOr (branches) {
    if (!columns || branches.length < 2) return null;
    const per = branches.map(branch => boundOperands(branch));
    const common = [...per[0].keys()].filter(field => per.every(m => m.has(field)));
    const bounds = [];
    for (const field of common) {
      const values = [...new Set(per.flatMap(m => m.get(field)))];
      const sql = boundSql(field, values);
      if (sql) bounds.push(sql);
    }
    if (!bounds.length) return null;
    return '(' + bounds.join(' AND ') + ' AND (' + branches.map(x => node(x, false)).join(' OR ') + '))';
  }

  // field -> operands of the first positive eq/in on an indexed column in a
  // branch's top-level conjunction (nested ANDs included, ORs not).
  function boundOperands (n, into = new Map()) {
    if (n.op === 'and') { for (const x of n.nodes) boundOperands(x, into); return into; }
    if ((n.op === 'eq' || n.op === 'in') && Object.hasOwn(columns, n.field) && !into.has(n.field)) {
      const values = n.op === 'eq' ? [n.value] : n.value;
      if (values.length) into.set(n.field, values);
    }
    return into;
  }

  // String labels and identifiers may carry other scalar BSON types. The
  // strict writer and transfer boundary reject arrays/objects on these fields,
  // so only the typed column can match a string operand. Exceptional scalar
  // queries keep the full BSON comparison.
  function leanLeaf (n, field) {
    const cmp = SQL_OP[n.op];
    if (field === 'identifier' || (leanDomain === 'entries' ? field === 'type' : field === 'eventType')) {
      const values = n.op === 'in' ? n.value : n.op === 'eq' ? [n.value] : null;
      if (!values || !values.every(v => typeof v === 'string')) return null;
      if (field === 'identifier') {
        const term = values.length === 1 ? 'lean_identifier = ' + params.add(values[0]) + '::text'
          : 'lean_identifier = ANY(' + params.add(values) + '::text[])';
        return values.includes('') ? term : '(' + term + " AND lean_identifier <> '')";
      }
      const col = field === 'type' ? 'lean_type_key' : 'lean_event_type_key';
      if (labelKeys) {
        if (values.length === 1 && n.op === 'eq') return col + ' = ' + params.add(labelKeys.keyOf(field, values[0])) + '::integer';
        return col + ' = ANY(' + params.add(values.map(v => labelKeys.keyOf(field, v)).filter(key => key !== null)) + '::integer[])';
      }
      if (!storageKeysNamespace) return null;
      const schema = require('./lean-storage-keys').quote(storageKeysNamespace);
      const tenant = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";
      const value = values.length === 1 ? '= ' + params.add(values[0]) + '::text' : '= ANY(' + params.add(values) + '::text[])';
      return col + (values.length === 1 ? ' = (' : ' IN (') + 'SELECT label_key FROM ' + schema +
        ".storage_labels WHERE tenant_id=" + tenant + " AND kind='" + field + "' AND value " + value + ')';
    }
    // A list of numeric dates (xDrip4iOS deletes by `find[date][$in][]`), as
    // each eq below: the typed column, which (tenant, date) serves.
    if (leanDomain === 'entries' && field === 'date' && n.op === 'in' && n.value.length &&
        n.value.every(v => typeof v === 'number')) {
      if (!n.value.every(Number.isFinite)) throw unsupported('non-finite number operand on date');
      return 'lean_date = ANY(' + params.add(n.value) + '::double precision[])';
    }
    if (!cmp) return null;
    if (leanDomain === 'entries' && field === 'date' && typeof n.value === 'number') {
      if (!Number.isFinite(n.value)) throw unsupported('non-finite number operand on date');
      return 'lean_date ' + cmp + ' ' + params.add(n.value) + '::double precision';
    }
    if (leanDomain === 'treatments' && field === 'created_at' && typeof n.value === 'string') {
      // canonical-date-text: stored created_at is the instant's toISOString
      // text, so a string comparison is an instant comparison at the operand's
      // lexical boundary among four-digit years (canonicalBound).
      if (n.op === 'eq') {
        const ms = Date.parse(n.value);
        return Number.isFinite(ms) && new Date(ms).toISOString() === n.value ? 'lean_created_ms = ' + params.add(ms) + '::bigint' : 'false';
      }
      return 'lean_created_ms ' + (n.op === 'gt' || n.op === 'gte' ? '>=' : '<') + ' ' + params.add(canonicalBound(n)) + '::bigint';
    }
    const entryText = leanDomain === 'entries' && (field === 'dateString' || field === 'sysTime');
    if (!entryText || typeof n.value !== 'string' || !leanNamespace) return null;
    const bit = field === 'sysTime' ? 2 : 1;
    const time = '(lean_date::bigint + coalesce(lean_' + (field === 'dateString' ? 'date_string' : 'sys_time') + '_offset, 0))';
    const ns = require('./lean-storage-keys').quote(leanNamespace);
    const explicit = "lean_extras->>'" + field + "'";
    const derived = `(lean_flags & ${bit}) <> 0`;
    const stored = `CASE WHEN ${derived} THEN ${ns}.${leanDomain}_lean_iso_ms(${time}) ELSE ${explicit} END`;
    const instant = CANONICAL_TEXT.test(n.value) ? Date.parse(n.value) : NaN;
    if (n.op === 'eq' && Number.isFinite(instant) && new Date(instant).toISOString() === n.value) {
      const ms = instant;
      // The v1 and socket entries re-send key (sysTime + type). A derived
      // text is date plus its offset (within one day), so its date lies within
      // that reach of the instant, which the (tenant, date) index serves. Every other
      // stored text equal to canonical operand text is explicit: a derived
      // text outside the canonical years has a signed or longer year.
      const window = `lean_date BETWEEN ${params.add(ms - TEXT_REACH)}::double precision AND ${params.add(ms + TEXT_REACH)}::double precision`;
      // `lean_extras ? field` holds whenever the text does; it names the partial
      // index entries_explicit_sys_time (entries-systime-text-index).
      const present = "lean_extras ? '" + field + "'";
      return `((${derived} AND ${window} AND ${time} = ${params.add(ms)}::bigint) OR (NOT ${derived} AND ${present} AND ${explicit} = ${params.add(n.value)}::text))`;
    }
    const lexical = `(${stored}) COLLATE "C" ${cmp} ${params.add(n.value)}::text`;
    if (!CANONICAL_TEXT.test(n.value)) return lexical;
    const ms = Date.parse(n.value);
    if (!Number.isFinite(ms) || new Date(ms).toISOString() !== n.value) return lexical;
    // Only four-digit, fixed-width UTC text orders by elapsed milliseconds.
    // Signed years, offset spellings and independent entry dates remain lexical.
    const canonical = `(${derived} AND ${time} >= -62167219200000 AND ${time} < 253402300800000)`;
    // A derived text is within TEXT_REACH of its date, so a match at or above
    // (below) the instant has its date at or above (below) the instant less
    // (plus) that reach: the (tenant, date) index bounds the derived arm.
    const above = n.op === 'gt' || n.op === 'gte';
    const dateBound = `lean_date ${above ? '>=' : '<='} ${params.add(above ? ms - TEXT_REACH : ms + TEXT_REACH)}::double precision`;
    // Maintainer 2026-11-28 (Trio NightscoutAPI.swift:77, NightscoutKit
    // NightscoutClient.swift:302): the date bound, widened by the offset
    // window, also bounds the explicit-text arm, so the whole range is one
    // (tenant, date, type) index range and each row is rechecked by its exact
    // text. A row whose explicit text lies more than a day from its date
    // (out of every corpus writer's shape) is outside the window.
    return `(${dateBound} AND ((${canonical} AND ${time} ${cmp} ${params.add(ms)}::bigint) OR (NOT ${canonical} AND ${lexical})))`;
  }

  // COALESCE keeps every leaf two-valued, so NOT (for ne/nin) never meets NULL.
  function leaf (n, field, bounded) {
    // A constant answer (gt null) binds nothing: PostgreSQL refuses an unused parameter.
    if ((n.op === 'gt' || n.op === 'lt') && operandKind(n.value, field) === 'null') return 'false';
    if ((n.op === 'in' || n.op === 'nin') && !n.value.length) return n.op === 'in' ? 'false' : 'true';
    if (leanDomain) {
      const typed = leanLeaf(n, field);
      if (typed) return typed;
    }
    const typedValue = leanDomain && promoted[leanDomain].has(field) ? leanValue(leanDomain, field, leanNamespace) : null;
    const source = leanDomain && !promoted[leanDomain].has(field) ? "coalesce(lean_extras,'{}'::jsonb)" : 'doc';
    if (n.op === 'exists') {
      if (typedValue) return `(${typedValue}) IS ${n.value ? 'NOT ' : ''}NULL`;
      return `${n.value ? '' : 'NOT '}(${source} ? ${params.add(field)}::text)`;
    }
    // A declared single value is never an array (declared-types-trusted).
    if (n.op === 'nottype' && singleValue(field)) return 'true';
    const x = typedValue ? `(${typedValue})` : `(${source} -> ${params.add(field)}::text)`;
    const within = (values, exact) => bounded ? indexBound(field, values, exact, n.op) : exact;
    switch (n.op) {
      case 'eq': return within([n.value], bool(equal(x, n.value, field)));
      case 'ne': return `NOT ${bool(equal(x, n.value, field))}`;
      case 'in': return within(n.value, bool(anyOf(x, n.value, field)));
      case 'nin': return `NOT ${bool(anyOf(x, n.value, field))}`;
      // A lower bound on a window column: the column is the value, or an
      // array's greatest element, so a match implies column >= operand (the
      // window bound of eq). The default v1 device status and treatments
      // reads (created_at >= the window start) otherwise read every row the
      // tenant holds. An upper bound has no such form (an array matches by
      // any element), and a text column is not in the "C" collation.
      case 'gt': case 'gte':
        return within(isWindow(field) ? [n.value] : null, bool(range(x, n.op, n.value, field)));
      case 'lt': case 'lte': return bool(range(x, n.op, n.value, field));
      case 'type': {
        if (!TYPE_ALIAS.has(n.value)) throw unsupported(`$type ${JSON.stringify(n.value)}`);
        return bool(elementwise(x, e => `jsonb_typeof(${e}) = ${params.add(TYPE_ALIAS.get(n.value))}::text`, field));
      }
      case 'nottype': return `(jsonb_typeof(${x}) IS DISTINCT FROM 'array')`;
      case 're': {
        if (!legacyPatterns) throw unsupported("operator 're'");
        // Case-insensitive literals are a client-corpus use (reportclient
        // find[notes]=/text/i). `u` is mongod's no-op UTF flag. m, s and x stay refused.
        if (n.options && ![...n.options].every(flag => flag === 'i' || flag === 'u')) throw unsupported('regular expression dialect');
        let pattern = n.value.startsWith('^') ? n.value.slice(1) : n.value;
        while (pattern.length) {
          if (/^[A-Za-z0-9_ :,\-/]/.test(pattern)) pattern = pattern.slice(1);
          else if (pattern.startsWith('.*')) pattern = pattern.slice(2);
          else if (pattern.startsWith('.')) pattern = pattern.slice(1);
          else if (pattern.startsWith('\\') && '.+*-?()[]{}^$|\\/'.includes(pattern[1])) pattern = pattern.slice(2);
          else throw unsupported('regular expression outside the literal/time-helper subset');
        }
        // Partial newline sensitivity: dot excludes newline; ^ anchors the
        // string, not individual lines. No end anchors/flags/classes/PCRE
        // constructs are admitted by the literal grammar above.
        return bool(elementwise(x, e => `(jsonb_typeof(${e}) = 'string' AND ` +
          `regexp_like(${e} #>> '{}', ${params.add(n.value)}::text, '${n.options && n.options.includes('i') ? 'pi' : 'p'}'))`, field));
      }
      default: throw unsupported(`operator '${n.op}'`);
    }
  }

  function bool (sql) { return `COALESCE(${sql}, false)`; }

  // A two-valued superset of `exact` the planner can read from the column's
  // index, ANDed with it. Only for positive eq/in, and gt/gte on a window
  // column, with operands of the column's type; anything else (`values`
  // null) is the exact form alone.
  function indexBound (field, values, exact, op) {
    const bound = values && boundSql(field, values, op);
    return bound ? `(${bound} AND ${exact})` : exact;
  }

  function isWindow (field) {
    return !!columns && Object.hasOwn(columns, field) && columns[field].startsWith('window-');
  }

  // The bound alone, or null where none applies (no indexed column, or an
  // operand of another type).
  function boundSql (field, values, op = 'eq') {
    const kind = columns && Object.hasOwn(columns, field) ? columns[field] : null;
    if (!kind) return null;
    const c = '"' + field + '"';
    const treatmentTime = columns === INDEXED_COLUMNS.treatments && field === 'created_at';
    if (kind === 'entry-time' || (treatmentTime && (op === 'eq' || op === 'in'))) {
      if (!values.every(v => typeof v === 'string')) return null;
      const millis = new Set(), irregular = [];
      for (const value of values) {
        const ms = instantOperand(value);
        if (ms === null) irregular.push(value);
        else millis.add(ms);
      }
      const parts = [];
      if (millis.size) {
        const numeric = kind === 'entry-time' ? '"date"' : 'event_ms';
        parts.push(millis.size === 1 ? `${numeric} = ${params.add([...millis][0])}::bigint`
          : `${numeric} = ANY(${params.add([...millis])}::bigint[])`);
      }
      const array = `jsonb_typeof(doc->'${field}')='array'`;
      if (kind === 'entry-time') {
        // Only mismatched/irregular strings and arrays occupy the partial
        // index. An empty string admits arrays to the exact element check.
        const exceptions = [...new Set([...values, ''])];
        parts.push(`((${c} IS NOT NULL OR ${array}) AND COALESCE(${c}, '') = ANY(${params.add(exceptions)}::text[]))`);
      } else {
        parts.push(array);
        if (irregular.length) parts.push(`${c} = ANY(${params.add(irregular)}::text[])`);
      }
      return '(' + parts.join(' OR ') + ')';
    }
    if (kind === 'text' || kind === 'window-text' || kind === 'identifier') {
      if (!values.every(v => typeof v === 'string')) return null;
      const collate = kind === 'window-text' ? ' COLLATE "C"' : '';
      if (kind !== 'window-text') {
        const eq = values.length === 1 ? `${c} = ${params.add(values[0])}::text` : `${c} = ANY(${params.add(values)}::text[])`;
        if (kind === 'identifier') {
          if (field !== 'identifier') throw new TypeError('identifier bound on ' + field);
          return eq; // a declared single value: never an array (declared-types-trusted)
        }
        return `(${eq} OR ${c} IS NULL)`;
      }
      const least = values.reduce((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b)) <= 0 ? a : b));
      return `(${c}${collate} >= ${params.add(least)}::text OR ${c} IS NULL)`;
    }
    if (kind === 'window-number') {
      if (!values.every(v => typeof v === 'number' && Number.isFinite(v))) return null;
      const least = Math.floor(Math.min(...values));
      if (!Number.isSafeInteger(least)) return null;
      return `(${c} >= ${params.add(String(least))}::bigint OR ${c} IS NULL)`;
    }
    throw new TypeError('unknown indexed column kind ' + kind);
  }

  // MongoDB matches the value itself or any element of an array value. A
  // declared single-value field holds no array, so its value alone is tested.
  function elementwise (x, test, field) {
    if (field !== undefined && singleValue(field)) return test(x);
    return `(${test(x)} OR (jsonb_typeof(${x}) = 'array' AND EXISTS ` +
      `(SELECT 1 FROM jsonb_array_elements(${x}) AS el(v) WHERE ${test('el.v')})))`;
  }

  // An array matches when one of its own elements equals the operand. That
  // element test is jsonb containment of a one-element array: it compares
  // top-level elements only (not nested arrays or subdocuments), strings byte
  // for byte and numbers numerically, as the elementwise form does, and it
  // plans no subquery. The elementwise EXISTS gave each leaf a correlated
  // SubPlan, which every statement plans and initializes: a 288-document
  // treatments batch's on-deleted read carried 4,034 of them (R3, measured).
  function equal (x, value, field) {
    const kind = operandKind(value, field);
    const single = singleValue(field);
    if (kind === 'null') {
      return single ? `(${x} IS NULL OR jsonb_typeof(${x}) = 'null')`
        : `(${x} IS NULL OR jsonb_typeof(${x}) = 'null' OR (jsonb_typeof(${x}) = 'array' AND ${x} @> '[null]'::jsonb))`;
    }
    if (single) return scalar(x, '=', value, field);
    const cast = { number: 'numeric', string: 'text', boolean: 'boolean' }[kind];
    return `(${scalar(x, '=', value, field)} OR (jsonb_typeof(${x}) = 'array' AND ` +
      `${x} @> jsonb_build_array(${params.add(value)}::${cast})))`;
  }

  function anyOf (x, values, field) {
    return '(' + values.map(v => equal(x, v, field)).join(' OR ') + ')';
  }

  // A null operand is its own bracket: lte/gte null are eq null (lt/gt null: see leaf).
  function range (x, op, value, field) {
    if (operandKind(value, field) === 'null') return equal(x, null, field);
    return elementwise(x, e => scalar(e, SQL_OP[op], value, field), field);
  }

  // CASE, not AND: PostgreSQL does not promise to test the type before the cast.
  function scalar (e, sqlOp, value, field) {
    const kind = operandKind(value, field);
    const p = params.add(value);
    if (kind === 'number') {
      return `CASE WHEN jsonb_typeof(${e}) = 'number' THEN (${e})::numeric ${sqlOp} ${p}::numeric ELSE false END`;
    }
    if (kind === 'string') {
      return `CASE WHEN jsonb_typeof(${e}) = 'string' THEN (${e} #>> '{}') COLLATE "C" ${sqlOp} ${p}::text ELSE false END`;
    }
    return `CASE WHEN jsonb_typeof(${e}) = 'boolean' THEN (${e})::boolean ${sqlOp} ${p}::boolean ELSE false END`;
  }

  // _id is never absent, null or an array here: the identity codec stores only
  // nonempty strings, finite numbers and ObjectIds, with kind in id_kind.
  function idLeaf (n) {
    switch (n.op) {
      case 'eq': return idEqual(n.value);
      case 'ne': return `NOT ${idEqual(n.value)}`;
      case 'in': return n.value.length ? '(' + n.value.map(idEqual).join(' OR ') + ')' : 'false';
      case 'nin': return n.value.length ? `NOT (${n.value.map(idEqual).join(' OR ')})` : 'true';
      case 'gt': case 'gte': case 'lt': case 'lte': return idCompare(SQL_OP[n.op], n.value);
      case 'exists': return n.value ? 'true' : 'false';
      default: throw unsupported(`operator '${n.op}' on _id`);
    }
  }

  function idEqual (value) { return idCompare('=', value); }

  // Equality under any deterministic collation is byte equality, so `=`
  // keeps the column's own collation and the primary key (tenant_id,
  // id_kind, "_id") serves it; an order comparison needs "C".
  function idCompare (sqlOp, value) {
    const kind = operandKind(value, '_id');
    if (leanDomain) {
      const bytes = identityKey(value);
      if (bytes === null) return 'false';
      return 'lean_object_id ' + sqlOp + ' ' + params.add(bytes) + '::bytea';
    }
    if (columns && columns._id === 'object-id') {
      const bytes = identityKey(value);
      return bytes === null ? 'false' : 'object_id ' + sqlOp + ' ' + params.add(bytes) + '::bytea';
    }
    const column = sqlOp === '=' ? '"_id"' : '"_id" COLLATE "C"';
    if (kind === 'objectid') {
      return `(id_kind = 'objectid' AND ${column} ${sqlOp} ${params.add(value.toHexString())}::text)`;
    }
    if (kind === 'string') {
      return `(id_kind = 'string' AND ${column} ${sqlOp} ${params.add(value)}::text)`;
    }
    // id-kind-number-removed: no stored _id is a number.
    return 'false';
  }
}

// A predicate over a lean physical row `r` that every row the filter matches
// satisfies: a superset the locked write reads (lean-clinical-write
// lockedWhere) can seek by index. Those reads test the filter on the row
// rebuilt through a packed composite, which the planner cannot turn into an
// index condition, so without a seek they read every row of the tenant.
// Each leaf mirrors the exact lean form compileFilter gives it: an AND keeps
// the conjuncts that have a seek, an OR only when every branch has one, and
// any other shape has none (null). The filter itself is still applied.
// The clinical time also seeks by range and by list (C3(2), F50): entries
// date (a v1 DELETE by date range, xDrip4iOS's find[date][$in]) through
// (tenant, date, type), and treatments created_at through (tenant, created_ms).
function compileLeanSeek (ast, params, { leanDomain, storageKeysNamespace } = {}) {
  if (!leanDomain || !ast || typeof ast !== 'object') return null;
  // A branch is tried against scratch parameters first, so a conjunct or an
  // OR that is dropped leaves no unused parameter behind (PostgreSQL refuses
  // one whose type it cannot determine).
  function seek (n, p) {
    if (n.op === 'and' || n.op === 'or') {
      const nodes = n.nodes || [];
      const seeks = nodes.map(x => seek(x, new Params()) !== null);
      if (n.op === 'or') return nodes.length && seeks.every(Boolean) ? '(' + nodes.map(x => seek(x, p)).join(' OR ') + ')' : null;
      const kept = nodes.filter((x, i) => seeks[i]);
      return kept.length ? '(' + kept.map(x => seek(x, p)).join(' AND ') + ')' : null;
    }
    if (typeof n.field !== 'string') return null;
    const ranged = Object.hasOwn(SQL_OP, n.op) && n.op !== 'eq';
    if (ranged) {
      // leanLeaf's typed range forms; anything else has no seek.
      if (leanDomain === 'entries' && n.field === 'date' && typeof n.value === 'number' && Number.isFinite(n.value)) {
        return 'r.date ' + SQL_OP[n.op] + ' ' + p.add(n.value) + '::double precision';
      }
      if (leanDomain === 'treatments' && n.field === 'created_at' && typeof n.value === 'string') {
        return 'r.created_ms ' + (n.op === 'gt' || n.op === 'gte' ? '>=' : '<') + ' ' + p.add(canonicalBound(n)) + '::bigint';
      }
      return null;
    }
    if (n.op !== 'eq' && n.op !== 'in') return null;
    const values = n.op === 'in' ? n.value : [n.value];
    if (!Array.isArray(values)) return null;
    if (leanDomain === 'entries' && n.field === 'date' && n.op === 'in') {
      // leanLeaf's list of numeric dates.
      return values.length && values.every(v => typeof v === 'number' && Number.isFinite(v))
        ? 'r.date = ANY(' + p.add(values) + '::double precision[])' : null;
    }
    if (n.field === '_id') {
      const keys = values.map(identityKey).filter(Boolean);
      return keys.length ? 'r.object_id = ANY(' + p.add(keys) + '::bytea[])' : 'false';
    }
    if (n.field === 'identifier') {
      // leanLeaf: string operands match only the typed column. An empty
      // string is outside the identifier index, so it gives no seek.
      if (!values.length || !values.every(v => typeof v === 'string') || values.includes('')) return null;
      return "(r.identifier = ANY(" + p.add(values) + "::text[]) AND r.identifier <> '')";
    }
    if (n.op !== 'eq') return null;
    // resend-match-declared-typed-key: the label of the declared key (entries
    // type, treatments eventType), so the seek names the whole key and the
    // planner probes (tenant, date, type) or (tenant, event_type, created_ms).
    // A label never interned matches nothing (the subquery is NULL).
    if (storageKeysNamespace && typeof n.value === 'string' &&
        (leanDomain === 'entries' ? n.field === 'type' : leanDomain === 'treatments' && n.field === 'eventType')) {
      const schema = require('./lean-storage-keys').quote(storageKeysNamespace);
      const kind = n.field;
      return 'r.' + (kind === 'type' ? 'type' : 'event_type') + ' = (SELECT label_key FROM ' + schema +
        ".storage_labels WHERE tenant_id=NULLIF(current_setting('app.current_tenant_id',true),'')::uuid AND kind='" +
        kind + "' AND value = " + p.add(n.value) + '::text)';
    }
    if (leanDomain === 'treatments' && n.field === 'created_at' && typeof n.value === 'string') {
      // leanLeaf: canonical text is its instant; any other text matches nothing.
      const ms = Date.parse(n.value);
      return Number.isFinite(ms) && new Date(ms).toISOString() === n.value ? 'r.created_ms = ' + p.add(ms) + '::bigint' : 'false';
    }
    if (leanDomain === 'entries' && (n.field === 'sysTime' || n.field === 'dateString') && typeof n.value === 'string' &&
        CANONICAL_TEXT.test(n.value)) {
      // leanLeaf's canonical equality: a derived text near date, or explicit text.
      const ms = Date.parse(n.value);
      if (!Number.isFinite(ms) || new Date(ms).toISOString() !== n.value) return null;
      const bit = n.field === 'sysTime' ? 2 : 1, reach = TEXT_REACH;
      return `(((r.flags & ${bit}) <> 0 AND r.date BETWEEN ${p.add(ms - reach)}::double precision AND ${p.add(ms + reach)}::double precision)` +
        ` OR ((r.flags & ${bit}) = 0 AND r.extras ? '${n.field}' AND r.extras->>'${n.field}' = ${p.add(n.value)}::text))`;
    }
    if (leanDomain === 'entries' && n.field === 'date' && typeof n.value === 'number' && Number.isFinite(n.value)) {
      return 'r.date = ' + p.add(n.value) + '::double precision';
    }
    return null;
  }
  return seek(ast, params);
}

// ORDER BY terms reproducing MongoDB's cross-type order for null/missing,
// numbers, strings and booleans, and typed _id. Arrays and
// subdocuments sort by rules this does not reproduce; `unsortable` is an
// expression true for such a value so the caller can refuse the whole read.
function compileSort (sort, params, { lean = false, leanDomain, leanNamespace } = {}) {
  if (sort === undefined || sort === null) return null;
  if (typeof sort !== 'object' || Array.isArray(sort) || sort instanceof Map) {
    throw unsupported('sort specification (a plain {field: 1|-1} object)');
  }
  const keys = Object.keys(sort);
  if (!keys.length) return null;
  if (keys.length > MAX_SORT_KEYS) throw unsupported(`sort over more than ${MAX_SORT_KEYS} keys`);
  const terms = [];
  const unsortable = [];
  for (const key of keys) {
    const field = topLevel(key);
    if (sort[key] !== 1 && sort[key] !== -1) throw unsupported(`sort direction for '${field}' (1 or -1)`);
    const dir = sort[key] === 1 ? 'ASC' : 'DESC';
    if (leanDomain === 'entries' && field === 'date') {
      // entries-date-always-present: the column is NOT NULL, so no NULLS
      // placement is stated; either direction is then the (tenant, date, type)
      // index's own order (C3(2), F52) and a LIMIT stops the scan early.
      terms.push('lean_date ' + dir);
      continue;
    }
    if (field === '_id') {
      terms.push(...(lean ? ['lean_object_id ' + dir] : [`${ID_KIND_ORDER} ${dir}`, '"_id" COLLATE "C" ' + dir]));
      continue;
    }
    if (leanDomain === 'treatments' && field === 'created_at') {
      // Text lives in the view's created_at column (computed once per row); a
      // non-text value can only be in extras.
      const e = `(lean_extras -> ${params.add(field)}::text)`;
      terms.push(
        `CASE WHEN created_at IS NOT NULL THEN ${RANK.string} ELSE CASE COALESCE(jsonb_typeof(${e}), 'null') WHEN 'null' THEN ${RANK.null} ` +
          `WHEN 'number' THEN ${RANK.number} WHEN 'boolean' THEN ${RANK.boolean} WHEN 'object' THEN ${RANK.object} ELSE ${RANK.array} END END ${dir}`,
        `CASE WHEN jsonb_typeof(${e}) = 'number' THEN (${e})::numeric END ${dir}`,
        `created_at COLLATE "C" ${dir}`,
        `CASE WHEN jsonb_typeof(${e}) = 'boolean' THEN (${e})::boolean END ${dir}`);
      continue;
    }
    // Lean rows sort by the same JSON value the rebuilt document carries.
    const typed = leanDomain && promoted[leanDomain].has(field) ? leanValue(leanDomain, field, leanNamespace) : null;
    const x = typed ? `(${typed})` : leanDomain && !promoted[leanDomain].has(field)
      ? `(coalesce(lean_extras,'{}'::jsonb) -> ${params.add(field)}::text)`
      : `(doc -> ${params.add(field)}::text)`;
    terms.push(
      `CASE COALESCE(jsonb_typeof(${x}), 'null') WHEN 'null' THEN ${RANK.null} WHEN 'number' THEN ${RANK.number} ` +
        `WHEN 'string' THEN ${RANK.string} WHEN 'boolean' THEN ${RANK.boolean} ` +
        `WHEN 'object' THEN ${RANK.object} ELSE ${RANK.array} END ${dir}`,
      `CASE WHEN jsonb_typeof(${x}) = 'number' THEN (${x})::numeric END ${dir}`,
      `CASE WHEN jsonb_typeof(${x}) = 'string' THEN (${x} #>> '{}') COLLATE "C" END ${dir}`,
      `CASE WHEN jsonb_typeof(${x}) = 'boolean' THEN (${x})::boolean END ${dir}`);
    if (!singleValue(field)) unsortable.push(`jsonb_typeof(${x}) IN ('array', 'object')`);
  }
  return { orderBy: terms.join(', '), unsortable: unsortable.length ? unsortable.join(' OR ') : null };
}

// find.js cursorInt: parseInt, and refuse what does not parse. limit 0 is
// MongoDB's "no limit"; a negative bound has MongoDB-specific meaning and is refused.
function bound (name, value) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new TypeError(name + ' must be an integer');
  if (parsed < 0) throw unsupported(`negative ${name}`);
  return parsed;
}

// The bound columns for a (possibly schema-qualified) table name.
// objectKeyed: the sealed device-status layout (devicestatus-sealing.js), whose
// _id is the 12-byte object_id its primary key (tenant, object_id, day) serves;
// the document-layout catalogue of the same table name has no such column.
const OBJECT_KEYED = Object.freeze({ ...INDEXED_COLUMNS.devicestatus, _id: 'object-id' });
function indexedColumns (table, { objectKeyed = false } = {}) {
  const name = typeof table === 'string' ? table.split('.').pop() : null;
  if (objectKeyed && name === 'devicestatus') return OBJECT_KEYED;
  return name && Object.hasOwn(INDEXED_COLUMNS, name) ? INDEXED_COLUMNS[name] : null;
}

module.exports = { compileFilter, compileSort, compileLeanSeek, leanValue, bound, canonicalBound, Params, UnsupportedQueryError, INDEXED_COLUMNS, indexedColumns };
