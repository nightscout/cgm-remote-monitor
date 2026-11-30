'use strict';

const { readFileSync } = require('node:fs');
const { columns } = require('./lean-clinical-codec');
const keys = require('./lean-storage-keys');

const KIND = 'lean-clinical-v1';
const NAME = domain => '0001_' + domain + '_lean_clinical';

const labels = Object.freeze({
  entries: Object.freeze({ device: 'device', type: 'type', direction: 'direction' }),
  treatments: Object.freeze({ entered_by: 'enteredBy', event_type: 'eventType' })
});
const types = {
  identifier: 'text COLLATE "C"', srv_created: 'bigint', srv_modified: 'bigint', utc_offset: 'smallint',
  date: 'double precision', sgv: 'smallint', created_ms: 'bigint',
  insulin: 'double precision', carbs: 'double precision', duration: 'double precision',
  rate: 'double precision', absolute: 'double precision', extras: 'jsonb', flags: 'smallint NOT NULL DEFAULT 0',
  date_string_offset: 'integer', sys_time_offset: 'integer'
};

function schema (value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value) ||
      value.startsWith('pg_') || value === 'public' || value === 'information_schema') {
    throw new TypeError('Explicit lean clinical namespace required');
  }
  return '"' + value + '"';
}

function names ({ domain, namespace, storageKeysNamespace }) {
  if (!Object.hasOwn(columns, domain)) throw new TypeError('Unknown lean clinical domain');
  const ns = schema(namespace), keySchema = schema(storageKeysNamespace);
  return { ns, keySchema, rows: ns + '.' + domain + '_rows', view: ns + '.' + domain,
    iso: ns + '.' + domain + '_lean_iso_ms', instant: ns + '.' + domain + '_lean_instant_ms' };
}

// All returned labels belong to the same tenant and kind as the stored key.
// RLS applies to the physical rows, tenant map and dictionary separately.
//
// options.physical (C3(3), C3(4)): no join at all. The tenant is the bound
// key, an explicit predicate beside the policy; each label column is the
// row's integer key (lean_<col>_key), decoded in Node through one label map
// per operation (lean-clinical-decode). Its text is a scalar lookup that the
// planner evaluates only when a filter or sort names that column.
const BOUND_TENANT = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";
function nodeProjection (options) {
  const { domain } = options;
  const { rows, keySchema } = names(options);
  const physical = options.physical === true;
  const fields = columns[domain].map(col => {
    if (col === '_id') return 'r.object_id AS "_id"';
    if (Object.hasOwn(labels[domain], col)) {
      return physical ? '(SELECT l.value FROM ' + keySchema + '.storage_labels l WHERE l.tenant_id=' + BOUND_TENANT +
        ' AND l.label_key=r.' + col + " AND l.kind='" + labels[domain][col] + "') AS " + col
        : 'label_' + col + '.value AS ' + col;
    }
    return 'r.' + col;
  });
  const typeKey = domain === 'entries' ? 'type' : 'event_type';
  if (physical) fields.push(...Object.keys(labels[domain]).map(col => 'r.' + col + ' AS lean_' + col + '_key'));
  else fields.push('r.' + typeKey + ' AS lean_' + typeKey + '_key');
  const joins = Object.entries(labels[domain]).map(([col, kind]) =>
    'LEFT JOIN ' + keySchema + '.storage_labels label_' + col + ' ON label_' + col + '.label_key=r.' + col +
    ' AND label_' + col + '.tenant_id=t.tenant_id AND label_' + col + ".kind='" + kind + "'");
  // LATERAL callers already hold the physical row, e.g. a write selecting
  // FOR UPDATE OF target. Resolve its labels without scanning the table again.
  const source = options.rowAlias === undefined ? rows : '(SELECT ' + schema(options.rowAlias) + '.*)';
  const tail = (domain === 'treatments' ? ', r.resend_order' : '');
  if (physical) {
    return 'SELECT ' + fields.join(', ') + ', ' + BOUND_TENANT + ' AS tenant_id, r.tenant AS lean_tenant' + tail +
      '\nFROM ' + source + ' r' + (options.rowAlias === undefined
      ? ' WHERE r.tenant = (SELECT ' + keySchema + '.storage_tenant_key())' : '');
  }
  return 'SELECT ' + fields.join(', ') + ', t.tenant_id, r.tenant AS lean_tenant' + tail +
    '\nFROM ' + source + ' r JOIN ' + keySchema +
    '.storage_tenant_keys t ON t.tenant_key=r.tenant\n' + joins.join('\n');
}

