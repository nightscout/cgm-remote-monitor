'use strict';

// Explicit private-plane tenant export, same-ID logical clinical reconciliation
// and confirmed deletion. A restore requires a real branded maintenance
// transaction and preserves current nonclinical authority. The caller supplies a
// NOSUPERUSER NOBYPASSRLS lower-port connection; tenant binding and forced RLS
// bound reads and writes. Vault provider keys are never exported. Executing a
// deletion records a 30-day key retention window; only the explicit operator
// destroyRetainedKeys call (key-retention.js) asks the provider to delete keys.

const createCeremony = require('./ceremony');
const tenantScope = require('../storage/tenant-scope');
const artifacts = require('./artifact');
const copyTable = require('./copy-table');
const resendOrder = require('./resend-order');
const leanClinical = require('./lean-clinical');
const { createKeyRetention } = require('./key-retention');
const { SCHEMA, LEDGER } = require('../migrations/postgres-check');

const { refuse } = artifacts;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Every tenant-bound table of the baseline (migrations/postgres/0002..0007)
// that an export carries, in foreign-key order (parents first). Deletion walks
// it in reverse. A table absent from this list is not exported or deleted.
// entries and treatments name the documents of entries_rows and treatments_rows
// (lean-clinical.js); devicestatus is the view over devicestatus_rows.
const TABLES = Object.freeze([
  'entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'settings',
  'tenant_write_clock', 'tenant_consumer_checkpoint',
  'tenant_authorization_config', 'tenant_authorization_roles', 'tenant_authorization_subjects',
  'tenant_authorization_subject_roles', 'tenant_subject_admin_audit', 'tenant_owner_policy', 'tenant_owner_actors',
  'access_tenants', 'access_credentials', 'access_sessions', 'access_keys', 'management_session_requests',
  'human_identities', 'human_sessions', 'human_access_tokens', 'human_logout_events',
  'tenant_operator_policy',
  'tenant_settings', 'tenant_settings_history', 'tenant_connector_sources',
  'tenant_owner_configuration_authority',
  'legacy_credential_config', 'legacy_credential_subjects', 'legacy_data_keys',
  'secret_records', 'secret_audit',
  'tenant_alarm_suppression',
  'tenant_notification_state', 'tenant_notification_heads', 'tenant_notification_requests'
]);
// Tables whose rows hold provider ciphertext.
const SECRETS = Object.freeze(['secret_records']);

const REQUESTS = 'tenant_lifecycle_requests';
const qualified = table => SCHEMA + '.' + table;
// The relation a table's tenant rows are read from.
const source = table => leanClinical.selected(table) ? leanClinical.relation(table) : qualified(table);
// The lean projection's document columns, in the order an export carries them.
const DOCUMENT = Object.freeze([
  { name: 'tenant_id', type: 'uuid', oid: 2950 }, { name: 'doc', type: 'jsonb', oid: 3802 },
  { name: 'id_kind', type: 'text', oid: 25 }, { name: 'resend_order', type: 'bigint', oid: 20 }]);

