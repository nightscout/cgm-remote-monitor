'use strict';
// covers: lib/tenant-operations/upgrade.js, lib/tenant-operations/common.js

const assert = require('node:assert/strict');
const { validateCatalogue } = require('../lib/migrations/catalogue');
const common = require('../lib/tenant-operations/common');
const operations = require('../lib/tenant-operations');
const { legacyInsertionCatalogue } = require('./fixtures/legacy-insertion-catalogue');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const HEX = '0123456789abcdef01234567';

const CANDIDATES = {
  profile: legacyInsertionCatalogue(require('../migrations/candidates/postgres-profile-socket-order-v1.json')),
  clock: require('../migrations/candidates/postgres-write-clock-v1.json'),
  access: require('../lib/tenant-authorization/access-candidate.json'),
  secrets: require('../lib/secrets/postgres-candidate.json')
};
const TABLES = {
  profile: ['profile'],
  clock: ['tenant_write_clock'],
  access: ['access_tenants', 'access_credentials', 'access_sessions', 'access_keys', 'management_session_requests'],
  secrets: ['secret_records', 'secret_audit']
};
const NS = { profile: 'ns_profile', clock: 'ns_clock', access: 'ns_access', secrets: 'ns_secrets' };

function catalogues (namespaces = NS, overrides = {}) {
  return Object.keys(TABLES).map(kind => ({
    kind, namespace: namespaces[kind], catalogue: overrides[kind] || CANDIDATES[kind], tables: TABLES[kind], secrets: kind === 'secrets' ? ['secret_records'] : []
  }));
}

describe('deployment catalogue plan', function () {
  it('validates the injected catalogue list and refuses a shared namespace', function () {
    const steps = operations.plan(catalogues());
    assert.deepEqual(steps.map(s => s.kind), ['profile', 'clock', 'access', 'secrets']);
    assert.match(steps[0].catalogueChecksum, /^[a-f0-9]{64}$/);
    assert.throws(() => operations.plan(catalogues({ ...NS, clock: NS.profile })), { code: 'OPERATIONS_NAMESPACE_SHARED' });
    assert.throws(() => operations.plan(catalogues({ ...NS, clock: 'public' })), { code: 'OPERATIONS_NAMESPACE_INVALID' });
    assert.throws(() => operations.plan([]), { code: 'OPERATIONS_CATALOGUES_REQUIRED' });
    assert.throws(() => operations.plan(catalogues(NS, { profile: { version: 1, migrations: [] } })), { code: 'MIG_CATALOGUE' });
  });
});

describe('tenant operations current native fixture contract (recording only)', function () {
  const current = require('./fixtures/tenant-operations-current');
  const restore = require('../tools/lab/tenant-whole-c/fixture-acl');
  const ns = { profile: 'fixture_profile', clock: 'fixture_clock' };

  it('admits the resend-order catalogue while retaining the exact old source for upgrade', async function () {
    const input = current.upgradePlan(ns);
    const target = common.plan(input.catalogues);
    assert.deepEqual(target[0].tables, ['profile']);
    assert(target[0].files.some(file => file.name === '0002_profile_resend_order'));
    assert.deepEqual(common.plan(input.sourceCatalogues)[0].tables, ['profile']);
  });

  it('binds every actual native seed insert transaction-locally and rolls back interrupted setup', async function () {
    function recording (interrupt = false) {
      let binding = null, active = false, rows = [], staged;
      const log = [];
      return { log, rows: () => rows, binding: () => binding, query: async (sql, values = []) => {
        log.push({ sql, values });
        if (sql === 'BEGIN') { assert(!active); active = true; staged = []; }
        else if (sql.includes("set_config('app.current_tenant_id'")) { assert(active); assert(sql.endsWith(',$1,true)')); binding = values[0]; }
        else if (sql.startsWith('INSERT INTO')) {
          if (binding !== values[0]) throw Object.assign(new Error('TENANT_ORDINAL_BINDING_REQUIRED'), { code: '42501' });
          assert(active); if (interrupt && staged.length) throw new Error('synthetic seed interruption');
          staged.push({ tenant: values[0], kind: values[1], doc: JSON.parse(values[2]) });
        } else if (sql === 'COMMIT') { rows = staged; active = false; binding = null; }
        else if (sql === 'ROLLBACK') { staged = []; active = false; binding = null; }
        else assert.fail('Unexpected fixture SQL');
        return { rows: [], rowCount: 1 };
      } };
    }
    const rows = [{ tenant: A, kind: 'objectid', doc: { _id: HEX, sgv: 100 } },
      { tenant: B, kind: 'string', doc: { _id: HEX, sgv: 200 } }];
    const ok = recording(); await current.seedProfile(ok, ns.profile, rows);
    assert.deepEqual(ok.rows(), rows); assert.equal(ok.binding(), null);
    assert.equal(ok.log.filter(entry => entry.sql.startsWith('INSERT')).length, 2);
    const broken = recording(true);
    await assert.rejects(current.seedProfile(broken, ns.profile, rows), /synthetic seed interruption/);
    assert.deepEqual(broken.rows(), []); assert.equal(broken.binding(), null); assert.equal(broken.log.at(-1).sql, 'ROLLBACK');
  });

  it('uses explicit serving ACL declarations and observes raw resend order and history floors independently', async function () {
    const steps = common.plan(current.catalogues(ns));
    restore.validateAcl(current.applicationAcl('fixture_app'), steps);
    assert.throws(() => restore.validateAcl({ role: 'fixture_app' }, steps), { code: 'RESTORE_RESEND_ORDER_EXPLICIT_ACL_REQUIRED' });
    for (const privilege of ['INSERT', 'UPDATE']) {
      const broad = current.applicationAcl('fixture_app');
      const target = broad.grants.find(grant => grant.table === 'profile');
      target.columnPrivileges[privilege].push('resend_order');
      assert.throws(() => restore.validateAcl(broad, steps), { code: 'RESTORE_RESEND_ORDER_BROAD_GRANT' });
    }
    const invalidAcl = current.applicationAcl('fixture_app'); invalidAcl.grants[0].role = 'bad-role';
    assert.throws(() => restore.validateAcl(invalidAcl, steps), { code: 'RESTORE_ACL_ROLE_INVALID' });
    const state = { rows: [{ tenant_id: A, id_kind: 'objectid', doc: { _id: HEX } }], stamps: [{ tenant_id: A, last_stamp: '9223372036854775806' }],
      order: [{ tenant_id: A, id_kind: 'objectid', doc: { _id: HEX }, resend_order: '9007199254740993' }] };
    const log = [];
    const connection = { query: async sql => {
      log.push(sql);
      return { rows: sql.includes('resend_order') ? state.order : sql.includes('last_stamp') ? state.stamps : state.rows };
    } };
    assert.deepEqual(await current.observe(connection, ns), state);
    assert.equal(log.length, 3); assert(log.every(sql => sql.startsWith('SELECT')));
    assert.deepEqual(await current.observe(connection, ns, true), { ...state, order: [] });
  });
});
