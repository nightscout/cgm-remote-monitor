'use strict';
// Transaction/storage protocol double. Native role/SQL/lock acceptance is separate.
const assert = require('node:assert/strict');
const scope = require('../../lib/storage/tenant-scope');
const artifacts = require('../../lib/tenant-lifecycle/artifact');
const clone = value => JSON.parse(JSON.stringify(value));
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const BASE = 1700000000000;
// The restore requires the artifact's ledger to be a prefix of the database's.
const LEDGER = [{ name: '0001_synthetic', checksum: 'a'.repeat(64) }];
// The table list the caller hands the restore: two clinical tables, the clock and preserved authority.
const TABLES = ['profile', 'activity', 'tenant_write_clock', 'access_tenants', 'access_credentials', 'access_sessions', 'access_keys'];
// Profile is the ordered document layout (C3(3): entries and treatments are lean-only, and a lean table is not modelled here).
const row = (id, value, modified = 4000, ordinal = '1') => ({ tenant_id: A, id_kind: 'string',
  doc: { _id: id, identifier: id, value, NSCLIENT_ID: 'synthetic', startDate: '2023-11-14', store: { Synthetic: { dia: id === 'stable' ? 3 : 9 } }, created_at: '2023-11-14T00:00:00.000Z', srvCreated: BASE + 10, srvModified: BASE + modified }, resend_order: ordinal });
function fixture () {
  const desired = { profile: [row('missing', 'old-missing', 1000, '3'), row('stable', 'same', 1000, '1'), row('changed', 'old', 1000, '2')],
    activity: [{ tenant_id: A, id_kind: 'string', doc: { _id: 'activity-old', created_at: '2023-11-14T00:00:00Z', value: 'old' } }] };
  const durable = { clock: { [A]: String(BASE + 10000), [B]: String(BASE + 20000) },
    tables: { profile: [row('stable', 'same', 4000, '7'), row('changed', 'newer', 5000, '11'), row('postbackup', 'new', 6000, '17'), { ...row('foreign', 'B-current', 20000, '29'), tenant_id: B }],
      activity: [{ tenant_id: A, id_kind: 'string', doc: { _id: 'activity-old', created_at: '2023-11-14T00:00:00Z', value: 'newer' } }, { tenant_id: A, id_kind: 'string', doc: { _id: 'activity-post', created_at: '2023-11-15T00:00:00Z' } }] },
    authority: { active: true, generation: 9, secret: 'CURRENT_SYNTHETIC_SECRET', checkpoint: 9999 } };
  const described = ['profile', 'activity', 'tenant_write_clock'].map(table => ({ table,
    columns: table === 'tenant_write_clock' ? [{ name: 'tenant_id', type: 'uuid' }, { name: 'last_stamp', type: 'bigint' }, { name: 'last_delete_stamp', type: 'bigint' }] : [{ name: 'tenant_id', type: 'uuid' }, { name: 'id_kind', type: 'text' }, { name: 'doc', type: 'jsonb' }, ...(table !== 'activity' ? [{ name: 'resend_order', type: 'bigint' }] : [])],
    rows: table === 'tenant_write_clock' ? [{ tenant_id: A, last_stamp: '1000', last_delete_stamp: '0' }] : desired[table] }));
  const artifact = artifacts.buildArtifact({ tenant: A, sourceCommit: 'f'.repeat(40), exportedAt: 1700000000000, ledger: LEDGER, tables: described });
  const f = { tables: TABLES, desired, artifact, durable, hooks: [], trace: [], token: Object.freeze({}), admissionCalls: 0 };
  const state = () => f.working || f.durable;
  const domain = sql => Object.keys(desired).find(kind => sql.includes('nightscout.' + kind + ' ') || sql.includes('nightscout."' + kind + '"'));
  f.begin = () => { f.working = clone(f.durable); f.hooks = []; };
  f.rollback = () => { delete f.working; f.hooks = []; };
  f.commit = async () => { f.durable = f.working; delete f.working; for (const hook of f.hooks) await hook(); f.hooks = []; };
  const sequence = { profile: 29 };
  f.appendB = () => {
    const witness = String(++sequence.profile);
    for (const target of [f.durable, f.working].filter(Boolean)) {
      const next = Number(target.clock[B]) + 1;
      target.tables.profile.push({ ...row('B-during', 'new-B', next - BASE, witness), tenant_id: B });
      target.clock[B] = String(next);
    }
  };
  f.connection = { transaction: fn => fn(), afterCommit: fn => { assert(f.working); f.hooks.push(fn); }, query: async (sql, values = []) => {
    f.trace.push({ sql, values: clone(values) }); const s = state();
    if (sql.includes('schema_migrations')) return { rows: clone(LEDGER) };
    if (sql.startsWith('SELECT') && sql.includes('tenant_write_clock')) return { rows: s.clock[values[0]] === undefined ? [] : [{ last_stamp: s.clock[values[0]] }] };
    if (sql.startsWith('UPDATE') && sql.includes('tenant_write_clock')) { assert.equal(s.clock[values[1]], String(values[2])); s.clock[values[1]] = String(values[0]); return { rowCount: 1, rows: [] }; }
    const kind = domain(sql); if (!kind) throw new Error('Unmodelled SQL: ' + sql);
    if (sql.startsWith('DELETE')) { s.tables[kind] = s.tables[kind].filter(r => r.tenant_id !== values[0]); return { rows: [] }; }
    if (sql.startsWith('INSERT')) { const next = { tenant_id: values[0], id_kind: values[1], doc: JSON.parse(values[2]) }; if (Object.hasOwn(sequence, kind)) next.resend_order = String(++sequence[kind]); s.tables[kind].push(next); return { rowCount: 1, rows: [] }; }
    let rows = s.tables[kind].filter(r => r.tenant_id === (values[0] === A || values[0] === B ? values[0] : scope.currentTenant()));
    if (sql.includes('ORDER BY resend_order')) rows = rows.slice().sort((a, b) => BigInt(a.resend_order) < BigInt(b.resend_order) ? -1 : 1);
    if (sql.includes('LIMIT') && kind === 'profile') rows = rows.filter(r => r.doc.NSCLIENT_ID === 'synthetic').slice(0, 1);
    return { rows: clone(rows) };
  } };
  return f;
}
async function withAdmission (f, fn) {
  const maintenance = require('../../lib/tenant-lifecycle/maintenance-window');
  const held = maintenance.assertHeld;
  maintenance.assertHeld = async (token, options) => { assert.equal(token, f.token); assert.equal(options.connection, f.connection); assert.equal(options.tenant, A); assert.equal(options.artifactDigest, f.artifact.digest); f.admissionCalls++; if (f.failPrecommit && f.admissionCalls > 1) throw Object.assign(new Error('synthetic held claim lost'), { code: 'LIFECYCLE_RESTORE_CLAIM_LOST' }); };
  try { return await fn(); } finally { maintenance.assertHeld = held; }
}
module.exports = { fixture, withAdmission, A, B, BASE, clone };
