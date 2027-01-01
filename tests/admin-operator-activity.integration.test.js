'use strict';
// covers: lib/tenant-registry/rest.js, lib/tenant-registry/provision.js, lib/tenant-activity/postgres.js, lib/cli/commands/admin.js

// Operator suspend on the deployment admin API (maintainer 2026-12-18; decisions
// owner-may-pause, activity-is-pause-suspend, activity-adopted-semantics-wiring,
// suspended-refusal-423). GET /v1/tenants/{id}/activity and
// POST /v1/tenants/{id}/activity/{verb} run the activity store's operator
// capability on the admin login's sessions as nightscout_operator (the admin
// login may SET ROLE to it, as the tenant deletion does); no grant is widened.
// Synthetic tenants only.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('node:crypto');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const { createProvisioning, checkpointInsert } = require('../lib/tenant-registry/provision');
const { createProvisioningApi } = require('../lib/tenant-registry/rest');
const { lockKey } = require('../lib/tenant-registry/rules');
const activityStore = require('../lib/tenant-activity/postgres');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('admin API: operator suspend and unsuspend (owner-may-pause, suspended-refusal-423)', function () {
  this.timeout(60000);
  const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID(), unknown = randomUUID();
  const ACTOR = { principal: 'opsa-operator', consumer: 'opsa' };
  const pending = { consumer: 'evaluator-opsa-completed' };
  const scope = require('../lib/storage/tenant-scope');
  let lab, mode, provisioning, server, base, reader, owner, app;

  const call = (method, path, body, contentType = 'application/json') => new Promise((resolve, reject) => {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(base + path, { method, headers: body === undefined ? {} : { 'content-type': contentType, 'content-length': Buffer.byteLength(text) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.end(text);
  });
  const verb = (id, name, body = {}) => call('POST', '/v1/tenants/' + id + '/activity/' + name, body);
  const row = async id => (await lab.admin.query('SELECT version::int AS version, paused, suspended FROM nightscout.tenant_activity WHERE tenant_id=$1', [id])).rows[0];
  const audit = async id => (await lab.admin.query('SELECT version::int AS version, verb, authority, principal, consumer FROM nightscout.tenant_activity_audit WHERE tenant_id=$1 ORDER BY version', [id])).rows;
  // A tenant read and a tenant upload through the shipping tenant app and serving gate, as the api reads activity.
  const served = async () => {
    const hosts = { 'a.example.test': 'a', 'b.example.test': 'b' };
    const out = {};
    for (const host of Object.keys(hosts)) {
      for (const [label, method] of [['read', 'get'], ['upload', 'post']]) {
        const r = await request(app)[method]('/api/v3/entries').set('Host', host).set('Authorization', 'Bearer synthetic').send(method === 'post' ? { sgv: 100 } : undefined);
        out[hosts[host] + ' ' + label] = r.status + (r.body && r.body.error ? ' ' + r.body.error : '');
      }
    }
    return out;
  };

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await baseline.open();
    const provisionerUrl = await lab.login('admin');
    for (const id of [A, B, C, D]) {
      await lab.admin.query("INSERT INTO nightscout.tenant_registry(tenant_id,state,signing_version) VALUES($1,'active',1)", [id]);
      await lab.admin.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [id, lockKey(id)]);
      await lab.admin.query('INSERT INTO nightscout.tenant_activity (tenant_id,version,paused,suspended) VALUES ($1,1,false,false)', [id]);
      await lab.admin.query("INSERT INTO nightscout.tenant_activity_audit (tenant_id,version,verb,authority,principal,consumer,paused,suspended) VALUES ($1,1,'provision','operator','opsa-setup','opsa',false,false)", [id]);
      const checkpoint = checkpointInsert({ ...pending, digest: 'd'.repeat(64) }, { consumer: pending.consumer }, id, Date.now());
      await lab.admin.query(checkpoint.text, checkpoint.values);
    }
    provisioning = createProvisioning({ connectionString: provisionerUrl, checkpoints: [{ ...pending, digest: 'd'.repeat(64) }],
      vault: { address: 'http://127.0.0.1:9/', mount: 'unused', getToken: async () => 'unused', allowInsecureLoopback: true },
      actor: ACTOR, signing: require('./fixtures/signing-secret').signing,
      accessTokens: require('./fixtures/signing-secret').DATA_REALM, pendingConsumer: pending });
    server = http.createServer(createProvisioningApi({ provisioning }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
    reader = await activityStore.create({ connectionString: await lab.login('api'), capability: 'reader' });
    owner = await activityStore.create({ connectionString: await lab.login('tenant_admin'), capability: 'owner' });
    const gate = require('../lib/tenant-activity/serving').createServingGate(require('../lib/tenant-activity/eligibility').create({ read: reader.read }));
    const data = express.Router();
    data.get('/entries', (req, res) => res.json([{ sgv: 100 }]));
    data.post('/entries', (req, res) => res.status(201).json({ ok: true }));
    const hosts = { 'a.example.test': A, 'b.example.test': B, 'c.example.test': C };
    app = require('../lib/server/tenant-app').createTenantApp({ resolver: { resolve: async req => hosts[req.headers.host] },
      verifyCredential: async ({ tenant }) => ({ tenant, principal: 'synthetic-uploader', consumer: 'synthetic' }), authorizeRequest: async () => true,
      tenantSettings: { read: async () => ({}), replace: async () => ({}), rollback: async () => ({}) }, subjectPolicy: { read: async () => ({}), replace: async () => ({}) },
      dataRouter: data, exchange: async () => ({ token: 'synthetic' }), prepareTenant: async (tenant, req) => { await gate(tenant, req); } });
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (server) await new Promise(resolve => server.close(resolve));
    if (provisioning) await provisioning.close();
    if (reader) await reader.close();
    if (owner) await owner.close();
    if (lab) await lab.close();
  });

  it('OPSA_SUSPEND: the operator suspends A; every A request is then refused 423 TENANT_SUSPENDED, B is served; the audit names the operator', async function () {
    assert.deepEqual(await served(), { 'a read': '200', 'a upload': '201', 'b read': '200', 'b upload': '201' });
    await lab.admin.query('UPDATE nightscout.tenant_consumer_checkpoint SET work_pending_at=NULL WHERE tenant_id=$1', [A]);
    const answer = await verb(A, 'suspend', { expectedVersion: 1 });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { id: A, state: 'suspended', version: 2, paused: false, suspended: true });
    assert.deepEqual(await row(A), { version: 2, paused: false, suspended: true });
    assert.deepEqual(await served(), { 'a read': '423 TENANT_SUSPENDED', 'a upload': '423 TENANT_SUSPENDED', 'b read': '200', 'b upload': '201' });
    assert.deepEqual((await audit(A)).at(-1), { version: 2, verb: 'suspend', authority: 'operator', principal: ACTOR.principal, consumer: ACTOR.consumer });
    // The evaluator's work row is marked pending in the same transaction (the sweep wakes it).
    assert.notEqual((await lab.admin.query('SELECT work_pending_at FROM nightscout.tenant_consumer_checkpoint WHERE tenant_id=$1', [A])).rows[0].work_pending_at, null);
    assert.deepEqual((await call('GET', '/v1/tenants/' + A + '/activity')).body, answer.body);
    // A repeated suspend without a version changes nothing and answers the same state.
    assert.deepEqual((await verb(A, 'suspend')).body, answer.body);
    assert.equal((await audit(A)).length, 2);
  });

  it('OPSA_OWNER: an owner can neither lift nor act on the suspension', async function () {
    const context = { tenant: A, principal: 'synthetic-owner', consumer: 'synthetic' };
    await assert.rejects(owner.transition(context, 'unpause'), { code: 'ACTIVITY_SUSPENDED' });
    await assert.rejects(owner.transition(context, 'pause'), { code: 'ACTIVITY_SUSPENDED' });
    await assert.rejects(owner.transition(context, 'unsuspend'), { code: 'ACTIVITY_FORBIDDEN' });
    assert.deepEqual(await row(A), { version: 2, paused: false, suspended: true });
    assert.deepEqual(await served(), { 'a read': '423 TENANT_SUSPENDED', 'a upload': '423 TENANT_SUSPENDED', 'b read': '200', 'b upload': '201' });
  });

  it('OPSA_STALE: a stale expectedVersion is refused 409 and changes nothing', async function () {
    const stale = await verb(A, 'unsuspend', { expectedVersion: 1 });
    assert.deepEqual([stale.status, stale.body.code], [409, 'ACTIVITY_VERSION_CONFLICT']);
    assert.deepEqual(await row(A), { version: 2, paused: false, suspended: true });
    assert.equal((await audit(A)).length, 2);
  });

  it('OPSA_UNSUSPEND: unsuspend restores service; through the CLI verb', async function () {
    const lines = [];
    const io = { stdout: { write: text => lines.push(text) }, stderr: { write: text => lines.push('ERR ' + text) }, env: {} };
    const status = await require('../lib/cli/commands/admin').run(['unsuspend', '--id', A, '--expected-version', '2', '--url', base], io);
    assert.deepEqual([status, lines], [0, [A + ' active 3\n']]);
    assert.deepEqual(await row(A), { version: 3, paused: false, suspended: false });
    assert.deepEqual(await served(), { 'a read': '200', 'a upload': '201', 'b read': '200', 'b upload': '201' });
    assert.deepEqual((await audit(A)).at(-1), { version: 3, verb: 'unsuspend', authority: 'operator', principal: ACTOR.principal, consumer: ACTOR.consumer });
    lines.length = 0;
    assert.equal(await require('../lib/cli/commands/admin').run(['activity', '--id', A, '--url', base], io), 0);
    assert.deepEqual(lines, [A + ' active 3\n']);
    lines.length = 0;
    assert.equal(await require('../lib/cli/commands/admin').run(['suspend', '--id', A, '--expected-version', '1', '--url', base], io), 1);
    assert.deepEqual(lines, [A + ' refused ACTIVITY_VERSION_CONFLICT\n']);
  });

  // Decision tenant-deletion-irreversible: the suspension a confirmed deletion sets is never lifted.
  // C's deletion is confirmed (executing); D's is only requested (cancellable), so its suspension is the operator's own.
  it('OPSA_DELETED: unsuspend is refused 409 ACTIVITY_TENANT_DELETED after a confirmed deletion; nothing written; C stays refused', async function () {
    const at = Date.now();
    for (const [id, phase] of [[C, 'executing'], [D, 'requested']]) {
      const key = randomUUID();
      await lab.admin.query("INSERT INTO nightscout.tenant_lifecycle_requests (request_id,tenant_id,phase,requested_at) VALUES ($1,$2,'requested',$3)", [key, id, at]);
      await lab.admin.query(phase === 'executing'
        ? "INSERT INTO nightscout.tenant_lifecycle_ceremony (request_id,tenant_id,phase,requested_by,requested_consumer,confirmed_by,confirmed_consumer,confirmed_at,claim_id,started_by,started_consumer,started_at) VALUES ($1,$2,'executing','opsa-setup','opsa','opsa-setup','opsa',$3,$4,'opsa-setup','opsa',$3)"
        : "INSERT INTO nightscout.tenant_lifecycle_ceremony (request_id,tenant_id,phase,requested_by,requested_consumer) VALUES ($1,$2,'requested','opsa-setup','opsa')",
      phase === 'executing' ? [key, id, at, randomUUID()] : [key, id]);
      // As deletion request (pause) and, for C, confirmation (suspend) leave the activity row.
      await lab.admin.query('UPDATE nightscout.tenant_activity SET version=2,paused=true,suspended=$2,deletion_request_id=$3,paused_before_deletion=false WHERE tenant_id=$1',
        [id, phase === 'executing', key]);
    }
    const before = await audit(C);
    const refused = await verb(C, 'unsuspend');
    assert.deepEqual([refused.status, refused.body.code], [409, 'ACTIVITY_TENANT_DELETED'], JSON.stringify(refused.body));
    assert.deepEqual([(await verb(C, 'unsuspend', { expectedVersion: 2 })).body.code], ['ACTIVITY_TENANT_DELETED']);
    assert.deepEqual(await row(C), { version: 2, paused: true, suspended: true });
    assert.deepEqual(await audit(C), before);
    const read = await request(app).get('/api/v3/entries').set('Host', 'c.example.test').set('Authorization', 'Bearer synthetic');
    assert.deepEqual([read.status, read.body.error], [423, 'TENANT_SUSPENDED']);
    // Verbs that keep the suspension still apply.
    assert.equal((await verb(C, 'suspend')).status, 200);
    // Control: a requested (not confirmed) deletion does not hold an operator suspension.
    assert.equal((await verb(D, 'suspend')).body.state, 'suspended');
    assert.deepEqual((await verb(D, 'unsuspend')).body, { id: D, state: 'paused', version: 4, paused: true, suspended: false });
  });

  it('OPSA_REQUEST: unknown tenant 404; malformed requests refused and write nothing', async function () {
    assert.deepEqual([(await call('GET', '/v1/tenants/' + unknown + '/activity')).status, (await verb(unknown, 'suspend')).body.code], [404, 'TENANT_NOT_FOUND']);
    for (const [name, body] of [['delete', {}], ['provision', {}], ['suspend', { expectedVersion: 0 }], ['suspend', { expectedVersion: '3' }], ['suspend', { other: 1 }]]) {
      const answer = await verb(B, name, body);
      assert.deepEqual([answer.status, answer.body.code], [422, 'ACTIVITY_VERB_INVALID'], name + ' ' + JSON.stringify(body));
    }
    assert.equal((await call('POST', '/v1/tenants/not-a-uuid/activity/suspend', {})).body.code, 'ACTIVITY_VERB_INVALID');
    assert.equal((await call('POST', '/v1/tenants/' + B + '/activity/suspend', 'x', 'text/plain')).status, 415);
    assert.equal((await call('GET', '/v1/tenants/' + B + '/activity/suspend')).status, 405);
    assert.equal((await call('POST', '/v1/tenants/' + B + '/activity', {})).status, 405);
    assert.deepEqual(await row(B), { version: 1, paused: false, suspended: false });
  });
});
