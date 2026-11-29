'use strict';
// Candidate repairs, applied only to a scratch catalogue in a disposable database (S4 phase 0).
// None is a catalogue proposal by itself: each is measured with the cohort sweep and its controls
// (cross-tenant and unbound calls under FORCE ROW LEVEL SECURITY return nothing).
const BOUND = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";

function labelsBtree (NS, { guard }) {
  const K = NS.keys;
  // The lookup is the policy column plus two text COLLATE "C" columns: every operator is leakproof, so the
  // b-tree serves it under row security (leakproof-btree-lookups form 1).
  const insert = guard
    ? `INSERT INTO ${K}.storage_labels(tenant_id,kind,value) SELECT ${BOUND},label_kind,label_value WHERE NOT EXISTS (SELECT FROM ${K}.storage_labels WHERE tenant_id=${BOUND} AND kind=label_kind AND value=label_value) ON CONFLICT (tenant_id,kind,value) DO NOTHING;`
    : `INSERT INTO ${K}.storage_labels(tenant_id,kind,value) VALUES (${BOUND},label_kind,label_value) ON CONFLICT (tenant_id,kind,value) DO NOTHING;`;
  // The function is replaced before the constraint goes: its ON CONFLICT ON CONSTRAINT depends on it.
  return [
    `CREATE UNIQUE INDEX storage_labels_tenant_kind_value ON ${K}.storage_labels (tenant_id, kind, value)`,
    `CREATE OR REPLACE FUNCTION ${K}.intern_storage_label(label_kind text, label_value text) RETURNS integer LANGUAGE sql VOLATILE STRICT SECURITY INVOKER BEGIN ATOMIC
      SELECT ${K}.ensure_storage_tenant_key(); ${insert}
      SELECT label_key FROM ${K}.storage_labels WHERE tenant_id=${BOUND} AND kind=label_kind AND value=label_value; END`,
    `ALTER TABLE ${K}.storage_labels DROP CONSTRAINT storage_label_identity_unique`
  ];
}

const PROBES = {
  freeze: { about: 'the freeze catalogue as installed (no change)', sql: () => [] },
  'labels-btree': { about: 'P1: unique b-tree (tenant_id, kind, value) replaces the composite hash exclusion; intern keeps its NOT EXISTS guard', sql: NS => labelsBtree(NS, { guard: true }) },
  'labels-btree-noguard': { about: 'P1b: as P1, intern is a bare INSERT ... ON CONFLICT DO NOTHING then SELECT (identity burn check)', sql: NS => labelsBtree(NS, { guard: false }) },
  'shared-labels': {
    about: 'P4: one tenant-agnostic dictionary (kind, value) without tenant_id, readable by the api role (no row security)',
    sql: (NS, role) => [
      `CREATE TABLE ${NS.keys}.s4p0_shared_labels (label_key integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, kind text COLLATE "C" NOT NULL, value text COLLATE "C" NOT NULL, UNIQUE (kind, value))`,
      `GRANT SELECT ON ${NS.keys}.s4p0_shared_labels TO ${role}`
    ],
    // After seeding: the distinct (kind, value) of every tenant's labels.
    fill: NS => [`INSERT INTO ${NS.keys}.s4p0_shared_labels(kind,value) SELECT DISTINCT kind, value FROM ${NS.keys}.storage_labels ORDER BY 1, 2`]
  }
};
async function apply (name, admin, NS, role) {
  const probe = PROBES[name];
  if (!probe) throw new Error('unknown probe ' + name + ' (known: ' + Object.keys(PROBES).join(', ') + ')');
  for (const sql of probe.sql(NS, role)) await admin.query(sql);
}
async function fill (name, admin, NS) { for (const sql of (PROBES[name].fill || (() => []))(NS)) await admin.query(sql); }
module.exports = { apply, fill, PROBES, BOUND };
