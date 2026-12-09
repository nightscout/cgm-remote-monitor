'use strict';

const { isDeepStrictEqual } = require('node:util');
const codec = require('../storage/lean-clinical-codec');
const layout = require('../storage/lean-clinical-layout');
const writer = require('../storage/lean-clinical-write');
const { decodeDocument } = require('../storage/postgres-identity');
const { functions } = require('../storage/lean-storage-keys');
const { SCHEMA } = require('../migrations/postgres-check');
const copy = require('./copy-table');

// Entries and treatments are stored as typed rows (<domain>_rows). The
// lifecycle reads them as documents through the layout's logical projection
// (tenant_id, id_kind, doc and, for treatments, resend_order), the relation the
// api's own writes compare against (lib/storage/lean-clinical-write.js).
const DOMAINS = Object.freeze(['entries', 'treatments']);
const selected = domain => DOMAINS.includes(domain);
const relation = domain => '(' + layout.logicalProjection({ domain }) + ') AS ' + domain;

function capturedDocuments (artifact, kind) {
  const table = artifact.manifest.tables.find(t => t.table === kind);
  const data = artifact.copies?.[kind];
  if (!table || data === undefined) return new Map();
  const names = table.columns.map(c => c.name);
  return new Map(copy.fields(data).map(row => {
    const raw = row[names.indexOf('doc')];
    return [identity(row[names.indexOf('id_kind')], JSON.parse(raw)._id), raw];
  }));
}

function identity (kind, id) { return JSON.stringify([kind, id]); }

function erase (connection, domain) {
  return connection.query('DELETE FROM ' + SCHEMA + '.' + domain + '_rows WHERE tenant=' + functions().tenantKey + '()');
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
async function insert (connection, domain, row, raw = JSON.stringify(row.doc)) {
  const subject = await connection.query(`WITH source AS (SELECT ($1::jsonb - $2::text[]) || $3::jsonb AS doc)
    SELECT doc::text AS raw, ARRAY(SELECT key FROM jsonb_each(doc) WHERE jsonb_typeof(value)='number'
      AND value::text IS DISTINCT FROM ($4::jsonb -> key)::text) AS preserve FROM source`,
  [raw, ...edits(raw, row.doc), JSON.stringify(row.doc)]);
  const document = { ...row.doc };
  const { raw: exact, preserve } = subject.rows[0];
  for (const name of preserve) delete document[name];
  const encoded = await writer(connection, domain, {}).payload([decodeDocument({ id_kind: row.id_kind, doc: document })]);
  const columns = codec.columns[domain].map(name => name === '_id' ? 'object_id' : name);
  const target = SCHEMA + '.' + domain + '_rows';
  const sqlColumns = columns.map(name => name === 'extras'
    ? "(SELECT jsonb_object_agg(key,value) FROM jsonb_each($2::jsonb) WHERE p.extras ? key OR key=ANY($3::text[]))"
    : 'p.' + name);
  const values = [encoded, exact, preserve];
  return connection.query('INSERT INTO ' + target + ' (tenant,' + columns.join(',') +
    ') SELECT ' + functions().tenantKey + '(),' + sqlColumns.join(',') +
    ' FROM jsonb_populate_record(NULL::' + target + ', $1::jsonb->0) AS p', values);
}

module.exports = { DOMAINS, selected, relation, insert, erase, edits, identity, capturedDocuments };
