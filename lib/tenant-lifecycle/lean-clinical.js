'use strict';

const { isDeepStrictEqual } = require('node:util');
const codec = require('../storage/lean-clinical-codec');
const writer = require('../storage/lean-clinical-write');
const { decodeDocument } = require('../storage/postgres-identity');
const { functions, quote, catalogue: keyCatalogue } = require('../storage/lean-storage-keys');
const { assertRelationInventory } = require('../storage/postgres-relation-inventory');
const { ledgerEqual, refuse } = require('./artifact');
const { checkStorageBinding, validateCatalogue } = require('../migrations/catalogue');
const copy = require('./copy-table');

function selected (candidate, domain) {
  return candidate?.migrations.some(m => m.operation?.kind === 'lean-clinical-v1' && m.operation.domain === domain);
}

function binding (candidate, domain, namespace, storageKeysNamespace) {
  if (!selected(candidate, domain)) return;
  checkStorageBinding(namespace, storageKeysNamespace);
  return { domain, namespace, storageKeysNamespace };
}

async function verifyKeys (connection, catalogues, namespaces) {
  const domains = catalogues.filter(entry => selected(entry.candidate, entry.kind));
  if (!domains.length) return;
  const namespace = namespaces?.storageKeys;
  for (const entry of domains) checkStorageBinding(namespaces?.[entry.kind], namespace);
  const schema = quote(namespace);
  const ledger = (await connection.query('SELECT name,checksum FROM ' + schema + '.schema_migrations ORDER BY name COLLATE "C"')).rows;
  if (!ledgerEqual(validateCatalogue(keyCatalogue), ledger)) throw refuse('LIFECYCLE_SCHEMA_DRIFT', 'storageKeys');
  await assertRelationInventory(connection, { namespace, tables: ['storage_tenant_keys', 'storage_labels'],
    fail: (reason, name) => refuse('LIFECYCLE_RELATION_' + reason, 'storageKeys.' + name) });
}

function capturedDocuments (artifact, kind) {
  const table = artifact.manifest.catalogues.find(c => c.kind === kind)?.tables.find(t => t.table === kind);
  const data = artifact.copies?.[kind + '.' + kind];
  if (!table || data === undefined) return new Map();
  const names = table.columns.map(c => c.name);
  return new Map(copy.fields(data).map(row => {
    const raw = row[names.indexOf('doc')];
    return [identity(row[names.indexOf('id_kind')], JSON.parse(raw)._id), raw];
  }));
}

function identity (kind, id) { return JSON.stringify([kind, id]); }

function erase (connection, lean) {
  const table = quote(lean.namespace) + '.' + quote(lean.domain + '_rows');
  return connection.query('DELETE FROM ' + table + ' WHERE tenant=' + functions(lean.storageKeysNamespace).tenantKey + '()');
}

function edits (raw, document) {
  // JSON artifacts and planned rows may already have been serialized. Treat
  // the two JSON-visible projections equally; raw COPY still owns every
  // untouched PostgreSQL value, including numbers beyond the JS exponent range.
  const original = JSON.parse(JSON.stringify(JSON.parse(raw)));
  document = JSON.parse(JSON.stringify(document));
  const changed = Object.fromEntries(Object.entries(document).filter(([k, v]) => !isDeepStrictEqual(original[k], v)));
  return [Object.keys(original).filter(k => !Object.hasOwn(document, k)), JSON.stringify(changed)];
}

// Portable rows carry the public document and UUID. Allocate both the tenant
// and label keys in the target installation. PostgreSQL retains the original
// numeric text for fields which cannot make a lossless JS round trip.
async function insert (connection, lean, row, raw = JSON.stringify(row.doc)) {
  const { domain, namespace, storageKeysNamespace } = lean;
  const subject = await connection.query(`WITH source AS (SELECT ($1::jsonb - $2::text[]) || $3::jsonb AS doc)
    SELECT doc::text AS raw, ARRAY(SELECT key FROM jsonb_each(doc) WHERE jsonb_typeof(value)='number'
      AND value::text IS DISTINCT FROM ($4::jsonb -> key)::text) AS preserve FROM source`,
  [raw, ...edits(raw, row.doc), JSON.stringify(row.doc)]);
  const document = { ...row.doc };
  const { raw: exact, preserve } = subject.rows[0];
  for (const name of preserve) delete document[name];
  const encoded = await writer(connection, domain, lean).payload([decodeDocument({ id_kind: row.id_kind, doc: document })]);
  const columns = codec.columns[domain].map(name => name === '_id' ? 'tagged_id' : name);
  const target = quote(namespace) + '.' + quote(domain + '_rows');
  const sqlColumns = columns.map(name => name === 'extras'
    ? "(SELECT jsonb_object_agg(key,value) FROM jsonb_each($2::jsonb) WHERE p.extras ? key OR key=ANY($3::text[]))"
    : 'p.' + name);
  const metadata = domain === 'treatments' ? ',key_exempt' : '';
  const values = [encoded, exact, preserve, row.received_ms];
  if (metadata) values.push(row.key_exempt);
  return connection.query('INSERT INTO ' + target + ' (tenant,' + columns.join(',') + ',received_ms' + metadata +
    ') SELECT ' + functions(storageKeysNamespace).tenantKey + '(),' + sqlColumns.join(',') + ',$4' +
    (metadata ? ',$5' : '') + ' FROM jsonb_populate_record(NULL::' + target + ', $1::jsonb->0) AS p', values);
}

module.exports = { selected, binding, verifyKeys, insert, erase, edits, identity, capturedDocuments };
