'use strict';

const codec = require('./lean-clinical-codec');
const leanDecode = require('./lean-clinical-decode');

// A UNION of lean and document-backed domains transports PostgreSQL's native
// values. Explicit types keep an initial sequence of all-NULL arms from being
// inferred as text before PostgreSQL reaches a domain which owns the column.
// Label columns carry their integer key (lean_<col>_key); the document is
// rebuilt in Node with the operation's label map (lean-clinical-decode).
const types = {
  object_id: 'bytea', tenant: 'integer', identifier: 'text', date: 'double precision', created_ms: 'bigint',
  srv_created: 'bigint', srv_modified: 'bigint', utc_offset: 'smallint',
  sgv: 'smallint', flags: 'smallint', extras: 'jsonb', date_string_offset: 'integer', sys_time_offset: 'integer',
  type: 'integer', direction: 'integer', device: 'integer', entered_by: 'integer',
  event_type: 'integer', insulin: 'double precision',
  carbs: 'double precision', duration: 'double precision', rate: 'double precision', absolute: 'double precision'
};
const N = leanDecode.PREFIXED;
// A label column of one domain is never a typed column of another, so each
// physical column has one output name in every arm of a UNION.
const fieldName = col => Object.values(leanDecode.LABELS).some(map => Object.hasOwn(map, col)) ? N.label(col)
  : col === 'object_id' ? N.id : col === 'tenant' ? N.tenant : N.column(col);

function plan (domains) {
  const selected = new Set(domains);
  for (const domain of selected) if (!Object.hasOwn(codec.columns, domain)) throw new TypeError('Unknown lean read domain');
  const cols = [...new Set([...selected].flatMap(domain => leanDecode.ROW_COLUMNS[domain]))];
  // Each fragment includes the leading comma so a document-only deployment
  // continues to select just its original columns.
  const fragment = terms => terms.length ? ', ' + terms.join(', ') : '';
  return {
    has: domain => selected.has(domain),
    names: fragment(cols.map(fieldName)),
    from (domain) {
      const owned = selected.has(domain) ? leanDecode.ROW_COLUMNS[domain] : [];
      return fragment(cols.map(col => owned.includes(col) ? fieldName(col) : 'NULL::' + types[col] + ' AS ' + fieldName(col)));
    },
    // labels: the operation's LabelMap (lean-clinical-decode.loadLabels).
    decode (domain, row, labels) {
      if (selected.has(domain)) {
        const stored = leanDecode.decodeStored(domain, row, labels, N);
        if (stored.id_kind !== row.id_kind) throw new TypeError('Inconsistent stored clinical identity');
        row.doc = stored.doc;
      }
      for (const col of cols) delete row[fieldName(col)];
      return row;
    }
  };
}

module.exports = { plan };
