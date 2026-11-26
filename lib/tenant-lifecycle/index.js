'use strict';

// Explicit private-plane tenant export, same-ID logical clinical reconciliation
// and confirmed deletion. Current-counter clock-bearing restore requires a real
// branded maintenance transaction and preserves current nonclinical authority.
// Legacy shared-identity import remains unsupported. The caller supplies a
// NOSUPERUSER NOBYPASSRLS lower-port connection; tenant binding and forced RLS
// bound reads and writes. Vault provider keys are never exported. Executing a
// deletion records a 30-day key retention window; only the explicit operator
// destroyRetainedKeys call (key-retention.js) asks the provider to delete keys.

const createCeremony = require('./ceremony');
const tenantScope = require('../storage/tenant-scope');
const { assertRelationInventory } = require('../storage/postgres-relation-inventory');
const artifacts = require('./artifact');
const copyTable = require('./copy-table');
const { validateCatalogue } = require('../migrations/catalogue');
const resendOrder = require('./resend-order');
const leanClinical = require('./lean-clinical');
const sealing = require('../storage/devicestatus-sealing');
const { createKeyRetention } = require('./key-retention');

const { refuse, tableKey } = artifacts;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAMESPACE = /^[a-z][a-z0-9_]{0,62}$/;

// The admitted catalogue: every tenant-bound table this tree's reviewed
// candidates create, in foreign-key order (parents first). Deletion walks it
// in reverse. A table absent from this list is not exported or deleted.
const DEFAULT_CATALOGUE = Object.freeze([
  { kind: 'entries', candidate: require('../../migrations/candidates/postgres-entries-v1.json'), tables: ['entries'] },
  { kind: 'treatments', candidate: require('../../migrations/candidates/postgres-treatments-v1.json'), tables: ['treatments'] },
  { kind: 'devicestatus', candidate: require('../../migrations/candidates/postgres-devicestatus-v1.json'), tables: ['devicestatus'] },
  { kind: 'profile', candidate: require('../../migrations/candidates/postgres-profile-v1.json'), tables: ['profile'] },
  { kind: 'food', candidate: require('../../migrations/candidates/postgres-food-v1.json'), tables: ['food'] },
  { kind: 'activity', candidate: require('../../migrations/candidates/postgres-activity-v1.json'), tables: ['activity'] },
  { kind: 'settings', candidate: require('../../migrations/candidates/postgres-settings-v1.json'), tables: ['settings'] },
  { kind: 'clock', candidate: require('../../migrations/candidates/postgres-write-clock-v1.json'), tables: ['tenant_write_clock'] },
  { kind: 'checkpoint', candidate: require('../../migrations/candidates/postgres-consumer-checkpoint-v1.json'), tables: ['tenant_consumer_checkpoint'] },
  { kind: 'authorization',
    candidate: require('../tenant-authorization/postgres-candidate.json'),
    tables: ['tenant_authorization_config', 'tenant_authorization_roles', 'tenant_authorization_subjects',
      'tenant_authorization_subject_roles', 'tenant_subject_admin_audit', 'tenant_owner_policy', 'tenant_owner_actors'] },
  { kind: 'access',
    candidate: require('../tenant-authorization/access-candidate.json'),
    tables: ['access_tenants', 'access_credentials', 'access_sessions', 'access_keys', 'management_session_requests'] },
  { kind: 'human_session', candidate: require('../human-session/candidate.json'),
    tables: ['human_identities', 'human_sessions', 'human_access_tokens', 'human_logout_events'] },
  { kind: 'subject_policy', candidate: require('../subject-policy/postgres-candidate.json'), tables: ['subject_policy', 'subject_policy_audit'] },
  { kind: 'operator_policy', candidate: require('../operator-policy/postgres-candidate.json'), tables: ['tenant_operator_policy'] },
  { kind: 'tenant_settings', candidate: require('../tenant-settings/postgres-candidate.json'), tables: ['tenant_settings', 'tenant_settings_history', 'tenant_connector_sources', 'tenant_connector_source_history'] },
  { kind: 'owner_configuration', candidate: require('../tenant-settings/owner-authority-candidate.json'), tables: ['tenant_owner_configuration_authority'] },
  { kind: 'legacy', candidate: require('../secrets/legacy-credentials-candidate.json'), tables: ['legacy_credential_config', 'legacy_credential_subjects', 'legacy_data_keys'] },
  { kind: 'secrets', candidate: require('../secrets/postgres-candidate.json'), tables: ['secret_records', 'secret_audit'], secrets: ['secret_records'] }
].map(entry => Object.freeze({ ...entry, tables: Object.freeze(entry.tables), secrets: Object.freeze(entry.secrets || []) })));

