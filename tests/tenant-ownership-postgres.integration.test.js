'use strict';

// Operator-assisted ownership on actual PostgreSQL: list, add co-owner, transfer,
// recover, through the component and the private internal service (UDS and
// internal HTTP). Synthetic tenants and identifiers only.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');
const baseline = require('./support/postgres-baseline');
const createStore = require('../lib/tenant-ownership/postgres');
const { createOwnershipOperations } = require('../lib/tenant-ownership/component');
const service = require('../lib/tenant-ownership/service');
const clients = require('../lib/server/internal-api/clients');
const { createOwnerPolicy, catalogueDigest } = require('../lib/subject-admin/owner-policy');
const scope = require('../lib/storage/tenant-scope');
const { optInSuite } = require('./support/opt-in');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const t = name => 'nightscout.' + name;
const c = name => 'nightscout.' + name;
const KEYS = { [A]: '810001', [B]: '810002' };
const CONSUMER = 'tenant-admin';
const ref = principal => ({ principal, consumer: CONSUMER });
const OPERATOR = { principal: 'synthetic_operator', consumer: 'operator_plane' };
const CEILING = ['api:*:read', 'api:entries:create'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

optInSuite(process.env.NS_TENANT_OWNERSHIP_DOCKER_TEST === '1',
  'NS_TENANT_OWNERSHIP_DOCKER_TEST=1')('operator-assisted tenant ownership (disposable PostgreSQL, private service)', function () {
  this.timeout(60000);
  let lab, previousMode, admin, adminURI, store, socketDir;
  const opened = [];
  const operatorFor = tenants => createOwnershipOperations({ store, authorizeOperator: service.tenantSetAuthority({ ...OPERATOR, tenants }) });

  async function rows (tenant) {
    const actors = (await admin.query(`SELECT principal,consumer,active,can_update,delegable FROM ${t('tenant_owner_actors')}
      WHERE tenant_id=$1 ORDER BY principal,consumer`, [tenant])).rows;
    const audit = (await admin.query(`SELECT principal,consumer,subject_id,operation,outcome,detail FROM ${t('tenant_subject_admin_audit')}
      WHERE tenant_id=$1 ORDER BY event_time,event_id`, [tenant])).rows;
    return { actors, audit };
  }
  async function owners (tenant) {
    return (await rows(tenant)).actors.filter(row => row.active && row.can_update).map(row => row.principal).sort();
  }
  async function listen (operations, transport = 'unix') {
    let endpoint;
    if (transport === 'unix') {
      endpoint = { socketPath: path.join(socketDir, crypto.randomBytes(4).toString('hex') + '.sock'), maxBytes: 65536, timeoutMs: 10000 };
    } else {
      const port = await new Promise(resolve => { const probe = net.createServer().listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); }); });
      endpoint = { url: 'http://127.0.0.1:' + port + '/', trust: 'network', maxBytes: 65536, timeoutMs: 10000 };
    }
    opened.push(await service.open(endpoint, { ownership: operations, operator: OPERATOR }));
    return clients.ownershipOperations(endpoint);
  }

  before(async function () {
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-own-'));
    fs.chmodSync(socketDir, 0o700);
    lab = await baseline.open();
    admin = lab.admin; adminURI = lab.url;
    store = await createStore({ connectionString: await lab.login('admin') });
  });

  beforeEach(async function () {
    for (const table of ['tenant_subject_admin_audit', 'tenant_owner_actors', 'tenant_owner_policy', 'tenant_authorization_subjects', 'tenant_authorization_config']) {
      await admin.query('DELETE FROM ' + t(table));
    }
    for (const table of ['tenant_lifecycle_ceremony', 'tenant_lifecycle_requests', 'tenant_lifecycle_windows']) await admin.query('DELETE FROM ' + c(table));
    await admin.query(`INSERT INTO ${c('tenant_lifecycle_windows')} (tenant_id,lock_key,phase,generation) VALUES ($1,$3,'active',1),($2,$4,'active',1)`, [A, B, KEYS[A], KEYS[B]]);
    await admin.query(`INSERT INTO ${t('tenant_authorization_config')} (tenant_id, anonymous_roles) VALUES ($1, ARRAY['denied']), ($2, ARRAY['denied'])`, [A, B]);
    await admin.query(`INSERT INTO ${t('tenant_owner_policy')} (tenant_id, catalogue_digest, ceiling) VALUES ($1,$3,$4), ($2,$3,$4)`, [A, B, catalogueDigest(['*']), CEILING]);
    await admin.query(`INSERT INTO ${t('tenant_authorization_subjects')} (tenant_id, subject_id) VALUES
      ($1,'s_owner1'),($1,'s_owner2'),($1,'s_new'),($1,'s_new2'),($2,'s_bowner'),($2,'s_new')`, [A, B]);
    await admin.query(`INSERT INTO ${t('tenant_owner_actors')} (tenant_id,principal,consumer,active,can_update,delegable) VALUES
      ($1,'s_owner1',$3,true,true,ARRAY['api:*:read']), ($2,'s_bowner',$3,true,true,ARRAY['api:*:read'])`, [A, B, CONSUMER]);
  });

  after(async function () {
    try {
      for (const listener of opened) await listener.close();
      if (store) await store.close();
      if (lab) await lab.close();
    } finally {
      scope.setTenancyMode(previousMode);
      if (socketDir) fs.rmSync(socketDir, { recursive: true, force: true });
    }
  });

  // 16.0.0 decision restore-census-and-ownership-phase: add, transfer and recover
  // refuse unless the tenant is active. Every refusal: no ownership row changes,
  // one refused audit row naming the lifecycle state.
  it('refuses add, transfer and recover on a tenant that is suspended, held by a restore, in a deletion ceremony or unprovisioned', async function () {
    const ops = operatorFor([A, B]);
    const attempts = [
      ['add', { tenant: A, owner: ref('s_owner2'), delegable: [], expectedOwners: [ref('s_owner1')] }],
      ['transfer', { tenant: A, from: ref('s_owner1'), to: ref('s_new'), expectedOwners: [ref('s_owner1')] }],
      ['recover', { tenant: A, owner: ref('s_new2'), delegable: [], expectedOwners: [ref('s_owner1')] }]
    ];
    const before = await rows(A), beforeB = await rows(B);
    async function refusedAll (state) {
      for (const [operation, input] of attempts) {
        const result = await ops[operation](OPERATOR, input);
        assert.deepEqual({ outcome: result.outcome, code: result.code, owners: result.owners },
          { outcome: 'refused', code: 'OWNERSHIP_TENANT_INACTIVE', owners: [ref('s_owner1')] }, operation + ' while ' + state);
      }
      const after = await rows(A);
      assert.deepEqual(after.actors, before.actors, 'no ownership effect while ' + state);
      assert.deepEqual(after.audit.slice(-3).map(row => [row.operation, row.outcome, row.detail.code, row.detail.lifecycle]),
        attempts.map(([operation]) => ['owner-' + operation, 'refused', 'OWNERSHIP_TENANT_INACTIVE', state]));
    }
    // A restore's suspension (maintenance-window.js writes exactly these columns).
    await admin.query(`UPDATE ${c('tenant_lifecycle_windows')} SET phase='suspended',generation=2,claim_id=$2,artifact_digest=$3 WHERE tenant_id=$1`,
      [A, crypto.randomUUID(), 'a'.repeat(64)]);
    await refusedAll('suspended');
    await admin.query(`UPDATE ${c('tenant_lifecycle_windows')} SET phase='active',claim_id=NULL,artifact_digest=NULL WHERE tenant_id=$1`, [A]);
    // A restore holding the tenant's window lock exclusively (before it commits the suspension).
    const holder = new Client({ connectionString: adminURI }); await holder.connect();
    try {
      assert.equal((await holder.query('SELECT pg_try_advisory_lock($1::bigint) AS held', [KEYS[A]])).rows[0].held, true);
      await refusedAll('held');
    } finally { await holder.end(); }
    // A pending deletion request, then the same request cancelled (active again).
    const request = crypto.randomUUID();
    await admin.query(`INSERT INTO ${c('tenant_lifecycle_requests')} (request_id,tenant_id,artifact_digest,phase,requested_at) VALUES ($1,$2,$3,'requested',1)`, [request, A, 'b'.repeat(64)]);
    await admin.query(`INSERT INTO ${c('tenant_lifecycle_ceremony')} (request_id,tenant_id,phase) VALUES ($1,$2,'requested')`, [request, A]);
    await refusedAll('deletion');
    await admin.query(`UPDATE ${c('tenant_lifecycle_ceremony')} SET phase='cancelled',cancelled_by='x',cancelled_consumer='y',cancelled_at=2 WHERE request_id=$1`, [request]);
    // Unprovisioned: no window row.
    await admin.query(`DELETE FROM ${c('tenant_lifecycle_windows')} WHERE tenant_id=$1`, [A]);
    await refusedAll('unprovisioned');
    await admin.query(`INSERT INTO ${c('tenant_lifecycle_windows')} (tenant_id,lock_key,phase,generation) VALUES ($1,$2,'active',3)`, [A, KEYS[A]]);
    // Active again (the cancelled ceremony no longer counts): the same add applies; B untouched throughout.
    assert.equal((await ops.add(OPERATOR, attempts[0][1])).outcome, 'applied');
    assert.deepEqual(await rows(B), beforeB);
    // list never checks the phase.
    await admin.query(`UPDATE ${c('tenant_lifecycle_windows')} SET phase='suspended',generation=4,claim_id=$2,artifact_digest=$3 WHERE tenant_id=$1`,
      [A, crypto.randomUUID(), 'a'.repeat(64)]);
    assert.deepEqual(await ops.list(OPERATOR, { tenant: A }), { owners: [ref('s_owner1'), ref('s_owner2')] });
  });

  it('holds the shared window lock to commit: a restore cannot take it exclusively under an ownership change', async function () {
    const ops = operatorFor([A]);
    // Block the change inside its transaction on the actor row lock, after the phase check.
    const blocker = new Client({ connectionString: adminURI }); await blocker.connect();
    const probe = new Client({ connectionString: adminURI }); await probe.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM ${t('tenant_owner_policy')} WHERE tenant_id=$1 FOR UPDATE`, [A]);
      const pending = ops.add(OPERATOR, { tenant: A, owner: ref('s_owner2'), delegable: [], expectedOwners: [ref('s_owner1')] });
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = (await probe.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND mode='ShareLock' AND granted
          AND objid=($1::bigint & 4294967295)::oid`, [KEYS[A]])).rows[0].n === 1;
        if (!waiting) await sleep(50);
      }
      assert.equal(waiting, true, 'ownership change holds the window lock shared');
      assert.equal((await probe.query('SELECT pg_try_advisory_lock($1::bigint) AS held', [KEYS[A]])).rows[0].held, false, 'exclusive lock refused while the change is open');
      await blocker.query('COMMIT');
      assert.equal((await pending).outcome, 'applied');
      assert.equal((await probe.query('SELECT pg_try_advisory_lock($1::bigint) AS held', [KEYS[A]])).rows[0].held, true, 'exclusive lock free after commit');
    } finally { await blocker.end(); await probe.end(); }
  });

  it('adds a co-owner atomically with an applied audit record, and audits refused adds without ownership effect', async function () {
    const ops = operatorFor([A, B]);
    assert.deepEqual(await ops.list(OPERATOR, { tenant: A }), { owners: [ref('s_owner1')] });
    const added = await ops.add(OPERATOR, { tenant: A, owner: ref('s_owner2'), delegable: ['api:entries:create'], expectedOwners: [ref('s_owner1')] });
    assert.equal(added.outcome, 'applied');
    assert.deepEqual(added.owners, [ref('s_owner1'), ref('s_owner2')]);
    const refusals = [
      [{ owner: ref('s_owner2'), delegable: [], expectedOwners: [ref('s_owner1'), ref('s_owner2')] }, 'OWNERSHIP_ALREADY_OWNER'],
      [{ owner: ref('s_missing'), delegable: [], expectedOwners: [ref('s_owner1'), ref('s_owner2')] }, 'OWNERSHIP_SUBJECT_UNKNOWN'],
      [{ owner: ref('s_new'), delegable: ['*'], expectedOwners: [ref('s_owner1'), ref('s_owner2')] }, 'OWNERSHIP_DELEGATION_EXCEEDS_CEILING'],
      [{ owner: ref('s_new'), delegable: [], expectedOwners: [ref('s_owner1')] }, 'OWNERSHIP_CONFLICT']
    ];
    for (const [input, code] of refusals) {
      const result = await ops.add(OPERATOR, { tenant: A, ...input });
      assert.deepEqual({ outcome: result.outcome, code: result.code }, { outcome: 'refused', code });
    }
    const state = await rows(A);
    assert.deepEqual(await owners(A), ['s_owner1', 's_owner2']);
    assert.deepEqual(state.actors.find(row => row.principal === 's_owner2').delegable, ['api:entries:create']);
    assert.deepEqual(state.audit.map(row => [row.operation, row.outcome, row.detail.code || null]),
      [['owner-add', 'applied', null], ...refusals.map(([, code]) => ['owner-add', 'refused', code])]);
    assert(state.audit.every(row => row.principal === OPERATOR.principal && row.consumer === OPERATOR.consumer));
    assert.deepEqual((await rows(B)).audit, [], 'foreign tenant audit untouched');
  });

  it('transfers ownership so the previous owner loses owner-plane authority and the new owner gains it', async function () {
    const ops = operatorFor([A]);
    const moved = await ops.transfer(OPERATOR, { tenant: A, from: ref('s_owner1'), to: ref('s_new'), expectedOwners: [ref('s_owner1')] });
    assert.deepEqual({ outcome: moved.outcome, owners: moved.owners }, { outcome: 'applied', owners: [ref('s_new')] });
    const state = await rows(A);
    assert.deepEqual(state.actors.map(row => [row.principal, row.active, row.delegable]),
      [['s_new', true, ['api:*:read']], ['s_owner1', false, ['api:*:read']]]);
    const notOwner = await ops.transfer(OPERATOR, { tenant: A, from: ref('s_owner1'), to: ref('s_new2'), expectedOwners: [ref('s_new')] });
    assert.equal(notOwner.code, 'OWNERSHIP_NOT_OWNER');
    // The owner plane's own current-authority read (owner-policy.js) sees the change.
    const policy = createOwnerPolicy({ catalogue: ['*'] });
    const check = async principal => {
      await admin.query('BEGIN');
      try { await policy.authorizePermissions(admin, { tenant: A, principal, consumer: CONSUMER }, []); return true; }
      catch (error) { assert.equal(error.code, 'SUBJECT_ADMIN_FORBIDDEN'); return false; }
      finally { await admin.query('ROLLBACK'); }
    };
    assert.equal(await check('s_owner1'), false);
    assert.equal(await check('s_new'), true);
  });

  it('recovers an orphaned tenant to one named owner without returning or logging any credential', async function () {
    const ops = operatorFor([A]);
    await ops.add(OPERATOR, { tenant: A, owner: ref('s_owner2'), delegable: [], expectedOwners: [ref('s_owner1')] });
    // Both owner subjects removed out of band: the tenant has owner actor rows but no usable owner.
    await admin.query(`DELETE FROM ${t('tenant_authorization_subjects')} WHERE tenant_id=$1 AND subject_id IN ('s_owner1','s_owner2')`, [A]);
    assert.deepEqual(await ops.list(OPERATOR, { tenant: A }), { owners: [] });
    const lines = [];
    const saved = ['log', 'info', 'warn', 'error'].map(level => [level, console[level]]);
    for (const [level] of saved) console[level] = (...args) => lines.push(args.join(' '));
    let recovered;
    try {
      recovered = await ops.recover(OPERATOR, { tenant: A, owner: ref('s_new'), delegable: ['api:*:read'], expectedOwners: [] });
    } finally { for (const [level, fn] of saved) console[level] = fn; }
    assert.deepEqual(lines, [], 'recovery writes nothing to the process log');
    assert.deepEqual(Object.keys(recovered).sort(), ['code', 'event', 'outcome', 'owners']);
    assert.deepEqual({ outcome: recovered.outcome, owners: recovered.owners }, { outcome: 'applied', owners: [ref('s_new')] });
    const state = await rows(A);
    assert.deepEqual(state.actors.filter(row => row.active).map(row => row.principal), ['s_new']);
    const record = state.audit.at(-1);
    assert.equal(record.operation, 'owner-recover');
    assert.deepEqual(Object.keys(record.detail).sort(), ['after', 'before', 'expected', 'owner']);
    const unchanged = await ops.recover(OPERATOR, { tenant: A, owner: ref('s_new'), delegable: [], expectedOwners: [ref('s_new')] });
    assert.equal(unchanged.code, 'OWNERSHIP_UNCHANGED');
    // Recovery also retires remaining owners when the operator names the observed set.
    const again = await ops.add(OPERATOR, { tenant: A, owner: ref('s_new2'), delegable: [], expectedOwners: [ref('s_new')] });
    assert.equal(again.outcome, 'applied');
    const replaced = await ops.recover(OPERATOR, { tenant: A, owner: ref('s_new2'), delegable: [], expectedOwners: [ref('s_new'), ref('s_new2')] });
    assert.deepEqual(replaced.owners, [ref('s_new2')]);
  });

  it('race control: two concurrent transfers from one owner, exactly one wins and both attempts are audited', async function () {
    const ops = operatorFor([A]);
    const holder = new Client({ connectionString: adminURI });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM ${t('tenant_owner_actors')} WHERE tenant_id=$1 AND principal='s_owner1' FOR UPDATE`, [A]);
      const attempts = ['s_new', 's_new2'].map(to => ops.transfer(OPERATOR, { tenant: A, from: ref('s_owner1'), to: ref(to), expectedOwners: [ref('s_owner1')] }));
      const deadline = Date.now() + 10000;
      let waiting = 0;
      while (Date.now() < deadline) {
        waiting = (await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE application_name='nightscout-ownership-ops' AND wait_event_type='Lock'`)).rows[0].n;
        if (waiting === 2) break;
        await sleep(25);
      }
      assert.equal(waiting, 2, 'both transfers are inside their transactions and blocked before the barrier is released');
      await holder.query('COMMIT');
      const results = await Promise.all(attempts);
      const outcomes = results.map(result => result.outcome + ':' + (result.code || '')).sort();
      assert.equal(results.filter(result => result.outcome === 'applied').length, 1, 'exactly one transfer applies: ' + outcomes.join(','));
      assert.equal(results.filter(result => result.outcome === 'refused').length, 1, 'the other transfer is refused: ' + outcomes.join(','));
      const winner = results.find(result => result.outcome === 'applied').owners[0].principal;
      assert.deepEqual(await owners(A), [winner], 'one owner, the winner; the other target never became an owner');
      const audit = (await rows(A)).audit.filter(row => row.operation === 'owner-transfer');
      assert.equal(audit.length, 2, 'audit shows both attempts');
      assert.deepEqual(audit.map(row => row.outcome).sort(), ['applied', 'refused']);
      assert.deepEqual(new Set(audit.map(row => row.subject_id)), new Set(['s_new', 's_new2']));
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await holder.end();
    }
  });

  it('foreign-authority control: an operator bound to tenant B acting on tenant A has no effect in either tenant', async function () {
    const before = { a: await rows(A), b: await rows(B) };
    const foreign = operatorFor([B]);
    const input = { tenant: A, owner: ref('s_new'), delegable: [], expectedOwners: [ref('s_owner1')] };
    for (const call of [() => foreign.add(OPERATOR, input), () => foreign.recover(OPERATOR, input),
      () => foreign.transfer(OPERATOR, { tenant: A, from: ref('s_owner1'), to: ref('s_new'), expectedOwners: [ref('s_owner1')] }),
      () => foreign.list(OPERATOR, { tenant: A })]) await assert.rejects(call(), { code: 'OWNERSHIP_FORBIDDEN' });
    // An authority adapter that answers for its own bound tenant instead of the requested one.
    const misbound = createOwnershipOperations({ store, authorizeOperator: async request => ({ allowed: true, current: true, tenant: B, plane: 'operator', principal: request.principal, consumer: request.consumer }) });
    await assert.rejects(misbound.add(OPERATOR, input), { code: 'OWNERSHIP_FORBIDDEN' });
    const stale = createOwnershipOperations({ store, authorizeOperator: async request => ({ allowed: true, current: false, tenant: request.tenant, plane: 'operator', principal: request.principal, consumer: request.consumer }) });
    await assert.rejects(stale.add(OPERATOR, input), { code: 'OWNERSHIP_FORBIDDEN' });
    const ownerPlane = createOwnershipOperations({ store, authorizeOperator: async request => ({ allowed: true, current: true, tenant: request.tenant, plane: 'owner', principal: request.principal, consumer: request.consumer }) });
    await assert.rejects(ownerPlane.add(OPERATOR, input), { code: 'OWNERSHIP_FORBIDDEN' });
    // Private service: the same operator binding, over the wire.
    const client = await listen(foreign);
    assert.deepEqual(await client.addOwner(input), { outcome: 'denied', code: 'OWNERSHIP_FORBIDDEN', event: null });
    assert.deepEqual(await client.listOwners({ tenant: A }), { outcome: 'denied', code: 'OWNERSHIP_FORBIDDEN', event: null });
    assert.deepEqual({ a: await rows(A), b: await rows(B) }, before, 'no actor or audit row changed in A or B');
    // Positive control: the same binding acts on its own tenant.
    const own = await client.addOwner({ tenant: B, owner: ref('s_new'), delegable: [], expectedOwners: [ref('s_bowner')] });
    assert.equal(own.outcome, 'applied');
    assert.deepEqual(await rows(A), before.a);
  });

  it('serves the operations over the private internal service on UDS and internal HTTP with schema-checked results', async function () {
    const ops = operatorFor([A]);
    for (const transport of ['unix', 'http']) {
      const client = await listen(ops, transport);
      const current = (await client.listOwners({ tenant: A })).owners;
      const next = current[0].principal === 's_owner1' ? 's_new' : 's_owner1';
      const moved = await client.transferOwner({ tenant: A, from: current[0], to: ref(next), expectedOwners: current });
      assert.equal(moved.outcome, 'applied', transport);
      assert.match(moved.event, /^[0-9a-f-]{36}$/);
      assert.deepEqual(moved.owners, [ref(next)]);
      const stale = await client.transferOwner({ tenant: A, from: ref(next), to: current[0], expectedOwners: current });
      assert.deepEqual({ outcome: stale.outcome, code: stale.code }, { outcome: 'refused', code: 'OWNERSHIP_CONFLICT' });
      await assert.rejects(client.addOwner({ tenant: A, owner: ref('s_new2'), delegable: [], expectedOwners: [ref(next)], credential: 'x' }),
        { code: 'INTERNAL_API_SCHEMA_REFUSED' });
    }
    assert.deepEqual(await owners(A), ['s_owner1']);
  });
});