// The SQL label key of one literal label of the bound tenant: an InitPlan
// constant (one dictionary seek per statement), never a per-row lookup.
function labelKeySql (storageKeysNamespace, kind, literal) {
  if (!Object.values(labels).some(domain => Object.values(domain).includes(kind)) || !/^[A-Za-z0-9 _.-]*$/.test(literal)) {
    throw new TypeError('Explicit label kind and plain literal required');
  }
  return '(SELECT label_key FROM ' + schema(storageKeysNamespace) + '.storage_labels WHERE tenant_id=' + BOUND_TENANT +
    " AND kind='" + kind + "' AND value='" + literal + "')";
}

// ECMAScript ISO output includes year zero and six-digit signed years. Shift
// by whole 400-year Gregorian cycles before using PostgreSQL's date arithmetic
// so the full ECMAScript interval fits (its earliest year precedes PostgreSQL's).
function isoSql (fn) {
  return `CREATE FUNCTION ${fn}(ms bigint) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path = pg_catalog AS $iso$
    WITH parts AS (SELECT floor(ms::numeric / 86400000)::integer - 10957 AS since_2000,
      ((ms % 86400000 + 86400000) % 86400000)::integer AS day_ms),
    cycles AS (SELECT *, floor(since_2000::numeric / 146097)::integer AS cycle FROM parts),
    civil AS (SELECT *, DATE '2000-01-01' + (since_2000 - cycle * 146097) AS day FROM cycles),
    years AS (SELECT *, extract(year FROM day)::integer + cycle * 400 AS yr FROM civil)
    SELECT CASE WHEN yr BETWEEN 0 AND 9999 THEN lpad(yr::text, 4, '0')
      ELSE (CASE WHEN yr < 0 THEN '-' ELSE '+' END) || lpad(abs(yr)::text, 6, '0') END ||
      to_char(day::timestamp + day_ms * INTERVAL '1 millisecond', '-MM-DD"T"HH24:MI:SS.MS"Z"') FROM years
    $iso$`;
}

