'use strict';
// Round 6 (C6(3)-(4)): the trusted evaluator logins read the work checkpoint and
// the notification discovery tables under role-scoped USING (true) policies,
// while every other role keeps the tenant policy and every notification write
// stays bound. Kept gate: the privilege test (lib/trusted-worker/policy-check.js)
// fails when a constant-true policy names any role other than the trusted logins
// (red: TO PUBLIC; TO the api) or a trusted login holds a clinical write (red).
// covers: lib/trusted-worker/policy-check.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('trusted worker policies and their privilege test', function () {
  this.timeout(30000);
  // The baseline's policies and grants: the evaluator group's trusted policies, the api group as a serving role.
  const ck = 'nightscout.tenant_consumer_checkpoint', requests = 'nightscout.tenant_notification_requests', clinical = 'nightscout.food';
  const groups = { evaluator: 'evaluator', outbox: 'evaluator', api: 'api' };
  let lab; const logins = {};
  async function as (who, fn, tenant) {
    const client = logins[who];
    await client.query('BEGIN');
    try {
      if (tenant) await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      return await fn(client);
    } finally { await client.query('ROLLBACK'); }
  }
  before(async function () {
    const pg = require('pg');
    lab = await baseline.open();
    const admin = lab.admin;
    for (const tenant of [A, B]) {
      await admin.query('INSERT INTO ' + ck + ' (tenant_id,consumer,contract_digest,checkpoint) VALUES ($1,$2,$3,0)', [tenant, 'evaluator-x-completed', 'a'.repeat(64)]);
      await admin.query("INSERT INTO " + requests + " (tenant_id,request_id,consumer,dedup_key,origin,config_identity,payload,state,created_at,next_at,attempt) VALUES ($1,$2,'route','realtime-cycle:1','o','c','{}','pending',0,0,0)", [tenant, crypto.randomUUID()]);
    }
    for (const [who, group] of Object.entries(groups)) { logins[who] = new pg.Client({ connectionString: await lab.login(group) }); await logins[who].connect(); }
  });
  after(async function () {
    for (const client of Object.values(logins)) await client.end().catch(() => {});
    if (lab) await lab.close();
  });
  const TRUSTED = ['nightscout_evaluator', 'nightscout_realtime'];
  const check = () => require('../lib/trusted-worker/policy-check').inspect(lab.admin, { trusted: TRUSTED });

  it('the trusted logins read across tenants; writes and every other role stay tenant-bound', async function () {
    assert.equal((await as('evaluator', c => c.query('SELECT tenant_id FROM ' + ck))).rowCount, 2, 'unbound evaluator reads the whole checkpoint');
    assert.equal((await as('outbox', c => c.query('SELECT tenant_id FROM ' + requests))).rowCount, 2, 'unbound outbox discovery reads every tenant');
    assert.equal((await as('api', c => c.query('SELECT tenant_id FROM ' + ck))).rowCount, 0, 'an unbound serving role sees nothing');
    assert.equal((await as('api', c => c.query('SELECT tenant_id FROM ' + ck), A)).rowCount, 1, 'a bound serving role sees its tenant');
    assert.equal((await as('outbox', c => c.query("UPDATE " + requests + " SET next_at=1 WHERE tenant_id=$1", [B]), A)).rowCount, 0, 'the outbox bound to A updates no row of B');
    await assert.rejects(as('outbox', c => c.query("INSERT INTO " + requests + " (tenant_id,request_id,consumer,dedup_key,origin,config_identity,payload,state,created_at,next_at,attempt) VALUES ($1,$2,'route','k','o','c','{}','pending',0,0,0)", [B, crypto.randomUUID()]), A), /row-level security/);
  });
  it('privilege test: green on the shipped policies; red for a constant-true policy TO PUBLIC or TO a serving role, and for a trusted clinical write', async function () {
    const admin = lab.admin;
    assert.deepEqual(await check(), []);
    await admin.query('CREATE POLICY tpc_widened ON ' + ck + ' FOR SELECT TO PUBLIC USING (true)');
    try { assert.deepEqual((await check()).map(f => [f.kind, f.policy, f.roles]), [['constant-true-policy', 'tpc_widened', ['public']]]); }
    finally { await admin.query('DROP POLICY tpc_widened ON ' + ck); }
    await admin.query('CREATE POLICY tpc_widened ON ' + requests + ' FOR SELECT TO nightscout_evaluator, nightscout_api USING (true)');
    try {
      assert.deepEqual((await check()).map(f => [f.kind, f.policy, f.roles]), [['constant-true-policy', 'tpc_widened', ['nightscout_api']]]);
      await assert.rejects(require('../lib/trusted-worker/policy-check').assertTrustedPolicies(admin, { trusted: TRUSTED }), /TRUSTED_POLICY_UNSAFE/);
    } finally { await admin.query('DROP POLICY tpc_widened ON ' + requests); }
    await admin.query('GRANT INSERT ON ' + clinical + ' TO nightscout_evaluator');
    try { assert.deepEqual((await check()).map(f => [f.kind, f.role, f.relation]), [['trusted-clinical-write', 'nightscout_evaluator', 'food']]); }
    finally { await admin.query('REVOKE INSERT ON ' + clinical + ' FROM nightscout_evaluator'); }
    assert.deepEqual(await check(), []);
  });
});
