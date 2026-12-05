'use strict';

// Documents rebuilt in Node (C3(3), C3(4)): one decoder for every reader of
// lean entries and treatments. A reader selects physical rows of
// <namespace>.<domain>_rows with the bound integer tenant key as an explicit
// predicate, loads the tenant's label map once per operation, and decodes each
// row here. No SQL view rebuilds a document and no row joins the dictionary.

const codec = require('./lean-clinical-codec');
const { decodeDocument } = require('./postgres-identity');
const keys = require('./lean-storage-keys');

// Dictionary-backed columns and their label kind (lean-clinical-layout labels).
const LABELS = Object.freeze({
  entries: Object.freeze({ device: 'device', type: 'type', direction: 'direction' }),
  treatments: Object.freeze({ entered_by: 'enteredBy', event_type: 'eventType' })
});

// The physical columns a decode reads, as `SELECT r.*` names them. Label
// columns hold integer label keys. `tenant` is checked against the map.
const ROW_COLUMNS = Object.freeze(Object.fromEntries(Object.keys(LABELS).map(domain =>
  [domain, Object.freeze(['object_id', 'tenant', ...codec.columns[domain].filter(col => col !== '_id')])])));

// Row-key names: the physical row (`r.*`), or a relation that prefixes each
// physical column (`lean_` + column, label keys as `lean_<column>_key`).
const PHYSICAL = Object.freeze({ id: 'object_id', tenant: 'tenant', column: col => col, label: col => col });
const PREFIXED = Object.freeze({ id: 'lean_object_id', tenant: 'lean_tenant', column: col => 'lean_' + col, label: col => 'lean_' + col + '_key' });

function domainOf (domain) {
  if (!Object.hasOwn(LABELS, domain)) throw new TypeError('Unknown lean clinical domain');
  return domain;
}

// The bound tenant in SQL: the transaction-local binding (C6(2)). Leakproof
// uuid and int4 equality only (C3(1) form 1).
const BOUND_TENANT = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";

function tenantKeySql (storageKeysNamespace) {
  return '(SELECT ' + keys.functions(storageKeysNamespace).tenantKey + '())';
}

// `<alias>.tenant = (SELECT storage_tenant_key())`: the explicit predicate a
// physical read adds beside the row-level policy, so the planner seeks
// (tenant, ...) indexes on the bound key.
function tenantPredicate (storageKeysNamespace, alias = 'r') {
  return keys.quote(alias) + '.tenant = ' + tenantKeySql(storageKeysNamespace);
}

// One statement: the bound tenant's key and every label it owns.
function labelMapSql (storageKeysNamespace) {
  const ks = keys.quote(storageKeysNamespace);
  return 'SELECT t.tenant_key, l.label_key, l.kind, l.value FROM ' + ks + '.storage_tenant_keys t' +
    ' LEFT JOIN ' + ks + '.storage_labels l ON l.tenant_id = ' + BOUND_TENANT +
    ' WHERE t.tenant_id = ' + BOUND_TENANT;
}

// rows: the result of labelMapSql. An unbound or unknown tenant has no rows.
function labelMap (rows) {
  let tenantKey = null;
  const byKey = new Map(), byValue = new Map();
  for (const row of rows || []) {
    tenantKey = row.tenant_key === null || row.tenant_key === undefined ? tenantKey : Number(row.tenant_key);
    if (row.label_key !== null && row.label_key !== undefined) {
      byKey.set(Number(row.label_key), Object.freeze({ kind: row.kind, value: row.value }));
      byValue.set(row.kind + '\u0000' + row.value, Number(row.label_key));
    }
  }
  return Object.freeze({
    tenantKey,
    size: byKey.size,
    // The bound tenant's key for a label, or null when it has none: a filter
    // binds the key instead of looking the label up in its statement (P3).
    keyOf (kind, value) {
      const key = byValue.get(kind + '\u0000' + value);
      return key === undefined ? null : key;
    },
    value (kind, key) {
      const label = byKey.get(Number(key));
      if (!label || label.kind !== kind) throw new TypeError('Unknown storage label for the bound tenant');
      return label.value;
    }
  });
}

// Load the bound tenant's label map with the caller's query function, inside
// its tenant-bound transaction. Load it after the rows it decodes, or in the
// same snapshot: a label commits no later than the first row that uses it.
async function loadLabels (query, storageKeysNamespace) {
  if (typeof query !== 'function') throw new TypeError('Label map requires a tenant-bound query function');
  const { rows } = await query(labelMapSql(storageKeysNamespace), []);
  return labelMap(rows);
}

function typedRow (domain, row, labels, names) {
  const tenant = row[names.tenant];
  if (tenant !== undefined && tenant !== null && Number(tenant) !== labels.tenantKey) {
    throw new TypeError('Stored clinical row does not belong to the bound tenant');
  }
  const typed = {};
  for (const col of codec.columns[domain]) {
    if (col === '_id') typed._id = row[names.id];
    else if (Object.hasOwn(LABELS[domain], col)) {
      const key = row[names.label(col)];
      typed[col] = key === null || key === undefined ? null : labels.value(LABELS[domain][col], key);
    } else typed[col] = row[names.column(col)];
  }
  return typed;
}

// { id_kind: 'objectid', doc } with doc._id as hex text: the stored shape
// (postgres-identity), for readers that order or project before decoding.
function decodeStored (domain, row, labels, names = PHYSICAL) {
  return codec.decodeStored(domainOf(domain), typedRow(domain, row, labels, names));
}

// The document with an ObjectId _id, as single site returns it.
function decode (domain, row, labels, names = PHYSICAL) {
  return decodeDocument(decodeStored(domain, row, labels, names));
}

module.exports = {
  LABELS, ROW_COLUMNS, PHYSICAL, PREFIXED,
  tenantPredicate, tenantKeySql, labelMapSql, labelMap, loadLabels,
  decodeStored, decode
};
