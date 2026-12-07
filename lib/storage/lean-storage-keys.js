'use strict';

// The storage-key functions of the one schema (migrations/postgres/0002_clinical.sql).
// Each call uses the current transaction's tenant binding.
const { SCHEMA } = require('../migrations/postgres-check');
const identifier = /^[a-z][a-z0-9_]{0,62}$/;

function quote (value) {
  if (typeof value !== 'string' || !identifier.test(value) || value.startsWith('pg_') ||
      ['public', 'information_schema'].includes(value)) throw new TypeError('Explicit storage-key identifier required');
  return '"' + value + '"';
}

const NAMES = Object.freeze({
  tenantKey: SCHEMA + '.storage_tenant_key',
  ensureTenantKey: SCHEMA + '.ensure_storage_tenant_key',
  label: SCHEMA + '.storage_label',
  internLabel: SCHEMA + '.intern_storage_label'
});
const functions = () => NAMES;

module.exports = { functions, quote };
