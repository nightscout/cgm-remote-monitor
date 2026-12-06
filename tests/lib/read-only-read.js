'use strict';

// The write step's read-only read (BF-250, lib/storage/write-intent.js
// refuseReadOnly): a read whose filter is { $and: [<the write's match>,
// { $or: [{ isReadOnly: true }, { readOnly: true }, { readonly: true }] }] },
// in the driver's spelling or in the storage interface's AST
// (lib/server/storage-reads.js toFilter).
//
// The suites that compare a socket write with its frozen copy, or pin the
// exact calls a write makes, predate BF-250: the read is new, and on their
// records (none read-only) it finds nothing and changes nothing else. Their
// fakes answer it with no records and leave it out of the calls they compare,
// as they do the on-deleted read (tests/lib/on-deleted-read.js);
// tests/websocket.read-only.test.js pins the refusal when it finds one.
const FIELDS = require('../../lib/server/record-read-only').FIELDS;

function isReadOnlyClause (clause) {
  return Boolean(clause) && Array.isArray(clause.$or) && clause.$or.length === FIELDS.length
    && clause.$or.every(function (part, index) {
      return Object.keys(part).length === 1 && part[FIELDS[index]] === true;
    });
}

function isReadOnlyNode (node) {
  return Boolean(node) && node.op === 'or' && Array.isArray(node.nodes) && node.nodes.length === FIELDS.length
    && node.nodes.every(function (part, index) {
      return part.op === 'eq' && part.field === FIELDS[index] && part.value === true;
    });
}

function isReadOnlyRead (filter) {
  if (!filter || typeof filter !== 'object') return false;
  if (Array.isArray(filter.$and)) {
    return filter.$and.length === 2 && isReadOnlyClause(filter.$and[1]);
  }
  if (filter.op === 'and' && Array.isArray(filter.nodes)) {
    return filter.nodes.length === 2 && isReadOnlyNode(filter.nodes[1]);
  }
  return false;
}

module.exports = { isReadOnlyRead };
