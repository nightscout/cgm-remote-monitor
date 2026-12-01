'use strict';

// The lifecycle catalogue's row-level-security policies, as the native
// catalogue's restore-authority migration renders them (restore-authority.js).
// The catalogue structure is not re-audited at start or per operation
// (contracts C6(1)); forced row-level security is verified once per
// deployment (lib/migrations/deployment-verification.js).
const tenant = "tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid";
const owner = tenant + ' AND owner_pid = pg_backend_pid() AND owner_birth = tenant_lifecycle_backend_birth()';
const roleOwner = tenant + ' AND role_oid = CURRENT_USER::regrole::oid';
const restoreOwner = roleOwner + ' AND owner_pid = pg_backend_pid() AND owner_birth = tenant_lifecycle_backend_birth()';
const restoreAuthority = require('./restore-authority');
const appendColumns = Object.freeze({
  tenant_lifecycle_restore_resume: ['tenant_id','resume_id','claim_id','generation','artifact_digest','interrupted'],
  tenant_lifecycle_operation_clearance: ['tenant_id','operation_id','generation','marker_pid','marker_birth']
});
// `revocable`: the native catalogue's restore-authority rule (migration
// 0013, C6(5) 2026-12-01): an inactive row revokes; no row admits.
function policiesFor (name, revocable = false) {
  const result = name === 'schema_migrations' ? [] : [{command:'r',using:name === 'tenant_lifecycle_restore_authority' || name === 'tenant_lifecycle_restore_audit' || name === 'tenant_lifecycle_restore_resume' ? roleOwner : tenant,check:null}];
  if (name === 'tenant_lifecycle_operations') result.push({command:'a',using:null,check:owner+' AND finished = false'}, {command:'w',using:owner+' AND finished = false',check:owner+' AND finished = true'});
  // Provisioning inserts a tenant's window active at generation 1 (migration 0008,
  // decision provisioning-split); every later change is the restore authority's.
  const windowAuthority = tenant + ' AND ' + restoreAuthority.predicate('tenant_lifecycle_windows', revocable);
  if (name === 'tenant_lifecycle_windows') result.push({command:'w',using:windowAuthority,check:windowAuthority},
    {command:'a',using:null,check:tenant+" AND phase = 'active' AND generation = 1 AND claim_id IS NULL AND artifact_digest IS NULL"});
  if (name === 'tenant_lifecycle_restore_audit') result.push({command:'a',using:null,check:restoreOwner+" AND state = 'suspended'"}, {command:'w',using:restoreOwner,check:restoreOwner});
  if (Object.hasOwn(appendColumns,name)) {
    const authority = restoreAuthority.predicate(name, revocable);
    const record = name === 'tenant_lifecycle_restore_resume'
      ? "EXISTS (SELECT 1 FROM tenant_lifecycle_restore_audit r WHERE r.claim_id = tenant_lifecycle_restore_resume.claim_id AND r.tenant_id = tenant_lifecycle_restore_resume.tenant_id AND r.generation = tenant_lifecycle_restore_resume.generation AND r.artifact_digest = tenant_lifecycle_restore_resume.artifact_digest AND ((r.state = 'suspended' AND tenant_lifecycle_restore_resume.interrupted = 'before-data') OR (r.state = 'restored' AND tenant_lifecycle_restore_resume.interrupted = 'data-replaced')))"
      : 'EXISTS (SELECT 1 FROM tenant_lifecycle_operations o WHERE o.operation_id = tenant_lifecycle_operation_clearance.operation_id AND o.tenant_id = tenant_lifecycle_operation_clearance.tenant_id AND o.generation = tenant_lifecycle_operation_clearance.generation AND o.owner_pid = tenant_lifecycle_operation_clearance.marker_pid AND o.owner_birth = tenant_lifecycle_operation_clearance.marker_birth AND o.finished = false)';
    result.push({command:'a',using:null,check:restoreOwner+' AND '+authority+' AND '+record});
  }
  return result;
}
module.exports = { policiesFor, appendColumns };
