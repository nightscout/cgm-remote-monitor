'use strict';

const { ObjectId } = require('mongodb');
const HEX = /^[0-9a-f]{24}$/;
// id-kind-number-removed: no numeric kind in any multitenant catalogue. The
// string kind stays for profile, food, activity and settings until round 4;
// entries, treatments and device status hold ObjectIds only (record-identity-parity).
const ID_KINDS = Object.freeze(['string', 'objectid']);
const ID_KIND_RANK = Object.freeze({ string: 0, objectid: 1 });
const ID_KIND_ORDER = "CASE id_kind WHEN 'string' THEN 0 ELSE 1 END";

// The refusal the archive transform already uses (lib/tenant-archive/transform.js identity()).
function identityUnsupported (message) {
  return Object.assign(new TypeError(message), { code: 'IDENTITY_UNSUPPORTED', unsupported: true });
}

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
  if (id && id._bsontype === 'ObjectId' && typeof id.toHexString === 'function') {
    const hex = id.toHexString();
    if (typeof hex === 'string' && HEX.test(hex)) {
      return { id_kind: 'objectid', doc: { ...doc, _id: hex } };
    }
  }
  throw identityUnsupported('PostgreSQL identity requires a nonempty string or ObjectId _id');
}

function validStoredId (kind, id) {
  if (typeof id !== 'string' || !id.length) return false;
  if (kind === 'string') return true;
  if (kind === 'objectid') return HEX.test(id);
  return false;
}

function decodeDocument (row) {
  const id = documentId(row && row.doc);
  if (!validStoredId(row.id_kind, id)) throw new TypeError('PostgreSQL stored identity kind or encoding is invalid');
  if (row.id_kind === 'string') return { ...row.doc };
  return { ...row.doc, _id: new ObjectId(id) };
}

// The 12-byte physical key of entries, treatments and device status.
function objectIdBytes (id) {
  if (id && id._bsontype === 'ObjectId' && typeof id.toHexString === 'function') {
    const hex = id.toHexString();
    if (HEX.test(hex)) return Buffer.from(hex, 'hex');
  }
  throw identityUnsupported('ObjectId _id required');
}

function objectIdOf (value) {
  if (!Buffer.isBuffer(value) || value.length !== 12) throw new TypeError('Invalid stored ObjectId');
  return new ObjectId(value.toString('hex'));
}

module.exports = { encodeDocument, decodeDocument, validStoredId, objectIdBytes, objectIdOf, identityUnsupported,
  ID_KINDS, ID_KIND_RANK, ID_KIND_ORDER };
