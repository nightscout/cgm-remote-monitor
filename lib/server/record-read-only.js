'use strict';

// A record stored with `isReadOnly: true` (or the `readOnly` / `readonly`
// spellings) is read-only: no write may change or remove it. The flag is
// read from the STORED record only: a client that sends `isReadOnly: false`
// on every write (AndroidAPS does) changes nothing. API v3 answers 422 for a
// write that reaches one (lib/api3/generic/update/validate.js,
// lib/api3/generic/delete/operation.js); every write through the write step
// is held to it there (lib/storage/write-intent.js, the read-only guard):
// creates, edits and deletes by id are refused, and a delete by query passes
// it by. All of them ask this module.

const apiConst = require('../api3/const.json');

const FIELDS = Object.freeze(['isReadOnly', 'readOnly', 'readonly']);

// API v3's wording for the refusal, shared by every path that refuses.
const READ_ONLY_MESSAGE = apiConst.MSG.HTTP_422_READONLY_MODIFICATION;

function isReadOnly (doc) {
  return !!doc && FIELDS.some(function (field) { return doc[field] === true; });
}

// The query clause for read-only records, the same test as isReadOnly.
function readOnlyClause ( ) {
  return { $or: FIELDS.map(function (field) { return { [field]: true }; }) };
}

// The query clause for records that are not read-only (a delete by query
// passes read-only records by).
function notReadOnlyClause ( ) {
  return { $and: FIELDS.map(function (field) { return { [field]: { $ne: true } }; }) };
}

// A projection of the _id and what isReadOnly reads.
const ID_PROJECTION = Object.freeze({ _id: 1, isReadOnly: 1, readOnly: 1, readonly: 1 });

module.exports = {
  FIELDS: FIELDS,
  ID_PROJECTION: ID_PROJECTION,
  notReadOnlyClause: notReadOnlyClause,
  READ_ONLY_MESSAGE: READ_ONLY_MESSAGE,
  isReadOnly: isReadOnly,
  readOnlyClause: readOnlyClause
};
