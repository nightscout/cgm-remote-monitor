'use strict';

// An explicit bounded recovered projection, queried by the existing PG reader.
// No physical clinical table, temporary table, DDL or write operation is used.
const scope = require('./tenant-scope');
const collection = require('./postgres-collection-intent');
const { encodeDocument, validStoredId, ID_KINDS } = require('./postgres-identity');
const memoryRead = require('./projection-memory-read');
const { SCHEMA } = require('../migrations/postgres-check');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGICAL = new Set(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity']);
// The stand-in relation the reader names (postgres-entries-read.js), replaced below by the prepared rows.
const FROM = ' FROM ' + SCHEMA + '."projection_records" WHERE ';
// Only a source this module prepared (validated and bounded) is accepted.
const PREPARED = new WeakSet();

// The validated source of one domain's projection reads: its typed rows as
// one JSON text, frozen before any asynchronous read; downstream plugins may
// mutate their decoded working documents without changing this source. A
// caller that reads the same documents many times (the evaluator's time-only
// cycles) prepares once and passes `prepared` instead of `documents`.
function prepare ({ documents, maxRows, maxBytes, memory = false } = {}) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Array.isArray(documents) || documents.length > maxRows) throw new TypeError('Projection read bound exceeded or unspecified');
  const seen = new Set();
  const encoded = documents.map(document => {
    const row = encodeDocument(document);
    const key = JSON.stringify([row.id_kind, row.doc._id]);
    if (seen.has(key)) throw new TypeError('Projection read contains duplicate typed identities');
    seen.add(key);
    return row;
  });
  const json = JSON.stringify(encoded);
  if (Buffer.byteLength(json) > maxBytes) throw new TypeError('Projection read byte bound exceeded');
  // memory: also the rows as PostgreSQL would return them, for in-process reads.
  const source = Object.freeze({ json, rows: encoded.length, maxRows, maxBytes,
    memory: memory ? memoryRead.rowsOf(JSON.parse(json)) : null });
  PREPARED.add(source);
  return source;
}

// An in-process source from rows already in their stored form ({ id_kind,
// doc }): the level window's documents, each parsed once from
// PostgreSQL's text, so already JSON values. They are not decoded, encoded or
// serialised again; rowsOf takes the frozen copy in jsonb key order that
// prepare's round trip produced or reuses an equal previously prepared
// document. The same refusals as prepare (bounds,
// duplicate typed identities) except the byte bound: the caller has
// already bounded a text that contains every one of these rows. The source
// answers in-process reads only (it has no text for the SQL path).
//
// known (the acquisition delta, with a resident window): a memo this module made (memo below), of the
// frozen documents already prepared for this caller; rowsOf hands such a row
// its prepared row without comparing it again.
const MEMOS = new WeakSet();
function memo () {
  const made = Object.freeze({ prepared: new WeakMap(), fitted: new WeakMap(), valid: new WeakMap(), mills: new WeakMap() });
  MEMOS.add(made);
  return made;
}
function prepareEncoded ({ rows, maxRows, maxBytes, previous, known } = {}) {
  if (known !== undefined && !MEMOS.has(known)) throw new TypeError('Projection read memo must be this module\'s');
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Array.isArray(rows) || rows.length > maxRows) throw new TypeError('Projection read bound exceeded or unspecified');
  // The same refusals either way. With a memo, duplicates are found by the
  // identity's own string and a mark per kind, without joining a key per row.
  const seen = known ? new Map() : new Set();
  for (const row of rows) {
    if (!validStoredId(row.id_kind, row.doc?._id)) throw new TypeError('Projection read requires stored typed rows');
    if (known) {
      const kind = 1 << ID_KINDS.indexOf(row.id_kind), kinds = seen.get(row.doc._id) || 0;
      if (kinds & kind) throw new TypeError('Projection read contains duplicate typed identities');
      seen.set(row.doc._id, kinds | kind);
      continue;
    }
    const key = row.id_kind + ':' + row.doc._id;
    if (seen.has(key)) throw new TypeError('Projection read contains duplicate typed identities');
    seen.add(key);
  }
  const memory = memoryRead.rowsOf(rows, PREPARED.has(previous) ? previous.memory : null, known ? known.prepared : undefined);
  const source = Object.freeze({ json: null, rows: rows.length, maxRows, maxBytes, memory });
  PREPARED.add(source);
  return source;
}

// memory: answer from the prepared source in process (projection-memory-read.js)
// instead of sending it through PostgreSQL; requires a source prepared with memory.
module.exports = function projectionRead ({ tenant, connection, logical, documents, prepared,
  maxRows, maxBytes, env, memory = false, totalOrder = false, documentSources, shareDocuments = false } = {}) {
  if ((typeof tenant !== 'string' || !UUID.test(tenant)) || !connection || typeof connection.query !== 'function' || !LOGICAL.has(logical)) {
    throw new TypeError('Projection reads require explicit tenant, read connection and clinical domain');
  }
  if (prepared !== undefined && (documents !== undefined || !PREPARED.has(prepared) ||
      prepared.maxRows !== maxRows || prepared.maxBytes !== maxBytes)) {
    throw new TypeError('Projection read requires documents or a source prepared under the same bounds');
  }
  if (memory && (!prepared || !prepared.memory || !totalOrder)) throw new TypeError('In-process projection reads require a source prepared with memory, read in total order');
  if (!memory && prepared && prepared.json === null) throw new TypeError('Projection source prepared from stored rows answers in-process reads only');
  const { json } = prepared || prepare({ documents, maxRows, maxBytes });
  const readConnection = {
    transaction () { throw new Error('Projection source is read-only'); },
    async query (text, values) {
      if (scope.requireTenant('projection read') !== tenant) throw new Error('Projection read tenant mismatch');
      if (typeof text !== 'string' || !text.startsWith('SELECT ') || text.split(FROM).length !== 2 ||
          text.includes('resend_order') || !Array.isArray(values)) {
        throw new Error('Projection source refuses an unexpected or natural-order query');
      }
      // Only substitute the reader's one validated FROM source. Filter, typed
      // identity, ordering, projection, limits and legacy translation stay in
      // postgres-entries-read / postgres-collection-intent, unchanged.
      const source = '(SELECT id_kind, doc, doc->>\'_id\' AS "_id" FROM jsonb_to_recordset($' +
        (values.length + 1) + '::jsonb) AS recovered(id_kind text, doc jsonb)) AS projection_source';
      return connection.query(text.replace(FROM, ' FROM ' + source + ' WHERE '), [...values, json]);
    }
  };
  const { storage } = collection({ connection: readConnection, table: 'projection_records', logical,
    env, source: 'v1/internal',
    ...(memory ? { reader: memoryRead({ rows: prepared.memory, legacyPatterns: true, dottedDomain: logical, documentSources, shareDocuments: shareDocuments === true }) } : {}) });
  return Object.freeze(Object.fromEntries(['findFiltered', 'findOne', 'findOneFilter', 'count'].map(name => [name, storage[name]])));
};
module.exports.prepare = prepare;
module.exports.prepareEncoded = prepareEncoded;
module.exports.memo = memo;
