'use strict';

// Demand registry discovery of the evaluator and realtime: constant boot SQL and
// a live add without restart. The polled full-roster set and its start/restart
// cases (RS_START_REMOVE_WAIT, RS_RESTART_COST) were removed with fixed-roster
// mode (R3, C7(5)).
// Registry-only rows written as the database owner; synthetic ids and hosts.
// covers: lib/server/serve/registry-tenant-set.js, lib/server/serve/evaluator-config.js
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const scope = require('../lib/storage/tenant-scope');
const { run } = require('../lib/migrations/postgres');
const registry = require('../lib/tenant-registry/postgres');
const { registryEntry } = require('../lib/server/serve/evaluator-config');
const { optInSuite } = require('./support/opt-in');

const ADMIN = process.env.NS_TEST_POSTGRES_ADMIN_URI;
optInSuite(!!ADMIN && /test/i.test(new URL(ADMIN || 'postgres://x/none').pathname),
  'disposable NS_TEST_POSTGRES_ADMIN_URI (database name containing "test")')('registry tenant set (actual PostgreSQL)', function () {
  this.timeout(300000);
  const id = randomUUID().replace(/-/g, '').slice(0, 10);
  const ns = 'rts_reg_' + id, owner = 'rts_owner_' + id, role = 'rts_eval_' + id;
  let admin, url, prior;
  const q = (sql, values) => admin.query(sql, values);
  async function add (tenants) {
    await q(`INSERT INTO "${ns}".tenant_registry (tenant_id, state, signing_version) SELECT unnest($1::uuid[]), 'active', 1`, [tenants]);
    await q(`INSERT INTO "${ns}".tenant_registry_hosts (host, tenant_id, kind) SELECT 'h-' || t || '.example.test', t, 'alias' FROM unnest($1::uuid[]) t`, [tenants]);
  }
  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    admin = new Client({ connectionString: ADMIN }); await admin.connect();
    await q(`CREATE ROLE "${owner}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    const password = randomBytes(18).toString('hex');
    await q(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    const u = new URL(ADMIN); u.username = role; u.password = password; url = u.toString();
    await q(`CREATE SCHEMA "${ns}"`);
    await run('up', { direct: true, connectionString: ADMIN, namespace: ns, catalogue: registry.catalogue });
    await q(`ALTER SCHEMA "${ns}" OWNER TO "${owner}"`);
    for (const table of ['tenant_registry', 'tenant_registry_hosts', 'tenant_registry_keys', 'tenant_registry_clock', 'tenant_registry_changes']) await q(`ALTER TABLE "${ns}".${table} OWNER TO "${owner}"`);
    for (const fn of ['tenant_registry_lookup(text, text)', 'tenant_registry_revision()', 'tenant_registry_tenants(uuid, integer)', 'tenant_registry_touch()', 'tenant_registry_stamp()', 'tenant_registry_changed(bigint, uuid[])']) await q(`ALTER FUNCTION "${ns}".${fn} OWNER TO "${owner}"`);
    for (const sql of registry.grants({ namespace: ns, enumerators: [role] })) await q(sql);
  });
  after(async function () {
    if (admin) {
      await q(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`).catch(() => {});
      for (const name of [role, owner]) { await q(`DROP OWNED BY "${name}"`).catch(() => {}); await q(`DROP ROLE IF EXISTS "${name}"`).catch(() => {}); }
      await admin.end();
    }
    scope.setTenancyMode(prior);
  });

  it('demand discovery opens with constant SQL and admits a new tenant without restart', async function () {
    const { openDemand } = require('../lib/server/serve/registry-tenant-set');
    const counts = [];
    for (const n of [10, 1000]) {
      await q(`DELETE FROM "${ns}".tenant_registry_hosts`);
      await q(`DELETE FROM "${ns}".tenant_registry`);
      await add(Array.from({ length: n }, () => randomUUID()));
      // Count actual driver submissions only for the role's own connection.
      const query = Client.prototype.query;
      let statements = 0, set;
      const applicationName = 'registry-demand-test-' + id;
      Client.prototype.query = function (...args) {
        if (this.application_name === applicationName || this.connectionParameters.application_name === applicationName) statements++;
        return query.apply(this, args);
      };
      try {
        set = await openDemand({ settings: { namespace: ns, refreshMs: 60000 }, connectionString: url,
          applicationName, maxTenants: 2, build: registryEntry });
        assert.equal(set.tenants.size, 0);
        counts.push(statements);
        const late = randomUUID();
        await add([late]);
        assert.equal((await set.lookup(late)).tenant, late);
        assert.equal(set.isActive(late), true);
        await q(`DELETE FROM "${ns}".tenant_registry_hosts WHERE tenant_id=$1`, [late]);
        await set.poll();
        assert.equal(await set.lookup(late), null);
      } finally {
        Client.prototype.query = query;
        await set?.close();
      }
    }
    console.log('      registry boot SQL at 10 / 1000:', counts.join(' / '));
    assert.ok(counts[0] > 0);
    assert.equal(counts[0], counts[1]);
  });

});
