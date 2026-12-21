'use strict';

// Operator selection of the activity reader: `{ connectionEnv }`.
// The connection string is read from the named environment variable; it is
// never carried in the configuration document.
const ENV = /^[A-Z][A-Z0-9_]{0,127}$/;

function parse (value, source, { invalid } = {}) {
  if (typeof invalid !== 'function') throw new TypeError('Activity configuration refusal required');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).join(',') !== 'connectionEnv' ||
      typeof value.connectionEnv !== 'string' || !ENV.test(value.connectionEnv)) invalid();
  if (source === undefined) return Object.freeze({ connectionEnv: value.connectionEnv });
  if (typeof source[value.connectionEnv] !== 'string' || !source[value.connectionEnv]) invalid();
  return Object.freeze({ connectionEnv: value.connectionEnv, connectionString: source[value.connectionEnv] });
}

module.exports = { parse };
