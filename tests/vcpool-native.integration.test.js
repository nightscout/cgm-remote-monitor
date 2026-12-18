'use strict';

// covers: lib/tenant-connector/postgres-sources.js, lib/server/serve/role-readiness.js, lib/tenant-registry/provision.js
// The vcpool connector on the baseline: connector secrets enter through the provisioning library's
// write-only entry (decision connector-secret-entry-admin), connector definitions are written by the
// admin group's login, and the vcpool role's start check reads the one migration ledger.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const scope = require('../lib/storage/tenant-scope');
const { createLab, enabled } = require('./fixtures/tenant-registry-lab');
const sources = require('../lib/tenant-connector/postgres-sources');
const { optInSuite } = require('./support/opt-in');

optInSuite(enabled(), 'disposable NS_TEST_POSTGRES_ADMIN_URI and NS_VAULT_DOCKER_TEST=1')('vcpool on the baseline (PostgreSQL)', function () {
  this.timeout(180000);
  const A = randomUUID();
  const REFS = { sourceEndpoint: 'connector-nightscout-endpoint', sourceCredential: 'connector-nightscout-source', writeCredential: 'connector-nightscout-write' };
  let lab, provisioning, previous;
  before(async function () {
    previous = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab = await createLab({ servingApi: true });
    provisioning = require('../lib/tenant-registry/provision').createProvisioning(lab.provisioningOptions());
    assert.equal((await provisioning.provision({ id: A, hosts: ['vcpool-a.example.test'] })).outcome, 'created');
  });
  after(async function () {
    if (provisioning) await provisioning.close();
    if (lab) await lab.close();
    scope.setTenancyMode(previous);
  });

  it('VC_SECRET_ENTRY: write-only entry stores one record and one audit row; repeats, root and malformed refs refuse', async function () {
    for (const [field, ref] of Object.entries(REFS)) {
      const value = 'synthetic-' + field + '-value';
      const row = await provisioning.enterSecret(A, ref, value);
      assert.deepEqual({ ...row }, { id: A, ref, outcome: 'created' }, field);
      assert.ok(!JSON.stringify(row).includes(value), 'the value is never returned');
      const stored = (await lab.admin.query(`SELECT ciphertext FROM nightscout.secret_records WHERE tenant_id=$1 AND id=$2`, [A, ref])).rows;
      assert.equal(stored.length, 1);
      assert.match(stored[0].ciphertext, /^vault:v\d+:/);
      assert.ok(!stored[0].ciphertext.includes(value));
      const audits = (await lab.admin.query(`SELECT operation, phase FROM nightscout.secret_audit WHERE tenant_id=$1 AND secret_id=$2`, [A, ref])).rows;
      assert.deepEqual(audits, [{ operation: 'encrypt', phase: 'authorized' }]);
    }
    assert.equal((await provisioning.enterSecret(A, REFS.sourceEndpoint, 'another')).code, 'TENANT_SECRET_EXISTS');
    assert.equal((await provisioning.enterSecret(A, 'root', 'x')).code, 'TENANT_SECRET_INVALID');
    assert.equal((await provisioning.enterSecret(A, 'connector-x', '')).code, 'TENANT_SECRET_INVALID');
    assert.equal((await provisioning.enterSecret(randomUUID(), 'connector-x', 'x')).code, 'TENANT_NOT_FOUND');
    assert.equal(Number((await lab.admin.query(`SELECT count(*) FROM nightscout.secret_audit WHERE tenant_id=$1 AND secret_id LIKE 'connector-%' AND secret_id<>'connector-writer'`, [A])).rows[0].count), 3);
  });

  it('VC_DEFINITION: a definition PUT is created', async function () {
    const definition = { ifGeneration: 0, enabled: true, connector: { collections: ['entries'], ...REFS, sourceCredentialKind: 'token' } };
    const writer = await sources.create({ connectionString: lab.urls.connector_writer, writer: true });
    try {
      assert.equal((await writer.put(A, 'nightscout', definition)).outcome, 'created');
      assert.equal((await writer.remove(A, 'nightscout', 1)).outcome, 'deleted');
    } finally { await writer.close(); }
  });

  it('VC_READINESS: the vcpool start check admits the baseline ledger', async function () {
    const readiness = require('../lib/server/serve/role-readiness');
    await readiness.admit({ secretsConnectionString: lab.urls.api, activity: { connectionString: lab.urls.activity_reader } }, 'vcpool');
  });
});
