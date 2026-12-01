'use strict';
const assert = require('node:assert/strict');
const readiness = require('../lib/server/serve/evaluator-readiness');
const config = () => ({ namespaces: { clock: 'rt_clock', checkpoint: 'rt_delivery' }, completedOutput: { namespace: 'ev_output' }, consumer: 'realtime-readiness', tenants: new Map([['11111111-1111-4111-8111-111111111111', true]]) });
describe('completed-output realtime readiness scope', function () {
  it('selects only clock and typed delivery catalogues, without clinical ledgers or socket-order floors', async function () {
    const cfg = { ...config(), socketOrderDomains: ['profile'], namespaces: { ...config().namespaces, profile: 'obsolete_profile', changeStamps: 'obsolete_stamps' } };
    const catalogues = readiness.cataloguesFor(cfg);
    assert.deepEqual(Object.keys(catalogues), ['clock', 'checkpoint']);
    assert.deepEqual(catalogues.checkpoint, require('../migrations/candidates/postgres-realtime-output-v2.json'));
  });
  it('provisions exact checkpoint and clock rows without reading clinical rows', async function () {
    const calls = [], cfg = config(), tenant = [...cfg.tenants.keys()][0];
    const connection = { withTenant: async (bound, fn) => { assert.equal(bound, tenant); return fn(); }, query: async (sql, values) => { calls.push({ sql, values }); return { rows: [{ checkpoint: '0', last_stamp: '0' }] }; } };
    await readiness.provisionTenant(connection, cfg, tenant);
    assert.equal(calls.length, 1);assert.match(calls[0].sql, /JOIN "rt_clock".tenant_write_clock/);assert.deepEqual(calls[0].values, [tenant, cfg.consumer]);
    await assert.rejects(readiness.provisionTenant({ ...connection, query: async () => ({ rows: [] }) }, cfg, tenant), /missing evaluator tenant provisioning/);
  });
});
