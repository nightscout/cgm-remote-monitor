'use strict';

// Retain the immutable pre-counter prefix for historical identity/sequence unit
// vectors. These vectors exercise legacy restore/rollback support; current
// tenant-local schema/role/maintenance acceptance has its own tests and native
// campaign. Do not relabel an old protocol double as a current schema oracle.
const oldIdentity = {
  "entries": {
    "name": "0002_entries_insertion_order",
    "up": [
      "ALTER TABLE entries ADD COLUMN insertion_ordinal bigint GENERATED ALWAYS AS IDENTITY"
    ],
    "checksum": "edda7b234df342d121cda2e655b2a6fdae1c59a0c92a0bdf604007204c278cce"
  },
  "profile": {
    "name": "0002_profile_socket_order",
    "up": [
      "ALTER TABLE profile ADD CONSTRAINT socket_order_requires_empty CHECK (false) NOT VALID",
      "ALTER TABLE profile VALIDATE CONSTRAINT socket_order_requires_empty",
      "ALTER TABLE profile DROP CONSTRAINT socket_order_requires_empty",
      "ALTER TABLE profile ADD COLUMN insertion_ordinal bigint GENERATED ALWAYS AS IDENTITY",
      "CREATE INDEX profile_tenant_insertion ON profile (tenant_id, insertion_ordinal)"
    ],
    "checksum": "0de4dc9493a4122cf843dccd741077b3fa0b906daad839d1b123ab85325121df"
  }
};

function legacyInsertionCatalogue (candidate) {
  const [first] = candidate.migrations;
  if (/^0001_(entries|treatments|devicestatus|profile|food|activity|settings)$/.test(first.name)) {
    const kind = first.name.slice(5);
    const ranked = candidate.migrations.some(m => m.name === '0002_' + kind + '_resend_order');
    return { ...candidate, migrations: ranked && oldIdentity[kind] ? [first, oldIdentity[kind]] : [first] };
  }
  return { ...candidate, migrations: candidate.migrations.filter(migration => !migration.operation) };
}

function legacyInsertionEntry (entry) {
  return { ...entry, candidate: legacyInsertionCatalogue(entry.candidate),
    tables: entry.tables.filter(table => table !== 'tenant_insertion_ordinal') };
}

module.exports = { legacyInsertionCatalogue, legacyInsertionEntry };
