'use strict';

// A serving role's own start and readiness checks (contracts C6(1), decision
// platform-verification-removal). Two concerns, each answered on the role's
// own connections:
//
//   identity  the serving login cannot bypass row-level security (no
//             SUPERUSER, no BYPASSRLS). This protects isolation, so a refusal
//             is terminal: restarting with the same login cannot help.
//   schema    the migration ledger is current (lib/migrations/postgres-check.js),
//             read on each login the role serves with. The migration Job owns
//             upgrades; a stale ledger is not ready, and boot waits for a
//             restart rather than serving an older schema.
//
// No catalogue-structure or database-wide privilege audit runs here: grants
// live in migrations/postgres/0008_grants.sql and are checked by privilege
// tests. Nothing here compares configuration with a published record, so a
// configuration-only edit (a hostname alias, a new port) never refuses.
const { Client } = require('pg');
const { MigrationError } = require('../../migrations/error');
const { connectionOptions, inspect } = require('../../migrations/postgres-check');

const IDENTITY_UNSAFE = 'PLATFORM_SERVING_IDENTITY_UNSAFE';
// Codes a role keeps when its start check refuses.
const TERMINAL = Object.freeze([IDENTITY_UNSAFE]);
// A start-check refusal keeps its typed code (exit 1), never a configuration
// refusal: an unsafe login, or a ledger the migration Job has not brought current.
const keeps = error => TERMINAL.includes(error?.code) || error instanceof MigrationError;
const fail = code => Object.assign(new Error(code), { code });

async function withClient (connectionString, run, timeoutMs = 5000) {
  const client = new Client({ connectionString, connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs,
    query_timeout: timeoutMs + 1000, application_name: 'nightscout-role-readiness' });
  client.on('error', () => {});
  try { await client.connect(); return await run(client); } finally { await client.end().catch(() => {}); }
}

// The login a role serves with, per role.
function servingConnection (config, role) {
  return role === 'vcpool' ? config.secretsConnectionString : config.connectionString;
}

// The logins whose ledger read the role depends on. The api reads the ledger
// through its readiness login when one is configured; evaluator and realtime
// through their serving login and the outbox and suppression logins.
function connections (config, role) {
  const rows = new Set();
  if (role === 'api') rows.add(config.readinessConnectionString || config.connectionString);
  else if (role === 'evaluator' || role === 'realtime') {
    const { outbox, suppression } = config.consumers?.realtime || {};
    for (const value of [config.connectionString, outbox?.connectionString, suppression?.connectionString]) rows.add(value);
  } else if (role === 'vcpool') rows.add(config.activity?.connectionString);
  return [...rows].filter(value => typeof value === 'string' && value);
}

async function identity (config, role) {
  const connectionString = servingConnection(config, role);
  if (typeof connectionString !== 'string') throw fail(IDENTITY_UNSAFE);
  return withClient(connectionString, async client => {
    const row = (await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
    if (!row || row.rolsuper !== false || row.rolbypassrls !== false) throw fail(IDENTITY_UNSAFE);

    // settings-config binds the display login to this database. Check its role
    // attributes here so that raw DATA can start while that login is unavailable.
    const display = role === 'api' && config.tenantSettings?.connectionString;
    if (!display) return false;
    const settings = (await client.query(DISPLAY_IDENTITY, [connectionOptions(display).user])).rows[0];
    // A role provisioned after boot must pass the reader's own screen at open.
    if (!settings) return false;
    if (settings.rolsuper !== false || settings.rolbypassrls !== false) throw fail(IDENTITY_UNSAFE);
    return true;
  });
}
const DISPLAY_IDENTITY = 'SELECT r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = $1';

// One client per distinct login, one read-only transaction for the ledger.
async function schema (config, role) {
  let stale = false;
  for (const connectionString of connections(config, role)) {
    await withClient(connectionString, async client => {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try {
        if (!(await inspect(client.query.bind(client))).current) stale = true;
      } finally { await client.query('ROLLBACK').catch(() => {}); }
    });
  }
  if (stale) throw new MigrationError('MIG_STALE', 'schema is stale; an operator must run migrate up');
}

// Boot: identity first (terminal), then the ledger.
async function admit (config, role) {
  const displayRoleAdmitted = await identity(config, role);
  await schema(config, role);
  return { displayRoleAdmitted };
}

module.exports = { TERMINAL, IDENTITY_UNSAFE, keeps, servingConnection, connections, identity, schema, admit };
