'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const insertion = require('../tenant-lifecycle/tenant-insertion-sql');
const sealing = require('../storage/devicestatus-sealing');
const realtimeReceiptRemoval = require('../pgstream/realtime-receipt-removal-sql');
const lean = require('../storage/lean-clinical-layout');
const releasedLedger = require('./released-ledger');
const STORAGE_KEYS_NAMESPACE = 'nightscout_storage_keys_namespace';
const INSERTION_NAMESPACE = 'nightscout_migration_namespace';

class MigrationError extends Error {
  constructor (code, message) {
    super(message);
    this.code = code;
  }
}

function checksum (up) {
  return crypto.createHash('sha256').update(JSON.stringify(up)).digest('hex');
}

// A reviewed, explicitly injected catalogue, not discovery of executable JS.
// Plain SQL remains one DDL/DML statement. The sole typed conversion below
// exposes its reviewed LOCK/SET/DO statements and leaves transaction ownership
// with the runner; arbitrary control SQL/templates remain unsupported.
// A migration in the released ledger is a literal: its SQL is the checksummed `up`,
// and the builder that once produced it is not consulted (F1). `options.released`
// replaces the ledger loaded from migrations/released/ (tests, tools).
function frozenIn (m, options) {
  const ledger = options && options.released !== undefined ? options.released : releasedLedger.load();
  return !!m && Array.isArray(m.up) && releasedLedger.isReleased(ledger, m.name, m.checksum) && m.checksum === checksum(m.up);
}

function validateCatalogue (input, options) {
  if (!input || input.version !== 1 || !Array.isArray(input.migrations) || !input.migrations.length) {
    throw new MigrationError('MIG_CATALOGUE', 'a nonempty version 1 migration catalogue is required');
  }
  let previous = '';
  return Object.freeze(input.migrations.map(m => {
    if (!m || typeof m.name !== 'string' || !/^\d{4}_[a-z0-9_]+$/.test(m.name) || m.name <= previous) {
      throw new MigrationError('MIG_CATALOGUE', 'migration names must be unique and lexically ordered NNNN_names');
    }
    previous = m.name;
    if (!Array.isArray(m.up) || !m.up.length || m.up.some(sql => typeof sql !== 'string')) {
      throw new MigrationError('MIG_CATALOGUE', 'migration SQL requires individual DDL/DML statements without leading comments or transaction control');
    }
    let operation;
    if (m.operation !== undefined) {
      const value = m.operation;
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.keys(value).sort().join(',') !== 'domain,kind' ||
          ![lean.KIND, sealing.KIND, realtimeReceiptRemoval.KIND, 'tenant-insertion-v1', 'tenant-insertion-binding-v1', 'clinical-storage-size-v1', 'clinical-storage-size-removal-v1', 'identifier-array-index-v1'].includes(value.kind) ||
          !(value.kind === lean.KIND ? ['entries', 'treatments'] : value.kind === sealing.KIND ? ['devicestatus']
            : value.kind === realtimeReceiptRemoval.KIND ? realtimeReceiptRemoval.DOMAINS
            : value.kind === 'clinical-storage-size-v1' || value.kind === 'clinical-storage-size-removal-v1' ? require('../storage/clinical-storage-size-sql').DOMAINS
            : value.kind === 'identifier-array-index-v1' ? require('../storage/identifier-array-index-sql').DOMAINS : insertion.DOMAINS).includes(value.domain)) {
        throw new MigrationError('MIG_OPERATION', 'the migration requires a reviewed operation for this domain');
      }
      if (value.kind === 'identifier-array-index-v1' && m.name !== require('../storage/identifier-array-index-sql').NAME(value.domain)) {
        throw new MigrationError('MIG_OPERATION', 'the identifier-array index operation has one reviewed name per domain');
      }
      if (value.kind === realtimeReceiptRemoval.KIND && m.name !== realtimeReceiptRemoval.NAME) {
        throw new MigrationError('MIG_OPERATION', 'the realtime receipt removal operation has one reviewed name');
      }
      if (value.kind === 'clinical-storage-size-removal-v1' && m.name !== require('../storage/clinical-storage-size-sql').REMOVAL_NAME(value.domain)) {
        throw new MigrationError('MIG_OPERATION', 'the storage-size removal operation has one reviewed name per domain');
      }
      if (value.kind === sealing.KIND && m.name !== sealing.NAME) throw new MigrationError('MIG_OPERATION', 'unknown device-status layout');
      if (value.kind === lean.KIND && m.name !== lean.NAME(value.domain)) throw new MigrationError('MIG_OPERATION', 'unknown lean clinical layout');
      const frozen = frozenIn(m, options);
      const expected = frozen ? null : value.kind === lean.KIND ? lean.build({ domain: value.domain, namespace: INSERTION_NAMESPACE, storageKeysNamespace: STORAGE_KEYS_NAMESPACE })
        : value.kind === sealing.KIND ? sealing.build({ namespace: INSERTION_NAMESPACE, storageKeysNamespace: STORAGE_KEYS_NAMESPACE })
        : value.kind === realtimeReceiptRemoval.KIND ? realtimeReceiptRemoval.build({ namespace: INSERTION_NAMESPACE, domain: value.domain })
        : value.kind === 'clinical-storage-size-v1'
        ? require('../storage/clinical-storage-size-sql').build({namespace: INSERTION_NAMESPACE, domain: value.domain})
        : value.kind === 'clinical-storage-size-removal-v1'
        ? require('../storage/clinical-storage-size-sql').removal({namespace: INSERTION_NAMESPACE, domain: value.domain})
        : value.kind === 'identifier-array-index-v1'
        ? require('../storage/identifier-array-index-sql').build({ namespace: INSERTION_NAMESPACE, domain: value.domain })
        : value.kind === 'tenant-insertion-v1'
        ? insertion.build({ namespace: INSERTION_NAMESPACE, domain: value.domain }).up
        : insertion.bindingCorrectionUp({ namespace: INSERTION_NAMESPACE, domain: value.domain });
      if (!frozen && JSON.stringify(m.up) !== JSON.stringify(expected)) {
        throw new MigrationError('MIG_OPERATION_SQL', 'typed operation SQL differs from its reviewed plan');
      }
      operation = Object.freeze({ kind: value.kind, domain: value.domain });
    } else if (m.up.some(sql => !/^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GRANT|REVOKE|COMMENT)\s/i.test(sql))) {
      throw new MigrationError('MIG_CATALOGUE', 'migration SQL requires individual DDL/DML statements without leading comments or transaction control');
    }
    if (typeof m.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(m.checksum) || m.checksum !== checksum(m.up)) {
      throw new MigrationError('MIG_CHECKSUM', 'catalogue checksum mismatch: ' + m.name);
    }
    return Object.freeze({ name: m.name, up: Object.freeze(m.up.slice()), checksum: m.checksum, ...(operation ? { operation } : {}) });
  }));
}

