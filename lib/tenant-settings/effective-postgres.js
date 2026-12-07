'use strict';

// Decision trusted-worker-performance-boundary (clarified 2026-11-17): no
// integrity screen runs inside a tenant read or is triggered by one. The
// strict owner screens at open and check(). The serving API completes its own
// admission before opening this capability, including after a failed read.
// A read is one READ ONLY snapshot and its value.
const connect = require('../storage/postgres-connection');
const scope = require('../storage/tenant-scope');
const { SCHEMA, connectionOptions, inspect } = require('../migrations/postgres-check');
const { MigrationError } = require('../migrations/error');
const readinessCheck = require('./readiness-check');
const PostgresCleanupError = require('../storage/postgres-cleanup-error');
const { resolveEffectiveSettings } = require('./component');
const failure = code => Object.assign(new Error(code), { code });

// Presentation-only read capability: never supplies a storage/write environment,
// owner actor or credential authority. Both inputs come from one SQL snapshot.
// Pool size and the request failure bound (connect, statement and driver
// timeouts) come from the serving role's pool configuration (NS_POOL_<ROLE>_MAX,
// NS_POOL_<ROLE>_CONNECT_TIMEOUT_MS; the api role's by default).
module.exports = async function effectiveSettings ({ connectionString }, { roleAdmitted = false, pool = require('../server/serve/pool-config').pool('api') } = {}) {
  if (!Number.isSafeInteger(pool?.max) || pool.max < 1 || !Number.isSafeInteger(pool.connectionTimeoutMillis) || pool.connectionTimeoutMillis < 1) {
    throw new TypeError('Explicit settings read pool required');
  }
  const bound = pool.connectionTimeoutMillis;
  if (scope.getTenancyMode() !== 'multi') throw new TypeError('Explicit multi mode required');
  // The same explicit URL/SSL/PG-default contract as public migration checks.
  connectionOptions(connectionString);
  const settings = SCHEMA + '.tenant_settings';
  const policy = SCHEMA + '.tenant_operator_policy';
  async function screen (query) {
    await readinessCheck(query);
    if (!(await inspect(query)).current) throw new MigrationError('MIG_STALE', 'schema is stale; an operator must run migrate up');
  }
  const connection = await connect({ connectionString, direct: true, displaySettings: true,
    max: pool.max, connectionTimeoutMillis: bound, statement_timeout: bound, query_timeout: bound,
    application_name: 'nightscout-display-settings' });
  // Each screen SELECT runs in its own READ ONLY transaction on this pool,
  // so the screen checks the same endpoint and identity the reads use.
  // The API supplies this option after its role readiness checks pass;
  // admin and other owners retain the strict constructor and owner check.
  const check = () => roleAdmitted === true ? Promise.resolve() : screen((text, values) => connection.readOnly(text, values));
  // Strict startup fails fast: an unsafe or stale store yields no capability.
  try { await check(); }
  catch (error) {
    try { await connection.end(); } catch (cleanupError) { throw new PostgresCleanupError(error, cleanupError); }
    throw error;
  }
  return Object.freeze({
    // Tenant scope, the operation-window guard and READ ONLY are enforced by
    // readOnlySnapshot; the read itself sends only the value SELECT.
    async read (tenant, { signal } = {}) {
      if (typeof tenant !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenant)) throw new TypeError('Canonical settings tenant required');
      signal?.throwIfAborted();
      return connection.readOnlySnapshot(tenant, async ({ query }) => {
        const row = (await query(`SELECT s.version,s.values,s.environment,p.generation,p.policy FROM ${settings} s
          JOIN ${policy} p ON p.tenant_id=s.tenant_id WHERE s.tenant_id=$1`, [tenant])).rows[0];
        if (!row) throw failure('SETTINGS_POLICY_UNAVAILABLE');
        return resolveEffectiveSettings({ version: row.version, values: row.values, environment: row.environment }, { ...row.policy, generation: row.generation });
      });
    },
    // The owner's readiness/recovery screen, outside any tenant read.
    check,
    close () { return connection.end(); }
  });
};
