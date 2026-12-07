'use strict';

// Restore authority (C6(5), ruled 2026-12-01, D7 item 1): authority is per
// deployment and per operator role. A role that holds the operator grants of
// C6(3) is admitted to a tenant's window unless that tenant has an inactive
// tenant_lifecycle_restore_authority row for the role. An inactive row is a
// revocation; an active row is harmless. Serving identities hold no operator
// grant, so this rule never widens what a serving role can write. The window,
// resume and recommission policies carry the rule
// (migrations/postgres/0007_lifecycle_registry.sql).
const { SCHEMA } = require('../migrations/postgres-check');
const TABLE = 'tenant_lifecycle_restore_authority';

// `rows` are the caller's role's own authority rows for the bound tenant
// (`SELECT active ... WHERE tenant_id=$1 AND role_oid=CURRENT_USER`).
function refused (rows) {
  if (!Array.isArray(rows) || rows.length > 1) return true;
  return rows.length === 1 && rows[0].active !== true;
}

// Revocation through the deployment admin API (C6(3) admin bullet, C6(5);
// ruled 2026-12-01): PUT /v1/tenants/{id}/restore-authority/{role}. The admin
// role holds SELECT, INSERT and UPDATE(active) on the authority table, under
// row-security policies that bind the tenant (0008_grants.sql).
const SAFE = /^[a-z][a-z0-9_]{0,62}$/;
const safeName = value => SAFE.test(value || '') && !value.startsWith('pg_') && value !== 'public' && value !== 'information_schema';

// An operator role, as C6(5) defines it: a role holding the C6(3) operator
// grants on the window, not elevated,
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
async function set (pool, id, role, active) {
  if (!UUID.test(id || '') || !safeName(role) || typeof active !== 'boolean') throw fail('TENANT_RESTORE_AUTHORITY_INVALID');
  const windows = SCHEMA + '.tenant_lifecycle_windows', authority = SCHEMA + '.' + TABLE;
  const client = await pool.connect(); let failure;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [id]);
    const known = (await client.query('SELECT 1 FROM ' + SCHEMA + '.tenant_registry WHERE tenant_id = $1', [id])).rows.length === 1;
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

module.exports = { TABLE, refused, set };
