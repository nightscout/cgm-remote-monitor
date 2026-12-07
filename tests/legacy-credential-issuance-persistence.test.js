'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { createSecrets } = require('../lib/secrets/component');
const tenant = '11111111-1111-4111-8111-111111111111';
const actor = { tenant, principal: 'owner', consumer: 'issuer' };

// Actual adapter code, synthetic transaction connection. The SQL and serialized
// rows are inspected independently; native PostgreSQL acceptance is separate.
function adapter (connection) {
  const filename = require.resolve('../lib/secrets/postgres');
  const originalRequire = createRequire(filename);
  const module = { exports: {} };
  const injected = name => name === '../storage/postgres-connection' ? async () => connection
    : name === '../storage/tenant-scope' ? { getTenancyMode: () => 'multi' } : originalRequire(name);
  new Function('require', 'module', 'exports', fs.readFileSync(filename, 'utf8'))(injected, module, module.exports);
  return module.exports.createPostgresSecrets({ connectionString: 'synthetic-source-double' });
}

function persistenceConnection () {
  let currentTenant, fail = false;
  const rows = [], committed = [];
  return {
    rows, committed,
    fail () { fail = true; },
    async withTenant (selected, operation) {
      assert.equal(currentTenant, undefined, 'private tenant transaction');
      currentTenant = selected;
      const count = rows.length;
      try { const result = await operation(); committed.push(...rows.slice(count)); return result; }
      catch (error) { rows.splice(count); throw error; }
      finally { currentTenant = undefined; }
    },
    async query (sql, values) {
      if (sql === "SET LOCAL synchronous_commit = 'on'") return { rows: [] };
      if (sql.startsWith('SELECT tenant_id AS tenant')) return { rows: [{ tenant: currentTenant,
        id: values[1], format: 1, ciphertext: 'synthetic-envelope' }] };
      if (sql.startsWith('INSERT INTO nightscout.secret_audit')) {
        assert.equal(currentTenant, values[1]);
        if (fail) throw new Error('synthetic insert refusal');
        const [, tenant, principal, consumer, operation, secret_id, phase, event_time, target_version] = values;
        rows.push({ tenant, principal, consumer, operation, secret_id, phase, event_time, target_version });
        return { rows: [], rowCount: 1 };
      }
      throw new Error('Unexpected synthetic SQL');
    },
    async end () {}
  };
}

function issuance (persistence, beforeDecrypt) {
  return createSecrets({
    store: persistence.store, audit: persistence.audit,
    authorize: async (identity, action) => action.operation === 'issue-legacy',
    maxTokenLifetimeSeconds: 28800,
    legacyAuthorityFor: async selected => ({ reference: { tenant: selected, id: 'legacy-root' },
      subjects: [{ subjectId: 'subject', tokenPrefix: 'synthetic' }] }),
    providerFor: async selected => ({ async decrypt () {
      beforeDecrypt();
      return Buffer.from(JSON.stringify({ tenant: selected, id: 'legacy-root', data: Buffer.alloc(32, 17).toString('base64') }));
    } })
  });
}

describe('legacy issuance source persistence integration', function () {
  it('writes the bounded issue attempt through the actual adapter before crypto', async function () {
    const connection = persistenceConnection(), persistence = await adapter(connection);
    const component = issuance(persistence, () => {
      assert.equal(connection.committed.length, 1, 'audit transaction resolved before crypto');
      assert.deepEqual(connection.committed[0], { tenant, principal: 'owner', consumer: 'issuer',
        operation: 'issue-legacy', secret_id: 'legacy-root', phase: 'authorized',
        event_time: connection.committed[0].event_time, target_version: null });
    });
    const result = await component.issueLegacyCredential(actor, 'subject', async (target, issue) => issue());
    assert.equal(typeof result.token, 'string');
    assert.equal(JSON.stringify(connection.rows).includes(result.token), false);
    await persistence.close();
  });

  it('refuses missing reference, extra secret payload and audit failure before crypto', async function () {
    const connection = persistenceConnection(), persistence = await adapter(connection);
    const event = { ...actor, operation: 'issue-legacy', phase: 'authorized', time: 1 };
    await assert.rejects(persistence.audit(event), /Invalid secrets audit event/);
    await assert.rejects(persistence.audit({ ...event, id: 'legacy-root', token: 'unaccepted' }), /fields/);
    connection.fail();
    let decrypts = 0;
    const component = issuance(persistence, () => { decrypts++; });
    await assert.rejects(component.issueLegacyCredential(actor, 'subject', async (target, issue) => issue()),
      { code: 'SECRETS_STORE_UNAVAILABLE' });
    assert.equal(decrypts, 0);
    assert.deepEqual(connection.rows, []);
    await persistence.close();
  });
});
