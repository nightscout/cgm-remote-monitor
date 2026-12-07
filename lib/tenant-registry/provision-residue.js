'use strict';

// Every table of migrations/postgres that holds a tenant's records by
// `tenant_id` outside the clinical collections. API callers cannot supply a
// table or SQL. Current rows alone do not prove a fresh birth. The registry
// clock and its per-tenant change stamps are the deployment's change signal,
// not a tenant's records.
const { SCHEMA } = require('../migrations/postgres-check');
const tables = Object.freeze(['tenant_registry', 'tenant_registry_hosts', 'tenant_registry_keys',
  'legacy_credential_config', 'legacy_credential_subjects', 'legacy_data_keys', 'secret_records', 'secret_audit',
  'tenant_authorization_config', 'tenant_authorization_roles', 'tenant_authorization_subjects', 'tenant_authorization_subject_roles',
  'tenant_subject_admin_audit', 'tenant_owner_policy', 'tenant_owner_actors',
  'access_tenants', 'access_credentials', 'access_sessions', 'access_keys', 'management_session_requests',
  'tenant_write_clock', 'tenant_lifecycle_requests', 'tenant_lifecycle_ceremony', 'tenant_lifecycle_windows',
  'tenant_lifecycle_restore_authority', 'tenant_lifecycle_restore_audit', 'tenant_lifecycle_key_retention',
  'tenant_activity', 'tenant_activity_audit', 'tenant_lifecycle_restore_resume',
  'tenant_settings', 'tenant_connector_sources', 'tenant_settings_history', 'tenant_operator_policy']);
async function present (client,tenant) {
  const terms = tables.map(name => 'EXISTS(SELECT 1 FROM '+SCHEMA+'.'+name+' WHERE tenant_id=$1 LIMIT 1)');
  const row = (await client.query('SELECT '+terms.join(' OR ')+' AS retained_residue',[tenant])).rows[0];
  if (typeof row?.retained_residue !== 'boolean') throw Object.assign(new Error('TENANT_PROVISION_STORE_UNPREPARED'),{code:'TENANT_PROVISION_STORE_UNPREPARED'});
  return row.retained_residue;
}
module.exports = { tables, present };
