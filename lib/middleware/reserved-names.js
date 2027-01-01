'use strict';

// Reserved object names are never field names. A query or body key with one
// of these names is dropped, at any depth, before a handler reads it, as the
// query parser already drops __proto__; a path segment with one of them is
// refused with 400, because it names no collection, record or field.
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

function isReservedName (name) {
  return RESERVED.has(name);
}

// Removes every own key with a reserved name from a parsed value, in place,
// and returns the value.
function dropReservedKeys (value) {
  const pending = [value];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || Buffer.isBuffer(node)) continue;
    for (const key of Object.keys(node)) {
      if (isReservedName(key)) {
        delete node[key];
      } else {
        pending.push(node[key]);
      }
    }
  }
  return value;
}

function hasReservedSegment (path) {
  return String(path || '').split('/').some(function (segment) {
    let name = segment;
    try { name = decodeURIComponent(segment); } catch { /* the segment as sent */ }
    return isReservedName(name);
  });
}

module.exports = { isReservedName, dropReservedKeys, hasReservedSegment };
