'use strict';

const { createVaultTransit } = require('../../secrets/vault-transit');
const { tokenFilePath, tokenFileReader } = require('../../secrets/vault-token-source');
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// Optional, operator-supplied secrets capability. No secret bytes live in JSON.
module.exports = function ownerCredentialConfig (value, source, existing, invalid = () => {
  throw new TypeError('Invalid explicit owner credential configuration');
}) {
  if (value === undefined) return undefined;
  if (!exact(value, ['connectionEnv', 'vault', 'tenants']) ||
      !exact(value.vault, ['address', 'mount', 'allowInsecureLoopback']) ||
      typeof value.vault.allowInsecureLoopback !== 'boolean' ||
      typeof value.connectionEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(value.connectionEnv) ||
      typeof source[value.connectionEnv] !== 'string' || !source[value.connectionEnv].trim()) invalid();
  const connectionString = source[value.connectionEnv];
  let url;
  try { url = new URL(connectionString); } catch { invalid(); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password ||
      !url.pathname.slice(1) || url.hash || [...url.searchParams.keys()].some(key => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1 ||
      url.search && !['disable', 'verify-full'].includes(url.searchParams.get('sslmode'))) invalid();
  for (const address of existing.existingConnections) {
    const other = new URL(address);
    if (url.hostname !== other.hostname || url.port !== other.port || url.pathname !== other.pathname) invalid();
  }
  if (!Array.isArray(value.tenants) || value.tenants.length !== existing.tenants.length) invalid();
  const providers = new Map(), keys = new Set(), references = new Set();
  for (const tenant of value.tenants) {
    // Exactly one credential source per tenant: tokenEnv (environment reference resolved
    // here) or tokenFile (a Vault Agent sink read at every call). `exact` refuses both/neither.
    const sink = tenant && Object.getPrototypeOf(tenant) === Object.prototype && Object.hasOwn(tenant, 'tokenFile');
    if (!exact(tenant, ['id', sink ? 'tokenFile' : 'tokenEnv', 'encryptionKey']) ||
        !existing.tenants.includes(tenant.id) || providers.has(tenant.id) || keys.has(tenant.encryptionKey)) invalid();
    let getToken;
    if (sink) {
      getToken = tokenFileReader(tokenFilePath(tenant.tokenFile, invalid));
    } else {
      if (typeof tenant.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(tenant.tokenEnv) ||
          references.has(tenant.tokenEnv) || typeof source[tenant.tokenEnv] !== 'string' || !source[tenant.tokenEnv]) invalid();
      const tokenEnv = tenant.tokenEnv;
      references.add(tokenEnv);
      getToken = async () => source[tokenEnv];
    }
    keys.add(tenant.encryptionKey);
    try {
      providers.set(tenant.id, createVaultTransit({ ...value.vault, encryptionKey: tenant.encryptionKey, getToken }));
    } catch { invalid(); }
  }
  return { connectionString, providers, consumer: existing.consumer,
    legacyConnectionString: existing.legacyConnectionString };
};
