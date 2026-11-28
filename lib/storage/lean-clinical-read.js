'use strict';

const codec = require('./lean-clinical-codec');

// A UNION of lean and document-backed domains transports PostgreSQL's native
// values. Explicit types keep an initial sequence of all-NULL arms from being
// inferred as text before PostgreSQL reaches a domain which owns the column.
const types = {
  _id: 'bytea', identifier: 'text', date: 'double precision', created_ms: 'bigint',
  srv_created: 'bigint', srv_modified: 'bigint', utc_offset: 'smallint',
  sgv: 'smallint', flags: 'smallint', extras: 'jsonb', date_string_offset: 'smallint', sys_time_offset: 'smallint',
  type: 'text', direction: 'text', device: 'text', entered_by: 'text',
  event_type: 'text', insulin: 'double precision',
  carbs: 'double precision', duration: 'double precision', rate: 'double precision', absolute: 'double precision'
};
const field = col => col === '_id' ? 'lean_tagged_id' : 'lean_' + col;

function plan (domains) {
  const selected = new Set(domains);
  for (const domain of selected) if (!Object.hasOwn(codec.columns, domain)) throw new TypeError('Unknown lean read domain');
  const cols = [...new Set([...selected].flatMap(domain => codec.columns[domain]))];
  // Each fragment includes the leading comma so a document-only deployment
  // continues to select just its original columns.
  const fragment = terms => terms.length ? ', ' + terms.join(', ') : '';
  return {
    has: domain => selected.has(domain),
    names: fragment(cols.map(field)),
    from (domain) {
      const owned = selected.has(domain) ? codec.columns[domain] : [];
      return fragment(cols.map(col => owned.includes(col) ? field(col) : 'NULL::' + types[col] + ' AS ' + field(col)));
    },
    decode (domain, row) {
      if (selected.has(domain)) {
        const typed = Object.fromEntries(codec.columns[domain].map(col => [col, row[field(col)]]));
        const stored = codec.decodeStored(domain, typed);
        if (stored.id_kind !== row.id_kind) throw new TypeError('Inconsistent stored clinical identity');
        row.doc = stored.doc;
      }
      for (const col of cols) delete row[field(col)];
      return row;
    }
  };
}

module.exports = { plan };
