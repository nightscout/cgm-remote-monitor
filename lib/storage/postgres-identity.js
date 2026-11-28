'use strict';

const { ObjectId } = require('mongodb');
const HEX = /^[0-9a-f]{24}$/;
const ID_KINDS = Object.freeze(['string', 'objectid', 'number']);
const ID_TAGS = Object.freeze({ string: 0, objectid: 1, number: 2 });
const ID_KIND_RANK = Object.freeze({ number: 0, string: 1, objectid: 2 });
const ID_KIND_ORDER = "CASE id_kind WHEN 'number' THEN 0 WHEN 'string' THEN 1 ELSE 2 END";

function documentId (doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new TypeError('PostgreSQL identity requires a document');
  }
  return doc._id;
}

// Keep the BSON kind outside JSONB: ObjectId.toJSON() and the corresponding
// string are identical JSON, but current lookup/delete rules distinguish them.
function encodeDocument (doc) {
  const id = documentId(doc);
  if (typeof id === 'string' && id.length) {
    return { id_kind: 'string', doc: { ...doc } };
  }
  if (typeof id === 'number' && Number.isFinite(id)) {
    return { id_kind: 'number', doc: { ...doc, _id: String(id) } };
  }
  if (id && id._bsontype === 'ObjectId' && typeof id.toHexString === 'function') {
    const hex = id.toHexString();
    if (typeof hex === 'string' && HEX.test(hex)) {
      return { id_kind: 'objectid', doc: { ...doc, _id: hex } };
    }
  }
  throw new TypeError('PostgreSQL identity requires a nonempty string, finite number, or ObjectId _id');
}

function validStoredId (kind, id) {
  if (typeof id !== 'string' || !id.length) return false;
  if (kind === 'string') return true;
  if (kind === 'objectid') return HEX.test(id);
  if (kind === 'number') {
    const n = Number(id);
    return Number.isFinite(n) && String(n) === id;
  }
  return false;
}

function decodeDocument (row) {
  const id = documentId(row && row.doc);
  if (!validStoredId(row.id_kind, id)) throw new TypeError('PostgreSQL stored identity kind or encoding is invalid');
  if (row.id_kind === 'string') return { ...row.doc };
  return { ...row.doc, _id: row.id_kind === 'number' ? Number(id) : new ObjectId(id) };
}

function packId (kind, id) {
  if (!validStoredId(kind, id)) throw new TypeError('Invalid tagged ID');
  if (!id.isWellFormed()) throw new TypeError('String ID requires valid Unicode');
  return Buffer.concat([Buffer.from([ID_TAGS[kind]]), Buffer.from(id, kind === 'objectid' ? 'hex' : 'utf8')]);
}

function unpackId (value) {
  if (!Buffer.isBuffer(value) || value.length < 2) throw new TypeError('Invalid tagged ID');
  const bytes = value.subarray(1), id_kind = ID_KINDS[value[0]];
  const id = bytes.toString(id_kind === 'objectid' ? 'hex' : 'utf8');
  if (validStoredId(id_kind, id) && Buffer.from(id, id_kind === 'objectid' ? 'hex' : 'utf8').equals(bytes)) {
    return { id_kind, id };
  }
  throw new TypeError('Invalid tagged ID');
}

// The database checks syntax and a finite binary64 range before an insert.
// Application codecs also enforce the unique round-trippable JS spelling.
function numericIdCheck (id) {
  return `CASE WHEN ${id} ~ '^-?(0|[1-9][0-9]{0,20})([.][0-9]{0,23}[1-9])?(e[+-][1-9][0-9]{0,2})?$'
      THEN ${id} = '0' OR abs((${id})::numeric) BETWEEN 5e-324 AND 1.7976931348623157e308
      ELSE false END`;
}

function taggedIdSql (kind, id) {
  return `CASE ${kind} WHEN 'objectid' THEN '\\x01'::bytea || decode(${id},'hex')
    WHEN 'number' THEN '\\x02'::bytea || convert_to(${id},'UTF8')
    ELSE '\\x00'::bytea || convert_to(${id},'UTF8') END`;
}

module.exports = { encodeDocument, decodeDocument, validStoredId, packId, unpackId, ID_KINDS, ID_TAGS, ID_KIND_RANK, ID_KIND_ORDER,
  numericIdCheck, taggedIdSql };
