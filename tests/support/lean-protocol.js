'use strict';

// The answers a recording SQL protocol double gives the lean entries and treatments layout
// (storage keys, label interning, the packed-row insert and the typed read rows). Entries and
// treatments are lean-only (C3(3)). `answer` returns a response, or undefined for a statement it
// does not know; `rows` builds the typed rows a physical read returns for stored documents.
const codec = require('../../lib/storage/lean-clinical-codec');
const decode = require('../../lib/storage/lean-clinical-decode');
const { toObjectId } = require('./object-id');

module.exports = function leanProtocol () {
  const labels = new Map(); // `${kind}\u0000${value}` -> { key, kind, value }
  const intern = (kind, value) => {
    const id = kind + '\u0000' + value;
    if (!labels.has(id)) labels.set(id, { key: labels.size + 1, kind, value });
    return labels.get(id).key;
  };
  return {
    rows (domain, documents) {
      return documents.map(doc => {
        const encoded = codec.encode(domain, { ...doc, _id: toObjectId(doc._id) });
        const row = { id_kind: 'objectid', lean_object_id: encoded._id, lean_tenant: 1 };
        for (const col of codec.columns[domain]) {
          if (col === '_id') continue;
          const kind = decode.LABELS[domain][col];
          if (kind) row['lean_' + col + '_key'] = encoded[col] === null ? null : intern(kind, encoded[col]);
          else row['lean_' + col] = encoded[col];
        }
        return row;
      });
    },
    answer (sql, values = []) {
      if (sql.startsWith('WITH binding')) {
        const wanted = JSON.parse(values[0]);
        return { rows: wanted.length ? wanted.map(([kind, label]) => ({ tenant: 1, kind, label, id: intern(kind, label) }))
          : [{ tenant: 1, kind: null, label: null, id: null }] };
      }
      if (sql.startsWith('WITH inserted')) return { rows: [{ n: String(JSON.parse(values[0]).length), lowest: null, any_null: true }], rowCount: 1 };
      if (sql.includes('storage_tenant_keys t LEFT JOIN')) {
        return { rows: labels.size ? [...labels.values()].map(label => ({ tenant_key: 1, label_key: label.key, kind: label.kind, value: label.value }))
          : [{ tenant_key: 1, label_key: null, kind: null, value: null }] };
      }
      return undefined;
    }
  };
};
