'use strict';

// covers: lib/tenant-connector/runtime.js, lib/secrets/postgres.js
// The secrets audit (nightscout.secret_audit) records what decrypts, reveals,
// encrypts or issues a tenant secret. At steady load it must not grow with
// every connector poll: the pool decrypts a source's credentials when it builds
// the connector (decision connector-nightscout-source-single-site-parity).
// The api's token exchange, the other steady writer at bfbe811da, is checked
// end to end in multitenant-preview-process.integration.test.js.
// Actual PostgreSQL baseline and the shipping PostgreSQL secrets adapter; the
// Transit provider is an in-process stand-in (no Vault: the audit row is
// written before any provider call). Synthetic credentials only.
// Red at bfbe811da: one build and 12 polls of one unchanged source write
// 39 decrypt rows (3 per poll).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const baseline = require('./support/postgres-baseline');
const scope = require('../lib/storage/tenant-scope');
const { createPostgresSecrets } = require('../lib/secrets/postgres');
const { createSecrets } = require('../lib/secrets/component');
const { optInSuite } = require('./support/opt-in');

const POLLS = 12;
const REFS = { sourceEndpoint: 'connector-endpoint', sourceCredential: 'connector-source', writeCredential: 'connector-write' };

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'NS_TEST_POSTGRES_ADMIN_URI')('secrets audit at steady load (disposable PostgreSQL)', function () {
  this.timeout(60000);
  const A = randomUUID();
  let lab, previousMode;
  const audits = async () => Number((await lab.admin.query('SELECT count(*) FROM nightscout.secret_audit WHERE tenant_id = $1', [A])).rows[0].count);

  before(async function () {
    previousMode = scope.getTenancyMode();
    scope.setTenancyMode('multi');
    lab = await baseline.open();
  });
  after(async function () {
    try { if (lab) await lab.close(); } finally { scope.setTenancyMode(previousMode); }
  });

  it('SA_CONNECTOR: polls of an unchanged source decrypt its credentials once, when the connector is built', async function () {
    const plain = new Map(Object.values(REFS).map(id => [id, id === REFS.sourceEndpoint ? 'https://source.example.test/' : 'synthetic-' + id]));
    for (const [id, value] of plain) {
      const ciphertext = Buffer.from(JSON.stringify({ tenant: A, id, data: Buffer.from(value).toString('base64') })).toString('base64');
      await lab.admin.query('INSERT INTO nightscout.secret_records (tenant_id, id, format, ciphertext) VALUES ($1, $2, 1, $3)', [A, id, ciphertext]);
    }
    const persistence = await createPostgresSecrets({ connectionString: await lab.login('vcpool') });
    const provider = { decrypt: async ciphertext => Buffer.from(ciphertext, 'base64'), encrypt: async () => { throw new Error('read only'); } };
    // vcpool-preview.js, registry branch: decrypt only this source's references.
    const secrets = createSecrets({ ...persistence, maxTokenLifetimeSeconds: 1, providerFor: async () => provider,
      authorize: async (identity, action) => identity.principal === 'vcpool' && identity.consumer === 'tenant-connector' &&
        action.operation === 'decrypt' && plain.has(action.id) });
    const tenants = new Map([[A + '/one', Object.freeze({ id: A, sourceId: 'one', definitionGeneration: 1, host: 'a.example.test',
      connector: { collections: ['entries'], ...REFS, sourceCredentialKind: 'token' },
      binding: Object.freeze({ tenant: A, principal: 'vcpool', consumer: 'tenant-connector' }) })]]);
    let now = 1e12, runs = 0;
    const member = { configured: { mode: 'standalone', ordinal: 0 }, slice: async () => ({ eligible: true, includes: () => true }) };
    const activity = require('../lib/tenant-activity/eligibility').create({ read: async () => ({ state: 'active' }) });
    const runtime = require('../lib/tenant-connector/runtime').create({ member, activity, log: () => {}, now: () => now, random: () => 0, observe: () => {},
      config: { tenants, currentTenants: () => tenants, api: 'https://api.example.test/', sources: { allowHosts: ['source.example.test'] },
        egress: { proxy: null }, cycleMs: 100, pollIntervalMs: 300000, retryMs: 100 },
      decrypt: (tenant, id) => secrets.decrypt(tenant.binding, { tenant: tenant.id, id }),
      frame: { create: options => ({ run: async () => { await options.beforeRequest(); runs++; return { counts: { entries: 1 } }; } }) } });
    try {
      const before = await audits();
      await runtime.cycle();
      for (let i = 0; i < POLLS; i++) { now += 300001; await runtime.cycle(); }
      assert.equal(runs, POLLS, 'every interval polled the source');
      assert.equal(await audits() - before, Object.keys(REFS).length, 'one decrypt row per reference, at the build');
    } finally { await runtime.close(); await persistence.close(); }
  });
});
