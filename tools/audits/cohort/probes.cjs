'use strict';
// Candidate repairs, applied only to a scratch catalogue in a disposable database (S4 phase 0).
// None is a catalogue proposal by itself: each is measured with the cohort sweep and its controls
// (cross-tenant and unbound calls under FORCE ROW LEVEL SECURITY return nothing).
const BOUND = "NULLIF(current_setting('app.current_tenant_id',true),'')::uuid";

// P1 (labels b-tree, plain-predicate intern) is the round-4 catalogue (contract C3(4)); its probes are retired.
const PROBES = {
  freeze: { about: 'the freeze catalogue as installed (no change)', sql: () => [] },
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
