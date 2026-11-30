'use strict';
// covers: lib/tenant-lifecycle/recommission-candidate.js, lib/tenant-lifecycle/operation-window-readiness.js, lib/secrets/legacy-postgres.js
// C3 Open (admitted 2026-11-30), C3(2): the per-request credential verification's previous-profile check reads
// only the bound tenant's activated recommissions through tenant_lifecycle_recommission_tenant, not every tenant's
// rows. Kept gate: pages of the whole verification statement <= 20 with 9,000 recommission rows of other tenants,
// FORCE RLS on every table, as a NOBYPASSRLS login with the tenant bound (generic plan, warm).

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const native = require('../lib/tenant-lifecycle/native-selection');
const scope = require('../lib/storage/tenant-scope');
const createLegacyAuthority = require('../lib/secrets/legacy-postgres');
const { optInSuite } = require('./support/opt-in');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const quote = name => '"' + name + '"';
const hex = n => randomBytes(n).toString('hex');

optInSuite(!!uri, 'NS_TEST_POSTGRES_ADMIN_URI')('recommission check in the credential verification read', function () {
  this.timeout(60000);
  const prefix = 'rcv_' + hex(5), legacyNs = prefix + '_legacy', controlNs = prefix + '_control', login = prefix + '_api';
  const A = randomUUID(), B = randomUUID();
  let admin, reader, previousMode;
  const captured = {};

  async function statementFor (namespace) {
    // The exact product text: capture what readVerification sends.
    const fake = { withTenant: (tenant, fn) => fn(), query: q => { captured.text = q.text; captured.values = q.values;
      return { rows: [{ previous_profile_allowed: true, root_verifiers: [], root_version: 1, root_reference_id: 'r', verifier_root_reference_id: 'r', subject_id: null }] }; } };
    const authority = await createLegacyAuthority({ connection: fake, verificationConnection: fake, namespace: legacyNs, localVerification: true,
      recommissionNamespace: namespace, roleAdmitted: true });
    await authority.readVerification(A, { fingerprints: ['0'.repeat(64)], subjectId: 'uploader' });
    return { text: captured.text, values: captured.values };
  }
  async function asTenant (tenant, fn) {
    await reader.query('BEGIN READ ONLY');
    try { await reader.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]); return await fn(); }
    finally { await reader.query('ROLLBACK'); }
  }
  async function pages (tenant) {
    const { text } = await statementFor(controlNs);
    return asTenant(tenant, async () => {
      await reader.query("SET LOCAL plan_cache_mode = 'force_generic_plan'");
      await reader.query('PREPARE v(uuid, text, text[]) AS ' + text);
      const values = "('" + tenant + "', 'uploader', ARRAY['" + '0'.repeat(64) + "'])";
      await reader.query('EXECUTE v' + values);
      const plan = (await reader.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE v' + values)).rows[0]['QUERY PLAN'][0].Plan;
      await reader.query('DEALLOCATE v');
      return { pages: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], plan: JSON.stringify(plan) };
    });
  }

  before(async function () {
    previousMode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: uri }); await admin.connect();
    await run('up', { direct: true, connectionString: uri, namespace: legacyNs, catalogue: require('../lib/secrets/legacy-credentials-candidate.json') });
    await run('up', { direct: true, connectionString: uri, namespace: controlNs,
      catalogue: native.catalogue(native.create({ namespace: prefix + '_source', lifecycleNamespace: controlNs, consumer: 'evaluator-recommission-pages' })) });
    const password = hex(16);
    await admin.query('CREATE ROLE ' + quote(login) + " LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD '" + password + "'");
    await admin.query('GRANT USAGE ON SCHEMA ' + quote(legacyNs) + ',' + quote(controlNs) + ' TO ' + quote(login));
    await admin.query('GRANT SELECT ON ' + ['legacy_credential_config', 'legacy_credential_subjects', 'legacy_data_keys'].map(t => quote(legacyNs) + '.' + t).join(',') + ' TO ' + quote(login));
    for (const sql of native.servingGrants({ namespace: controlNs, role: login })) await admin.query(sql);
    for (const tenant of [A, B]) {
      await admin.query('INSERT INTO ' + quote(legacyNs) + ".legacy_credential_config (tenant_id, root_reference_id, root_verifiers, verifier_root_reference_id) VALUES ($1, 'root', ARRAY[$2], 'root')", [tenant, hex(32)]);
      await admin.query('INSERT INTO ' + quote(legacyNs) + ".legacy_credential_subjects (tenant_id, subject_id, token_prefix, verifiers, verifier_token_prefix) VALUES ($1, 'uploader', 'up', ARRAY[$2], 'up')", [tenant, hex(32)]);
    }
    // 9,000 recommission rows of other tenants (a third activated) and one activated row for B. The lifecycle
    // foreign keys are not what is measured; their triggers are skipped for the seed only (superuser session).
    await admin.query('BEGIN');
    await admin.query('SET LOCAL session_replication_role = replica');
    await admin.query('INSERT INTO ' + quote(controlNs) + ".tenant_lifecycle_recommission SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, repeat('a', 64), i % 3 = 0 FROM generate_series(1, 9000) i");
    await admin.query('INSERT INTO ' + quote(controlNs) + ".tenant_lifecycle_recommission VALUES ($1, gen_random_uuid(), gen_random_uuid(), 1, repeat('b', 64), true)", [B]);
    await admin.query('COMMIT');
    await admin.query('VACUUM ANALYZE ' + quote(controlNs) + '.tenant_lifecycle_recommission');
    for (const t of ['legacy_credential_config', 'legacy_credential_subjects', 'legacy_data_keys']) await admin.query('VACUUM ANALYZE ' + quote(legacyNs) + '.' + t);
    const url = new URL(uri); url.username = login; url.password = password;
    reader = new Client({ connectionString: url.toString() }); await reader.connect();
  });
  after(async function () {
    if (reader) await reader.end().catch(() => {});
    if (admin) {
      for (const ns of [legacyNs, controlNs]) await admin.query('DROP SCHEMA IF EXISTS ' + quote(ns) + ' CASCADE').catch(() => {});
      await admin.query('DROP OWNED BY ' + quote(login)).catch(() => {});
      await admin.query('DROP ROLE IF EXISTS ' + quote(login)).catch(() => {});
      await admin.end();
    }
    scope.setTenancyMode(previousMode);
  });

  it('runs as a NOBYPASSRLS login on FORCE RLS tables', async function () {
    const role = (await reader.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user')).rows[0];
    assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
    const forced = (await admin.query("SELECT bool_and(relforcerowsecurity) AS f FROM pg_class WHERE oid IN (to_regclass($1), to_regclass($2), to_regclass($3))",
      [controlNs + '.tenant_lifecycle_recommission', legacyNs + '.legacy_credential_config', legacyNs + '.legacy_credential_subjects'])).rows[0].f;
    assert.equal(forced, true);
  });

  it('reads <= 20 pages with 9,000 recommission rows of other tenants, through the tenant index', async function () {
    const measured = await pages(A);
    assert.ok(measured.pages <= 20, 'verification pages ' + measured.pages + ' > 20: ' + measured.plan);
    assert.match(measured.plan, /tenant_lifecycle_recommission_tenant/);
  });

  it('answers previous_profile_allowed per tenant (true without, false with an activated recommission)', async function () {
    const { text, values } = await statementFor(controlNs);
    for (const [tenant, expected] of [[A, true], [B, false]]) {
      const rows = await asTenant(tenant, async () => (await reader.query(text, [tenant, ...values.slice(1)])).rows);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].previous_profile_allowed, expected);
    }
  });
});
