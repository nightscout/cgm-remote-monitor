'use strict';
// B2 (round-5 design rulings, C3(9)): the slice is the only writer of its
// tenants' due instants and eligibility, so the scheduler keeps the earliest
// due in memory. Kept gate (unit tier, fake store over a Map):
//   DUE_MEMORY_ORACLE: after random completions (due set, moved, cleared),
//     observations (enable, disable), restores, removals, provisioning, a
//     commit-unknown completion and restarts, the scheduler's earliest due
//     equals the durable min(work_due_at) of the enabled rows; steady
//     completion and due dispatch make no durable due read (no nextDue, no
//     work() on a due fire). Red control (R5-P handoff): ignore a completion's
//     reported due (dueChanged a no-op): the minimum differs.
// Replaces the coalesced durable earliest-due lookup tests (retired by B2).
const assert = require('node:assert/strict');
const scheduler = require('../lib/pgstream/activity-scheduler');

function prng (seed) { let x = seed >>> 0; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; }; }

function lab ({ now: start = 1000000 } = {}) {
  let now = start, id = 0, firing = false;
  const rows = new Map(), timers = new Map(), watchers = new Set(), ran = [];
  const calls = { work: 0, workOnFire: 0, dueRows: 0, witness: 0, nextDue: 0 };
  const store = {
    async work (limit, { after = null } = {}) {
      calls.work++; if (firing) calls.workOnFire++;
      return [...rows].filter(([tenant, row]) => row.enabled && row.due !== null && row.due <= now && (!after || tenant > after)).sort()
        .slice(0, limit).map(([tenant, row]) => ({ tenant, pendingAt: null, nextDueAt: row.due }));
    },
    async pending () { return []; },
    async dueRows ({ after = null, limit = 64 } = {}) {
      calls.dueRows++;
      return [...rows].filter(([, row]) => row.enabled && row.due !== null).map(([tenant, row]) => ({ tenant, at: row.due }))
        .sort((a, b) => a.at - b.at || (a.tenant < b.tenant ? -1 : 1))
        .filter(row => !after || row.at > after.at || (row.at === after.at && row.tenant > after.tenant)).slice(0, limit);
    },
    async witness (list) {
      calls.witness++;
      return list.map(tenant => ({ tenant, durable: rows.has(tenant) ? { nextDueAt: rows.get(tenant).due, enabled: rows.get(tenant).enabled } : null }));
    },
    async nextDue () { calls.nextDue++; return null; },
    watchDue (watcher) { watchers.add(watcher); return () => watchers.delete(watcher); }
  };
  const emit = (kind, tenant, at) => { for (const watcher of watchers) watcher[kind](tenant, at); };
  const durable = {
    has: tenant => rows.has(tenant),
    provision: tenant => rows.set(tenant, { due: null, enabled: true }),
    // A completion writes the due whatever the eligibility; the store reports it as the durable minimum counts it.
    complete: (tenant, due) => { const row = rows.get(tenant); row.due = due; emit('changed', tenant, row.enabled ? due : null); },
    // The completion committed but its reply was lost: the store reports doubt.
    completeUnknown: (tenant, due) => { rows.get(tenant).due = due; emit('unknown', tenant); },
    observe: (tenant, enabled) => { const row = rows.get(tenant); row.enabled = enabled; emit('changed', tenant, enabled ? row.due : null); },
    remove: tenant => rows.delete(tenant),
    min: () => { const dues = [...rows.values()].filter(row => row.enabled && row.due !== null).map(row => row.due); return dues.length ? Math.min(...dues) : null; }
  };
  const make = () => scheduler.start({ store, scan: async () => {}, retryMs: 1000,
    run: async (tenant, kind) => { ran.push([tenant, kind]); if (rows.has(tenant)) durable.complete(tenant, now + 300000); },
    now: () => now, setTimer: (fn, ms) => { const key = ++id; timers.set(key, { fn, at: now + ms }); return key; }, clearTimer: key => timers.delete(key) });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  async function advance (ms) {
    const until = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      timers.delete(next[0]); now = Math.max(now, next[1].at); firing = true; next[1].fn(); await settle(); firing = false;
    }
    now = until; await settle();
  }
  return { store, durable, calls, ran, timers, make, settle, advance, get now () { return now; } };
}

