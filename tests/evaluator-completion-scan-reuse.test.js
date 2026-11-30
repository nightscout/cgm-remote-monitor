'use strict';

// R5-Q E2: the delivery consumers of one completion reuse the trusted metadata scan that completion made
// (same worker epoch, metadataEpoch unchanged) instead of re-scanning in runtime.isCurrent.
const assert = require('node:assert/strict');
const runtime = require('../lib/server/serve/evaluator-runtime');
const trusted = require('../lib/trusted-worker/postgres');
const config = require('../lib/server/serve/evaluator-config');
const activity = require('../lib/tenant-activity/eligibility');
const A = '11111111-1111-4111-8111-111111111111';
const ns = { activity: 'current_activity', clock: 'current_clock', settings: 'current_settings', operatorPolicy: 'current_policy' };
const CONSUMER_CHECKS = 5; // producer 2 + notifier 2 + alarm cycle 1 per completion (read-derived call sites)

async function fixture ({ scansMetadata = true, leavePending = false } = {}) {
  const row = { version: 1, policy: 1, activity: '1', paused: false, suspended: false };
  let scans = 0;
  const connection = { async readOnly (text, values) {
    if (/FROM pg_class/.test(text)) return { rows: Object.keys(ns).map(() => ({ secured: true, owns: false, writes: false })) };
    if (/WHERE false/.test(text)) return { rows: [] };
    if (/activity_version/.test(text)) return { rows: values[0].map(tenant => ({ tenant, activity_version: row.activity, paused: row.paused, suspended: row.suspended, settings: row.version, policy: row.policy, stamp: '1', deleted: '0' })) };
    return { rows: [{ version: row.version, values: {}, generation: row.policy, policy: { deployment: {}, overrides: {} } }] };
  } };
  const reader = trusted.create({ connection, namespaces: ns, now: () => 100 });
  await reader.verify(); await reader.scan([A]);
  const readMetadata = async (ids, options) => { scans++; return reader.scan(ids, options); }; // the counting wrapper
  Object.defineProperty(readMetadata, 'state', { value: reader.state });
  const base = config.registryEntry(A);
  const durable = { scansMetadata, pendingMs: 1000, async begin () { return { clock: '1' }; },
    // As evaluator-preview: the completion scans, then refuses a paused or suspended tenant.
    async complete (tenant, { result, identity }) {
      await readMetadata([tenant]); const current = reader.current(tenant);
      if (current.activity.paused || current.activity.suspended) throw new Error('EVALUATOR_COMPLETION_ACTIVITY_CHANGED');
      return { changed: true, pendingAt: leavePending ? 100 : null, output: { tenant, identity, outputRevision: 1, contentDigest: 'b'.repeat(64), result } };
    } };
  const service = await runtime({ tenants: [A], readMetadata, metadataCurrent: reader.current, readSource: () => base.identity, durable,
    readCurrent: async tenant => config.applySettings(base, await reader.read(tenant)),
    activity: activity.create({ read: async tenant => reader.current(tenant)?.activity }),
    create: async () => ({ async evaluate () { return { checkpoint: 1, properties: {}, emitted: [], requested: [] }; }, close () {} }),
    externalRecovery: true, recoveryIntervalMs: 1000, timeIntervalMs: 60000, schedule: () => 1, cancel () {}, setTimer: () => 1, clearTimer () {}, now: () => 100 });
  return { service, reader, row, readMetadata, scans: () => scans, async close () { await service.close(); await reader.close(); } };
}