const publicFields = {
  entries: { type: 'type', device: 'device', direction: 'direction', sgv: 'sgv', date: 'date' },
  treatments: { enteredBy: 'entered_by', eventType: 'event_type', insulin: 'insulin', carbs: 'carbs',
    duration: 'duration', absolute: 'absolute', rate: 'rate' }
};
function logicalProjection (options) {
  const { domain } = options, { iso, instant } = names(options);
  const entries = domain === 'entries';
  const isoDate = col => iso + '(n.' + col + ')';
  const fromFlag = (bit, expr) => 'CASE WHEN (n.flags & ' + bit + ')<>0 THEN ' + expr + ' END';
  const attrs = {
    _id: 'n.id_text', identifier: 'n.identifier', utcOffset: 'n.utc_offset', srvModified: 'n.srv_modified',
    srvCreated: 'coalesce(n.srv_created,' + fromFlag(8, 'n.srv_modified') + ')',
    ...Object.fromEntries(Object.entries(publicFields[domain]).map(([k, col]) => [k, 'n.' + col]))
  };
  if (entries) {
    attrs.dateString = fromFlag(1, iso + '(n.date::bigint + coalesce(n.date_string_offset, 0))');
    attrs.sysTime = fromFlag(2, iso + '(n.date::bigint + coalesce(n.sys_time_offset, 0))');
  } else {
    attrs.created_at = fromFlag(1, isoDate('created_ms'));
    attrs.date = fromFlag(2, 'n.created_ms');
    attrs.timestamp = fromFlag(4, isoDate('created_ms'));
  }
  const fields = Object.entries(attrs).map(([k, expr]) => "'" + k + "', " + expr).join(', ');
  // Strip SQL-NULL columns before adding them to extras. Calling strip_nulls on
  // extras would erase explicit JSON nulls inside unknown nested documents.
  const doc = `coalesce(n.extras, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(${fields}))`;
  const physical = options.physical === true;
  // Computed columns read the typed columns and extras, never the rebuilt doc:
  // a filter or sort on them then stays a per-row scalar expression.
  const ex = (key, jsonType, sqlType) => `CASE WHEN jsonb_typeof(extras->'${key}')='${jsonType}' THEN (extras->>'${key}')::${sqlType} END`;
  const common = ['tenant_id', ...(physical ? [] : ['doc']), 'id_kind', 'id_text AS "_id"', ...(entries ? [] : ['resend_order']),
    'identifier', `coalesce(srv_modified::numeric,${ex('srvModified', 'number', 'numeric')}) AS "srvModified"`,
    ex('isValid', 'boolean', 'boolean') + ' AS "isValid"'];
  // The document's date is the typed column, else a number left in extras.
  const docDate = `coalesce(date,${instant}(extras->'date'))`;
  const docDateNumber = `(date IS NOT NULL OR jsonb_typeof(extras->'date')='number')`;
  // A dateString/sysTime equal to the date's ISO text is a flag; any other text stays in extras.
  // A flagged one is the date plus its sub-second offset: it differs when the offset does.
  const exTime = field => {
    const [bit, offset] = field === 'dateString' ? [1, 'date_string_offset'] : [2, 'sys_time_offset'];
    return `CASE WHEN (flags & ${bit})<>0 THEN CASE WHEN coalesce(${offset}, 0)<>0 THEN ${iso}(date::bigint + ${offset}) END
    WHEN jsonb_typeof(extras->'${field}')='string'
    AND (${docDate} = ${instant}(extras->'${field}') AND ${docDateNumber}) IS NOT TRUE
    THEN extras->>'${field}' END AS "${field}"`;
  };
  const canonical = '(flags & 1)<>0';
  const treatmentEvent = `CASE WHEN ${canonical} AND created_ms BETWEEN -62167219200000 AND 253402300799999 THEN created_ms
    WHEN ${canonical} THEN ${instant}(to_jsonb(${iso}(created_ms))) ELSE ${instant}(extras->'created_at') END`;
  const projected = entries
    ? ['date', 'type',
      'coalesce(sgv::numeric,' + ex('sgv', 'number', 'numeric') + ') AS sgv', ex('mbg', 'number', 'numeric') + ' AS mbg',
      exTime('dateString'), exTime('sysTime'), ex('created_at', 'string', 'text') + ' COLLATE "C" AS created_at',
      `coalesce(${docDate},${instant}(extras->'dateString'),${instant}(extras->'sysTime')) AS event_ms`,
      `coalesce(srv_modified,CASE WHEN jsonb_typeof(extras->'srvModified')='number' THEN ${instant}(extras->'srvModified') END) AS history_ms`]
    : ['event_type AS "eventType"', `coalesce(duration::numeric,${ex('duration', 'number', 'numeric')}) AS duration`,
      `coalesce(CASE WHEN (flags & 2)<>0 THEN created_ms::numeric END,${ex('date', 'number', 'numeric')}) AS date`,
      `CASE WHEN ${canonical} THEN ${iso}(created_ms) END COLLATE "C" AS created_at`,
      `${treatmentEvent} AS event_ms`];
  const encoded = columns[domain].map(col => col === '_id' ? '"_id" AS lean_object_id' : col + ' AS lean_' + col);
  const keyed = physical ? Object.keys(labels[domain]).map(col => 'lean_' + col + '_key')
    : [entries ? 'lean_type_key' : 'lean_event_type_key'];
  return `SELECT ${common.concat(projected, encoded, ['lean_tenant', ...keyed]).join(', ')} FROM (
    SELECT n.*${physical ? '' : `, ${doc} AS doc`} FROM (
      SELECT p.*, 'objectid'::text AS id_kind, encode(p."_id",'hex') AS id_text
      FROM (${nodeProjection(options)}) p
    ) n
  ) documents`;
}

