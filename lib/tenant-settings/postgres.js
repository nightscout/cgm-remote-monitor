'use strict';

const postgresConnection = require('../storage/postgres-connection');
const scope = require('../storage/tenant-scope');
const lockTenantPolicy = require('../operator-policy/fence');

function failure (code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

module.exports = async function createPostgresTenantSettings ({ connectionString, namespace, policyNamespace, configurationAuthorityNamespace, pending }) {
  // Writer-driven input (lib/writer-driven): {table, consumer, hint}. A settings
  // write marks the evaluator work row pending (source settings) in its own
  // transaction; after COMMIT a disposable hint wakes the owning evaluator.
  if (pending !== undefined && (!pending || typeof pending.table !== 'string' || typeof pending.consumer !== 'string' ||
      (pending.hint !== undefined && typeof pending.hint !== 'function'))) throw new TypeError('Explicit evaluator pending binding required');
  if (scope.getTenancyMode() !== 'multi' || typeof namespace !== 'string' ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(namespace) || namespace === 'public' ||
      namespace.startsWith('pg_') || namespace === 'information_schema' ||
      typeof policyNamespace !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(policyNamespace) ||
      policyNamespace === 'public' || policyNamespace.startsWith('pg_') || policyNamespace === 'information_schema') {
    throw new TypeError('Settings require explicit multi mode and non-system settings and policy namespaces');
  }
  if (configurationAuthorityNamespace !== undefined &&
      (typeof configurationAuthorityNamespace !== 'string' ||
        !/^[a-z][a-z0-9_]{0,62}$/.test(configurationAuthorityNamespace) ||
        ['public', 'information_schema', namespace, policyNamespace].includes(configurationAuthorityNamespace) ||
        configurationAuthorityNamespace.startsWith('pg_'))) {
    throw new TypeError('Settings configuration authority requires a distinct non-system namespace');
  }
  let connection;
  try {
    connection = await postgresConnection({
      connectionString, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 5000,
      application_name: 'nightscout-tenant-settings'
    });
  } catch { throw failure('SETTINGS_STORE_UNAVAILABLE'); }
  const table = '"' + namespace + '".tenant_settings';
  const history = '"' + namespace + '".tenant_settings_history';
  const authorityTable = configurationAuthorityNamespace === undefined ? null
    : '"' + configurationAuthorityNamespace + '".tenant_owner_configuration_authority';
  const policyTable = '"' + policyNamespace + '".tenant_operator_policy';
  async function transaction (tenant, fn) {
    if (typeof tenant !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenant)) {
      throw new TypeError('Settings require a canonical UUID tenant');
    }
    try {
      return await connection.withTenant(tenant, async () => {
        await connection.query("SET LOCAL synchronous_commit = 'on'");
        return fn();
      });
    } catch (error) {
      if (error.code === 'POLICY_GENERATION_CONFLICT' || error.code === 'SETTINGS_FORBIDDEN') throw error;
      throw failure('SETTINGS_STORE_UNAVAILABLE');
    }
  }
  // The login and the ledgers are checked at tenant-admin start (owner-preview readiness, contracts C6(1)).
  async function fence (tenant, generation) {
    await lockTenantPolicy(connection, tenant);
    const result = await connection.query('SELECT generation FROM ' + policyTable +
      ' WHERE tenant_id = $1', [tenant]);
    if (!result.rows[0] || result.rows[0].generation !== generation) {
      throw failure('POLICY_GENERATION_CONFLICT');
    }
  }
  function actorIdentity (actor) {
    if (!actor || ['principal', 'consumer'].some(key => typeof actor[key] !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(actor[key]))) throw new TypeError('Invalid authenticated settings actor');
  }
  async function configurationAuthority (actor, locked) {
    actorIdentity(actor);
    const result = await connection.query('SELECT active, can_configure FROM ' + authorityTable +
      ' WHERE tenant_id=$1 AND principal=$2 AND consumer=$3' + (locked ? ' FOR SHARE' : ''),
    [actor.tenant, actor.principal, actor.consumer]);
    const row = result.rows[0];
    return row ? Object.freeze({ active: row.active === true, canConfigure: row.can_configure === true }) : undefined;
  }
  return Object.freeze({
    ...(authorityTable ? { currentConfigurationAuthority (actor) {
      actorIdentity(actor);
      return transaction(actor.tenant, () => configurationAuthority(actor, false));
    } } : {}),
    async read (tenant) {
      return transaction(tenant, async () => (await connection.query(
        'SELECT version, values FROM ' + table + ' WHERE tenant_id = $1', [tenant])).rows[0]);
    },
    async history (tenant, target) {
      return transaction(tenant, async () => (await connection.query(
        'SELECT version, values FROM ' + history + ' WHERE tenant_id = $1 AND version = $2', [tenant, target])).rows[0]);
    },
    async write (actor, expectedVersion, values, operation, restoredFrom, policyGeneration) {
      const written = await transaction(actor.tenant, async () => {
        if (authorityTable) {
          const authority = await configurationAuthority(actor, true);
          if (!authority || !authority.active || !authority.canConfigure) throw failure('SETTINGS_FORBIDDEN');
        }
        await fence(actor.tenant, policyGeneration);
        const result = expectedVersion === 0
          ? await connection.query('INSERT INTO ' + table +
            ' (tenant_id, version, values) VALUES ($1,1,$2) ON CONFLICT DO NOTHING RETURNING version, values',
          [actor.tenant, JSON.stringify(values)])
          : await connection.query('UPDATE ' + table +
            ' SET version = version + 1, values = $3 WHERE tenant_id = $1 AND version = $2 RETURNING version, values',
          [actor.tenant, expectedVersion, JSON.stringify(values)]);
        const state = result.rows[0];
        if (!state) return undefined;
        await connection.query('INSERT INTO ' + history +
          ' (tenant_id,version,values,principal,consumer,operation,event_time,restored_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [actor.tenant, state.version, JSON.stringify(values), actor.principal, actor.consumer, operation,
          Date.now(), restoredFrom === undefined ? null : restoredFrom]);
        if (pending) await require('../writer-driven').mark((text, params) => connection.query(text, params), pending, actor.tenant, { source: 'settings' });
        return state;
      });
      if (written && pending?.hint) { try { pending.hint(actor.tenant); } catch { /* the sweep recovers a lost hint */ } }
      return written;
    },
    async close () {
      try { await connection.end(); } catch { throw failure('SETTINGS_STORE_UNAVAILABLE'); }
    }
  });
};