// Current clinical schema restores are performed inside an owned maintenance
// transaction. Older, unfenced import fixtures lack these selected migrations.
function fenced (entry) {
  return resendOrder.selected(entry.candidate, entry.kind) || sealing.selected(entry.candidate) ||
    entry.candidate.migrations.some(m => ['0101_profile_start_text', '0098_food_identifier_arrays'].includes(m.name));
}

const LEDGER_TABLE = 'tenant_lifecycle_requests';

// Explicit reviewed extensions share the deployment admission; no runtime schema discovery.
function createLifecycle ({ catalogues = DEFAULT_CATALOGUE, authorize = null, verifyDurableArtifact = null, executionWindow = null, admissionCheck = null,
  keyInventory = null, keyCustodian = null, removeArtifact = null, intakeProfile, nativeSelection, predecessorProfile, notificationBindings = [],
  recommissionRegistryNamespace, currentConfiguration, recommissionProviderFor, recommissionSigning } = {}) {
  if (intakeProfile !== undefined) intakeProfile = require('../pgstream/pool-intake-profile').validate(intakeProfile);
  if (nativeSelection !== undefined) { nativeSelection = require('./native-selection').validate(nativeSelection); if (intakeProfile !== undefined) throw refuse('LIFECYCLE_NATIVE_SELECTION_INVALID'); notificationBindings=require('./native-selection').notificationBindings(notificationBindings,nativeSelection); }
  const ledgerCatalogue = intakeProfile === undefined && nativeSelection === undefined ? require('./postgres-candidate.json') : require('./generation-domain').catalogue(intakeProfile||nativeSelection);
  const selectedDeletion = intakeProfile === undefined && nativeSelection === undefined ? null : require('./deletion-maintenance').create({ intakeProfile, nativeSelection, notificationBindings });
  if (!Array.isArray(catalogues) || !catalogues.length) throw refuse('LIFECYCLE_CATALOGUE_INVALID');
  const kinds = new Set();
  const CATALOGUE = Object.freeze(catalogues.map(entry => {
    if (!entry || !NAMESPACE.test(entry.kind) || kinds.has(entry.kind) || !Array.isArray(entry.tables) || !entry.tables.length ||
        entry.tables.some(table => !NAMESPACE.test(table)) || new Set(entry.tables).size !== entry.tables.length ||
        !Array.isArray(entry.secrets || []) || (entry.secrets || []).some(table => !entry.tables.includes(table))) {
      throw refuse('LIFECYCLE_CATALOGUE_INVALID');
    }
    validateCatalogue(entry.candidate);
    kinds.add(entry.kind);
    return Object.freeze({ ...entry, tables: Object.freeze(entry.tables.slice()), secrets: Object.freeze((entry.secrets || []).slice()) });
  }));

function admittedCatalogue () {
  return CATALOGUE.map(entry => ({ kind: entry.kind, candidate: entry.candidate, tables: entry.tables.slice(), secrets: entry.secrets.slice(), ...(entry.infrastructure ? { infrastructure: entry.infrastructure } : {}) }));
}

function tenantId (tenant) {
  if (typeof tenant !== 'string' || !UUID.test(tenant)) throw refuse('LIFECYCLE_TENANT_INVALID');
  return tenant;
}

function namespaceOf (namespaces, kind) {
  const namespace = namespaces && namespaces[kind];
  if (typeof namespace !== 'string' || !NAMESPACE.test(namespace) || namespace === 'public' ||
      namespace.startsWith('pg_') || namespace === 'information_schema') {
    throw refuse('LIFECYCLE_CATALOGUE_UNMAPPED', kind);
  }
  return namespace;
}

const qualified = (namespace, table) => '"' + namespace + '"."' + table + '"';

function timestamp (now) {
  const value = typeof now === 'function' ? now() : Date.now();
  if (!Number.isSafeInteger(value) || value < 0) throw refuse('LIFECYCLE_CLOCK_INVALID');
  return value;
}

async function columnsOf (connection, namespace, table, candidate) {
  const result = await connection.query(`SELECT a.attname AS name, a.atttypid::int AS oid, format_type(a.atttypid, a.atttypmod) AS type,
       a.attidentity <> '' AS identity
     FROM pg_attribute a
     WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
     ORDER BY a.attnum`, [qualified(namespace, table)]);
  if (!result.rows.length) throw refuse('LIFECYCLE_TABLE_MISSING', qualified(namespace, table));
  if (!result.rows.some(column => column.name === 'tenant_id')) throw refuse('LIFECYCLE_TABLE_UNBOUND', qualified(namespace, table));
  const sealed = table === 'devicestatus' && require('../storage/devicestatus-sealing').selected(candidate);
  const lean = leanClinical.selected(candidate, table);
  const portable = ['tenant_id', 'id_kind', 'doc', 'resend_order'];
  if (sealed) portable.push('received_ms');
  const cols = sealed || lean ? result.rows.filter(c => portable.includes(c.name)) : result.rows;
  return cols.map(column => ({ name: column.name, type: column.type, oid: column.oid, identity: column.identity === true || ((sealed || lean) && column.name === 'resend_order') }));
}

async function readLedger (connection, namespace) {
  const result = await connection.query('SELECT name, checksum FROM ' + qualified(namespace, 'schema_migrations') +
    ' ORDER BY name COLLATE "C"');
  return result.rows.map(row => ({ name: row.name, checksum: row.checksum }));
}

// This inventory names current tables/columns, so a known prefix is insufficient.
// Neither agreement with an artifact nor a live ledger makes unknown DDL reviewed.
function assertCurrentLedger (entry, ledger) {
  const reviewed = validateCatalogue(entry.candidate);
  for (const [index, row] of ledger.entries()) {
    const known = reviewed.find(migration => migration.name === row.name);
    if (!known) throw refuse('LIFECYCLE_SCHEMA_UNKNOWN', entry.kind);
    if (known.checksum !== row.checksum) throw refuse('LIFECYCLE_SCHEMA_DRIFT', entry.kind);
    if (reviewed[index]?.name !== row.name) throw refuse('LIFECYCLE_SCHEMA_HISTORY', entry.kind);
  }
  if (ledger.length !== reviewed.length) throw refuse('LIFECYCLE_SCHEMA_STALE', entry.kind);
}

async function readRows (connection, tenant, namespace, table, columns) {
  const result = await connection.query('SELECT ' + copyTable.selection(columns) +
    ' FROM ' + qualified(namespace, table) + ' WHERE tenant_id = $1', [tenant]);
  for (const row of result.rows) {
    if (row.tenant_id !== tenant) throw refuse('LIFECYCLE_ROW_TENANT_MISMATCH', qualified(namespace, table));
  }
  return result.rows.map(row => ({ ...row }));
}

async function countRows (connection, tenant, namespace, table) {
  const result = await connection.query('SELECT count(*)::int AS n FROM ' + qualified(namespace, table) +
    ' WHERE tenant_id = $1', [tenant]);
  // Sealed device-status days hold the tenant's older documents.
  const days = require('../storage/devicestatus-days');
  if (table === 'devicestatus' && await days.present(connection, namespace)) {
    return result.rows[0].n + await days.create({ connection, namespace }).sealedCount();
  }
  return result.rows[0].n;
}

// Export and erase read or delete device status through SQL: inside their
// transaction every sealed day is first thawed into hot rows (export then
// rolls the thaw back to its savepoint).
async function thawSealed (connection, entry, namespace) {
  if (entry.kind !== 'devicestatus' || !sealing.selected(entry.candidate)) return false;
  await require('../storage/devicestatus-days').create({ connection, namespace, transactional: true }).thawAll();
  return true;
}

// Reads every admitted table under the tenant binding inside one REPEATABLE
// READ snapshot, so the artifact describes one consistent moment.
async function captureCatalogues (connection, tenant, namespaces) {
  await copyTable.configure(connection);
  await leanClinical.verifyKeys(connection, CATALOGUE, namespaces);
  const captured = [], admitted = [];
  for (const entry of CATALOGUE) {
    const namespace = namespaceOf(namespaces, entry.kind);
    const ledger = await readLedger(connection, namespace);
    assertCurrentLedger(entry, ledger);
    const lean = leanClinical.binding(entry.candidate, entry.kind, namespace, namespaces.storageKeys);
    if (lean) await require('../storage/lean-storage-binding').verify(connection.query.bind(connection), namespace, entry.kind, lean.storageKeysNamespace);
    await assertRelationInventory(connection, { namespace, tables: entry.tables, leanDomain: lean?.domain, sealedDeviceStatus: require('../storage/devicestatus-sealing').selected(entry.candidate), infrastructure: entry.infrastructure, fail: (reason, name) => refuse('LIFECYCLE_RELATION_' + reason, entry.kind + '.' + name) });
    admitted.push({ entry, namespace, ledger });
  }
  for (const { entry, namespace, ledger } of admitted) {
    const tables = [];
    const sealed = entry.kind === 'devicestatus' && sealing.selected(entry.candidate);
    if (sealed) await connection.query('SAVEPOINT devicestatus_export');
    await thawSealed(connection, entry, namespace);
    for (const table of entry.tables) {
      const columns = await columnsOf(connection, namespace, table, entry.candidate);
      const copy = await copyTable.capture(connection, namespace, table, columns);
      const rows = copyTable.rows(copy, columns);
      tables.push({ table, columns, rows, copy, secrets: entry.secrets.includes(table) });
    }
    if (sealed) await connection.query('ROLLBACK TO SAVEPOINT devicestatus_export');
    captured.push({ kind: entry.kind, namespace, ledger, tables });
  }
  return captured;
}

async function exportTenant (connection, { tenant, namespaces, sourceCommit, keyNames = null, now } = {}) {
  tenantId(tenant);
  const exportedAt = timestamp(now);
  // Trusted provisioning names the tenant's provider keys; a caller may also
  // supply them. Deletion refuses an artifact that does not name every key.
  if (keyNames === null && typeof keyInventory === 'function') keyNames = await keyInventory({ tenant });
  return tenantScope.withTenant(tenant, () => connection.snapshotTransaction(async () => {
    const catalogues = await captureCatalogues(connection, tenant, namespaces);
    return artifacts.buildArtifact({ tenant, sourceCommit, exportedAt, catalogues, keyNames });
  }));
}

// Target-dependent refusals, evaluated inside the operation's transaction and
// before any write: catalogue mapping, ledger equality, column equality.
async function verifyTarget (connection, artifact, namespaces) {
  await leanClinical.verifyKeys(connection, CATALOGUE, namespaces);
  const plan = [];
  const manifestKinds = new Map(artifact.manifest.catalogues.map(catalogue => [catalogue.kind, catalogue]));
  for (const entry of CATALOGUE) {
    const described = manifestKinds.get(entry.kind);
    if (!described || described.tables.map(t => t.table).join(',') !== entry.tables.join(',')) {
      throw refuse('LIFECYCLE_CATALOGUE_INCOMPLETE', entry.kind);
    }
    assertCurrentLedger(entry, described.ledger);
    const namespace = namespaceOf(namespaces, entry.kind);
    const ledger = await readLedger(connection, namespace);
    assertCurrentLedger(entry, ledger);
    if (!artifacts.ledgerEqual(described.ledger, ledger)) throw refuse('LIFECYCLE_LEDGER_MISMATCH', entry.kind);
    const lean = leanClinical.binding(entry.candidate, entry.kind, namespace, namespaces.storageKeys);
    if (lean) await require('../storage/lean-storage-binding').verify(connection.query.bind(connection), namespace, entry.kind, lean.storageKeysNamespace);
    await assertRelationInventory(connection, { namespace, tables: entry.tables, leanDomain: lean?.domain, sealedDeviceStatus: require('../storage/devicestatus-sealing').selected(entry.candidate), infrastructure: entry.infrastructure, fail: (reason, name) => refuse('LIFECYCLE_RELATION_' + reason, entry.kind + '.' + name) });
    for (const table of described.tables) {
      const columns = await columnsOf(connection, namespace, table.table, entry.candidate);
      if (!artifacts.columnsEqual(table.columns, columns)) throw refuse('LIFECYCLE_COLUMNS_MISMATCH', tableKey(entry.kind, table.table));
      const ranked = table.table === entry.kind && resendOrder.ranked(entry.candidate, entry.kind);
      if (ranked && !columns.some(c => c.name === 'resend_order' && c.identity && c.type === 'bigint')) throw refuse('LIFECYCLE_COLUMNS_MISMATCH', entry.kind);
      const writable = ranked ? columns.filter(c => c.name !== 'resend_order') : columns;
      plan.push({ kind: entry.kind, namespace, table: table.table, columns, writable, ranked, lean, described, key: tableKey(entry.kind, table.table) });
    }
  }
  if (manifestKinds.size !== CATALOGUE.length) throw refuse('LIFECYCLE_CATALOGUE_UNKNOWN');
  return plan;
}

function insertStatement (namespace, table, columns) {
  const identity = columns.some(column => column.identity);
  return 'INSERT INTO ' + qualified(namespace, table) + ' (' + columns.map(column => '"' + column.name + '"').join(', ') + ')' +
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

// One transaction for the whole import: an interruption leaves nothing behind.
// onRow({ key, written, total }) is awaited after each row; a throw rolls back.
async function importArtifact (connection, artifact, { tenant, namespaces, ledgerNamespace, onRow, maintenanceClaim, onCommitted, now } = {}) {
  tenantId(tenant);
  artifacts.validateArtifact(artifact);
  if (artifact.manifest.tenant !== tenant) throw refuse('LIFECYCLE_TENANT_MISMATCH');
  const needsClaim = CATALOGUE.some(fenced);
  if (needsClaim && !maintenanceClaim) throw refuse('LIFECYCLE_MAINTENANCE_REQUIRED');
  // Full clock-bearing restore is a forward clinical reconciliation. Platform backups preserve the whole database; stale authority/checkpoints are not replayed.
  if (needsClaim && CATALOGUE.some(entry => entry.kind === 'clock')) {
    return require('./logical-restore').restore(connection, artifact, { tenant, namespaces, onRow, maintenanceClaim, onCommitted, catalogues: CATALOGUE,
      retention: restoreRetention({ tenant, ledgerNamespace, now }) });
  }
  return tenantScope.withTenant(tenant, () => connection.transaction(async () => {
    const claim = { connection, tenant, artifactDigest: artifact.digest };
    if (needsClaim) await require('./maintenance-window').assertHeld(maintenanceClaim, claim);
    if (artifact.format === artifacts.FORMAT) await copyTable.configure(connection);
    const plan = await verifyTarget(connection, artifact, namespaces);
    // A resend rank is restored by insertion order. Other shared identity
    // sequences have no reviewed reconstruction rule for a tenant import.
    const identity = plan.find(step => step.writable.some(column => column.identity));
    if (identity) throw refuse('LIFECYCLE_IDENTITY_IMPORT_UNSUPPORTED', identity.key);
    for (const entry of CATALOGUE.filter(e => resendOrder.selected(e.candidate, e.kind))) {
      await require('../storage/postgres-clinical-readiness').metadata(connection,
        { namespace: namespaceOf(namespaces, entry.kind), domain: entry.kind, mode: 'restore', storageKeysNamespace: namespaces.storageKeys, catalogue: entry.candidate });
    }
    for (const step of plan) {
      if (await countRows(connection, tenant, step.namespace, step.table) !== 0) throw refuse('LIFECYCLE_TARGET_NOT_EMPTY', step.key);
    }
    const restorable = await retention.admitRestore(connection, { tenant, ledgerNamespace, now });
    const written = {};
    let total = 0;
    for (const step of plan) {
      const statement = insertStatement(step.namespace, step.table, step.writable);
      written[step.key] = 0;
      // Pass COPY's original PostgreSQL text representations to each typed
      // parameter, including JSON numbers and timestamps beyond JS precision.
      const values = artifact.format === artifacts.FORMAT
        ? copyTable.fields(artifact.copies[step.key])
        : artifact.tables[step.key].map(row => insertValues(step.columns, row));
      const rankIndex = step.ranked ? step.columns.findIndex(c => c.name === 'resend_order') : -1;
      const records = step.ranked ? resendOrder.byRank(values, row => row[rankIndex]) : values;
      for (const record of records) {
        const row = step.ranked ? record.filter((_, i) => i !== rankIndex) : record;
        let result;
        if (step.lean) {
          const docIndex = step.columns.findIndex(c => c.name === 'doc');
          result = await leanClinical.insert(connection, step.lean, copyTable.decode([record], step.columns)[0], record[docIndex]);
        } else result = await connection.query(statement, row);
        if (result.rowCount !== 1) throw refuse('LIFECYCLE_IMPORT_COUNT', step.key);
        written[step.key] += 1;
        total += 1;
        if (onRow) await onRow({ key: step.key, written: written[step.key], total });
      }
    }
    let oracle = null;
    if (needsClaim) {
      for (const step of plan) {
        const native = artifact.format === artifacts.FORMAT;
        const actual = native ? await copyTable.readFields(connection, tenant, step.namespace, step.table, step.columns)
          : await readRows(connection, tenant, step.namespace, step.table, step.columns);
        const expected = native ? copyTable.fields(artifact.copies[step.key]) : artifact.tables[step.key];
        if (artifacts.digestRows(actual) !== artifacts.digestRows(expected)) {
          throw refuse('LIFECYCLE_IMPORT_ORACLE_MISMATCH', step.key);
        }
      }
      await require('./maintenance-window').assertHeld(maintenanceClaim, claim);
      oracle = { tables: plan.length, differences: 0 };
    }
    await retention.markRestored(connection, restorable);
    return { tenant, written, total, ...(oracle ? { oracle } : {}) };
  }));
}

// Revalidate the exact tenant artifact immediately before destructive effects.
async function verifyDeletionRows (connection, { tenant, namespaces, artifact, deletionStage, maintenanceClaim }) {
    if (typeof admissionCheck !== 'function') throw refuse('LIFECYCLE_FULL_ADMISSION_REQUIRED');
    await admissionCheck({ catalogues: CATALOGUE, namespaces });
    if (artifact.format === artifacts.FORMAT) await copyTable.configure(connection);
    const plan = await verifyTarget(connection, artifact, namespaces);
    const entries = new Map(CATALOGUE.map(entry => [entry.kind, entry]));
    let descriptor, desired;
    if (intakeProfile || nativeSelection) {
      if (!['claim', 'execute'].includes(deletionStage) || typeof currentConfiguration !== 'function') throw refuse('LIFECYCLE_DELETION_CURRENT_CONFIGURATION_REQUIRED');
      if (deletionStage === 'execute') await require('./maintenance-window').assertHeld(maintenanceClaim, { connection, tenant, artifactDigest: artifact.digest });
      const configuration = await currentConfiguration({ tenant, connection });
      descriptor = require('./recommission-checkpoints').describe({ intakeProfile, nativeSelection, predecessorProfile, replays: configuration?.replays, namespaces, catalogues: CATALOGUE });
      const rows = nativeSelection ? [{native:true}] : (await connection.query('SELECT members,revision::text AS revision,slice_rule AS rule FROM "' + intakeProfile.binding.membershipNamespace + '".pool_desired WHERE pool_kind=$1', ['evaluator'])).rows;
      if (rows.length !== 1) throw refuse('LIFECYCLE_DELETION_ASSIGNMENT_REQUIRED');
      desired = rows[0];
    }
    const liveSecrets = new Map();
    for (const step of plan) {
      const native = artifact.format === artifacts.FORMAT;
      const physical = native ? await copyTable.readFields(connection, tenant, step.namespace, step.table, step.columns) : null;
      const rows = native ? copyTable.decode(physical, step.columns) : await readRows(connection, tenant, step.namespace, step.table, step.columns);
      const described = step.described.tables.find(t => t.table === step.table);
      const referenceCount = intakeProfile || nativeSelection ? require('./deletion-references').currentCount({ step, rows, tenant, descriptor, desired, notificationBindings }) : null;
      if (referenceCount !== null) step.referenceCount = referenceCount;
      else if (rows.length !== described.count || artifacts.digestRows(physical || rows) !== artifacts.digestRows(native ? copyTable.fields(artifact.copies[step.key]) : artifact.tables[step.key])) {
        throw refuse('LIFECYCLE_ARTIFACT_STALE', step.key);
      }
      if (entries.get(step.kind).secrets.includes(step.table)) liveSecrets.set(step.key, rows);
    }
    // Every ciphertext and key reference must be held by the artifact before
    // any secret or audit row is removed; otherwise the deletion refuses here.
    const completeness = await retention.assertKeyCompleteness({ tenant, artifact, plan, liveRows: liveSecrets });
    return Object.assign(plan, { completeness });
}

async function eraseDeletionRows (connection, { tenant, ledgerNamespace, requestId, onRow, now, artifact }, plan) {
    const ledger = namespaceOf({ ledger: ledgerNamespace }, 'ledger');
    const lean = plan.filter(step => step.lean);
    const keyNamespace = lean[0]?.lean.storageKeysNamespace;
    if (keyNamespace) {
      const domains = new Set(lean.map(step => step.kind));
      if (!domains.has('entries') || !domains.has('treatments')) throw refuse('LIFECYCLE_CATALOGUE_INCOMPLETE', 'storageKeys');
      await require('../storage/lean-storage-keys').admitErasure(connection, keyNamespace);
    }
    const deleted = {};
    let total = 0;
    for (const step of plan.slice().reverse()) {
      if (step.table === 'devicestatus') await thawSealed(connection, CATALOGUE.find(entry => entry.kind === step.kind), step.namespace);
      const result = step.lean ? await leanClinical.erase(connection, step.lean) : await connection.query('DELETE FROM ' + qualified(step.namespace, step.table) + ' WHERE tenant_id = $1', [tenant]);
      const expected = step.referenceCount ?? step.described.tables.find(t => t.table === step.table).count;
      if (result.rowCount !== expected) throw refuse('LIFECYCLE_DELETE_COUNT', step.key);
      if (step.table === 'devicestatus' && sealing.selected(CATALOGUE.find(entry => entry.kind === step.kind).candidate)) {
        await connection.query('DELETE FROM ' + qualified(step.namespace, 'tenant_seal_lock') + ' WHERE tenant_id = $1', [tenant]);
      }
      deleted[step.key] = result.rowCount;
      total += result.rowCount;
      if (onRow) await onRow({ key: step.key, deleted: result.rowCount, total });
    }
    // Dictionaries can contain client-supplied labels. Erase them with this
    // tenant's clinical rows before recording the completed deletion.
    if (keyNamespace) for (const table of ['storage_labels', 'storage_tenant_keys']) {
      const boundRows = qualified(keyNamespace, table) + ' WHERE tenant_id=$1';
      await connection.query('DELETE FROM ' + boundRows, [tenant]);
      const remaining = await connection.query('SELECT EXISTS(SELECT FROM ' + boundRows + ') AS remaining', [tenant]);
      if (remaining.rows[0]?.remaining !== false) throw refuse('LIFECYCLE_DELETE_COUNT', 'storageKeys.' + table);
    }
    const executed = await connection.query('UPDATE ' + qualified(ledger, LEDGER_TABLE) +
      ' SET phase = $3, executed_at = $4 WHERE request_id = $1 AND tenant_id = $2', [requestId, tenant, 'executed', timestamp(now)]);
    if (executed.rowCount !== 1) throw refuse('LIFECYCLE_REQUEST_NOT_RECORDED');
    if (!plan.completeness) throw refuse('LIFECYCLE_KEY_MATERIAL_UNVERIFIED');
    const retained = await retention.recordRetention(connection, { ledgerNamespace: ledger, tenant, requestId,
      artifactDigest: artifact.digest, completeness: plan.completeness, executedAt: timestamp(now) });
    return { requestId, tenant, deleted, total, retention: { ...retained, keys: plan.completeness.keyNames.length } };
}

const retention = createKeyRetention({ authorize, keyInventory, keyCustodian, removeArtifact, namespaceOf, timestamp, catalogue: CATALOGUE, countRows, ledgerCatalogue });
function restoreRetention ({ tenant, ledgerNamespace, now }) {
  return Object.freeze({
    admit: connection => retention.admitRestore(connection, { tenant, ledgerNamespace, now }),
    mark: (connection, admission) => retention.markRestored(connection, admission)
  });
}

const ceremony = createCeremony({ authorize, verifyDurableArtifact, executionWindow,
  namespaceOf, timestamp, verifyRows: verifyDeletionRows, eraseRows: eraseDeletionRows, ledgerCatalogue,
  beforeExecution: selectedDeletion?.beforeExecution, maintenanceExecution: !!selectedDeletion });

return {
  CATALOGUE, LEDGER_TABLE, admittedCatalogue, exportTenant, importArtifact,
  restoreLogical: async (connection, artifact, options = {}) => {
    if(nativeSelection)await require('./maintenance-window').assertHeld(options.maintenanceClaim,{connection,tenant:options.tenant,artifactDigest:artifact.digest});
    return require('./logical-restore').restore(connection,artifact,{...options,catalogues:CATALOGUE,
      retention:restoreRetention({tenant:options.tenant,ledgerNamespace:options.ledgerNamespace,now:options.now})});
  }, ...ceremony,
  destroyRetainedKeys: retention.destroyRetainedKeys, retentionStatus: retention.retentionStatus,
  recommission: (connection, artifact, options) => {
    if (!intakeProfile && !nativeSelection) throw refuse('LIFECYCLE_SELECTED_PROFILE_REQUIRED');
    return require('./recommission').create({ intakeProfile, nativeSelection, predecessorProfile, registryNamespace: recommissionRegistryNamespace,
      currentConfiguration, providerFor: recommissionProviderFor, signing: recommissionSigning, authorize, verifyDurableArtifact, admissionCheck,
      catalogues: CATALOGUE, verifyTarget, insertStatement, insertValues, retention, timestamp })(connection, artifact, options);
  },
  executeDeletionWithMaintenance: (connection, options) => {
    if (!selectedDeletion) throw refuse('LIFECYCLE_SELECTED_PROFILE_REQUIRED');
    return selectedDeletion.run(connection, options, ceremony);
  },
  withCapabilities: capabilities => createLifecycle({ ...capabilities, catalogues: CATALOGUE, admissionCheck, intakeProfile, nativeSelection, predecessorProfile, notificationBindings,
    recommissionRegistryNamespace: capabilities.recommissionRegistryNamespace ?? recommissionRegistryNamespace,
    currentConfiguration: capabilities.currentConfiguration ?? currentConfiguration, recommissionProviderFor: capabilities.recommissionProviderFor ?? recommissionProviderFor, recommissionSigning: capabilities.recommissionSigning ?? recommissionSigning }),
  insertStatement, insertValues, columnsOf, readLedger
};
}

module.exports = { ...createLifecycle(), createLifecycle, ...require('./filesystem-artifact') };
