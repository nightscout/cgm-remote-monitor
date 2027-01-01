'use strict';

function refusal () {
  const error = new TypeError('Nested filters require scalar equality on a dotted document field');
  error.name = 'MongoQueryValidationError';
  error.status = error.statusCode = 400;
  return error;
}

// Mongo traverses only objects in an intermediate array. A missing member on
// an object can match null, while an empty array or scalar array element
// contributes no path. Preserve JSON null separately from a missing member.
function matches (document, parts, missing, equal) {
  let values = [document];
  for (const part of parts) {
    const next = [];
    function member (obj) { return obj && typeof obj === 'object' && Object.hasOwn(obj, part) ? obj[part] : missing; }
    for (const value of values) {
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item === 'object' && !Array.isArray(item)) next.push(member(item));
      } else next.push(member(value));
    }
    values = next;
  }
  return values.some(equal);
}

// Both the path and operand are bound parameters. A fixed recursive statement
// traverses the requested depth without building a join or JSONPath program
// from client input. Its work stays inside the selected tenant's document.
function sql (source, parts, predicate) {
  return `EXISTS (WITH RECURSIVE path(depth, value) AS (
    SELECT 0, ${source} UNION ALL
    SELECT path.depth + 1, child.v->(${parts}::text[])[path.depth + 1]
    FROM path CROSS JOIN LATERAL (
      SELECT path.value AS v WHERE jsonb_typeof(path.value) IS DISTINCT FROM 'array'
      UNION ALL SELECT item FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(path.value)='array' THEN path.value ELSE '[]'::jsonb END) AS items(item)
      WHERE jsonb_typeof(item)='object'
    ) child WHERE path.depth < cardinality(${parts}::text[])
  ) SELECT FROM path WHERE depth=cardinality(${parts}::text[]) AND ${predicate})`;
}

module.exports = { refusal, matches, sql };
