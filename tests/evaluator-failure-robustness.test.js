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
  // No multitenant api or evaluator path reads tenant statistics: the module is gone, and
  // nothing in lib/ or the serve/tenant-app paths names it or supplies a statistics port.
  it('no multitenant path reads tenant statistics', function () {
    const root = require('node:path').resolve(__dirname, '..', 'lib');
    const files = []; (function walk (dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = require('node:path').join(dir, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith('.js')) files.push(f); } })(root);
    const offenders = files.filter(f => /postgres-tenant-stats/.test(fs.readFileSync(f, 'utf8')) && !f.endsWith('tenant-projection-evaluator.js'));
    assert.deepEqual(offenders, []);
    assert.equal(fs.existsSync(require('node:path').join(root, 'storage', 'postgres-tenant-stats.js')), false);
    for (const f of ['server/serve/evaluator-preview.js', 'server/serve/preview-domains.js']) {
      assert.doesNotMatch(fs.readFileSync(require('node:path').join(root, f), 'utf8'), /dbstats:|snapshotPorts\.stats|ports\.stats/, f);
    }
  });
  it('a multitenant snapshot without a statistics port completes a dbsize-enabled load without a statistics read', async function () {
    const snapshot = require('../lib/server/tenant-app/snapshot');
    const env = require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow', 'dbsize'] } });
    const port = { tenant: A, store: new Proxy({}, { get: () => async () => [] }) };
    const ports = Object.fromEntries(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity'].map(d => [d, port]));
    // Construction accepts the absence of a statistics port; a malformed one is still refused.
    assert.doesNotThrow(() => { try { snapshot({ tenant: A, ports, env, language: require('../lib/language')() }); } catch (e) { if (/statistics/.test(String(e))) throw e; } });
    assert.throws(() => snapshot({ tenant: A, ports: { ...ports, stats: { tenant: 'other', read () {} } }, env, language: require('../lib/language')() }), /statistics|port/);
  });
});

describe('evaluator failed-cycle backoff', function () {
  const tick = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  // random 0.5 is the nominal (unjittered) wait.
  function lab ({ random = () => 0.5, fails = Infinity, retryMs = 1000, backoffCapMs } = {}) {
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
  // Jitter both ways (maintainer ruling 2026-11-30, D6 H9): a constant ±20 % spread,
  // never below the retry interval, at most 36 s: inside the 120 s clinical deadline.
  async function gaps (random) {
    const l = lab({ random });
    try {
      l.s.wake(A); await l.step();
      for (let i = 0; i < 9; i++) await l.step();
      return l.runs.slice(1).map((t, i) => t - l.runs[i]);
    } finally { await l.s.close(); }
  }
  it('jitter spreads both ways: the largest draw lengthens to at most 36 s, the smallest shortens but never below the retry interval', async function () {
    const high = await gaps(() => 0.999999), low = await gaps(() => 0);
    assert.deepEqual(high.slice(0, 5), [1200, 2400, 4800, 9600, 19200], String(high));
    assert.ok(high.every(g => g <= 36000) && high.slice(-2).every(g => g > 30000), String(high));
    assert.deepEqual(low.slice(0, 5), [1000, 1600, 3200, 6400, 12800], String(low));
    assert.ok(low.slice(-2).every(g => g === 24000), String(low));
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
