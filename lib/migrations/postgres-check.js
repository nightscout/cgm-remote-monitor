'use strict';

// Internal validated catalogue engine. The caller owns its read-only transaction
// and supplies only a bounded SELECT function, never a borrowed pg Client.
const { MigrationError, validateCatalogue, checkStorageBinding, usesStorageKeys } = require('./catalogue');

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

function options (opts) {
  if (!opts || opts.direct !== true) {
    throw new MigrationError('MIG_DIRECT', 'an operator-attested direct PostgreSQL connection is required; transaction poolers are unsupported');
  }
  const connection = connectionOptions(opts.connectionString);
  if (typeof opts.namespace !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(opts.namespace) ||
      opts.namespace === 'public' || opts.namespace.startsWith('pg_') || opts.namespace === 'information_schema') {
    throw new MigrationError('MIG_NAMESPACE', 'an explicit non-system migration namespace is required');
  }
  for (const key of ['waitMs', 'statementTimeoutMs']) {
    if (opts[key] !== undefined && (!Number.isSafeInteger(opts[key]) || opts[key] < 1 || opts[key] > 600000)) {
      throw new MigrationError('MIG_OPTIONS', 'migration timeouts must be integers between 1 and 600000 milliseconds');
    }
  }
  // A concurrent index build takes time in proportion to the table, not to the
  // statement budget of ordinary DDL, and blocks no writer while it runs.
  if (opts.indexBuildTimeoutMs !== undefined && (!Number.isSafeInteger(opts.indexBuildTimeoutMs) || opts.indexBuildTimeoutMs < 1 || opts.indexBuildTimeoutMs > 86400000)) {
    throw new MigrationError('MIG_OPTIONS', 'the index build timeout must be an integer between 1 and 86400000 milliseconds');
  }
  const files = validateCatalogue(opts.catalogue);
  if (files.some(m => ['lean-clinical-v1', require('../storage/devicestatus-sealing').KIND].includes(m.operation?.kind) || (!m.operation && usesStorageKeys(m)))) checkStorageBinding(opts.namespace, opts.storageKeysNamespace);
  return {
    ...opts,
    connection,
    indexBuildTimeoutMs: opts.indexBuildTimeoutMs === undefined ? 1800000 : opts.indexBuildTimeoutMs,
    files,
    table: '"' + opts.namespace + '".schema_migrations',
    waitMs: opts.waitMs === undefined ? 30000 : opts.waitMs,
    statementTimeoutMs: opts.statementTimeoutMs === undefined ? 60000 : opts.statementTimeoutMs
  };
}

async function inspect (query, opts) {
  const found = await query('SELECT to_regclass($1) IS NOT NULL AS present', [opts.table]);
  const rows = found.rows[0].present
    ? (await query('SELECT name, checksum FROM ' + opts.table + ' ORDER BY name COLLATE "C"')).rows : [];
  // These exact reviewed size (and size-removal) and sparse array indexes are
  // independent of optional ordering conversion. All other applied history
  // must remain an immutable prefix.
  const independent = file => (file.operation?.kind === 'clinical-storage-size-v1' &&
    file.name === '0099_' + file.operation.domain + '_storage_bytes') ||
    (file.operation?.kind === 'clinical-storage-size-removal-v1' &&
    file.name === require('../storage/clinical-storage-size-sql').REMOVAL_NAME(file.operation.domain)) ||
    (file.operation?.kind === 'identifier-array-index-v1' &&
    file.name === require('../storage/identifier-array-index-sql').NAME(file.operation.domain)) ||
    (file.name === '0102_devicestatus_created_at_arrays' &&
    file.checksum === '8ca9a2d66b2480f3924a722f96d89c5dc085869d57c763c0e510c053f36cbf81') ||
    (file.name === '0102_treatments_created_at_arrays' &&
    file.checksum === 'f2bb67118aeaa7151a4d00aed2ec39c3d45fa827ef72e010a625364e356b85cd') ||
    (file.name === '0104_treatments_clinical_time' &&
    file.checksum === 'cb44b64ae7664043a1630b888b40576517bc1507c69cabc1c5dfa9cc9cf8b2df') ||
    (file.name === '0101_profile_start_text' &&
    file.checksum === 'eaf4febed999cb174de0980f04cc7056de74277a7383d441106f686a6e3f34c1') ||
    (file.name === '0102_profile_start_exception' &&
    file.checksum === '55b8c1c08bb012c606a6429260f5da4c04ae2412b88d033e4530830f4abe0720') ||
    (file.name === '0105_treatments_clinical_instant_parallel' &&
    file.checksum === '0c1440fd3085c3bd9ebe0d14d9a74f811815edcc6878b4fd6205cdce4f85814f') ||
    (file.name === '0106_treatments_follower_exception' &&
    file.checksum === '6bbf9a7b15032b55f92adfca982970be01499d17ba28388eddce611c47662583');
  const seen = new Set();
  for (const row of rows) {
    const file = opts.files.find(m => m.name === row.name);
    if (!file) throw new MigrationError('MIG_UNKNOWN', 'an applied migration is unknown to the reviewed catalogue');
    if (file.checksum !== row.checksum) throw new MigrationError('MIG_DRIFT', 'applied migration checksum drift: ' + row.name);
    if (seen.has(row.name)) throw new MigrationError('MIG_HISTORY', 'duplicate applied migration');
    seen.add(row.name);
  }
  for (const m of opts.files) {
    if (m.operation?.kind === 'lean-clinical-v1' && seen.has(m.name)) {
      checkStorageBinding(opts.namespace, opts.storageKeysNamespace);
      await require('../storage/lean-storage-binding').verify(query, opts.namespace, m.operation.domain, opts.storageKeysNamespace);
    }
  }
  const ordinary = opts.files.filter(file => !independent(file));
  const appliedOrdinary = rows.filter(row => !independent(opts.files.find(file => file.name === row.name)));
  if (rows.length && !appliedOrdinary.length || appliedOrdinary.some((row,index) => ordinary[index]?.name !== row.name)) {
    throw new MigrationError('MIG_HISTORY', 'applied migrations are not a catalogue prefix');
  }
  const applied = rows.map(row => row.name);
  const pending = opts.files.filter(file => !seen.has(file.name)).map(file => file.name);
  return { current: pending.length === 0, applied, pending };
}

module.exports = { options, inspect, connectionOptions };
