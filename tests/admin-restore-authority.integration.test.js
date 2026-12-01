'use strict';
// covers: lib/tenant-lifecycle/restore-authority.js, lib/tenant-registry/rest.js, lib/tenant-registry/provision.js, lib/tenant-lifecycle/operation-window-readiness.js

// C6(3) admin bullet and C6(5) (ruled 2026-12-01): the deployment admin API
// revokes or restores one tenant's operator access for one operator role,
// PUT /v1/tenants/{id}/restore-authority/{role} with {"active": false|true}.
// The admin (provisioning) login holds SELECT, INSERT and UPDATE(active) on
// tenant_lifecycle_restore_authority under row-security policies for that
// login only; nothing else is widened. The native lifecycle catalogue is at
// 0013, where an inactive row revokes and no row admits.
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client, Pool } = require('pg');
const { optInSuite } = require('./support/opt-in');
const { run } = require('../lib/migrations/postgres');
const maintenance = require('../lib/tenant-lifecycle/maintenance-window');
const nativeSelection = require('../lib/tenant-lifecycle/native-selection');
const restoreAuthority = require('../lib/tenant-lifecycle/restore-authority');
const registry = require('../lib/tenant-registry/postgres');
const { createProvisioning } = require('../lib/tenant-registry/provision');
const { createProvisioningApi } = require('../lib/tenant-registry/rest');
const { lockKey } = require('../lib/tenant-registry/rules');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;

