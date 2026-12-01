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

// Revocation through the deployment admin API (C6(3) admin bullet, C6(5);
// ruled 2026-12-01): PUT /v1/tenants/{id}/restore-authority/{role}. The admin
// role's provisioning login holds SELECT, INSERT and UPDATE(active) on the
// authority table, under row-security policies that name that login only and
// bind the tenant. The policies name a deployment's login, so they are
// deployment grants (provisionerGrants), not catalogue migrations; a re-apply
// replaces the same three policies (ADMIN_POLICIES). No boot check audits the
// authority table's policies (C6(1)), so nothing else has to admit them.
const SAFE = /^[a-z][a-z0-9_]{0,62}$/;
const BOUND = "tenant_id = nullif(current_setting('app.current_tenant_id', true), '')::uuid";
const ADMIN_POLICIES = Object.freeze([
  Object.freeze({ name: 'tenant_restore_authority_admin_read', command: 'r', using: BOUND, check: null }),
  Object.freeze({ name: 'tenant_restore_authority_admin_insert', command: 'a', using: null, check: BOUND }),
  Object.freeze({ name: 'tenant_restore_authority_admin_update', command: 'w', using: BOUND, check: BOUND })
]);
const COMMANDS = Object.freeze({ r: 'SELECT', a: 'INSERT', w: 'UPDATE' });
const safeName = value => SAFE.test(value || '') && !value.startsWith('pg_') && value !== 'public' && value !== 'information_schema';
function adminGrants ({ namespace, role } = {}) {
  if (!safeName(namespace) || !safeName(role)) throw new TypeError('Explicit restore authority namespace and admin role required');
  const table = '"' + namespace + '".' + TABLE, who = '"' + role + '"';
  return Object.freeze([
    'GRANT SELECT, INSERT, UPDATE (active) ON ' + table + ' TO ' + who,
    ...ADMIN_POLICIES.flatMap(policy => ['DROP POLICY IF EXISTS ' + policy.name + ' ON ' + table,
      'CREATE POLICY ' + policy.name + ' ON ' + table + ' FOR ' + COMMANDS[policy.command] + ' TO ' + who +
        (policy.using === null ? '' : ' USING (' + policy.using + ')') + (policy.check === null ? '' : ' WITH CHECK (' + policy.check + ')')])
  ]);
}

// An operator role, as C6(5) defines it: a role holding the C6(3) operator
// grants on the window (maintenance-window.js operatorGrants), not elevated,
// not a member of the catalogue's owner (ownership alone would pass the
// privilege test) and not the admin login itself. A serving role holds none of
// these UPDATE grants.
const WINDOW_COLUMNS = Object.freeze(['phase', 'generation', 'claim_id', 'artifact_digest']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = code => Object.assign(new Error(code), { code });
// Revoke (active false) or restore (active true) one tenant's restore authority
// for one operator role, as the admin login, in one transaction. Idempotent.
//   { id, outcome: 'applied', role, active }
//   refused TENANT_NOT_FOUND | TENANT_RESTORE_AUTHORITY_ROLE_REFUSED | TENANT_PROVISION_INCOMPLETE
// Throws TENANT_RESTORE_AUTHORITY_INVALID for a malformed id, role or value.
async function set (pool, { control, registry }, id, role, active) {
  if (!UUID.test(id || '') || !safeName(role) || typeof active !== 'boolean') throw fail('TENANT_RESTORE_AUTHORITY_INVALID');
  if (!safeName(control) || !safeName(registry)) throw new TypeError('Explicit restore authority namespaces required');
  const windows = '"' + control + '".tenant_lifecycle_windows', authority = '"' + control + '".' + TABLE;
  const client = await pool.connect(); let failure;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [id]);
    const known = (await client.query('SELECT 1 FROM "' + registry + '".tenant_registry WHERE tenant_id = $1', [id])).rows.length === 1;
    if (!known) { await client.query('ROLLBACK'); return { id, outcome: 'refused', code: 'TENANT_NOT_FOUND' }; }
    const found = (await client.query(`SELECT r.oid::text AS oid,
      NOT (r.rolsuper OR r.rolbypassrls) AND NOT pg_has_role(r.oid, c.relowner, 'MEMBER') AND r.rolname <> current_user
        AND ${WINDOW_COLUMNS.map((column, i) => 'has_column_privilege(r.oid, c.oid, $' + (i + 3) + "::text, 'UPDATE')").join(' AND ')} AS operator
      FROM pg_roles r CROSS JOIN pg_class c WHERE r.rolname = $1 AND c.oid = to_regclass($2)`, [role, windows, ...WINDOW_COLUMNS])).rows[0];
    if (found?.operator !== true) { await client.query('ROLLBACK'); return { id, outcome: 'refused', code: 'TENANT_RESTORE_AUTHORITY_ROLE_REFUSED' }; }
    const written = await client.query('INSERT INTO ' + authority + ' (tenant_id, role_oid, active) VALUES ($1, $2::oid, $3)' +
      ' ON CONFLICT (tenant_id, role_oid) DO UPDATE SET active = EXCLUDED.active RETURNING active', [id, found.oid, active]);
    if (written.rows.length !== 1 || written.rows[0].active !== active) throw fail('TENANT_PROVISION_FAILED');
    const committed = await client.query('COMMIT');
    if (committed.command !== 'COMMIT') throw fail('TENANT_PROVISION_FAILED');
    return { id, outcome: 'applied', role, active };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollback) { failure = rollback; }
    // A registered tenant without its lifecycle window (the foreign key) is incomplete.
    if (error?.code === '23503') return { id, outcome: 'refused', code: 'TENANT_PROVISION_INCOMPLETE' };
    failure = failure || error;
    throw error;
  } finally { client.release(failure); }
}

module.exports = { NAME, TABLE, predicate, refused, up, migration, ADMIN_POLICIES, adminGrants, set };