// octet_length(doc::text) of the rebuilt document without building it, over
// physicalRelation's columns: jsonb text is '{' members joined by ', ' '}', each member
// '"key": value'. extras is measured as stored; each typed member is measured
// with to_jsonb, the conversion the view's document uses. A four-digit-year
// ISO date is always 24 characters.
function documentBytesSql (options) {
  const { domain } = options, { iso, keySchema } = names(options);
  // Over physicalRelation: a label's text is not selected; its member size
  // comes from one per-statement map of the bound tenant's label sizes (an
  // InitPlan per label column), or, with options.labelBytes, from an
  // expression the caller computes once per statement (labelBytesSql).
  const labelBytes = options.labelBytes || '(' + labelBytesSql(options) + ')';
  const isoBytes = col => `CASE WHEN ${col} BETWEEN -62167219200000 AND 253402300799999 THEN 26 ELSE octet_length(to_jsonb(${iso}(${col}))::text) END`;
  const flag = (bit, expr) => `CASE WHEN (lean_flags & ${bit})<>0 THEN ${expr} END`;
  const labelled = col => col.startsWith('lean_') && Object.hasOwn(labels[domain], col.slice(5));
  const value = col => labelled(col) ? `(${labelBytes} ->> ${col}_key::text)::integer` : `octet_length(to_jsonb(${col})::text)`;
  const members = { _id: value('"_id"'), identifier: value('lean_identifier'), utcOffset: value('lean_utc_offset'),
    srvModified: value('lean_srv_modified'), srvCreated: value(`coalesce(lean_srv_created, ${flag(8, 'lean_srv_modified')})`),
    ...Object.fromEntries(Object.entries(publicFields[domain]).map(([key, col]) => [key, value('lean_' + col)])) };
  if (domain === 'entries') {
    members.dateString = flag(1, isoBytes('(lean_date::bigint + coalesce(lean_date_string_offset, 0))'));
    members.sysTime = flag(2, isoBytes('(lean_date::bigint + coalesce(lean_sys_time_offset, 0))'));
  } else {
    members.created_at = flag(1, isoBytes('lean_created_ms'));
    members.date = flag(2, value('lean_created_ms'));
    members.timestamp = flag(4, isoBytes('lean_created_ms'));
  }
  const terms = Object.entries(members).map(([key, bytes]) => [Buffer.byteLength(JSON.stringify(key)) + 2, bytes]);
  const typedBytes = terms.map(([key, bytes]) => `coalesce(${key} + ${bytes}, 0)`).join(' + ');
  const typedCount = terms.map(([, bytes]) => `(${bytes} IS NOT NULL)::int`).join(' + ');
  // extras contributes its members: its text less '{}' and less the ', '
  // between its own members, which are counted once with all the others.
  return `(SELECT 2 + m.tb + CASE WHEN m.en > 0 THEN m.et - 2 - 2 * (m.en - 1) ELSE 0 END + 2 * greatest(m.tn + m.en - 1, 0)
    FROM (SELECT ${typedBytes} AS tb, ${typedCount} AS tn, coalesce(octet_length(lean_extras::text), 0) AS et,
      CASE WHEN lean_extras IS NULL THEN 0 ELSE (SELECT count(*)::int FROM jsonb_object_keys(lean_extras)) END AS en) m)`;
}

// The bound tenant's label sizes as one jsonb map: label key -> the byte
// length of the label's JSON text, as the rebuilt document holds it.
function labelBytesSql (options) {
  const { keySchema } = names(options);
  return 'SELECT jsonb_object_agg(label_key::text, octet_length(to_jsonb(value)::text))' +
    ' FROM ' + keySchema + '.storage_labels WHERE tenant_id=' + BOUND_TENANT;
}

// A treatments row without a usable created_at (created_ms IS NULL: missing,
// null, number, boolean, object or array; a string is always canonical and
// timed) is ranked by these keys, exactly as compileSort ranks created_at for
// it (postgres-filter.js RANK; the text key is NULL on every such row), over
// the base columns so the partial index treatments_tenant_untimed orders them
// (exception 5, C3 Open, admitted 2026-11-30). alias: '' or 'r.'.
function untimedOrder (alias = '') {
  const e = `(${alias}extras -> 'created_at')`;
  return [`(CASE COALESCE(jsonb_typeof(${e}), 'null') WHEN 'null' THEN 1 WHEN 'number' THEN 2 WHEN 'boolean' THEN 8 WHEN 'object' THEN 4 ELSE 5 END)`,
    `(CASE WHEN jsonb_typeof(${e}) = 'number' THEN (${e})::numeric END)`,
    `(CASE WHEN jsonb_typeof(${e}) = 'boolean' THEN (${e})::boolean END)`];
}

