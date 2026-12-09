'use strict';
// covers: lib/tenant-lifecycle/restore-authority.js, lib/tenant-registry/rest.js, lib/tenant-registry/provision.js

// C6(3) admin bullet and C6(5) (ruled 2026-12-01): the deployment admin API
// revokes or restores one tenant's operator access for one operator role,
// PUT /v1/tenants/{id}/restore-authority/{role} with {"active": false|true}.
// The admin group role (nightscout_admin) holds SELECT, INSERT and UPDATE(active) on
// tenant_lifecycle_restore_authority under row-security policies for that
// role only (0008_grants.sql); nothing else is widened. An inactive row revokes and no row admits.
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const baseline = require('./support/postgres-baseline');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const { createProvisioning } = require('../lib/tenant-registry/provision');
const { createProvisioningApi } = require('../lib/tenant-registry/rest');
const { lockKey } = require('../lib/tenant-registry/rules');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('admin API: revoke and restore restore authority (C6(3) admin, C6(5))', function () {
  this.timeout(60000);
  const tenant = randomUUID(), other = randomUUID(), unknown = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  const pools = [];
  let lab, admin, mode, provisioning, server, base, operatorPool, servingPool, provisionerPool, operator, serving, provisioner, owner;
  const windowRow = async id => (await admin.query('SELECT phase, generation::text AS generation FROM nightscout.tenant_lifecycle_windows WHERE tenant_id=$1', [id])).rows[0];
  const authorityRows = async id => (await admin.query('SELECT pg_get_userbyid(role_oid) AS role, active FROM nightscout.tenant_lifecycle_restore_authority WHERE tenant_id=$1 ORDER BY 1', [id])).rows;
  const pool = url => { const value = new Pool({ connectionString: url, max: 1 }); pools.push(value); return value; };
  const advance = id => {
    const window = maintenance.create({ pool: operatorPool, locks: [{ tenant: id, key: lockKey(id) }], drainTimeoutMs: 8000 });
    return window.withRestore(id, { artifactDigest: 'c'.repeat(64) }, async () => ({})).finally(() => window.close());
  };
  const put = (id, role, body, contentType = 'application/json') => new Promise((resolve, reject) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(base + '/v1/tenants/' + id + '/restore-authority/' + role, { method: 'PUT', headers: { 'content-type': contentType, 'content-length': Buffer.byteLength(text) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.end(text);
  });
  // A write under the tenant binding as `who`; the database, not the API, decides.
  const asRole = async (who, id, sql, values) => {
    const client = await who.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [id]);
      return await client.query(sql, values);
    } finally { await client.query('ROLLBACK').catch(() => {}); client.release(); }
  };
  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await baseline.open();
    admin = lab.admin;
    // Logins in the baseline's group roles: the deployment admin, an operator and a serving (api) login.
    const provisionerUrl = await lab.login('admin');
    provisioner = lab.roleOf(provisionerUrl);
    const operatorUrl = await lab.login('operator');
    operator = lab.roleOf(operatorUrl);
    const servingUrl = await lab.login('api');
    serving = lab.roleOf(servingUrl);
    owner = (await admin.query("SELECT relowner::regrole::text AS owner FROM pg_class WHERE oid = 'nightscout.tenant_lifecycle_windows'::regclass")).rows[0].owner;
    operatorPool = pool(operatorUrl);
    servingPool = pool(servingUrl);
    provisionerPool = pool(provisionerUrl);
    for (const id of [tenant, other]) {
      await admin.query("INSERT INTO nightscout.tenant_registry(tenant_id,state,signing_version) VALUES($1,'active',1)", [id]);
      await admin.query("INSERT INTO nightscout.tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [id, lockKey(id)]);
    }
    // The admin role's provisioning library on the provisioning login (no Vault call is made here).
    const pending = { consumer: 'evaluator-adra-completed' };
    provisioning = createProvisioning({ connectionString: provisionerUrl, checkpoints: [{ ...pending, digest: 'd'.repeat(64) }],
      vault: { address: 'http://127.0.0.1:9/', mount: 'unused', getToken: async () => 'unused', allowInsecureLoopback: true },
      actor: { principal: 'adra-operator', consumer: 'adra' }, signing: require('./fixtures/signing-secret').signing,
      accessTokens: require('./fixtures/signing-secret').DATA_REALM, pendingConsumer: pending });
    server = http.createServer(createProvisioningApi({ provisioning }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
  });
  after(async function () {
    if (mode) scope.setTenancyMode(mode);
    if (server) await new Promise(resolve => server.close(resolve));
    if (provisioning) await provisioning.close();
    for (const value of pools) await value.end();
    if (lab) await lab.close();
  });

  it('ADRA_REVOKE: the route revokes; the operator role\'s window for that tenant is then refused', async function () {
    const answer = await put(tenant, operator, { active: false });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { id: tenant, role: operator, active: false });
    assert.deepEqual(await authorityRows(tenant), [{ role: operator, active: false }]);
    await assert.rejects(advance(tenant), { code: 'LIFECYCLE_RESTORE_AUTHORITY_REFUSED' });
    assert.deepEqual(await windowRow(tenant), { phase: 'active', generation: '1' });
    // PUT is idempotent: the same request answers the same and changes nothing.
    assert.deepEqual((await put(tenant, operator, { active: false })).body, { id: tenant, role: operator, active: false });
    assert.deepEqual(await authorityRows(tenant), [{ role: operator, active: false }]);
    // Control: the revocation is one tenant's; another tenant's window is admitted.
    assert.equal((await advance(other)).state, 'activated');
  });

  it('ADRA_RESTORE: restoring re-admits the window', async function () {
    const answer = await put(tenant, operator, { active: true });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { id: tenant, role: operator, active: true });
    assert.equal((await advance(tenant)).state, 'activated');
    assert.deepEqual(await windowRow(tenant), { phase: 'active', generation: '2' });
  });

  it('ADRA_ROLE: an unknown role, a serving role, the admin login itself and the catalogue owner are refused and write nothing', async function () {
    for (const role of ['adra_nobody_' + randomBytes(3).toString('hex'), serving, provisioner, owner]) {
      const answer = await put(other, role, { active: false });
      assert.equal(answer.status, 422, role + ' ' + JSON.stringify(answer.body));
      assert.equal(answer.body.code, 'TENANT_RESTORE_AUTHORITY_ROLE_REFUSED', role);
    }
    assert.deepEqual(await authorityRows(other), []);
  });

  it('ADRA_REQUEST: an unknown tenant answers the registry\'s 404; malformed requests are refused', async function () {
    const missing = await put(unknown, operator, { active: false });
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
    assert.equal(missing.body.code, 'TENANT_NOT_FOUND');
    for (const body of [{}, { active: 'false' }, { active: false, extra: 1 }]) {
      const answer = await put(other, operator, body);
      assert.equal(answer.status, 422, JSON.stringify(body));
      assert.equal(answer.body.code, 'TENANT_RESTORE_AUTHORITY_INVALID');
    }
    assert.equal((await put('not-a-uuid', operator, { active: false })).body.code, 'TENANT_RESTORE_AUTHORITY_INVALID');
    assert.equal((await put(other, 'Bad-Role', { active: false })).body.code, 'TENANT_RESTORE_AUTHORITY_INVALID');
    assert.equal((await put(other, operator, { active: false }, 'text/plain')).status, 415);
    assert.deepEqual(await authorityRows(other), []);
    assert.deepEqual(await authorityRows(unknown), []);
  });

  it('ADRA_GRANTS: the admin login holds SELECT, INSERT and UPDATE(active) on the authority table under its own policies, nothing else on it', async function () {
    const has = async (privilege, column) => (await admin.query(column
      ? 'SELECT has_column_privilege($1,$2,$3,$4) AS ok' : 'SELECT has_table_privilege($1,$2,$3) AS ok',
    column ? [provisioner, 'nightscout.tenant_lifecycle_restore_authority', column, privilege] : [provisioner, 'nightscout.tenant_lifecycle_restore_authority', privilege])).rows[0].ok;
    for (const privilege of ['SELECT', 'INSERT']) assert.equal(await has(privilege), true, privilege);
    for (const privilege of ['DELETE', 'TRUNCATE']) assert.equal(await has(privilege), false, privilege);
    assert.equal(await has('UPDATE', 'active'), true);
    for (const column of ['tenant_id', 'role_oid']) assert.equal(await has('UPDATE', column), false, column);
    // Measured, not only listed: the other columns and tables refuse the admin login.
    await assert.rejects(asRole(provisionerPool, tenant, 'UPDATE nightscout.tenant_lifecycle_restore_authority SET role_oid=role_oid WHERE tenant_id=$1', [tenant]), { code: '42501' });
    await assert.rejects(asRole(provisionerPool, tenant, 'UPDATE nightscout.tenant_lifecycle_windows SET generation=generation WHERE tenant_id=$1', [tenant]), { code: '42501' });
    await assert.rejects(asRole(provisionerPool, tenant, 'DELETE FROM nightscout.tenant_lifecycle_restore_authority WHERE tenant_id=$1', [tenant]), { code: '42501' });
    await assert.rejects(asRole(provisionerPool, tenant, "INSERT INTO nightscout.tenant_lifecycle_restore_audit(tenant_id,claim_id,generation,artifact_digest) VALUES($1,$2,1,$3)", [tenant, randomUUID(), 'e'.repeat(64)]), { code: '42501' });
    // Its policies are tenant-bound: under one tenant's binding it cannot write another's row.
    await assert.rejects(asRole(provisionerPool, tenant, 'INSERT INTO nightscout.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,false)', [other, operator]), { code: '42501' });
    assert.equal((await asRole(provisionerPool, tenant, 'UPDATE nightscout.tenant_lifecycle_restore_authority SET active=false WHERE tenant_id=$1', [other])).rowCount, 0);
  });

  it('ADRA_CALLER: a non-admin login cannot revoke or restore: the operator and a serving login are refused by their privileges', async function () {
    await put(other, operator, { active: false });
    for (const who of [operatorPool, servingPool]) {
      await assert.rejects(asRole(who, other, 'UPDATE nightscout.tenant_lifecycle_restore_authority SET active=true WHERE tenant_id=$1', [other]), { code: '42501' });
      await assert.rejects(asRole(who, tenant, 'INSERT INTO nightscout.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [tenant, serving]), { code: '42501' });
    }
    assert.deepEqual(await authorityRows(other), [{ role: operator, active: false }]);
    await assert.rejects(advance(other), { code: 'LIFECYCLE_RESTORE_AUTHORITY_REFUSED' });
  });
});
