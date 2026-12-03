'use strict';
// Round 6 (C6(3)-(4)): the trusted evaluator logins read the work checkpoint and
// the notification discovery tables under role-scoped USING (true) policies,
// while every other role keeps the tenant policy and every notification write
// stays bound. Kept gate: the privilege test (lib/trusted-worker/policy-check.js)
// fails when a constant-true policy names any role other than the trusted logins
// (red: TO PUBLIC; TO the api) or a trusted login holds a clinical write (red).
// covers: lib/trusted-worker/policy-check.js, lib/server/ordinary-deployment-grants.js
// (ordinary-deployment-grants: notificationDiscoveryGrants)
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { optInSuite } = require('./support/opt-in');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('trusted worker policies and their privilege test', function () {
  this.timeout(30000);
  const id = crypto.randomBytes(5).toString('hex');
  const ns = { checkpoint: 'tpc_ck_' + id, outbox: 'tpc_ob_' + id, clinical: 'tpc_cl_' + id };
  const role = { owner: 'tpc_owner_' + id, evaluator: 'tpc_ev_' + id, outbox: 'tpc_out_' + id, api: 'tpc_api_' + id };
  const q = name => '"' + name + '"';
  const ck = q(ns.checkpoint) + '.tenant_consumer_checkpoint', requests = q(ns.outbox) + '.tenant_notification_requests';
  let admin; const logins = {};
  async function as (who, fn, tenant) {
    const client = logins[who];
    await client.query('BEGIN');
    try {
      if (tenant) await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      return await fn(client);
    } finally { await client.query('ROLLBACK'); }
  }
  before(async function () {
    const pg = require('pg'), { run } = require('../lib/migrations/postgres');
    admin = new pg.Client({ connectionString: process.env.NS_TEST_POSTGRES_ADMIN_URI }); await admin.connect();
    await admin.query('CREATE ROLE ' + q(role.owner) + ' NOLOGIN');
    const secrets = {};
    for (const who of ['evaluator', 'outbox', 'api']) {
      secrets[who] = crypto.randomBytes(18).toString('hex');
      await admin.query('CREATE ROLE ' + q(role[who]) + ' LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD \'' + secrets[who] + '\'');
    }
    for (const [namespace, catalogue] of [[ns.checkpoint, require('../migrations/candidates/postgres-evaluator-work-v2.json')],
      [ns.outbox, require('../lib/tenant-notifications/postgres-candidate.json')]]) {
      await run('up', { direct: true, connectionString: process.env.NS_TEST_POSTGRES_ADMIN_URI, namespace, catalogue });
      for (const row of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [namespace])).rows) await admin.query('ALTER TABLE ' + q(namespace) + '.' + q(row.tablename) + ' OWNER TO ' + q(role.owner));
    }
    await admin.query('CREATE SCHEMA ' + q(ns.clinical));
    await admin.query('CREATE TABLE ' + q(ns.clinical) + '.entries (tenant_id uuid, v int)');
    for (const who of ['evaluator', 'outbox', 'api']) for (const schema of Object.values(ns)) await admin.query('GRANT USAGE ON SCHEMA ' + q(schema) + ' TO ' + q(role[who]));
    await admin.query('GRANT SELECT ON ' + q(ns.clinical) + '.entries TO ' + q(role.evaluator));
    // The deploy's evaluator policy (nightscout-deploy output-grants.js) and column grants.
    await admin.query('CREATE POLICY pgstream_evaluator_metadata ON ' + ck + ' TO ' + q(role.evaluator) + ' USING (true) WITH CHECK (true)');
    await admin.query('GRANT SELECT, UPDATE(checkpoint) ON ' + ck + ' TO ' + q(role.evaluator));
    await admin.query('GRANT SELECT ON ' + ck + ' TO ' + q(role.api));
    for (const sql of require('../lib/server/ordinary-deployment-grants').notificationDiscoveryGrants({ namespace: ns.outbox, owner: role.owner, outboxRole: role.outbox, ackRole: role.api })) await admin.query(sql);
    await admin.query('GRANT SELECT, INSERT, UPDATE(state,next_at) ON ' + requests + ' TO ' + q(role.outbox));
    for (const tenant of [A, B]) {
      await admin.query('INSERT INTO ' + ck + ' (tenant_id,consumer,contract_digest,checkpoint) VALUES ($1,$2,$3,0)', [tenant, 'evaluator-x-completed', 'a'.repeat(64)]);
      await admin.query("INSERT INTO " + requests + " (tenant_id,request_id,consumer,dedup_key,origin,config_identity,payload,state,created_at,next_at,attempt) VALUES ($1,$2,'route','realtime-cycle:1','o','c','{}','pending',0,0,0)", [tenant, crypto.randomUUID()]);
    }
    for (const who of ['evaluator', 'outbox', 'api']) {
      const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = role[who]; url.password = secrets[who];
      logins[who] = new pg.Client({ connectionString: url.toString() }); await logins[who].connect();
    }
  });
  after(async function () {
    for (const client of Object.values(logins)) await client.end().catch(() => {});
    if (!admin) return;
    for (const schema of Object.values(ns)) await admin.query('DROP SCHEMA IF EXISTS ' + q(schema) + ' CASCADE');
    for (const name of Object.values(role)) await admin.query('DROP ROLE IF EXISTS ' + q(name));
    await admin.end();
  });
  const check = () => require('../lib/trusted-worker/policy-check').inspect(admin, { trusted: [role.evaluator, role.outbox], clinicalSchemas: [ns.clinical], schemas: Object.values(ns) });

  it('the trusted logins read across tenants; writes and every other role stay tenant-bound', async function () {
    assert.equal((await as('evaluator', c => c.query('SELECT tenant_id FROM ' + ck))).rowCount, 2, 'unbound evaluator reads the whole checkpoint');
    assert.equal((await as('outbox', c => c.query('SELECT tenant_id FROM ' + requests))).rowCount, 2, 'unbound outbox discovery reads every tenant');
    assert.equal((await as('api', c => c.query('SELECT tenant_id FROM ' + ck))).rowCount, 0, 'an unbound serving role sees nothing');
    assert.equal((await as('api', c => c.query('SELECT tenant_id FROM ' + ck), A)).rowCount, 1, 'a bound serving role sees its tenant');
    assert.equal((await as('outbox', c => c.query("UPDATE " + requests + " SET next_at=1 WHERE tenant_id=$1", [B]), A)).rowCount, 0, 'the outbox bound to A updates no row of B');
    await assert.rejects(as('outbox', c => c.query("INSERT INTO " + requests + " (tenant_id,request_id,consumer,dedup_key,origin,config_identity,payload,state,created_at,next_at,attempt) VALUES ($1,$2,'route','k','o','c','{}','pending',0,0,0)", [B, crypto.randomUUID()]), A), /row-level security/);
  });
  it('privilege test: green on the shipped policies; red for a constant-true policy TO PUBLIC or TO a serving role, and for a trusted clinical write', async function () {
    assert.deepEqual(await check(), []);
    await admin.query('CREATE POLICY tpc_widened ON ' + ck + ' FOR SELECT TO PUBLIC USING (true)');
    try { assert.deepEqual((await check()).map(f => [f.kind, f.policy, f.roles]), [['constant-true-policy', 'tpc_widened', ['public']]]); }
    finally { await admin.query('DROP POLICY tpc_widened ON ' + ck); }
    await admin.query('CREATE POLICY tpc_widened ON ' + requests + ' FOR SELECT TO ' + q(role.outbox) + ',' + q(role.api) + ' USING (true)');
    try {
      assert.deepEqual((await check()).map(f => [f.kind, f.policy, f.roles]), [['constant-true-policy', 'tpc_widened', [role.api]]]);
      await assert.rejects(require('../lib/trusted-worker/policy-check').assertTrustedPolicies(admin, { trusted: [role.evaluator, role.outbox], schemas: Object.values(ns) }), /TRUSTED_POLICY_UNSAFE/);
    } finally { await admin.query('DROP POLICY tpc_widened ON ' + requests); }
    await admin.query('GRANT INSERT ON ' + q(ns.clinical) + '.entries TO ' + q(role.evaluator));
    try { assert.deepEqual((await check()).map(f => [f.kind, f.role, f.relation]), [['trusted-clinical-write', role.evaluator, 'entries']]); }
    finally { await admin.query('REVOKE INSERT ON ' + q(ns.clinical) + '.entries FROM ' + q(role.evaluator)); }
    assert.deepEqual(await check(), []);
  });
});