optInSuite(!!uri && /test/i.test(new URL(uri || 'postgres://x/none').pathname), 'disposable NS_TEST_POSTGRES_ADMIN_URI (database name containing test)')('admin API: revoke and restore restore authority (C6(3) admin, C6(5))', function () {
  this.timeout(60000);
  const prefix = 'adra_' + randomBytes(5).toString('hex');
  const control = prefix + '_control', registryNs = prefix + '_registry', owner = prefix + '_owner';
  const provisioner = prefix + '_provisioner', operator = prefix + '_operator', serving = prefix + '_serving';
  const selection = nativeSelection.create({ namespace: prefix + '_checkpoint', lifecycleNamespace: control, consumer: 'evaluator-adra' });
  const tenant = randomUUID(), other = randomUUID(), unknown = randomUUID();
  const scope = require('../lib/storage/tenant-scope');
  const pools = [];
  let admin, mode, provisioning, server, base, operatorPool, servingPool, provisionerPool, baseline;
  const windowRow = async id => (await admin.query('SELECT phase, generation::text AS generation FROM ' + control + '.tenant_lifecycle_windows WHERE tenant_id=$1', [id])).rows[0];
  const authorityRows = async id => (await admin.query('SELECT pg_get_userbyid(role_oid) AS role, active FROM ' + control + '.tenant_lifecycle_restore_authority WHERE tenant_id=$1 ORDER BY 1', [id])).rows;
  const login = async role => {
    const password = randomBytes(20).toString('hex');
    await admin.query('CREATE ROLE ' + role + " LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + password + "'");
    const url = new URL(uri); url.username = role; url.password = password;
    return url.toString();
  };
  const pool = url => { const value = new Pool({ connectionString: url, max: 1 }); pools.push(value); return value; };
  const advance = id => {
    const window = maintenance.create({ namespace: control, pool: operatorPool, locks: [{ tenant: id, key: lockKey(id) }], drainTimeoutMs: 8000, nativeSelection: selection });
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
  // Every table and column privilege `role` holds in the lab's schemas, plus the
  // policies that name it: the measured surface the grant must change exactly.
  const surface = async role => (await admin.query(`
    SELECT 'table ' || c.relname || ' ' || p.privilege AS entry FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(privilege)
      WHERE n.nspname = ANY($2) AND c.relkind IN ('r','p','v') AND has_table_privilege($1, c.oid, p.privilege)
    UNION ALL
    SELECT 'column ' || c.relname || '.' || a.attname || ' ' || p.privilege FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      CROSS JOIN unnest(ARRAY['INSERT','UPDATE']) p(privilege)
      WHERE n.nspname = ANY($2) AND c.relkind IN ('r','p') AND has_column_privilege($1, c.oid, a.attnum, p.privilege)
    UNION ALL
    SELECT 'policy ' || c.relname || ' ' || pol.polcmd::text FROM pg_policy pol JOIN pg_class c ON c.oid=pol.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname = ANY($2) AND ($1::regrole::oid) = ANY(pol.polroles)
    ORDER BY 1`, [role, [control, registryNs]])).rows.map(row => row.entry);

  before(async function () {
    mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    await run('up', { namespace: control, catalogue: nativeSelection.catalogue(selection), connectionString: uri, direct: true });
    await run('up', { namespace: registryNs, catalogue: registry.catalogue, connectionString: uri, direct: true });
    await admin.query('CREATE ROLE ' + owner + ' NOLOGIN NOSUPERUSER NOBYPASSRLS');
    for (const namespace of [control, registryNs]) {
      await admin.query('ALTER SCHEMA ' + namespace + ' OWNER TO ' + owner);
      for (const { tablename } of (await admin.query('SELECT tablename FROM pg_tables WHERE schemaname=$1', [namespace])).rows) await admin.query('ALTER TABLE ' + namespace + '.' + tablename + ' OWNER TO ' + owner);
      for (const { fn } of (await admin.query('SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1', [namespace])).rows) await admin.query('ALTER FUNCTION ' + fn + ' OWNER TO ' + owner);
    }
    const provisionerUrl = await login(provisioner);
    // The provisioning login's grants on these two catalogues before this change
    // (provisionerGrants: the registry grants, the control schema, windows SELECT, INSERT,
    // and the residue reads of tenant_id, provision-residue.js).
    for (const sql of registry.grants({ namespace: registryNs, provisioner })) await admin.query(sql);
    await admin.query('GRANT USAGE ON SCHEMA ' + control + ' TO ' + provisioner);
    await admin.query('GRANT SELECT, INSERT ON ' + control + '.tenant_lifecycle_windows TO ' + provisioner);
    const others = Object.fromEntries(['legacy', 'secrets', 'authorization', 'access', 'clock', 'settings', 'operatorPolicy'].map(kind => [kind, prefix + '_absent_' + kind.toLowerCase()]));
    for (const sql of require('../lib/tenant-registry/provision-residue').grantReads({ ...others, control, registry: registryNs }, provisioner)) {
      if (sql.includes('"' + control + '"') || sql.includes('"' + registryNs + '"')) await admin.query(sql);
    }
    baseline = await surface(provisioner);
    for (const sql of restoreAuthority.adminGrants ? restoreAuthority.adminGrants({ namespace: control, role: provisioner }) : []) await admin.query(sql);
    operatorPool = pool(await login(operator));
    for (const sql of require('../lib/tenant-activity/postgres').grants({ namespace: control, operator })) await admin.query(sql);
    for (const sql of maintenance.operatorGrants({ namespace: control, role: operator, nativeSelection: selection, recommission: false })) await admin.query(sql);
    servingPool = pool(await login(serving));
    await admin.query('GRANT USAGE ON SCHEMA ' + control + ' TO ' + serving);
    await admin.query('GRANT SELECT ON ' + control + '.schema_migrations, ' + control + '.tenant_lifecycle_windows TO ' + serving);
    provisionerPool = pool(provisionerUrl);
    for (const id of [tenant, other]) {
      await admin.query('INSERT INTO ' + registryNs + ".tenant_registry(tenant_id,state,signing_version) VALUES($1,'active',1)", [id]);
      await admin.query('INSERT INTO ' + control + ".tenant_lifecycle_windows(tenant_id,lock_key,phase,generation) VALUES($1,$2,'active',1)", [id, lockKey(id)]);
    }
    // The admin role's provisioning library on the provisioning login (no Vault call is made here).
    const names = { registry: registryNs, control, legacy: prefix + '_legacy', secrets: prefix + '_secrets', authorization: prefix + '_authorization',
      access: prefix + '_access', clock: prefix + '_clock', settings: prefix + '_settings', operatorPolicy: prefix + '_operator_policy' };
    const pending = { namespace: prefix + '_checkpoint', consumer: 'evaluator-adra-completed' };
    provisioning = createProvisioning({ connectionString: provisionerUrl, namespaces: names, checkpoints: [{ ...pending, digest: 'd'.repeat(64) }],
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
    if (admin) {
      for (const namespace of [control, registryNs]) await admin.query('DROP SCHEMA IF EXISTS ' + namespace + ' CASCADE');
      for (const name of [provisioner, operator, serving, owner]) { await admin.query('DROP OWNED BY ' + name).catch(() => {}); await admin.query('DROP ROLE IF EXISTS ' + name); }
      await admin.end();
    }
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
    // Control: the revocation is one tenant's; another tenant's window is admitted
    // (readiness admits the admin policies on the authority table).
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

  it('ADRA_GRANTS: the admin login gains exactly SELECT, INSERT and UPDATE(active) on the authority table and its own policies, nothing else', async function () {
    const held = await surface(provisioner);
    const added = held.filter(entry => !baseline.includes(entry)), removed = baseline.filter(entry => !held.includes(entry));
    assert.deepEqual(removed, []);
    assert.deepEqual(added, [
      'column tenant_lifecycle_restore_authority.active INSERT',
      'column tenant_lifecycle_restore_authority.active UPDATE',
      'column tenant_lifecycle_restore_authority.role_oid INSERT',
      'column tenant_lifecycle_restore_authority.tenant_id INSERT',
      'policy tenant_lifecycle_restore_authority a',
      'policy tenant_lifecycle_restore_authority r',
      'policy tenant_lifecycle_restore_authority w',
      'table tenant_lifecycle_restore_authority INSERT',
      'table tenant_lifecycle_restore_authority SELECT'
    ]);
    // Measured, not only listed: the other columns and tables refuse the admin login.
    await assert.rejects(asRole(provisionerPool, tenant, 'UPDATE ' + control + '.tenant_lifecycle_restore_authority SET role_oid=role_oid WHERE tenant_id=$1', [tenant]), { code: '42501' });
    await assert.rejects(asRole(provisionerPool, tenant, 'UPDATE ' + control + '.tenant_lifecycle_windows SET generation=generation WHERE tenant_id=$1', [tenant]), { code: '42501' });
    await assert.rejects(asRole(provisionerPool, tenant, 'DELETE FROM ' + control + '.tenant_lifecycle_restore_authority WHERE tenant_id=$1', [tenant]), { code: '42501' });
    await assert.rejects(asRole(provisionerPool, tenant, 'INSERT INTO ' + control + ".tenant_lifecycle_restore_audit(tenant_id,claim_id,generation,artifact_digest) VALUES($1,$2,1,$3)", [tenant, randomUUID(), 'e'.repeat(64)]), { code: '42501' });
    // Its policies are tenant-bound: under one tenant's binding it cannot write another's row.
    await assert.rejects(asRole(provisionerPool, tenant, 'INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,false)', [other, operator]), { code: '42501' });
    assert.equal((await asRole(provisionerPool, tenant, 'UPDATE ' + control + '.tenant_lifecycle_restore_authority SET active=false WHERE tenant_id=$1', [other])).rowCount, 0);
  });

  it('ADRA_CALLER: a non-admin login cannot revoke or restore: the operator and a serving login are refused by their privileges', async function () {
    await put(other, operator, { active: false });
    for (const who of [operatorPool, servingPool]) {
      await assert.rejects(asRole(who, other, 'UPDATE ' + control + '.tenant_lifecycle_restore_authority SET active=true WHERE tenant_id=$1', [other]), { code: '42501' });
      await assert.rejects(asRole(who, tenant, 'INSERT INTO ' + control + '.tenant_lifecycle_restore_authority(tenant_id,role_oid,active) VALUES($1,$2::regrole::oid,true)', [tenant, serving]), { code: '42501' });
    }
    assert.deepEqual(await authorityRows(other), [{ role: operator, active: false }]);
    await assert.rejects(advance(other), { code: 'LIFECYCLE_RESTORE_AUTHORITY_REFUSED' });
  });
});
