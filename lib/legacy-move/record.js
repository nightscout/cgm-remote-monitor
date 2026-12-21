'use strict';

// The per-tenant migration record: the only state the legacy move components
// share (roadmap section 4, invariant 3). The controller is its only writer.
// Two adapters keep one interface: PostgreSQL (record-postgres.js) for the
// admin role, and memory for tests and the CLI's dry checks.
//
//   get(tenant) -> record | null
//   list({ tenants?, cohort? }) -> [record]     ordered by tenant
//   insert(record) -> record                    MIGRATION_ENROLL_CONFLICT | MIGRATION_HOSTNAME_TAKEN
//   update(tenant, revision, changes, { route }) -> record
//       compare-and-set on revision (MIGRATION_CONCURRENT_CHANGE); route:true
//       advances the route generation in the same transaction
//   routes() -> { generation, routes: [{ hostname, active, legacy_upstream, tenant }] }
//
// Times are epoch milliseconds or null.
// No state machine (roadmap 4.10): each field is one step's fact.
//   active          the route: legacy | multitenant (route-legacy, route-multitenant)
//   legacyActive    the legacy worker runs (legacy-active, legacy-inactive; false once retired)
//   delivery        multitenant holds delivery settings (delivery-on, delivery-off)
//   connectorSince  follow is on since (follow-on, follow-off)
//   routedAt        the last route change
//   lastStep, lastOk  the last step run on the tenant and whether its receipt was ok
const FIELDS = Object.freeze(['tenant', 'hostname', 'legacyUpstream', 'cohort', 'source', 'active', 'legacyActive', 'delivery',
  'connectorSince', 'routedAt', 'comparedAt', 'compareOk', 'compareReceipt', 'loadReceipt', 'catchupReceipt',
  'retiredAt', 'lastStep', 'lastOk', 'enrolledAt', 'updatedAt', 'revision']);
const fail = code => Object.assign(new Error(code), { code });

function memory () {
  const rows = new Map(); let generation = 0;
  const copy = row => row ? JSON.parse(JSON.stringify(row)) : null;
  return Object.freeze({
    async get (tenant) { return copy(rows.get(tenant)); },
    async list ({ tenants, cohort } = {}) {
      return [...rows.values()].filter(row => (!tenants || tenants.includes(row.tenant)) && (cohort === undefined || row.cohort === cohort))
        .sort((a, b) => a.tenant.localeCompare(b.tenant)).map(copy);
    },
    async insert (record) {
      if (rows.has(record.tenant)) throw fail('MIGRATION_ENROLL_CONFLICT');
      if ([...rows.values()].some(row => row.hostname === record.hostname)) throw fail('MIGRATION_HOSTNAME_TAKEN');
      rows.set(record.tenant, copy({ ...record, revision: 1 })); generation++;
      return copy(rows.get(record.tenant));
    },
    async update (tenant, revision, changes, { route = false } = {}) {
      const row = rows.get(tenant);
      if (!row || row.revision !== revision) throw fail('MIGRATION_CONCURRENT_CHANGE');
      rows.set(tenant, copy({ ...row, ...changes, revision: revision + 1 }));
      if (route) generation++;
      return copy(rows.get(tenant));
    },
    async routes () {
      return { generation, routes: [...rows.values()].sort((a, b) => a.hostname.localeCompare(b.hostname))
        .map(row => ({ hostname: row.hostname, active: row.active, legacy_upstream: row.legacyUpstream, tenant: row.tenant })) };
    },
    async close () {}
  });
}

module.exports = { FIELDS, memory };