function build (options) {
  const { domain, storageKeysNamespace } = options;
  const { rows, keySchema, view, iso, instant } = names(options);
  const { tenantKey, label } = keys.functions(storageKeysNamespace);
  const entries = domain === 'entries';
  const domainLabels = labels[domain];
  // entries-date-always-present: every entries row has a date.
  const stored = columns[domain].filter(col => col !== '_id').map(col =>
    col + ' ' + (Object.hasOwn(domainLabels, col) ? 'integer' : types[col]) + (entries && col === 'date' ? ' NOT NULL' : ''));
  const labelCols = Object.keys(domainLabels);
  const checkLabels = view + '_lean_labels_valid';
  const validLabels = labelCols.map((col, i) =>
    '($' + (i + 1) + " IS NULL OR " + label + "('" + domainLabels[col] + "', $" + (i + 1) + ') IS NOT NULL)');
  const epochRange = ' BETWEEN -8640000000000000 AND 8640000000000000';
  const dateCol = entries ? 'date' : 'created_ms';
  const flagRules = entries ? '((flags & 3)=0 OR date=trunc(date)) AND (date_string_offset IS NULL OR (flags & 1)<>0) AND (sys_time_offset IS NULL OR (flags & 2)<>0)' :
    '((flags & 7)=0 OR created_ms IS NOT NULL) AND ((flags & 1)<>0 OR created_ms IS NULL)';
  return [
    isoSql(iso),
    // Interning a new label can be part of the same INSERT. A VOLATILE SQL
    // function gets a fresh statement snapshot to check those writes. SET
    // search_path also keeps the function from being inlined into the outer scan.
    `CREATE FUNCTION ${checkLabels}(${labelCols.map(() => 'integer').join(', ')}) RETURNS boolean LANGUAGE sql
      VOLATILE SECURITY INVOKER SET search_path = pg_catalog RETURN ${validLabels.join(' AND ')}`,
    readFileSync(require.resolve('./clinical-instant.sql'), 'utf8').trim().replace('CREATE FUNCTION clinical_instant_ms(', 'CREATE FUNCTION ' + instant + '('),
    // Only the roles a binding grant names may run the helpers (least privilege;
    // a lifetime role that can execute one is refused).
    `REVOKE ALL ON FUNCTION ${iso}(bigint), ${instant}(jsonb), ${checkLabels}(${labelCols.map(() => 'integer').join(', ')}) FROM PUBLIC`,
    `CREATE TABLE ${rows} (
      tenant integer NOT NULL DEFAULT ${tenantKey}() REFERENCES ${keySchema}.storage_tenant_keys(tenant_key),
      object_id bytea NOT NULL CHECK (octet_length(object_id)=12),
      ${stored.join(',\n      ')},
      ${entries ? '' : 'resend_order bigint GENERATED BY DEFAULT AS IDENTITY,\n      '}CHECK (jsonb_typeof(extras)='object'),
      CHECK (srv_modified${epochRange} AND srv_created${epochRange} AND ${dateCol}${epochRange}),
      CHECK ((flags & ~${entries ? 11 : 15})=0 AND ((flags & 8)=0 OR (srv_modified IS NOT NULL AND srv_created IS NULL))),
      ${entries ? 'CHECK (date_string_offset BETWEEN -86400000 AND 86400000 AND sys_time_offset BETWEEN -86400000 AND 86400000),\n      ' : ''}CHECK (${flagRules}), PRIMARY KEY (tenant, object_id))`,
    // resend-match-declared-typed-key, entries-key-collision-replies: an
    // entry's resend key is (date, type), one row per key, written by one
    // INSERT ... ON CONFLICT; it also serves every entries date range.
    // NULL types stay distinct, as single site keys only a typed entry.
    entries ? `CREATE UNIQUE INDEX entries_tenant_date_type ON ${rows} (tenant, date, type)`
      : `CREATE INDEX treatments_tenant_time ON ${rows} (tenant, created_ms)`,
    `CREATE INDEX ${domain}_tenant_history ON ${rows} (tenant, srv_modified)`,
    `CREATE UNIQUE INDEX ${domain}_identifier_unique ON ${rows} (tenant, identifier) WHERE identifier IS NOT NULL AND identifier<>''`,
    ...(entries ? [] : [`CREATE INDEX treatments_tenant_event_time ON ${rows} (tenant, event_type, created_ms)`,
      // The follower window's mills arm (postgres-follower-window.js
      // leanTreatmentWindow): a stored mills is the cache's age, so every such
      // row in the window is found, through only the rows that carry one (C3
      // Open, admitted 2026-11-30; jsonb ? is the partial predicate, C3(1)).
      `CREATE INDEX treatments_tenant_mills_time ON ${rows} (tenant, created_ms) WHERE extras ? 'mills'`,
      // The v1 default sort (created_at -1, then _id ascending) over the rows
      // without a usable created_at: read backward, a page is its LIMIT.
      `CREATE INDEX treatments_tenant_untimed ON ${rows} (tenant, ${untimedOrder().join(', ')}, object_id DESC) WHERE created_ms IS NULL`]),
    `ALTER TABLE ${rows} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${rows} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY ${domain}_tenant_isolation ON ${rows}
      USING (tenant = (SELECT ${tenantKey}()))
      WITH CHECK (tenant = (SELECT ${tenantKey}()) AND ${checkLabels}(${labelCols.join(', ')}))`,
    `CREATE VIEW ${view} WITH (security_invoker=true) AS ${logicalProjection(options)}`
  ];
}

// The relation every converted reader selects from in place of the view:
// the view's columns without its document, over the bound tenant's physical
// rows. Readers decode PREFIXED columns in Node (lean-clinical-decode).
function physicalRelation (options) {
  return logicalProjection({ ...options, physical: true });
}

module.exports = { KIND, NAME, build, untimedOrder, nodeProjection, logicalProjection, physicalRelation, labelKeySql, documentBytesSql, labelBytesSql, labels };
