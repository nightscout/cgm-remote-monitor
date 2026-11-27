'use strict';
// Evaluator failure behaviour. (1) dbsize is not offered on multitenant: a
// cycle never reads the whole-history tenant statistic, so a statistic that
// would fail or hang cannot fail it (decision dbsize-out-of-multitenant-initial).
// (2) A failed run retries with bounded backoff, one entry line, one recovery
// line, a failure counter and a failing-tenants figure (decision
// evaluator-failed-cycle-backoff).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const scope = require('../lib/storage/tenant-scope');
const evaluator = require('../lib/data/tenant-projection-evaluator');
const scheduler = require('../lib/pgstream/activity-scheduler');
const A = '11111111-1111-4111-8111-111111111111';

describe('multitenant evaluator reads no tenant statistic', function () {
  let previous;
  beforeEach(() => { previous = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(previous));
  function make (extra = {}) {
    const clock = require('./lib/views-replay/clock');
    const at = Date.UTC(2026, 10, 6, 12);
    const document = { _id: 'r', type: 'sgv', sgv: 123, date: at - 60000, dateString: new Date(at - 60000).toISOString(), srvModified: at };
    return { at, clock, instance: evaluator({ tenant: A, replay: { async reconcile () { return { checkpoint: at, rows: [{ domain: 'entries', document }] }; } },
      connection: { async query () { throw new Error('No SQL allowed'); } },
      env: require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow', 'dbsize'] } }),
      language: require('../lib/language')(), maxRows: 10, maxBytes: 10000, includeFrame: true, ...extra }) };
  }
  it('completes a dbsize-enabled cycle with no statistics source, carrying the empty statistics', async function () {
    const { at, clock, instance } = make();
    clock.install(); clock.pin(at);
    try { const out = await instance.evaluate({ at }); assert.deepEqual(out.frame.dbstats, {}); } finally { clock.uninstall(); }
  });
  it('control: a statistics source that fails fails the cycle (the property is the absent source)', async function () {
    const { at, clock, instance } = make({ dbstats: async () => { throw new Error('statement timeout'); } });
    clock.install(); clock.pin(at);
    try { await assert.rejects(instance.evaluate({ at }), /statement timeout/); } finally { clock.uninstall(); }
  });
  it('the evaluator role supplies no statistics source', function () {
    const text = fs.readFileSync(require.resolve('../lib/server/serve/evaluator-preview'), 'utf8');
    assert.doesNotMatch(text, /postgres-tenant-stats|dbstats:/);
  });
});

describe('evaluator failed-cycle backoff', function () {
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  function lab ({ random = () => 0, fails = Infinity, retryMs = 1000, backoffCapMs } = {}) {
    let clock = 0, failing = fails; const timers = [], runs = [], lines = [], counts = [];
    const log = { warn: line => lines.push(line) };
    const metrics = { cycleFailure: code => counts.push(code) };
    const s = scheduler.start({ store: { async work () { return []; }, async nextDue () { return null; }, async pending () { return []; } },
      scan: async () => {}, concurrency: 1, retryMs, backoffCapMs, random, log, metrics, now: () => clock,
      setTimer: (fn, delay) => { const t = { fn, at: clock + delay }; timers.push(t); return t; },
      clearTimer: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
      run: async tenant => { runs.push(clock); if (failing-- > 0) throw Object.assign(new Error('x'), { code: 'STORAGE_TIMEOUT' }); } });
    const step = async () => { timers.sort((a, b) => a.at - b.at); const t = timers.shift(); if (!t) return false; clock = Math.max(clock, t.at); t.fn(); await tick(); return true; };
    return { s, runs, lines, counts, step, stats: () => s.stats() };
  }
  it('spacing doubles from 1 s to the 30 s cap and stays there; one entry line; counter per attempt', async function () {
    const l = lab();
    try {
      l.s.wake(A); await l.step();
      for (let i = 0; i < 9; i++) await l.step();
      const gaps = l.runs.slice(1).map((t, i) => t - l.runs[i]);
      assert.deepEqual(gaps.slice(0, 8), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
      assert.equal(l.lines.length, 1);
      assert.match(l.lines[0], new RegExp('entered failure: code=STORAGE_TIMEOUT attempt=1'));
      assert.ok(l.lines[0].includes(A));
      assert.equal(l.counts.length, l.runs.length);
      assert.ok(l.counts.every(c => c === 'STORAGE_TIMEOUT'));
      assert.equal(l.stats().failing, 1);
    } finally { await l.s.close(); }
  });
  it('jitter only shortens: with the largest draw no wait exceeds the cap', async function () {
    const l = lab({ random: () => 0.999999 });
    try {
      l.s.wake(A); await l.step();
      for (let i = 0; i < 9; i++) await l.step();
      const gaps = l.runs.slice(1).map((t, i) => t - l.runs[i]);
      assert.ok(gaps.every(g => g <= 30000 && g >= 800), String(gaps));
      assert.ok(gaps.slice(-2).every(g => g >= 24000));
    } finally { await l.s.close(); }
  });
  it('recovery logs once, clears the gauge figure and resets the backoff', async function () {
    const l = lab({ fails: 3 });
    try {
      l.s.wake(A); await tick();
      for (let i = 0; i < 4; i++) await l.step();
      assert.equal(l.lines.length, 2);
      assert.match(l.lines[1], /recovered after 3 failed attempts/);
      assert.equal(l.stats().failing, 0);
      // A later failure starts again at the first step.
      const before = l.runs.length;
      l.s.wake(A); await l.step(); assert.equal(l.runs.length, before + 1);
    } finally { await l.s.close(); }
  });
  it('a new write hint does not bypass the backoff of a failing tenant', async function () {
    const l = lab();
    try {
      l.s.wake(A); await l.step(); assert.equal(l.runs.length, 1);
      l.s.wake(A); await l.step(); l.s.wake(A); await l.step();
      assert.equal(l.runs.length, 1, 'wakes inside the first wait do not run it');
    } finally { await l.s.close(); }
  });
  it('a retry interval above the cap is the cap: no backoff below the operator setting', function () {
    assert.equal(scheduler.failureBackoff(5, 60000, 30000, () => 0), 60000);
  });
  it('exports the failure counter by code and the failing-tenants gauge', async function () {
    const metrics = require('../lib/metrics'), instance = metrics.create({ roles: ['evaluator'] });
    const l = lab();
    try {
      l.s.wake(A); await l.step(); await l.step();
      instance.cycleFailure('STORAGE_TIMEOUT'); instance.cycleFailure('STORAGE_TIMEOUT'); instance.cycleFailure('not a code');
      instance.failingTenants(() => l.stats().failing);
      const text = await instance.text();
      assert.match(text, /nightscout_evaluator_cycle_failures_total\{slice="[^"]*",code="STORAGE_TIMEOUT"[^}]*\} 2/);
      assert.match(text, /nightscout_evaluator_cycle_failures_total\{slice="[^"]*",code="OTHER"[^}]*\} 1/);
      assert.match(text, /nightscout_evaluator_failing_tenants\{slice="[^"]*"[^}]*\} 1/);
    } finally { await l.s.close(); instance.register.clear(); }
  });
});
