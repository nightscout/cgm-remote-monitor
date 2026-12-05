'use strict';
// covers: lib/tenant-lifecycle/resend-order.js, lib/tenant-lifecycle/index.js, lib/tenant-operations/catalogues.js, lib/server/ordinary-deployment-grants.js
const assert = require('node:assert/strict');
const order = require('../lib/tenant-lifecycle/resend-order');
const lifecycle = require('../lib/tenant-lifecycle');
const artifacts = require('../lib/tenant-lifecycle/artifact');
const common = require('../lib/tenant-operations/common');
const { insertionGrants } = require('../lib/server/ordinary-deployment-grants');
const { createdTables } = require('../lib/tenant-operations/catalogues');
const candidate = require('../migrations/candidates/postgres-food-v1.json');
const A = '11111111-1111-4111-8111-111111111111';
function artifact () {
  return artifacts.buildArtifact({ tenant: A, sourceCommit: 'f'.repeat(40), exportedAt: 1700000000000,
    catalogues: [{ kind: 'food', namespace: 'owned_food', ledger: candidate.migrations,
      tables: [{ table: 'food', columns: [{ name: 'tenant_id', type: 'uuid' }, { name: 'id_kind', type: 'text' },
        { name: 'doc', type: 'jsonb' }],
      rows: [{ tenant_id: A, id_kind: 'string', doc: { _id: 'synthetic' } }] }] }] });
}

describe('clinical order lifecycle inventory', function () {
  it('exports the logical clinical table for default and socket catalogues', function () {
    const socket = require('../lib/server/tenant-socket-order-port').catalogues;
    for (const { kind, candidate, tables } of lifecycle.admittedCatalogue().filter(entry =>
      ['entries', 'treatments', 'devicestatus', 'profile', 'food'].includes(entry.kind))) {
      assert.deepEqual(tables, [kind]);
      for (const catalogue of [candidate, socket[kind]].filter(Boolean)) {
        const step = { kind, namespace: 'owned_' + kind, catalogue, tables };
        // Lean clinical tables are physical `_rows` tables behind the logical view, and a
        // plan without the storage_keys step refuses them (C3(3): one layout).
        if (['entries', 'treatments'].includes(kind)) {
          assert.deepEqual(createdTables(catalogue), [kind + '_rows']);
          assert.throws(() => common.plan([step]), { message: 'OPERATIONS_STORAGE_KEYS_BINDING' });
          continue;
        }
        assert.deepEqual(createdTables(catalogue), tables);
        // Sealed device-status days reference the installation's storage keys:
        // a plan without the storage_keys step refuses the sealing catalogue.
        if (require('../lib/storage/devicestatus-sealing').selected(catalogue)) {
          assert.throws(() => common.plan([step]), { message: 'OPERATIONS_STORAGE_KEYS_BINDING' });
          continue;
        }
        assert.deepEqual(common.plan([step])[0].tables, tables);
      }
    }
  });

  it('restores records by their relative rank and refuses duplicate, absent and noncanonical ranks', function () {
    const records = [{ id: 'a', rank: '2' }, { id: 'z', rank: '1' }];
    const ranked = rows => order.byRank(rows, row => row.rank);
    assert.deepEqual(ranked(records).map(row => row.id), ['z', 'a']);
    for (const rank of ['1', '3', '0', '01', '-1', null]) {
      assert.throws(() => ranked([{ rank }, { rank: '1' }]), { code: 'LIFECYCLE_LOGICAL_ORDER_UNAVAILABLE' });
    }
  });

  it('refuses new-schema import without real maintenance before entering any transaction', async function () {
    const selectedLifecycle = lifecycle.createLifecycle({ catalogues: [{ kind: 'food', candidate, tables: ['food'] }] });
    const connection = { transaction: () => assert.fail('no maintenance: no SQL body may start') };
    await assert.rejects(selectedLifecycle.importArtifact(connection, artifact(), { tenant: A, namespaces: { food: 'owned_food' } }), { code: 'LIFECYCLE_MAINTENANCE_REQUIRED' });
  });

  it('requires actual held maintenance for clock-bearing logical reconciliation', async function () {
    const clock = require('../migrations/candidates/postgres-write-clock-v1.json');
    const selectedLifecycle = lifecycle.createLifecycle({ catalogues: [
      { kind: 'food', candidate, tables: ['food'] },
      { kind: 'clock', candidate: clock, tables: ['tenant_write_clock'] }
    ] });
    const original = artifact();
    const catalogues = original.manifest.catalogues.map(entry => ({ ...entry, tables: entry.tables.map(table => ({
      ...table, rows: original.tables[entry.kind + '.' + table.table]
    })) }));
    catalogues.push({ kind: 'clock', namespace: 'owned_clock', ledger: clock.migrations, tables: [{
      table: 'tenant_write_clock', columns: [{ name: 'tenant_id', type: 'uuid' }, { name: 'last_stamp', type: 'bigint' }],
      rows: [{ tenant_id: A, last_stamp: '1000' }]
    }] });
    const snapshot = artifacts.buildArtifact({ tenant: A, sourceCommit: 'f'.repeat(40), exportedAt: 1700000000000, catalogues });
    const connection = { transaction: fn => fn(), query: () => assert.fail('forged claim must refuse before SQL') };
    const scope = require('../lib/storage/tenant-scope'), previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
    try { await assert.rejects(selectedLifecycle.importArtifact(connection, snapshot, { tenant: A,
      namespaces: { food: 'owned_food', clock: 'owned_clock' }, maintenanceClaim: Object.freeze({})
    }), { code: 'LIFECYCLE_RESTORE_CLAIM_INVALID' }); } finally { scope.setTenancyMode(previous); }
  });

  it('restricts sequence-backed order on serving, reader and restore grants', function () {
    for (const mode of ['serving', 'reader', 'restore']) {
      const grants = insertionGrants({ namespace: 'owned_profile', domain: 'profile', role: 'actor', mode, catalogue: require('../migrations/candidates/postgres-profile-socket-order-v1.json') }).join(' ');
      assert.doesNotMatch(grants, /resend_order|SEQUENCE/);
      if (mode === 'reader') assert.doesNotMatch(grants, /UPDATE|DELETE|INSERT/);
      else assert.match(grants, /INSERT\(tenant_id,id_kind,doc/);
    }
  });

  it('keeps PostgreSQL timestamp precision in COPY restore parameters', function () {
    const { fields } = require('../lib/tenant-lifecycle/copy-table');
    assert.deepEqual(fields('"2026-11-07 00:00:00.123456+00","",,"a,b"\n'), [
      ['2026-11-07 00:00:00.123456+00', '', null, 'a,b']
    ]);
  });
});