function loadCatalogue (file) {
  return validateCatalogue(JSON.parse(fs.readFileSync(file, 'utf8')));
}

// F5: a plain-SQL delta names the installation's schemas with these two tokens,
// exactly as a typed operation's stored SQL does. Rendering replaces each with
// the validated bound name; a delta that carries the storage-keys token needs
// the storage-keys binding, like the lean operations.
function usesStorageKeys (migration) {
  return Array.isArray(migration?.up) && migration.up.some(sql => typeof sql === 'string' && sql.includes(STORAGE_KEYS_NAMESPACE));
}

function substitute (up, namespace, storageKeysNamespace) {
  return Object.freeze(up.map(sql => sql.split(INSERTION_NAMESPACE).join(namespace)
    .split(STORAGE_KEYS_NAMESPACE).join(storageKeysNamespace || STORAGE_KEYS_NAMESPACE)));
}

function renderMigration (migration, namespace, storageKeysNamespace, options) {
  if (typeof namespace !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(namespace) ||
      namespace === 'public' || namespace.startsWith('pg_') || namespace === 'information_schema') {
    throw new MigrationError('MIG_NAMESPACE', 'an explicit non-system migration namespace is required');
  }
  const [reviewed] = validateCatalogue({ version: 1, migrations: [migration] }, options);
  if (frozenIn(migration, options) && (reviewed.operation?.kind === lean.KIND || reviewed.operation?.kind === sealing.KIND)) {
    checkStorageBinding(namespace, storageKeysNamespace);
    return substitute(reviewed.up, namespace, storageKeysNamespace);
  }
  if (!reviewed.operation && usesStorageKeys(reviewed)) {
    checkStorageBinding(namespace, storageKeysNamespace);
    return substitute(reviewed.up, namespace, storageKeysNamespace);
  }
  if (!reviewed.operation && reviewed.up.some(sql => sql.includes(INSERTION_NAMESPACE))) return substitute(reviewed.up, namespace);
  if (reviewed.operation?.kind === lean.KIND) {
    checkStorageBinding(namespace, storageKeysNamespace);
    return Object.freeze(lean.build({ domain: reviewed.operation.domain, namespace, storageKeysNamespace }));
  }
  if (reviewed.operation?.kind === sealing.KIND) {
    checkStorageBinding(namespace, storageKeysNamespace);
    return Object.freeze(sealing.build({ namespace, storageKeysNamespace }));
  }
  return reviewed.operation
    ? Object.freeze(reviewed.up.map(sql => sql.split(INSERTION_NAMESPACE).join(namespace)))
    : reviewed.up;
}

function checkStorageBinding (namespace, storageKeysNamespace) {
  if (typeof storageKeysNamespace !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(storageKeysNamespace) ||
      storageKeysNamespace === namespace || storageKeysNamespace.startsWith('pg_') || ['public', 'information_schema'].includes(storageKeysNamespace)) {
    throw new MigrationError('MIG_STORAGE_KEYS_BINDING', 'a distinct explicit storage keys namespace is required');
  }
}

function operationTables (migration) {
  const [reviewed] = validateCatalogue({ version: 1, migrations: [migration] });
  return Object.freeze(reviewed.operation && reviewed.operation.kind === 'tenant-insertion-v1' ? ['tenant_insertion_ordinal', reviewed.operation.domain] : []);
}

module.exports = { MigrationError, checksum, validateCatalogue, loadCatalogue, renderMigration, operationTables, usesStorageKeys, frozenIn, INSERTION_NAMESPACE, STORAGE_KEYS_NAMESPACE, checkStorageBinding };
