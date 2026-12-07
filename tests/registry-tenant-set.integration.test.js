'use strict';

// Demand registry discovery of the evaluator and realtime: constant boot SQL and
// a live add without restart. The polled full-roster set and its start/restart
// cases (RS_START_REMOVE_WAIT, RS_RESTART_COST) were removed with fixed-roster
// mode (R3, C7(5)).
// Registry-only rows written as the database owner; synthetic ids and hosts.
// covers: lib/server/serve/registry-tenant-set.js, lib/server/serve/evaluator-config.js
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const scope = require('../lib/storage/tenant-scope');
const baseline = require('./support/postgres-baseline');
const { registryEntry } = require('../lib/server/serve/evaluator-config');
const { optInSuite } = require('./support/opt-in');

const ADMIN = process.env.NS_TEST_POSTGRES_ADMIN_URI;
optInSuite(!!ADMIN, 'NS_TEST_POSTGRES_ADMIN_URI')('registry tenant set (actual PostgreSQL)', function () {
  this.timeout(300000);
  const id = randomUUID().replace(/-/g, '').slice(0, 10);
  let lab, admin, url, prior;
  const q = (sql, values) => admin.query(sql, values);
  async function add (tenants) {
    await q(`INSERT INTO nightscout.tenant_registry (tenant_id, state, signing_version) SELECT unnest($1::uuid[]), 'active', 1`, [tenants]);
    await q(`INSERT INTO nightscout.tenant_registry_hosts (host, tenant_id, kind) SELECT 'h-' || t || '.example.test', t, 'alias' FROM unnest($1::uuid[]) t`, [tenants]);
  }
  before(async function () {
    prior = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await baseline.open(); admin = lab.admin;
    // TEMP-SEED (as tests/fixtures/tenant-registry-lab.js): the baseline holds no tenant_registry_clock row, so the revision is NULL.
    await q('INSERT INTO nightscout.tenant_registry_clock (singleton, revision) VALUES (true, 0) ON CONFLICT DO NOTHING');
    url = await lab.login('realtime');
  });
  after(async function () {
    if (lab) await lab.close();
    scope.setTenancyMode(prior);
  });

  it('demand discovery opens with constant SQL and admits a new tenant without restart', async function () {
    const { openDemand } = require('../lib/server/serve/registry-tenant-set');
    const counts = [];
    for (const n of [10, 1000]) {
      await q(`DELETE FROM nightscout.tenant_registry_hosts`);
      await q(`DELETE FROM nightscout.tenant_registry`);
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
        set = await openDemand({ settings: { refreshMs: 60000 }, connectionString: url,
          applicationName, maxTenants: 2, build: registryEntry });
        assert.equal(set.tenants.size, 0);
        counts.push(statements);
        const late = randomUUID();
        await add([late]);
        assert.equal((await set.lookup(late)).tenant, late);
        assert.equal(set.isActive(late), true);
        await q(`DELETE FROM nightscout.tenant_registry_hosts WHERE tenant_id=$1`, [late]);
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