function createLifecycle ({ authorize = null, verifyDurableArtifact = null, executionWindow = null,
  keyInventory = null, keyCustodian = null, removeArtifact = null, nativeSelection, notificationBindings = [],
  currentConfiguration, recommissionProviderFor, recommissionSigning } = {}) {
  if (nativeSelection !== undefined) { nativeSelection = require('./native-selection').validate(nativeSelection); notificationBindings=require('./native-selection').notificationBindings(notificationBindings,nativeSelection); }
  const selectedDeletion = nativeSelection === undefined ? null : require('./deletion-maintenance').create({ nativeSelection, notificationBindings });

function tenantId (tenant) {
  if (typeof tenant !== 'string' || !UUID.test(tenant)) throw refuse('LIFECYCLE_TENANT_INVALID');
  return tenant;
}

function timestamp (now) {
  const value = typeof now === 'function' ? now() : Date.now();
  if (!Number.isSafeInteger(value) || value < 0) throw refuse('LIFECYCLE_CLOCK_INVALID');
  return value;
}

async function columnsOf (connection, table) {
  const ranked = resendOrder.ranked(table);
  if (leanClinical.selected(table)) {
    return DOCUMENT.filter(c => ranked || c.name !== 'resend_order').map(c => ({ ...c, identity: c.name === 'resend_order' }));
  }
  const result = await connection.query(`SELECT a.attname AS name, a.atttypid::int AS oid, format_type(a.atttypid, a.atttypmod) AS type,
       a.attidentity <> '' AS identity
     FROM pg_attribute a
     WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     ORDER BY a.attnum`, [qualified(table)]);
  if (!result.rows.length) throw refuse('LIFECYCLE_TABLE_MISSING', table);
  if (!result.rows.some(column => column.name === 'tenant_id')) throw refuse('LIFECYCLE_TABLE_UNBOUND', table);
  // Device status is exported as documents: the view's other columns are derived from them.
  const view = table === 'devicestatus';
  const cols = view ? result.rows.filter(c => DOCUMENT.some(d => d.name === c.name)) : result.rows;
  return cols.map(column => ({ name: column.name, type: column.type, oid: column.oid, identity: column.identity === true || (view && column.name === 'resend_order') }));
}

async function readLedger (connection) {
  const result = await connection.query('SELECT name, checksum FROM ' + LEDGER + ' ORDER BY name COLLATE "C"');
  return result.rows.map(row => ({ name: row.name, checksum: row.checksum }));
}

async function countRows (connection, tenant, table) {
  const result = await connection.query('SELECT count(*)::int AS n FROM ' + source(table) + ' WHERE tenant_id = $1', [tenant]);
  // Sealed device-status days hold the tenant's older documents.
  if (table === 'devicestatus') return result.rows[0].n + await require('../storage/devicestatus-days').create({ connection }).sealedCount();
  return result.rows[0].n;
}

// Export and erase read or delete device status through SQL: inside their
// transaction every sealed day is first thawed into hot rows (export then
// rolls the thaw back to its savepoint).
const thawSealed = connection => require('../storage/devicestatus-days').create({ connection, transactional: true }).thawAll();

// Reads every listed table under the tenant binding inside one REPEATABLE
// READ snapshot, so the artifact describes one consistent moment.
async function captureTables (connection) {
  await copyTable.configure(connection);
  const captured = [];
  for (const table of TABLES) {
    const sealed = table === 'devicestatus';
    if (sealed) { await connection.query('SAVEPOINT devicestatus_export'); await thawSealed(connection); }
    const columns = await columnsOf(connection, table);
    const copy = await copyTable.capture(connection, source(table), columns);
    captured.push({ table, columns, rows: copyTable.rows(copy, columns), copy, secrets: SECRETS.includes(table) });
    if (sealed) await connection.query('ROLLBACK TO SAVEPOINT devicestatus_export');
  }
  return captured;
}

async function exportTenant (connection, { tenant, sourceCommit, keyNames = null, now } = {}) {
  tenantId(tenant);
  const exportedAt = timestamp(now);
  // Trusted provisioning names the tenant's provider keys; a caller may also
  // supply them. Deletion refuses an artifact that does not name every key.
  if (keyNames === null && typeof keyInventory === 'function') keyNames = await keyInventory({ tenant });
  return tenantScope.withTenant(tenant, () => connection.snapshotTransaction(async () => {
    const ledger = await readLedger(connection);
    return artifacts.buildArtifact({ tenant, sourceCommit, exportedAt, ledger, tables: await captureTables(connection), keyNames });
  }));
}

// Target-dependent refusals, evaluated inside the operation's transaction and
// before any write: the table list, ledger equality, column equality.
async function verifyTarget (connection, artifact) {
  const described = artifact.manifest.tables;
  if (described.map(t => t.table).join(',') !== TABLES.join(',')) throw refuse('LIFECYCLE_CATALOGUE_INCOMPLETE');
  if (!artifacts.ledgerEqual(artifact.manifest.ledger, await readLedger(connection))) throw refuse('LIFECYCLE_LEDGER_MISMATCH');
  const plan = [];
  for (const entry of described) {
    const table = entry.table, columns = await columnsOf(connection, table);
    if (!artifacts.columnsEqual(entry.columns, columns)) throw refuse('LIFECYCLE_COLUMNS_MISMATCH', table);
    const ranked = resendOrder.ranked(table);
    if (ranked && !columns.some(c => c.name === 'resend_order' && c.identity && c.type === 'bigint')) throw refuse('LIFECYCLE_COLUMNS_MISMATCH', table);
    const writable = ranked ? columns.filter(c => c.name !== 'resend_order') : columns;
    plan.push({ table, key: table, source: source(table), columns, writable, ranked, lean: leanClinical.selected(table), secrets: SECRETS.includes(table), described: entry });
  }
  return plan;
}

function insertStatement (table, columns) {
  const identity = columns.some(column => column.identity);
  return 'INSERT INTO ' + qualified(table) + ' (' + columns.map(column => '"' + column.name + '"').join(', ') + ')' +
    (identity ? ' OVERRIDING SYSTEM VALUE' : '') + ' VALUES (' +
    columns.map((column, index) => '$' + (index + 1) + '::' + column.type).join(', ') + ')';
}

function insertValues (columns, row) {
  return columns.map(column => {
    const value = row[column.name];
    if (value === null || value === undefined) return null;
    return column.type === 'jsonb' || column.type === 'json' ? JSON.stringify(value) : value;
  });
}

// A restore is a forward clinical reconciliation inside an owned maintenance
// transaction (logical-restore.js). Platform backups preserve the whole
// database; stale authority and checkpoints are not replayed.
async function restoreLogical (connection, artifact, { tenant, onRow, maintenanceClaim, onCommitted, now } = {}) {
  tenantId(tenant);
  if (nativeSelection) await require('./maintenance-window').assertHeld(maintenanceClaim, { connection, tenant, artifactDigest: artifact?.digest });
  return require('./logical-restore').restore(connection, artifact, { tenant, onRow, maintenanceClaim, onCommitted, tables: TABLES,
    retention: Object.freeze({
      admit: conn => retention.admitRestore(conn, { tenant, now }),
      mark: (conn, admission) => retention.markRestored(conn, admission)
    }) });
}

// Revalidate the exact tenant artifact immediately before destructive effects.
async function verifyDeletionRows (connection, { tenant, artifact, deletionStage, maintenanceClaim }) {
    if (artifact.format === artifacts.FORMAT) await copyTable.configure(connection);
    const plan = await verifyTarget(connection, artifact);
    let descriptor;
    if (nativeSelection) {
      if (!['claim', 'execute'].includes(deletionStage) || typeof currentConfiguration !== 'function') throw refuse('LIFECYCLE_DELETION_CURRENT_CONFIGURATION_REQUIRED');
      if (deletionStage === 'execute') await require('./maintenance-window').assertHeld(maintenanceClaim, { connection, tenant, artifactDigest: artifact.digest });
      const configuration = await currentConfiguration({ tenant, connection });
      descriptor = require('./recommission-checkpoints').describe({ nativeSelection, replays: configuration?.replays });
    }
    const liveSecrets = new Map();
    for (const step of plan) {
      const native = artifact.format === artifacts.FORMAT;
      const physical = native ? await copyTable.readFields(connection, tenant, step.source, step.columns) : null;
      const rows = native ? copyTable.decode(physical, step.columns)
        : (await connection.query('SELECT ' + copyTable.selection(step.columns) + ' FROM ' + step.source + ' WHERE tenant_id = $1', [tenant])).rows;
      const referenceCount = nativeSelection ? require('./deletion-references').currentCount({ step, rows, tenant, descriptor, notificationBindings }) : null;
      if (referenceCount !== null) step.referenceCount = referenceCount;
      else if (rows.length !== step.described.count || artifacts.digestRows(physical || rows) !== artifacts.digestRows(native ? copyTable.fields(artifact.copies[step.key]) : artifact.tables[step.key])) {
        throw refuse('LIFECYCLE_ARTIFACT_STALE', step.key);
      }
      if (step.secrets) liveSecrets.set(step.key, rows);
    }
    // Every ciphertext and key reference must be held by the artifact before
    // any secret or audit row is removed; otherwise the deletion refuses here.
    const completeness = await retention.assertKeyCompleteness({ tenant, artifact, plan, liveRows: liveSecrets });
    return Object.assign(plan, { completeness });
}

async function eraseDeletionRows (connection, { tenant, requestId, onRow, now, artifact }, plan) {
    const deleted = {};
    let total = 0;
    for (const step of plan.slice().reverse()) {
      if (step.table === 'devicestatus') await thawSealed(connection);
      const result = step.lean ? await leanClinical.erase(connection, step.table) : await connection.query('DELETE FROM ' + qualified(step.table) + ' WHERE tenant_id = $1', [tenant]);
      if (result.rowCount !== (step.referenceCount ?? step.described.count)) throw refuse('LIFECYCLE_DELETE_COUNT', step.key);
      if (step.table === 'devicestatus') await connection.query('DELETE FROM ' + qualified('tenant_seal_lock') + ' WHERE tenant_id = $1', [tenant]);
      deleted[step.key] = result.rowCount;
      total += result.rowCount;
      if (onRow) await onRow({ key: step.key, deleted: result.rowCount, total });
    }
    // Dictionaries can contain client-supplied labels. Erase them with this
    // tenant's clinical rows before recording the completed deletion.
    for (const table of ['storage_labels', 'storage_tenant_keys']) {
      const boundRows = qualified(table) + ' WHERE tenant_id=$1';
      await connection.query('DELETE FROM ' + boundRows, [tenant]);
      const remaining = await connection.query('SELECT EXISTS(SELECT FROM ' + boundRows + ') AS remaining', [tenant]);
      if (remaining.rows[0]?.remaining !== false) throw refuse('LIFECYCLE_DELETE_COUNT', table);
    }
    const executed = await connection.query('UPDATE ' + qualified(REQUESTS) +
      ' SET phase = $3, executed_at = $4 WHERE request_id = $1 AND tenant_id = $2', [requestId, tenant, 'executed', timestamp(now)]);
    if (executed.rowCount !== 1) throw refuse('LIFECYCLE_REQUEST_NOT_RECORDED');
    if (!plan.completeness) throw refuse('LIFECYCLE_KEY_MATERIAL_UNVERIFIED');
    const retained = await retention.recordRetention(connection, { tenant, requestId,
      artifactDigest: artifact.digest, completeness: plan.completeness, executedAt: timestamp(now) });
    return { requestId, tenant, deleted, total, retention: { ...retained, keys: plan.completeness.keyNames.length } };
}

const retention = createKeyRetention({ authorize, keyInventory, keyCustodian, removeArtifact, timestamp, tables: TABLES, countRows });

const ceremony = createCeremony({ authorize, verifyDurableArtifact, executionWindow,
  timestamp, verifyRows: verifyDeletionRows, eraseRows: eraseDeletionRows,
  beforeExecution: selectedDeletion?.beforeExecution, maintenanceExecution: !!selectedDeletion });

return {
  TABLES, exportTenant, restoreLogical, ...ceremony,
  destroyRetainedKeys: retention.destroyRetainedKeys, retentionStatus: retention.retentionStatus,
  recommission: (connection, artifact, options) => {
    if (!nativeSelection) throw refuse('LIFECYCLE_SELECTED_PROFILE_REQUIRED');
    return require('./recommission').create({ nativeSelection,
      currentConfiguration, providerFor: recommissionProviderFor, signing: recommissionSigning, authorize, verifyDurableArtifact,
      verifyTarget, insertStatement, insertValues, retention, timestamp })(connection, artifact, options);
  },
  executeDeletionWithMaintenance: (connection, options) => {
    if (!selectedDeletion) throw refuse('LIFECYCLE_SELECTED_PROFILE_REQUIRED');
    return selectedDeletion.run(connection, options, ceremony);
  },
  withCapabilities: capabilities => createLifecycle({ ...capabilities, nativeSelection, notificationBindings,
    currentConfiguration: capabilities.currentConfiguration ?? currentConfiguration, recommissionProviderFor: capabilities.recommissionProviderFor ?? recommissionProviderFor, recommissionSigning: capabilities.recommissionSigning ?? recommissionSigning }),
  insertStatement, insertValues, columnsOf, readLedger
};
}

module.exports = { ...createLifecycle(), createLifecycle, ...require('./filesystem-artifact') };
