'use strict';

// Explicit private-plane tenant export, same-ID logical clinical reconciliation
// and the erase step of a confirmed deletion (./deletion.js). A restore requires
// a real branded maintenance transaction and preserves current nonclinical
// authority. The caller supplies a NOSUPERUSER NOBYPASSRLS lower-port
// connection; tenant binding and forced RLS bound reads and writes. Vault
// provider keys are never exported.

const tenantScope = require('../storage/tenant-scope');
const artifacts = require('./artifact');
const copyTable = require('./copy-table');
const resendOrder = require('./resend-order');
const leanClinical = require('./lean-clinical');
const { SCHEMA, LEDGER } = require('../migrations/postgres-check');

const { refuse } = artifacts;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Every tenant-bound table of the baseline (migrations/postgres/0002..0007)
// that an export carries, in foreign-key order (parents first). Deletion erases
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

const qualified = table => SCHEMA + '.' + table;
// The relation a table's tenant rows are read from.
const source = table => leanClinical.selected(table) ? leanClinical.relation(table) : qualified(table);
// The lean projection's document columns, in the order an export carries them.
const DOCUMENT = Object.freeze([
  { name: 'tenant_id', type: 'uuid', oid: 2950 }, { name: 'doc', type: 'jsonb', oid: 3802 },
  { name: 'id_kind', type: 'text', oid: 25 }, { name: 'resend_order', type: 'bigint', oid: 20 }]);

function createLifecycle ({ nativeSelection } = {}) {
  if (nativeSelection !== undefined) nativeSelection = require('./native-selection').validate(nativeSelection);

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
  return tenantScope.withTenant(tenant, () => connection.snapshotTransaction(async () => {
    const ledger = await readLedger(connection);
    return artifacts.buildArtifact({ tenant, sourceCommit, exportedAt, ledger, tables: await captureTables(connection), keyNames });
  }));
}

// A restore is a forward clinical reconciliation inside an owned maintenance
// transaction (logical-restore.js). Platform backups preserve the whole
// database; stale authority and checkpoints are not replayed.
async function restoreLogical (connection, artifact, { tenant, onRow, maintenanceClaim, onCommitted } = {}) {
  tenantId(tenant);
  if (nativeSelection) await require('./maintenance-window').assertHeld(maintenanceClaim, { connection, tenant, artifactDigest: artifact?.digest });
  return require('./logical-restore').restore(connection, artifact, { tenant, onRow, maintenanceClaim, onCommitted, tables: TABLES });
}

// The erase step of a confirmed deletion (decision tenant-deletion-irreversible):
// every row the tenant holds in TABLES, children first, then its storage
// dictionaries. The caller's transaction is bound to the tenant and holds the
// tenant's maintenance window, so no write can commit after it.
async function eraseTenant (connection, { tenant } = {}) {
  tenantId(tenant);
  let total = 0;
  for (const table of TABLES.slice().reverse()) {
    if (table === 'devicestatus') await thawSealed(connection);
    const result = leanClinical.selected(table) ? await leanClinical.erase(connection, table)
      : await connection.query('DELETE FROM ' + qualified(table) + ' WHERE tenant_id = $1', [tenant]);
    if (table === 'devicestatus') await connection.query('DELETE FROM ' + qualified('tenant_seal_lock') + ' WHERE tenant_id = $1', [tenant]);
    total += result.rowCount;
  }
  // Dictionaries can contain client-supplied labels.
  for (const table of ['storage_labels', 'storage_tenant_keys']) {
    total += (await connection.query('DELETE FROM ' + qualified(table) + ' WHERE tenant_id = $1', [tenant])).rowCount;
  }
  return { tenant, total };
}

return { TABLES, exportTenant, restoreLogical, eraseTenant, columnsOf, readLedger };
}

module.exports = { ...createLifecycle(), createLifecycle, ...require('./filesystem-artifact') };
