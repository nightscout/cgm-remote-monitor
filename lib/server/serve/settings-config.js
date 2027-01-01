'use strict';

// Optional serving composition only: the settings connection, on the database
// the role serves from.
module.exports = function settingsConfig (value, source, existing, { invalid }) {
  if (value === undefined) return undefined;
  const exact = (input, keys) => input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
  if (!exact(value, ['connectionEnv']) ||
      typeof value.connectionEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(value.connectionEnv) ||
      typeof source[value.connectionEnv] !== 'string' || !source[value.connectionEnv].trim()) invalid();
  const connectionString = source[value.connectionEnv];
  let url;
  try { url = new URL(connectionString); } catch { invalid(); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password ||
      !url.pathname.slice(1) || url.hash || [...url.searchParams.keys()].some(key => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1 ||
      url.search && !['disable', 'verify-full'].includes(url.searchParams.get('sslmode'))) invalid();
  for (const address of existing.connections) {
    const other = new URL(address);
    if (url.hostname !== other.hostname || url.port !== other.port || url.pathname !== other.pathname) invalid();
  }
  return { connectionString };
};
