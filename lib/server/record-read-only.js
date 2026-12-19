'use strict';

// A record stored with `isReadOnly: true` (or the `readOnly` / `readonly`
// spellings) is read-only: no write may change or remove it. API v3 PUT,
// PATCH and DELETE answer 422 for one (lib/api3/generic/update/validate.js,
// lib/api3/generic/delete/operation.js); the socket's dbUpdate,
// dbUpdateUnset and dbRemove refuse it in the write step
// (lib/storage/write-intent.js, readOnly: 'refuse'). Both ask this module.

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

module.exports = {
  FIELDS: FIELDS,
  READ_ONLY_MESSAGE: READ_ONLY_MESSAGE,
  isReadOnly: isReadOnly,
  readOnlyClause: readOnlyClause
};
