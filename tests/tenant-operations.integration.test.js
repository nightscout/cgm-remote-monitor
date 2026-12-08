'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lifecycle = require('../lib/tenant-lifecycle');
const scope = require('../lib/storage/tenant-scope');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const COMMIT = '83582e876dd193f4448f44c28e379fb5464a26c7';

optInSuite(process.env.NS_TENANT_OPERATIONS_PG_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_OPERATIONS_PG_TEST=1 with disposable NS_TEST_POSTGRES_ADMIN_URI')('tenant export on PostgreSQL', function () {
  this.timeout(60000);
  let lab;
  before(async () => { lab = await baseline.open(); });
  after(() => lab && lab.close());

  it('exports the bound tenant using COPY, reloads the files and keeps the original ciphertext', async function () {
    const cipher = 'vault:v2:c3ludGhldGlj';
    await lab.admin.query("INSERT INTO nightscout.secret_records VALUES ($1,'integration_key',1,$3),($2,'neighbour_key',1,$3)", [A, B, cipher]);
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tenant-copy-roundtrip-'));
    const previous = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    const port = await require('../lib/storage/postgres-connection')({ connectionString: await lab.login('operator'), max: 1, connectionTimeoutMillis: 3000 });
    try {
      const artifact = await lifecycle.exportTenant(port, { tenant: A, sourceCommit: COMMIT, keyNames: [] });
      await lifecycle.saveTenantArtifact(artifact, { directory });
      const location = path.join(directory, 'tenant-artifact-' + artifact.digest);
      const data = await fs.promises.readFile(path.join(location, 'secret_records.csv'), 'utf8');
      const table = artifact.manifest.tables.find(entry => entry.table === 'secret_records');
      assert.equal(crypto.createHash('sha256').update(data).digest('hex'), table.sha256);
      assert(data.includes(cipher));
      assert(!data.includes(B));
      const retained = await lifecycle.loadTenantArtifact({ directory, digest: artifact.digest });
      assert.equal(retained.digest, artifact.digest);
      assert.deepEqual(retained.manifest.ledger, artifact.manifest.ledger);
    } finally {
      await port.end();
      scope.setTenancyMode(previous);
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });
});
