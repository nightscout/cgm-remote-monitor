'use strict';

const clinicalFields = require('../server/clinical-fields');

function refusal (path, reason, detail = {}) {
  return Object.assign(new Error('TRANSFORM_REFUSED'), { refused: { path, reason, ...detail } });
}

function bsonType (value) {
  if (!value || typeof value !== 'object') return null;
  const proto = Object.getPrototypeOf(value);
  // A BSON document or a JSON projection can contain a literal _bsontype key.
  return proto && proto !== Object.prototype && typeof value._bsontype === 'string' ? value._bsontype : null;
}

function binaryRefusal (path, subtype) {
  return refusal(path, 'BSON Binary', {
    code: 'BSON_BINARY_UNSUPPORTED', bsonType: 'Binary', ...(Number.isInteger(subtype) ? { subtype } : {})
  });
}

function scalar (value, path) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw refusal(path, 'non-finite number');
    return value;
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw refusal(path, 'invalid Date');
    return value.toISOString();
  }
  const type = bsonType(value);
  if (type) {
    if (type === 'ObjectId' || type === 'ObjectID') return value.toHexString();
    if (type === 'Int32' || type === 'Double') return scalar(Number(value.valueOf()), path);
    if (type === 'Long') {
      const n = value.toNumber();
      if (!Number.isSafeInteger(n) || value.toString() !== String(n)) throw refusal(path, 'Long outside the safe integer range');
      return n;
    }
    if (type === 'Binary') throw binaryRefusal(path, value.sub_type);
    throw refusal(path, 'BSON ' + type);
  }
  if (Array.isArray(value)) return value.map((item, i) => scalar(item, path + '[' + i + ']'));
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) throw binaryRefusal(path, Buffer.isBuffer(value) ? 0 : undefined);
  if (value instanceof RegExp) throw refusal(path, 'BSON BSONRegExp');
  if (typeof value === 'object') {
    const out = Object.create(null);
    for (const key of Object.keys(value)) {
      if (key.startsWith('$')) throw refusal(path + '.' + key, '$-prefixed key');
      if (key.includes('.')) throw refusal(path ? path + '[' + JSON.stringify(key) + ']' : JSON.stringify(key), 'dotted key');
      if (value[key] === undefined) continue;
      out[key] = scalar(value[key], path ? path + '.' + key : key);
    }
    return { ...out };
  }
  throw refusal(path, typeof value);
}

function clinicalValue (value, field) {
  if (field === 'date' && value instanceof Date) return scalar(value.getTime(), field);
  return scalar(value, field);
}

function adjudicate (doc, collection) {
  const [problem] = clinicalFields.normalize(doc, collection, { transfer: true });
  if (problem) throw refusal(problem.field, problem.message, { code: 'CLINICAL_FIELD_UNSUPPORTED' });
}

// The repair selector needs only the fields that can identify an instant. An
// unsupported value elsewhere in an out-of-window document needn't abort repair.
function sourceInstant (source, collection, field) {
  if (!source || typeof source !== 'object') return null;
  const values = {};
  const names = collection === 'entries' ? ['date', 'dateString'] : [field];
  try {
    for (const name of names) if (source[name] !== undefined) values[name] = clinicalValue(source[name], name);
    adjudicate(values, collection);
  } catch (error) {
    if (error.refused) return null;
    throw error;
  }
  const value = values[field];
  const ms = field === 'date' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function identity (id) {
  const type = bsonType(id);
  if (type === 'ObjectId' || type === 'ObjectID') return id;
  if (typeof id === 'string' && id.length) return id;
  if (typeof id === 'number' || type === 'Int32' || type === 'Double' || type === 'Long') {
    return scalar(id, '_id');
  }
  if (type === 'Binary' || Buffer.isBuffer(id)) throw binaryRefusal('_id', Buffer.isBuffer(id) ? 0 : id.sub_type);
  throw refusal('_id', 'unsupported physical identity', { code: 'IDENTITY_UNSUPPORTED' });
}

// A logical identifier is part of the document. Physical identity is carried
// through separately, before JSON serialization can lose the originating kind.
function transform (source, { collection } = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { refused: { path: '', reason: 'not a document' } };
  try {
    const id = identity(source._id);
    const rest = { ...source };
    delete rest._id;
    if (collection === 'entries' && rest.date instanceof Date) rest.date = clinicalValue(rest.date, 'date');
    const doc = scalar(rest, '');
    if (collection) adjudicate(doc, collection);
    return { doc: { _id: id, ...doc } };
  } catch (error) {
    if (error.refused) return { refused: error.refused };
    throw error;
  }
}

function sourceIdKind (id) {
  return bsonType(id) || (id === null ? 'null' : typeof id);
}

function describeId (id) {
  const type = bsonType(id);
  if (type === 'ObjectId' || type === 'ObjectID') return { _id: id.toHexString(), idKind: 'objectid' };
  if (typeof id === 'string') return { _id: id, idKind: 'string' };
  if (typeof id === 'number' || ['Int32', 'Double', 'Long'].includes(type)) {
    return { _id: String(id), idKind: 'number', ...(type ? { idBsonType: type } : {}) };
  }
  return { _id: null, idKind: type || 'unknown' };
}

module.exports = { transform, sourceInstant, sourceIdKind, describeId };
