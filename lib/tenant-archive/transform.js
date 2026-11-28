'use strict';

// The source document transform (2026-09-15 plan section 4.3): the write
// path's ObjectId -> 24-hex text and Date -> ISO text, extended to the BSON
// types the old scalarizeDoc recursed into as plain objects, which stored
// their wrapper's internals and left generated columns SQL NULL with no error.
//
//   ObjectId          24-hex text (a top-level _id keeps its kind)
//   Date              toISOString(); an invalid Date is refused
//   Int32, Double     the number
//   Long              the number when it is a safe integer; otherwise refused
//   Decimal128, Binary, Timestamp, MinKey, MaxKey, Code, BSONRegExp,
//   BSONSymbol, DBRef and any other BSON wrapper: refused
//   NaN, +-Infinity   refused (JSON has no form for them)
//   a key starting with `$` (an EJSON wrapper survived) or containing `.`
//   (BF-22, a decision rather than a default): refused
//
// Refused means the document is not loaded and is listed in the receipt by
// collection, _id, path and reason, never silently dropped or coerced. The
// value itself is never written anywhere (it may be clinical data).
const refusal = (path, reason) => Object.assign(new Error('TRANSFORM_REFUSED'), { refused: { path, reason } });

function bsonType (value) {
  return value && typeof value === 'object' && typeof value._bsontype === 'string' ? value._bsontype : null;
}

function scalar (value, path) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw refusal(path, 'non-finite number');
    return value;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw refusal(path, 'invalid Date');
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
    throw refusal(path, 'BSON ' + type);
  }
  if (Array.isArray(value)) return value.map((item, i) => scalar(item, path + '[' + i + ']'));
  if (typeof value === 'object') {
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) throw refusal(path, 'binary');
    const out = {};
    for (const key of Object.keys(value)) {
      if (key.startsWith('$')) throw refusal(path + '.' + key, '$-prefixed key');
      if (key.includes('.')) throw refusal(path ? path + '[' + JSON.stringify(key) + ']' : JSON.stringify(key), 'dotted key');
      if (value[key] === undefined) continue;
      out[key] = scalar(value[key], path ? path + '.' + key : key);
    }
    return out;
  }
  throw refusal(path, typeof value);
}

// transform(doc) -> { doc } | { refused: { path, reason } }. The returned doc
// keeps an ObjectId _id as an ObjectId so postgres-identity records its kind.
function transform (source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { refused: { path: '', reason: 'not a document' } };
  const id = source._id;
  const idType = bsonType(id);
  if (!((typeof id === 'string' && id.length) || idType === 'ObjectId' || idType === 'ObjectID')) {
    return { refused: { path: '_id', reason: 'non-string, non-ObjectId _id' } };
  }
  try {
    const rest = { ...source };
    delete rest._id;
    return { doc: { _id: id, ...scalar(rest, '') } };
  } catch (error) {
    if (error.refused) return { refused: error.refused };
    throw error;
  }
}

function idText (id) {
  return typeof id === 'string' ? id : id && typeof id.toHexString === 'function' ? id.toHexString() : String(id);
}

module.exports = { transform, idText };
