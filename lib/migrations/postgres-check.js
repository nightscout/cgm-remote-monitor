'use strict';

// The PostgreSQL schema is the numbered plain SQL files in migrations/postgres/, applied in order into one schema
// with one ledger (contracts C3(7), amended 2026-12-07). A file's checksum is the sha256 of its bytes. Serving
// roles read the ledger to check they run against the schema their code expects (C6(1)).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MigrationError } = require('./error');

const SCHEMA = 'nightscout';
const LEDGER = SCHEMA + '.schema_migrations';
const DIR = path.join(__dirname, '..', '..', 'migrations', 'postgres');

function files (dir = DIR) {
  return Object.freeze(fs.readdirSync(dir).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort().map(file => {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    return Object.freeze({ name: file.slice(0, -4), sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') });
  }));
}

function connectionOptions (connectionString) {
  let url;
  try { url = new URL(connectionString); } catch {
    throw new MigrationError('MIG_CONNECTION', 'an explicit PostgreSQL connection URL is required');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password ||
      !url.pathname.slice(1) || url.hash || [...url.searchParams.keys()].some(key => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1 ||
      (url.search && !['disable', 'verify-full'].includes(url.searchParams.get('sslmode')))) {
    throw new MigrationError('MIG_CONNECTION', 'connection URL must specify host, user, password and database; only sslmode=disable or verify-full is supported');
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: url.searchParams.get('sslmode') === 'verify-full' ? { rejectUnauthorized: true } : false,
    sslnegotiation: 'postgres',
    client_encoding: 'UTF8',
    replication: 'false',
    options: '-c search_path=pg_catalog',
    // Explicit defaults prevent ambient PG* variables changing this job.
    fallback_application_name: 'nightscout-operator-migrations'
  };
}

// The applied history must be a prefix of the files, with the same checksums. The caller owns the transaction
// and supplies only a query function.
async function inspect (query, expected = files()) {
  const found = await query('SELECT to_regclass($1) IS NOT NULL AS present', [LEDGER]);
  const rows = found.rows[0].present ? (await query('SELECT name, checksum FROM ' + LEDGER + ' ORDER BY name COLLATE "C"')).rows : [];
  rows.forEach((row, index) => {
    const file = expected.find(m => m.name === row.name);
    if (!file) throw new MigrationError('MIG_UNKNOWN', 'an applied migration is unknown to this release');
    if (file.checksum !== row.checksum) throw new MigrationError('MIG_DRIFT', 'applied migration checksum drift: ' + row.name);
    if (expected[index].name !== row.name) throw new MigrationError('MIG_HISTORY', 'applied migrations are not a prefix of this release');
  });
  const applied = rows.map(row => row.name);
  const pending = expected.slice(rows.length).map(m => m.name);
  return { current: pending.length === 0, applied, pending };
}

module.exports = { SCHEMA, LEDGER, DIR, files, connectionOptions, inspect };