describe('B2: the evaluator\'s earliest due kept in memory', function () {
  it('DUE_MEMORY_ORACLE: memory equals the durable minimum after random completions, observations, restores and restarts', async function () {
    const l = lab(), random = prng(20261130), tenants = Array.from({ length: 40 }, (_, i) => 't' + String(i).padStart(3, '0'));
    tenants.slice(0, 30).forEach(l.durable.provision);
    // Durable state before the scheduler starts: it is read once, at start.
    for (const tenant of tenants.slice(0, 20)) l.durable.complete(tenant, l.now + 60000 + Math.floor(random() * 3600000));
    let s = l.make();
    await s.recover(); await l.settle();
    assert.equal(s.earliestDue(), l.durable.min(), 'start load');
    const loads = l.calls.dueRows, gone = new Set();
    for (let step = 0; step < 400; step++) {
      const tenant = tenants[Math.floor(random() * tenants.length)], r = random();
      const at = l.now + 60000 + Math.floor(random() * 3600000);
      // A deleted tenant is set aside (one retry interval, which this fake time never passes) and not provisioned again.
      if (gone.has(tenant)) continue;
      if (!l.durable.has(tenant)) l.durable.provision(tenant);                                 // provisioning: a NULL row
      else if (r < 0.45) l.durable.complete(tenant, at);                                       // a completion moves the due
      else if (r < 0.55) l.durable.complete(tenant, null);                                     // a completion clears it
      else if (r < 0.65) l.durable.observe(tenant, false);                                     // an observation disables
      else if (r < 0.75) l.durable.observe(tenant, true);                                      // an observation enables
      else if (r < 0.82) { l.durable.complete(tenant, null); l.durable.complete(tenant, at); } // a restore's lifecycle work, then a completion
      else if (r < 0.88) l.durable.completeUnknown(tenant, at);                               // commit unknown: one witness read
      else if (r < 0.93) { s.removeTenant(tenant); l.durable.remove(tenant); gone.add(tenant); }                 // tenant deletion
      else if (r < 0.96) { await s.close(); s = l.make(); await s.recover(); }                   // a restart (a takeover is a start)
      await l.advance(0); // timers due now (a witness re-read); every due is later
      assert.equal(s.earliestDue(), l.durable.min(), 'step ' + step);
    }
    assert.ok(l.calls.dueRows > loads, 'a restart loads again');
    assert.equal(l.calls.nextDue, 0, 'no durable earliest-due read');
    await s.close();
  });

  it('a due instant dispatches its overdue tenants from memory, with no durable read', async function () {
    const l = lab();
    ['a', 'b', 'c'].forEach(l.durable.provision);
    l.durable.complete('a', l.now + 5000); l.durable.complete('b', l.now + 5000); l.durable.complete('c', l.now + 9000);
    const s = l.make();
    await s.recover(); await l.settle();
    const work = l.calls.work, witness = l.calls.witness;
    assert.ok([...l.timers.values()].some(timer => timer.at === l.now + 5000), 'the earliest due is armed');
    await l.advance(5000);
    assert.deepEqual(l.ran.map(([tenant, kind]) => tenant + ':' + kind).sort(), ['a:due', 'b:due']);
    await l.advance(4000);
    assert.deepEqual(l.ran.map(([tenant]) => tenant).sort(), ['a', 'b', 'c']);
    assert.equal(l.calls.work, work, 'no work() read on a due fire');
    assert.equal(l.calls.workOnFire, 0);
    assert.equal(l.calls.witness, witness); assert.equal(l.calls.nextDue, 0);
    assert.equal(s.earliestDue(), l.durable.min(), 'each completion moved its own due');
    await s.close();
  });
});
