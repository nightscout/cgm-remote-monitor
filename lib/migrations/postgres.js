'use strict';

// Applies migrations/postgres/*.sql in order, each file and its ledger row in one transaction, under a session
// advisory lock so two installers never interleave (contracts C3(7), amended 2026-12-07). Run by the installing
// superuser: the files create cluster roles, a BYPASSRLS role, and objects owned by NOLOGIN owners. Forward only.
const crypto = require('node:crypto');
const { Client } = require('pg');
const PostgresCleanupError = require('../storage/postgres-cleanup-error');
const { MigrationError } = require('./error');
const { SCHEMA, LEDGER, files, connectionOptions, inspect } = require('./postgres-check');

function options (opts) {
  if (!opts || opts.direct !== true) {
    throw new MigrationError('MIG_DIRECT', 'an operator-attested direct PostgreSQL connection is required; transaction poolers are unsupported');
  }
  for (const key of ['waitMs', 'statementTimeoutMs']) {
    if (opts[key] !== undefined && (!Number.isSafeInteger(opts[key]) || opts[key] < 1 || opts[key] > 600000)) {
      throw new MigrationError('MIG_OPTIONS', 'migration timeouts must be integers between 1 and 600000 milliseconds');
    }
  }
  return {
    connection: connectionOptions(opts.connectionString),
    files: opts.files || files(),
    waitMs: opts.waitMs === undefined ? 30000 : opts.waitMs,
    statementTimeoutMs: opts.statementTimeoutMs === undefined ? 60000 : opts.statementTimeoutMs
  };
}

async function transaction (client, begin, fn) {
  await client.query(begin);
  try {
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) {
      // Neither failure is hidden, but the CLI never prints driver messages.
      throw new globalThis.AggregateError([error, rollbackError], 'migration and rollback failed');
    }
    throw error;
  }
}

const LOCK_KEY = BigInt.asIntN(64, BigInt('0x' + crypto.createHash('sha256')
  .update('nightscout:migrations:' + SCHEMA).digest('hex').slice(0, 16))).toString();

async function lock (client, waitMs) {
  // The session lock, the migrations and the ledger share this one connection (never a pool).
  const deadline = Date.now() + waitMs;
  for (;;) {
    if ((await client.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired', [LOCK_KEY])).rows[0].acquired) break;
    if (Date.now() >= deadline) throw new MigrationError('MIG_LOCK_TIMEOUT', 'migration advisory lock deadline exceeded');
    await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
  }
  return async () => {
    if (!(await client.query('SELECT pg_advisory_unlock($1::bigint) AS released', [LOCK_KEY])).rows[0].released) {
      throw new MigrationError('MIG_LOCK_LOST', 'migration advisory lock was not held');
    }
  };
}

async function up (client, opts) {
  const release = await lock(client, opts.waitMs);
  try {
    await transaction(client, 'BEGIN', async () => {
      await client.query('CREATE SCHEMA IF NOT EXISTS ' + SCHEMA);
      await client.query('CREATE TABLE IF NOT EXISTS ' + LEDGER +
        ' (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    });
    const done = [];
    for (const name of (await inspect(client.query.bind(client), opts.files)).pending) {
      const file = opts.files.find(m => m.name === name);
      await transaction(client, 'BEGIN', async () => {
        await client.query(file.sql);
        // A file may SET LOCAL ROLE to create objects under their owner; the ledger is the installer's.
        await client.query('RESET ROLE');
        await client.query('INSERT INTO ' + LEDGER + ' (name, checksum) VALUES ($1, $2)', [file.name, file.checksum]);
      });
      done.push(name);
    }
    return { ...(await inspect(client.query.bind(client), opts.files)), done };
  } finally {
    await release();
  }
}

async function run (action, input) {
  if (!['up', 'status', 'check'].includes(action)) {
    throw new MigrationError('MIG_UNSUPPORTED', 'supported migration actions are up, status and check; rollback is not enabled');
  }
  const opts = options(input);
  // Do not reuse the application pool, DATABASE_URL, PGHOST or serving identity.
  const client = new Client({ ...opts.connection, application_name: 'nightscout-operator-migrations',
    connectionTimeoutMillis: 10000, statement_timeout: opts.statementTimeoutMs });
  let outcome;
  try {
    await client.connect();
    if (action === 'up') outcome = { value: await up(client, opts) };
    else {
      const state = await transaction(client, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', () => inspect(client.query.bind(client), opts.files));
      if (action === 'check' && !state.current) throw new MigrationError('MIG_STALE', 'schema is stale; an operator must run migrate up');
      outcome = { value: state };
    }
  } catch (error) { outcome = { error }; }
  // Cleanup uncertainty takes precedence while preserving the primary cause.
  try { await client.end(); } catch (cleanupError) { throw new PostgresCleanupError(outcome.error || cleanupError, cleanupError); }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

module.exports = { run };
