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

// A delete by query passes read-only records by (the guard's exclude mode):
// its filter is { $and: [<the delete's filter>, { $and: [{ isReadOnly: { $ne:
// true } }, ...] }] }. The suites that pin a delete's exact calls compare the
// delete's own filter: this answers it, and any other filter as it is.
function isNotReadOnlyClause (clause) {
  return Boolean(clause) && Array.isArray(clause.$and) && clause.$and.length === FIELDS.length
    && clause.$and.every(function (part, index) {
      return Object.keys(part).length === 1 && part[FIELDS[index]] && part[FIELDS[index]].$ne === true;
    });
}

function withoutReadOnlyExclusion (filter) {
  if (filter && Array.isArray(filter.$and) && filter.$and.length === 2 && isNotReadOnlyClause(filter.$and[1])) {
    return filter.$and[0];
  }
  if (filter && Array.isArray(filter.$and)) {
    const parts = filter.$and.map(withoutReadOnlyExclusion);
    if (parts.some(function (part, index) { return part !== filter.$and[index]; })) {
      return Object.assign({ }, filter, { $and: parts });
    }
  }
  return filter;
}

// The write's own filter also carries the guard's condition (BF-250, atomic
// guard: lib/storage/write-intent.js withNotReadOnly): `{ isReadOnly: { $ne:
// true } }` for each flag spelling, as keys of the driver filter or as `ne`
// nodes of the AST. The suites that pin exact calls compare the write's own
// filter: this answers any call argument (a filter, an operation list, a
// document) with that condition left out and everything else as it is.
function isConditionValue (value) {
  return Boolean(value) && typeof value === 'object' && Object.keys(value).length === 1 && value.$ne === true;
}

function isConditionNode (node) {
  return Boolean(node) && node.op === 'ne' && node.value === true && FIELDS.indexOf(node.field) > -1;
}

function withoutReadOnlyCondition (value) {
  if (Array.isArray(value)) {
    const mapped = value.map(withoutReadOnlyCondition);
    return mapped.some(function (part, index) { return part !== value[index]; }) ? mapped : value;
  }
  if (!value || typeof value !== 'object') return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  if (value.op === 'and' && Array.isArray(value.nodes) && value.nodes.some(isConditionNode)) {
    const nodes = value.nodes.filter(function (node) { return !isConditionNode(node); }).map(withoutReadOnlyCondition);
    return nodes.length === 1 && !value.explicit ? nodes[0] : Object.assign({ }, value, { nodes: nodes });
  }
  let changed = false;
  const out = { };
  Object.keys(value).forEach(function (key) {
    if (FIELDS.indexOf(key) > -1 && isConditionValue(value[key])) { changed = true; return; }
    out[key] = withoutReadOnlyCondition(value[key]);
    if (out[key] !== value[key]) changed = true;
  });
  return changed ? out : value;
}

module.exports = { isReadOnlyRead, withoutReadOnlyExclusion: function (filter) {
  return withoutReadOnlyCondition(withoutReadOnlyExclusion(filter));
}, withoutReadOnlyCondition };