describe('delivery consumers reuse the completion scan (R5-Q E2)', function () {
  async function loop (f, completions) {
    const before = f.scans(); let current = 0;
    for (let i = 0; i < completions; i++) {
      await f.service.acquire(A); const identity = f.service.last(A).identity;
      for (let c = 0; c < CONSUMER_CHECKS; c++) if (await f.service.isCurrent(A, identity)) current++;
    }
    return { perCompletion: (f.scans() - before) / completions, current };
  }

  it('effect: at most 2 scans per completion on a looping tenant (from 1 + consumers)', async function () {
    const f = await fixture(); const off = await fixture({ scansMetadata: false });
    try {
            const reuse = await loop(f, 20), each = await loop(off, 20);
      assert.equal(reuse.current, 20 * CONSUMER_CHECKS, 'every consumer check still current');
      assert(reuse.perCompletion <= 2, 'SCANS_PER_COMPLETION ' + reuse.perCompletion);
      assert(each.perCompletion >= 1 + CONSUMER_CHECKS, 'control: without reuse each consumer scans, ' + each.perCompletion);
      console.log('      trusted.scan per completion: with reuse ' + reuse.perCompletion + ', without ' + each.perCompletion);
    } finally { await f.close(); await off.close(); }
  });

  it('a pause seen by any scan after the completion stops the consumer, without its own scan', async function () {
    const f = await fixture();
    try {
      await f.service.acquire(A); const identity = f.service.last(A).identity;
      assert.equal(await f.service.isCurrent(A, identity), true);
      f.row.paused = true; f.row.activity = '2';
      await f.readMetadata([A]); // the scheduler's page scan
      const scans = f.scans();
      assert.equal(await f.service.isCurrent(A, identity), false);
      assert.equal(f.scans(), scans, 'reuse reads the map, no scan of its own');
    } finally { await f.close(); }
  });

  it('after the completion\'s consumers have run, a check scans again and sees a pause committed in between', async function () {
    const f = await fixture();
    try {
      await f.service.acquire(A); const identity = f.service.last(A).identity;
      assert.equal(await f.service.isCurrent(A, identity), true, 'the completion\'s own consumers reuse its scan');
      f.service.endCompletionScan?.(A); // the delivery pass for that completion has finished
      f.row.paused = true; f.row.activity = '2'; // committed after the completion; no other scan has seen it
      const scans = f.scans();
      assert.equal(await f.service.isCurrent(A, identity), false, 'LATER_CHECK_MUST_NOT_REUSE_THE_COMPLETION_SCAN');
      assert.equal(f.scans(), scans + 1);
    } finally { await f.close(); }
  });

  // Review S2: a pause committed after the completion's scan is not in that scan. Its pending wake,
  // or the completion's own report that input is still owed, ends the reuse.
  it('a pending wake observed after the completion drops the reuse, so a paused tenant stops', async function () {
    const f = await fixture();
    try {
      await f.service.acquire(A); const identity = f.service.last(A).identity;
      f.row.paused = true; f.row.activity = '2'; // committed after the completion's scan
      f.service.markPending(A, 100); // the pause's pending wake (hint or sweep)
      assert.equal(await f.service.isCurrent(A, identity), false, 'PAUSE_WAKE_MUST_END_THE_COMPLETION_SCAN_REUSE');
    } finally { await f.close(); }
  });
  it('a completion that leaves input pending does not offer its scan for reuse', async function () {
    const f = await fixture({ leavePending: true });
    try {
      await f.service.acquire(A); const identity = f.service.last(A).identity;
      f.row.paused = true; f.row.activity = '2'; // committed between the completion's scan and its UPDATE
      assert.equal(await f.service.isCurrent(A, identity), false, 'OWED_INPUT_MUST_NOT_REUSE_THE_COMPLETION_SCAN');
    } finally { await f.close(); }
  });

  for (const kind of ['paused', 'suspended']) {
    it('an epoch change between completion and consumer drops the reuse, so a ' + kind + ' tenant stops', async function () {
      const f = await fixture();
      try {
        await f.service.acquire(A); const identity = f.service.last(A).identity;
        f.row[kind] = true; f.row.activity = '2'; // committed after the completion; no other scan has seen it
        await f.service.invalidateTenant(A, { restoring: true }); // replaces metadataEpoch
        const scans = f.scans();
        assert.equal(await f.service.isCurrent(A, identity), false, 'CONSUMER_MUST_REFRESH_AFTER_EPOCH_CHANGE');
        assert.equal(f.scans(), scans + 1, 'the consumer scanned itself');
      } finally { await f.close(); }
    });
  }
});
