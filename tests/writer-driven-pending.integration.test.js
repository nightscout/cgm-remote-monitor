'use strict';
// Writer-driven pending mark under the baseline's checkpoint table, its tenant
// isolation policy and the api group's pending-writer grants (lib/writer-driven).
// Disposable PostgreSQL, synthetic tenants only.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');
const writerDriven = require('../lib/writer-driven');
const work = require('../lib/pgstream/work-state');
const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const [A, B, C] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const CONSUMER = 'evaluator-synthetic-completed', DIGEST = 'a'.repeat(64);

optInSuite(uri, 'NS_TEST_POSTGRES_ADMIN_URI')('writer-driven pending mark', function () {
  this.timeout(30000);
  const table = 'nightscout.tenant_consumer_checkpoint';
  let lab, admin, writer, selected;
  const row = async tenant => (await admin.query('SELECT work_observed,work_pending_at::text AS pending FROM ' + table + ' WHERE tenant_id=$1 AND consumer=$2', [tenant, CONSUMER])).rows[0];
  async function bound (tenant, fn) {
    await writer.query('BEGIN');
    try {
      if (tenant) await writer.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      const value = await fn((text, values) => writer.query(text, values));
      await writer.query('COMMIT'); return value;
    } catch (error) { await writer.query('ROLLBACK'); throw error; }
  }
  before(async function () {
    lab = await baseline.open(); admin = lab.admin;
    selected = writerDriven.binding({ consumer: CONSUMER });
    const typed = writerDriven.provisionedRow(Date.now());
    for (const tenant of [A, C]) {
      await admin.query('INSERT INTO ' + table + ' (tenant_id,consumer,contract_digest,checkpoint,' + typed.columns +
        ') VALUES ($1,$2,$3,0,$4,$5,$6,$7,$8,$9::jsonb)', [tenant, CONSUMER, DIGEST, ...typed.values]);
    }
    await admin.query('INSERT INTO ' + table + ' (tenant_id,consumer,contract_digest,checkpoint,projection) VALUES ($1,$2,$3,0,NULL)', [B, CONSUMER, DIGEST]);
    writer = new Client({ connectionString: await lab.login('api') }); await writer.connect();
  });
  after(async function () {
    await writer?.end().catch(() => {});
    if (lab) await lab.close();
  });

  it('provisioning creates a typed, pending row that the work-v2 constraints accept', async function () {
    const current = work.state({ work_version: 2, work_observed: (await row(A)).work_observed, work_completed: [null, null, null, null, null, null], work_observed_at: [null, null, null, null, null, null] });
    assert.deepEqual(current.observed, { bootstrap: '1' });
    assert.notEqual((await row(A)).pending, null, 'PROVISIONED_PENDING');
  });

  it('marks its own tenant in the writer transaction: the clock slot reaches the floor, pending stays at the first mark', async function () {
    const before = await row(A);
    await bound(A, query => writerDriven.mark(query, selected, A, { source: 'clock', floor: 1700000000000 }));
    await bound(A, query => writerDriven.mark(query, selected, A, { source: 'settings' }));
    const after = await row(A);
    assert.equal(String(after.work_observed[0]), '1700000000000');
    assert.equal(String(after.work_observed[1]), '1');
    assert.equal(after.pending, before.pending, 'PENDING_KEEPS_THE_OLDEST_MARK');
  });

  it('refuses a mark for another tenant, an unbound session and an untyped row; it cannot write any other column', async function () {
    await assert.rejects(bound(A, query => writerDriven.mark(query, selected, C)), /EVALUATOR_PENDING_MARK_NOT_PROVISIONED/, 'RLS_OTHER_TENANT');
    await assert.rejects(bound(null, query => writerDriven.mark(query, selected, C)), /EVALUATOR_PENDING_MARK_NOT_PROVISIONED/, 'RLS_UNBOUND');
    await assert.rejects(bound(B, query => writerDriven.mark(query, selected, B)), /EVALUATOR_PENDING_MARK_NOT_PROVISIONED/, 'UNTYPED_ROW');
    await assert.rejects(bound(A, query => query('UPDATE ' + table + ' SET output_revision=output_revision+1 WHERE tenant_id=$1', [A])), error => error.code === '42501');
    await assert.rejects(bound(A, query => query('UPDATE ' + table + ' SET work_completed=work_observed WHERE tenant_id=$1', [A])), error => error.code === '42501');
    assert.equal(String((await row(C)).work_observed[0]), 'null');
  });

  it('provisioning from an admin configuration with no transport setting creates a row the api mark can use', async function () {
    // The admin role gets no NS_INPUT_TRANSPORT in either deployment binding; its
    // provisioning statement alone must leave the evaluator row typed and pending.
    const D = '44444444-4444-4444-8444-444444444444';
    const config = require('../lib/server/serve/deployment-settings').configuration('admin',
      { NS_VAULT_ADDR: 'http://vault.invalid', NS_PROVISIONER_PG: 'postgres://unused.invalid/db' }).provisioning;
    assert.equal(Object.keys(config).includes('pendingConsumer'), true, 'TRANSPORT_FREE_ADMIN_NAMES_THE_PENDING_ROW');
    const row = config.checkpoints.find(entry => entry.consumer === config.pendingConsumer?.consumer) ||
      config.checkpoints.find(entry => entry.consumer.endsWith('-completed'));
    const insert = require('../lib/tenant-registry/provision').checkpointInsert(row, config.pendingConsumer, D, Date.now());
    await admin.query(insert.text, insert.values);
    const binding = writerDriven.binding({ consumer: row.consumer });
    await bound(D, query => writerDriven.mark(query, binding, D, { source: 'clock', floor: 1 }));
    const marked = (await admin.query('SELECT work_version,work_pending_at FROM ' + table + ' WHERE tenant_id=$1', [D])).rows[0];
    assert.equal(marked.work_version, 2); assert.notEqual(marked.work_pending_at, null);
  });

  it('RED control: without the pending-writer grants the mark is refused (42501)', async function () {
    const columns = 'work_observed,work_observed_at,work_pending_at,window_mark_version,window_mark_full,window_mark_profile,window_mark_entries,window_mark_devicestatus,window_mark_treatments';
    await admin.query('REVOKE UPDATE(' + columns + ') ON ' + table + ' FROM nightscout_api');
    try {
      await assert.rejects(bound(A, query => writerDriven.mark(query, selected, A)), error => error.code === '42501');
    } finally {
      await admin.query('GRANT UPDATE(' + columns + ') ON ' + table + ' TO nightscout_api');
    }
    await bound(A, query => writerDriven.mark(query, selected, A));
  });
});
