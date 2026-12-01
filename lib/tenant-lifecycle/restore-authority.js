'use strict';

// Restore authority (C6(5), ruled 2026-12-01, D7 item 1): authority is per
// deployment and per operator role. A role that holds the operator grants of
// C6(3) (checked by operation-window-readiness with `maintenance: true`, and
// by the privileges themselves in the database) is admitted to a tenant's
// window unless that tenant has an inactive tenant_lifecycle_restore_authority
// row for the role. An inactive row is a revocation; an active row is
// harmless. Serving identities hold no operator grant, so this predicate never
// widens what a serving role can write.
//
// The native lifecycle catalogue gets the rule from forward migration
// NAME, which rewrites every policy that read the old rule (an active row
// required). The retired candidate catalogue (postgres-candidate.json alone,
// legacy-topology-retirement) keeps its policies, so its windows keep the old
// rule; `revocable` selects which one a check applies.
const NAME = '0013_restore_authority_revocation';
const TABLE = 'tenant_lifecycle_restore_authority';

function predicate (table, revocable) {
  const match = 'a.tenant_id = ' + table + '.tenant_id AND a.role_oid = CURRENT_USER::regrole::oid';
  return revocable
    ? 'NOT EXISTS (SELECT 1 FROM ' + TABLE + ' a WHERE ' + match + ' AND NOT a.active)'
    : 'EXISTS (SELECT 1 FROM ' + TABLE + ' a WHERE ' + match + ' AND a.active)';
}

// `rows` are the caller's role's own authority rows for the bound tenant
// (`SELECT active ... WHERE tenant_id=$1 AND role_oid=CURRENT_USER`).
function refused (rows, revocable) {
  if (!Array.isArray(rows) || rows.length > 1) return true;
  return revocable ? rows.length === 1 && rows[0].active !== true : rows.length !== 1 || rows[0].active !== true;
}

// The forward migration: the same policy names, the revocation predicate.
// Built from the readiness definitions so the installed policies and the
// policies readiness admits cannot drift apart.
function up () {
  const readiness = require('./operation-window-readiness');
  const recommission = require('./recommission-readiness');
  const clause = policy => (policy.using === null ? '' : ' USING (' + policy.using + ')') + (policy.check === null ? '' : ' WITH CHECK (' + policy.check + ')');
  const find = (list, command) => list.find(policy => policy.command === command);
  return Object.freeze([
    'ALTER POLICY tenant_restore_windows_update ON tenant_lifecycle_windows' + clause(find(readiness.policiesFor('tenant_lifecycle_windows', true), 'w')),
    'ALTER POLICY tenant_restore_resume_insert ON tenant_lifecycle_restore_resume' + clause(find(readiness.policiesFor('tenant_lifecycle_restore_resume', true), 'a')),
    'ALTER POLICY tenant_operation_clearance_insert ON tenant_lifecycle_operation_clearance' + clause(find(readiness.policiesFor('tenant_lifecycle_operation_clearance', true), 'a')),
    'ALTER POLICY tenant_recommission_insert ON tenant_lifecycle_recommission' + clause(find(recommission.policies(), 'a')),
    'ALTER POLICY tenant_recommission_activate ON tenant_lifecycle_recommission' + clause(find(recommission.policies(), 'w'))
  ]);
}

function migration () {
  const statements = up();
  return Object.freeze({ name: NAME, up: statements, checksum: require('../migrations/catalogue').checksum(statements) });
}

module.exports = { NAME, TABLE, predicate, refused, up, migration };
