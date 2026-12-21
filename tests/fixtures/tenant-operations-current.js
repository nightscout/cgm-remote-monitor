'use strict';

// Actual tenant-operations native fixture inputs, also exercised by recording
// tests. The current resend rank and the explicit old-binary rollback source
// have different columns; never substitute the old schema for current tests.
// Profile is the ordered document layout that remains (C3(3): entries and treatments are lean-only).
const profile = require('../../migrations/candidates/postgres-profile-socket-order-v1.json');
const clock = require('../../migrations/candidates/postgres-write-clock-v1.json');
const { createdTables } = require('../../lib/tenant-operations/catalogues');
const common = require('../../lib/tenant-operations/common');
// The older ledger is the resend-order prefix (0001, 0002): 0002 adds the rank only to an empty table
// (socket_order_requires_empty), so an upgrade over stored rows starts after it and applies 0098, 0101, 0102.
const older = { version: 1, migrations: profile.migrations.slice(0, 2) };

function catalogues (ns, old = false) {
  const candidate = old ? older : profile;
  return [
    { kind: 'profile', namespace: ns.profile, catalogue: candidate, tables: createdTables(candidate) },
    { kind: 'clock', namespace: ns.clock, catalogue: clock, tables: createdTables(clock) }
  ];
}

function upgradePlan (ns) {
  return { catalogues: catalogues(ns), sourceCatalogues: catalogues(ns, true) };
}

async function seedProfile (connection, namespace, rows) {
  if (!common.namespaceValid(namespace)) throw new TypeError('Fixture namespace required');
  await connection.query('BEGIN');
  try {
    for (const row of rows) {
      await connection.query("SELECT set_config('app.current_tenant_id',$1,true)", [row.tenant]);
      await connection.query('INSERT INTO "' + namespace + '".profile (tenant_id,id_kind,doc) VALUES ($1,$2,$3::jsonb)',
        [row.tenant, row.kind, JSON.stringify(row.doc)]);
    }
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  }
}

function applicationAcl (role, old = false) {
  if (old) return { role }; // Explicit pre-counter rollback catalogue only.
  return {
    grants: [
      { role, kind: 'profile', table: 'schema_migrations', privileges: ['SELECT'] },
      { role, kind: 'profile', table: 'profile', privileges: ['SELECT', 'DELETE'],
        columnPrivileges: { INSERT: ['tenant_id', 'id_kind', 'doc'], UPDATE: ['doc', 'id_kind'] } },
      { role, kind: 'clock', table: 'schema_migrations', privileges: ['SELECT'] },
      { role, kind: 'clock', table: 'tenant_write_clock', privileges: ['SELECT'] }
    ]
  };
}

async function observe (connection, ns, old = false) {
  for (const namespace of Object.values(ns)) if (!common.namespaceValid(namespace)) throw new TypeError('Fixture namespace required');
  // Independent direct SQL, without artifact codecs or common.summarize.
  const rows = await connection.query('SELECT tenant_id,id_kind,doc FROM "' + ns.profile + '".profile ORDER BY tenant_id,id_kind,doc::text');
  const stamps = await connection.query('SELECT tenant_id,last_stamp FROM "' + ns.clock + '".tenant_write_clock ORDER BY tenant_id');
  const order = old ? [] : (await connection.query('SELECT tenant_id,id_kind,doc,resend_order FROM "' + ns.profile + '".profile ORDER BY tenant_id,resend_order')).rows;
  return { rows: rows.rows, stamps: stamps.rows, order };
}

module.exports = { upgradePlan, catalogues, seedProfile, applicationAcl, observe, older };
