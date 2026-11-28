'use strict';

const { readFileSync } = require('node:fs');
const { columns } = require('./lean-clinical-codec');
const { numericIdCheck } = require('./postgres-identity');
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
function nodeProjection (options) {
  const { domain } = options;
  const { rows, keySchema } = names(options);
  const fields = columns[domain].map(col => {
    if (col === '_id') return 'r.tagged_id AS "_id"';
    if (Object.hasOwn(labels[domain], col)) return 'label_' + col + '.value AS ' + col;
    return 'r.' + col;
  });
  const typeKey = domain === 'entries' ? 'type' : 'event_type';
  fields.push('r.' + typeKey + ' AS lean_' + typeKey + '_key');
  const joins = Object.entries(labels[domain]).map(([col, kind]) =>
    'LEFT JOIN ' + keySchema + '.storage_labels label_' + col + ' ON label_' + col + '.label_key=r.' + col +
    ' AND label_' + col + '.tenant_id=t.tenant_id AND label_' + col + ".kind='" + kind + "'");
  // LATERAL callers already hold the physical row, e.g. a write selecting
  // FOR UPDATE OF target. Resolve its labels without scanning the table again.
  const source = options.rowAlias === undefined ? rows : '(SELECT ' + schema(options.rowAlias) + '.*)';
  return 'SELECT ' + fields.join(', ') + ', t.tenant_id, r.tenant AS lean_tenant' + (domain === 'treatments' ? ', r.resend_order' : '') +
    '\nFROM ' + source + ' r JOIN ' + keySchema +
    '.storage_tenant_keys t ON t.tenant_key=r.tenant\n' + joins.join('\n');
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
  // Computed columns read the typed columns and extras, never the rebuilt doc:
  // a filter or sort on them then stays a per-row scalar expression.
  const ex = (key, jsonType, sqlType) => `CASE WHEN jsonb_typeof(extras->'${key}')='${jsonType}' THEN (extras->>'${key}')::${sqlType} END`;
  const common = ['tenant_id', 'doc', 'id_kind', 'id_text AS "_id"', ...(entries ? [] : ['resend_order']),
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
  const encoded = columns[domain].map(col => col === '_id' ? '"_id" AS lean_tagged_id' : col + ' AS lean_' + col);
  return `SELECT ${common.concat(projected, encoded, ['lean_tenant', entries ? 'lean_type_key' : 'lean_event_type_key']).join(', ')} FROM (
    SELECT n.*, ${doc} AS doc FROM (
      SELECT p.*, CASE get_byte(p."_id",0) WHEN 0 THEN 'string' WHEN 1 THEN 'objectid' WHEN 2 THEN 'number' END AS id_kind,
        CASE WHEN get_byte(p."_id",0)=1 THEN encode(substr(p."_id",2),'hex')
          ELSE convert_from(substr(p."_id",2),'UTF8') END AS id_text
      FROM (${nodeProjection(options)}) p
    ) n
  ) documents`;
}

// octet_length(doc::text) of the rebuilt document without building it, over
// the view's columns: jsonb text is '{' members joined by ', ' '}', each member
// '"key": value'. extras is measured as stored; each typed member is measured
// with to_jsonb, the conversion the view's document uses. A four-digit-year
// ISO date is always 24 characters.
function documentBytesSql (options) {
  const { domain } = options, { iso } = names(options);
  const isoBytes = col => `CASE WHEN ${col} BETWEEN -62167219200000 AND 253402300799999 THEN 26 ELSE octet_length(to_jsonb(${iso}(${col}))::text) END`;
  const flag = (bit, expr) => `CASE WHEN (lean_flags & ${bit})<>0 THEN ${expr} END`;
  const value = col => `octet_length(to_jsonb(${col})::text)`;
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

function build (options) {
  const { domain, storageKeysNamespace } = options;
  const { rows, keySchema, view, iso, instant } = names(options);
  const { tenantKey, label } = keys.functions(storageKeysNamespace);
  const entries = domain === 'entries';
  const domainLabels = labels[domain];
  const stored = columns[domain].filter(col => col !== '_id').map(col =>
    col + ' ' + (Object.hasOwn(domainLabels, col) ? 'integer' : types[col]));
  const labelCols = Object.keys(domainLabels);
  const checkLabels = view + '_lean_labels_valid';
  const validLabels = labelCols.map((col, i) =>
    '($' + (i + 1) + " IS NULL OR " + label + "('" + domainLabels[col] + "', $" + (i + 1) + ') IS NOT NULL)');
  const epochRange = ' BETWEEN -8640000000000000 AND 8640000000000000';
  const dateCol = entries ? 'date' : 'created_ms';
  const flagRules = entries ? '((flags & 3)=0 OR (date IS NOT NULL AND date=trunc(date))) AND (date_string_offset IS NULL OR (flags & 1)<>0) AND (sys_time_offset IS NULL OR (flags & 2)<>0)' :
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
      tagged_id bytea NOT NULL CHECK (CASE WHEN octet_length(tagged_id)<2 THEN false
        WHEN get_byte(tagged_id,0)=0 THEN convert_from(substr(tagged_id,2),'UTF8')<>''
        WHEN get_byte(tagged_id,0)=1 THEN octet_length(tagged_id)=13
        WHEN get_byte(tagged_id,0)=2 THEN ${numericIdCheck("convert_from(substr(tagged_id,2),'UTF8')")}
        ELSE false END),
      ${stored.join(',\n      ')},
      ${entries ? '' : 'resend_order bigint GENERATED BY DEFAULT AS IDENTITY,\n      '}CHECK (jsonb_typeof(extras)='object'),
      CHECK (srv_modified${epochRange} AND srv_created${epochRange} AND ${dateCol}${epochRange}),
      CHECK ((flags & ~${entries ? 11 : 15})=0 AND ((flags & 8)=0 OR (srv_modified IS NOT NULL AND srv_created IS NULL))),
      ${entries ? 'CHECK (date_string_offset BETWEEN -86400000 AND 86400000 AND sys_time_offset BETWEEN -86400000 AND 86400000),\n      ' : ''}CHECK (${flagRules}), PRIMARY KEY (tenant, tagged_id))`,
    `CREATE INDEX ${domain}_tenant_time ON ${rows} (tenant, ${dateCol})`,
    `CREATE INDEX ${domain}_tenant_history ON ${rows} (tenant, srv_modified)`,
    `CREATE UNIQUE INDEX ${domain}_identifier_unique ON ${rows} (tenant, identifier) WHERE identifier IS NOT NULL AND identifier<>''`,
    // entries-systime-text-index: the v1 and socket sysTime + type re-send
    // match also reaches a reading stored with its own sysTime text (no date,
    // or more than one day from it; the same reach holds for dateString, which has no index of its own). Only such rows occupy the index.
    ...(entries ? [`CREATE INDEX entries_explicit_sys_time ON ${rows} (tenant, (extras->>'sysTime')) WHERE (flags & 2) = 0 AND extras ? 'sysTime'`] : []),
    ...(entries ? [] : [`CREATE INDEX treatments_tenant_event_time ON ${rows} (tenant, event_type, created_ms)`]),
    `ALTER TABLE ${rows} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${rows} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY ${domain}_tenant_isolation ON ${rows}
      USING (tenant = (SELECT ${tenantKey}()))
      WITH CHECK (tenant = (SELECT ${tenantKey}()) AND ${checkLabels}(${labelCols.join(', ')}))`,
    `CREATE VIEW ${view} WITH (security_invoker=true) AS ${logicalProjection(options)}`
  ];
}

module.exports = { KIND, NAME, build, nodeProjection, logicalProjection, documentBytesSql, labels };
