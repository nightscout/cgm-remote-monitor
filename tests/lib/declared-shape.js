'use strict';

// Fixture documents that a supported write could store (declared-types-trusted):
// no array or object in a top-level declared single-value field.
const { singleValue } = require('../../lib/server/clinical-fields');

function storable (doc) {
  return Object.entries(doc).every(([field, value]) =>
    !singleValue(field) || field === '_id' || value === null || typeof value !== 'object');
}

module.exports = { storable };
