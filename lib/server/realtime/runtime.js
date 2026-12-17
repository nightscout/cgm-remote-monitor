'use strict';

const c = require('./contract');
// Level-triggered delivery (decision D23: realtime is a reader).
//
// Per tenant this process holds one cell: the write clock its frame was read
// at (its checkpoint is the write stamp), the settings identity it was read
// under, the frame, and the one read in flight. Nothing is owed, marked or
// acknowledged: a watched tenant whose write clock or settings key moved is read again from its
// own window (window-read.js, C2(5)), and the protocol sends each socket
// whatever frame it is behind (lib/server/realtime/protocol.js). Reads are
// debounced per tenant (demandRead). At most one read is in flight per
// tenant; demand that arrives during it is coalesced into one follow-up
// check (cell.again), which re-enters the debounce.
//
// Two triggers reach the same check: a wake hint (immediacy: the writer's
// `clock-changed` after each commit, C2(1), and the evaluator's output wake) and
// a level pass every levelMs over the watched tenants (convergence after a
// lost hint, a failed read or a restart). A check is one batched write-clock
// read; a read of one tenant's window is single-flight with a deadline, at
// most `concurrency` at a time. No step of the process waits on a tenant: a
// slow or hung tenant delays only itself.
//
// An error changes no state except that the cell stays behind: its frame is
// withheld and a later pass tries again. Only a completed read that says the
// tenant is not eligible drops the cell (onIneligible).
const LEVEL_MS = 5000, FETCH_DEADLINE_MS = 30000, FLUSH_MS = 100, CATCH_UP_MS = 250, BATCH = 1000, PRUNE_PASSES = 12;
// Cold loads on mass reconnect (C2(7)): a tenant's first read, when every
// refresh slot is busy, starts after a uniform delay in [0, COLD_JITTER_MS).
// Bounded concurrency limits the load; the jitter spreads a reconnect storm's
// arrivals. Basis in the RT4 handoff ("Jitter bound").
const COLD_JITTER_MS = 1000;
// C2(5) as amended 2026-11-30: window reads are debounced per tenant as single
// site coalesces its data reload (official lib/bootevent.js: debounce, leading
// edge, 5 s maximum wait), with a 250 ms wait in multitenant (single site 1 s).
// A lone write is read at once; a burst is read at its start and once more
// 250 ms after its last write, and at least every 5 s while it lasts. The
// one-in-flight guard is unchanged: the debounce decides when a read may start.
const DEBOUNCE_WAIT_MS = 250, DEBOUNCE_MAX_WAIT_MS = 5000;
// Restart priming (C5(6), C2(7); design RT-PRIME-WATCHED 2026-12-03). A
// serving slice admits every owned tenant's socket while it primes, and the
// sockets of the previous process reconnect to it: the watched set comes from
// those reconnects, and no tenant without a socket is read. With
// `primeWatched`, the process reports ready once the settle window has passed
// since its socket server attached (listening()) and every watched tenant has
// a settled first read (a current frame, or a read that failed), or when the
// bound passes, whichever is first. At the bound it reports ready anyway and
// logs how many are still loading. Liveness does not wait for priming. The
// bound is a constant: 90 s of priming leaves the clients' reconnect inside
// C5(1)'s 120 s.
const PRIME_BOUND_MS = 90000;
// The settle window: twice the stock socket.io-client reconnection ceiling of
// 5 s. Every socket of the previous process knocks within it, so a slice does
// not report ready before its reconnecting viewers have named their tenants;
// it serves those viewers' first frame (machinery-admission).
const PRIME_SETTLE_MS = 10000;
const STAGES = Object.freeze(['fetch', 'prepare', 'send']);
const deadlineError = () => Object.assign(new Error('REALTIME_REFRESH_DEADLINE'), { code: 'REALTIME_REFRESH_DEADLINE' });
function bounded (work, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(deadlineError()), ms); timer.unref?.();
    Promise.resolve(work).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
// Whether the cell must be read again (lib/server/realtime/window-read.js
// changes): when the tenant's write clock, or its settings key (C2(5): a
// settings or policy change moves no clock), differs from the one its frame
// was read at. Without a level reader every check reads.
function behind (cell, row) {
  if (row === undefined) return true;
  return !cell.last || cell.last.clock !== row.clock || cell.last.settings !== row.settings;
}
module.exports = async function start ({ tenants = [], readCurrent, readRevisions, create, fanout, watched = () => [], isWatched = () => true,
  lagging = () => [], onIneligible = () => {}, onRestore = () => {}, operationWindow, prepareTenant, concurrency = Infinity, levelMs = LEVEL_MS,
  fetchDeadlineMs = FETCH_DEADLINE_MS, flushMs = FLUSH_MS, maxTenants = 10000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  random = Math.random, debounceMs = DEBOUNCE_WAIT_MS, debounceMaxMs = DEBOUNCE_MAX_WAIT_MS, primeWatched = false, log = line => console.warn(line) }) {
  if (!Array.isArray(tenants) || new Set(tenants).size !== tenants.length || tenants.some(id => !c.uuid(id)) ||
      [readCurrent, create, fanout, watched, isWatched, lagging, onIneligible, onRestore, now, setTimer, clearTimer, random].some(fn => typeof fn !== 'function') ||
      readRevisions !== undefined && typeof readRevisions !== 'function' || prepareTenant !== undefined && typeof prepareTenant !== 'function' ||
      typeof primeWatched !== 'boolean' || typeof log !== 'function') throw new TypeError('Realtime requires explicit bounded runtime dependencies');
  if (operationWindow !== undefined && [operationWindow.run, operationWindow.current].some(fn => typeof fn !== 'function')) throw new TypeError('Realtime operation window required');
  if (concurrency !== Infinity && !c.integer(concurrency)) throw new TypeError('Realtime refresh concurrency must be a positive integer');
  if (![levelMs, fetchDeadlineMs, flushMs].every(value => c.integer(value, 2147483647)) || !Number.isSafeInteger(maxTenants) || maxTenants < 1) throw new TypeError('Bounded realtime level pass required');
  if (!Number.isSafeInteger(debounceMs) || debounceMs < 0 || !Number.isSafeInteger(debounceMaxMs) || debounceMaxMs < debounceMs || debounceMaxMs > 2147483647) throw new TypeError('Bounded realtime read debounce required');
  const cells = new Map(), demand = new Set(), redeliver = new Set(), flights = new Set(), slots = [];
  let closed = false, passing = null, passes = 0, levelTimer = null, flushTimer = null, catchUpTimer = null, catchUpDelay = CATCH_UP_MS, active = 0;
  // The inspection contract's keys: ticks are level passes, refreshes are
  // window reads, detected are batched write-clock reads.
  const counters = { ticks: 0, refreshes: 0, detected: 0, detectFailures: 0 };
  // Progress, O(1) to read: how many tenants have entered each stage, how
  // many are in it now, and the read deadlines met. A stall shows as a stage
  // whose `inflight` stays up; stageOf(tenant) names one tenant's last stage.
  const entered = { fetch: 0, prepare: 0, send: 0 }, inflight = { fetch: 0, prepare: 0, send: 0 };
  let deadlines = 0, skippedPasses = 0, backlog = { pending: 0, oldestAt: null };
  // Priming progress: watched tenants seen while priming, first reads
  // settled, first reads that failed.
  let primed = !primeWatched, primeTimer = null, settleTimer = null, settleFrom = null;
  const startedAt = now(), primeSeen = new Set();
  const priming = { total: 0, settled: 0, failed: 0 };
  const makeCell = () => ({ epoch: 0, identity: null, last: null, checkedAt: null, component: null, inflight: null, again: false, stage: null, stageAt: null, active: false, behindSince: null, idle: false,
    hintAt: null, behindHintAt: null,
    lastStartAt: null, owed: false, debounceTimer: null, settled: false });
  // A cell is current while it is being kept level: read, or found not
  // behind, within two level intervals. A cell nobody watched since (or one
  // whose level reads keep failing) is not offered to a socket until the
  // next check has confirmed or replaced its frame.
  const kept = cell => cell.checkedAt !== null && now() - cell.checkedAt <= levelMs * 2;
  function cellOf (tenant) {
    let cell = cells.get(tenant);
    if (!cell) {
      if (closed || !c.uuid(tenant) || cells.size >= maxTenants) c.fail('REALTIME_DYNAMIC_TENANT_REFUSED');
      cell = makeCell(); cells.set(tenant, cell);
    }
    return cell;
  }
  function enter (cell, stage) {
    if (cell.active) inflight[cell.stage]--;
    cell.stage = stage; cell.stageAt = now(); cell.active = true; inflight[stage]++; entered[stage]++;
  }
  function leave (cell) { if (cell.active) { inflight[cell.stage]--; cell.active = false; } }
  function quiet (cell) { if (cell.debounceTimer) clearTimer(cell.debounceTimer); cell.debounceTimer = null; cell.owed = false; }
  function empty (cell) { cell.epoch++; cell.last = null; cell.checkedAt = null; cell.component = null; cell.identity = null; cell.behindSince = null; cell.hintAt = null; cell.behindHintAt = null; quiet(cell); }
  // A read the window needs: at once on the leading edge (no read started in
  // the last debounceMs), else once demand has been quiet for debounceMs, and
  // no later than debounceMaxMs after the last read started (as lodash's
  // maxWait, which single site uses).
  function startRead (tenant, cell) {
    cell.lastStartAt = now();
    if (cell.inflight) cell.again = true; else refresh(tenant).catch(() => {});
  }
  function demandRead (tenant, cell) {
    const t = now();
    if (!cell.owed && (cell.lastStartAt === null || t - cell.lastStartAt >= debounceMs)) return startRead(tenant, cell);
    cell.owed = true;
    if (cell.debounceTimer) clearTimer(cell.debounceTimer);
    const due = Math.max(0, Math.min(t + debounceMs, cell.lastStartAt + debounceMaxMs) - t);
    cell.debounceTimer = setTimer(() => {
      cell.debounceTimer = null; cell.owed = false;
      if (!closed && cells.get(tenant) === cell) startRead(tenant, cell);
    }, due);
    cell.debounceTimer?.unref?.();
  }
  function slot (fn) {
    return new Promise((resolve, reject) => {
      const run = () => { active++; let result; try { result = fn(); } catch (error) { result = Promise.reject(error); }
        Promise.resolve(result).then(resolve, reject).finally(() => { active--; slots.shift()?.(); }); };
      if (active < concurrency) run(); else slots.push(run);
    });
  }
  // One read of one tenant's settings and completed output, then the send.
  function refresh (tenant) {
    let cell;
    try { if (closed) c.fail('REALTIME_CLOSED_OR_UNKNOWN'); cell = cellOf(tenant); } catch (error) { return Promise.reject(error); }
    if (cell.inflight) return cell.inflight;
    const epoch = cell.epoch;
    const assertCurrent = () => { if (closed || cells.get(tenant) !== cell || cell.epoch !== epoch) c.fail('REALTIME_CYCLE_CHANGED'); };
    const cycle = async () => {
      enter(cell, 'fetch');
      const current = await readCurrent(tenant);
      assertCurrent();
      if (!current) { empty(cell); c.fail('REALTIME_TENANT_DISABLED'); }
      if (prepareTenant) { enter(cell, 'prepare'); await prepareTenant(tenant); assertCurrent(); enter(cell, 'fetch'); }
      if (!cell.component || cell.identity !== current.identity) { cell.last = null; cell.component = create(current); cell.identity = current.identity; }
      counters.refreshes++;
      const result = await cell.component.acquire({ at: now() });
      assertCurrent();
      let previous = cell.last;
      const next = Object.freeze({ ...result, identity: current.identity }), availableAt = cell.behindSince, hintAt = cell.behindHintAt;
      // C2(9): a restore generation that changed between two window reads
      // resets the frame; the protocol drops what its sockets hold.
      if (previous && next.generation !== undefined && previous.generation !== undefined && String(previous.generation) !== String(next.generation)) {
        previous = null;
        try { onRestore(tenant); } catch { /* an observer never fails a read */ }
      }
      // The cell holds the frame from here. A send that fails leaves sockets
      // behind the cell, and they are sent it again (catchUp).
      cell.last = next; cell.checkedAt = now(); cell.behindSince = null; cell.behindHintAt = null;
      enter(cell, 'send');
      try { await fanout({ tenant, previous, next, assertCurrent, availableAt, hintAt }); }
      catch (error) { if (cells.get(tenant) === cell && cell.last === next) { redeliver.add(tenant); armCatchUp(); } throw error; }
      return next;
    };
    // C2(7): a cold tenant's first read waits a jittered moment when the
    // refresh slots are full; a warm tenant's read never waits.
    const cold = !cell.last && active >= concurrency;
    const start = fn => cold ? new Promise(resolve => { const t = setTimer(resolve, Math.floor(random() * COLD_JITTER_MS)); t?.unref?.(); }).then(() => slot(fn)) : slot(fn);
    const flight = start(() => {
      let work;
      try { work = Promise.resolve(operationWindow ? operationWindow.run(tenant, cycle) : cycle()); } catch (error) { work = Promise.reject(error); }
      return bounded(work, fetchDeadlineMs).catch(error => {
        // A read past its deadline gives up its cell: its late answer meets a
        // changed epoch and sends nothing.
        if (error?.code === 'REALTIME_REFRESH_DEADLINE') { deadlines++; if (cell.epoch === epoch) cell.epoch++; work.catch(() => {}); }
        if (require('../../tenant-lifecycle/generation-scope').isSuspension(error) && cell.epoch === epoch) empty(cell);
        throw error;
      });
    }).finally(() => {
      leave(cell); flights.delete(flight);
      if (cell.inflight === flight) cell.inflight = null;
      // Demand that arrived during this read is checked against what it read.
      if (cell.again) { cell.again = false; if (!closed && cells.get(tenant) === cell) request([tenant]); }
    });
    // A cell's first read settles it, with a frame or a failure (priming).
    flight.then(() => settle(tenant, cell, false), () => settle(tenant, cell, true));
    cell.inflight = flight; flights.add(flight);
    return flight;
  }
  function settle (tenant, cell, failed) {
    if (cell.settled) return;
    cell.settled = true;
    if (primed || closed) return;
    primeSeen.add(tenant); priming.total = primeSeen.size; priming.settled++; if (failed) priming.failed++;
    checkPrimed();
  }
  function ready (line) {
    if (primed || closed) return;
    primed = true;
    for (const timer of [primeTimer, settleTimer]) if (timer) clearTimer(timer);
    primeTimer = null; settleTimer = null;
    try { log(line); } catch { /* logging never blocks readiness */ }
  }
  // Ready once the settle window has passed and every watched tenant holds a
  // settled first read.
  function checkPrimed () {
    if (primed || closed || settleFrom === null || now() - settleFrom < PRIME_SETTLE_MS) return;
    const list = [...new Set(watched())];
    for (const tenant of list) primeSeen.add(tenant);
    priming.total = primeSeen.size;
    if (!list.every(tenant => cells.get(tenant)?.settled)) return;
    ready('realtime primed ' + list.length + ' watched tenants (' + priming.failed + ' failed) in ' + (now() - startedAt) + ' ms; reporting ready');
  }
  // One batched write-clock read; each tenant behind it starts its own read.
  async function check (list) {
    if (closed || !list.length) return;
    let seen = null;
    // An answer read for a cell that was removed or replaced meanwhile says
    // nothing about its successor; the next check reads that one.
    const observed = new Map(list.map(tenant => [tenant, cells.get(tenant)]));
    if (readRevisions) {
      try { seen = await bounded(readRevisions(list), fetchDeadlineMs); counters.detected++; }
      catch (error) { counters.detectFailures++; throw error; }
      if (closed) return;
    }
    for (const tenant of list) {
      if (cells.get(tenant) !== observed.get(tenant)) continue;
      const row = seen?.get(tenant);
      if (seen && (!row || row.eligible === false)) {
        // A completed read that refuses the tenant: the only negative that drops a frame.
        const cell = cells.get(tenant); if (cell) empty(cell);
        try { onIneligible(tenant); } catch { /* an observer never fails a check */ }
        continue;
      }
      let cell;
      try { cell = cellOf(tenant); } catch { continue; }
      if (!behind(cell, row)) {
        // Confirmed current. Sockets that arrived while it was not offered are sent it now.
        if (cell.last && !kept(cell)) redeliver.add(tenant);
        cell.checkedAt = now(); cell.behindSince = null; cell.hintAt = null; continue;
      }
      // The first hint received before this cell was found behind is kept
      // with it for the traced frame record; a hint after belongs to the next.
      if (cell.behindSince === null) { cell.behindSince = now(); cell.behindHintAt = cell.hintAt; cell.hintAt = null; }
      demandRead(tenant, cell);
    }
  }
  function track (work) { const tracked = Promise.resolve(work).catch(() => {}).finally(() => flights.delete(tracked)); flights.add(tracked); return tracked; }
  // Sockets left behind a frame the cell already holds (a failed send, a slow
  // client, pool pressure while priming) are sent it again, with backoff up
  // to the level interval while the send keeps failing.
  function catchUp () {
    if (closed) return;
    const again = new Set([...redeliver, ...lagging()]); redeliver.clear();
    if (!again.size) { catchUpDelay = CATCH_UP_MS; return; }
    for (const tenant of again) {
      const cell = cells.get(tenant);
      if (!cell?.last || cell.inflight) continue;
      const next = cell.last, epoch = cell.epoch;
      const send = async () => fanout({ tenant, previous: next, next, availableAt: null,
        assertCurrent: () => { if (closed || cells.get(tenant) !== cell || cell.epoch !== epoch || cell.last !== next) c.fail('REALTIME_CYCLE_CHANGED'); } });
      track(send().catch(() => { if (cells.get(tenant) === cell && cell.last === next) { redeliver.add(tenant); armCatchUp(); } }));
    }
  }
  function armCatchUp () {
    if (closed || catchUpTimer) return;
    catchUpTimer = setTimer(() => { catchUpTimer = null; catchUp(); }, catchUpDelay); catchUpTimer?.unref?.();
    catchUpDelay = Math.min(levelMs, catchUpDelay * 2);
  }
  function flush () {
    flushTimer = null;
    const list = [...demand]; demand.clear();
    const work = [];
    for (let i = 0; i < list.length; i += BATCH) work.push(check(list.slice(i, i + BATCH)).catch(() => {}));
    track(Promise.all(work).then(catchUp));
  }
  // Addressed demand: wake hints and newly authorized sockets. Coalesced for
  // flushMs so the tenants of one wake share one write-clock read.
  function request (list, hint = false) {
    if (closed) return;
    // Receipt of the first wake hint since the cell was last found current
    // (diagnostics: the traced realtime.frame record, never a decision).
    if (hint) for (const tenant of list) { const cell = cells.get(tenant); if (cell && cell.hintAt === null) cell.hintAt = now(); }
    for (const tenant of list) if (isWatched(tenant)) demand.add(tenant);
    if (demand.size && !flushTimer) { flushTimer = setTimer(flush, flushMs); flushTimer?.unref?.(); }
  }
  // The level pass: every watched tenant, in bounded batches. A pass still
  // running when the next is due is not doubled.
  function pass () {
    if (closed) return Promise.resolve();
    if (passing) { skippedPasses++; return passing; }
    passing = (async () => {
      counters.ticks++; passes++;
      const list = [...new Set(watched())];
      for (let i = 0; i < list.length && !closed; i += BATCH) await check(list.slice(i, i + BATCH)).catch(() => {});
      if (closed) return;
      catchUp();
      let pending = 0, oldestAt = null;
      for (const tenant of list) {
        const since = cells.get(tenant)?.behindSince;
        if (since !== null && since !== undefined) { pending++; if (oldestAt === null || since < oldestAt) oldestAt = since; }
      }
      backlog = { pending, oldestAt };
      // Cells of tenants nobody has watched for two prune rounds are released.
      if (passes % PRUNE_PASSES === 0) for (const [tenant, cell] of cells) {
        if (cell.inflight || isWatched(tenant)) cell.idle = false;
        else if (cell.idle) cells.delete(tenant); else cell.idle = true;
      }
      checkPrimed();
    })().finally(() => { passing = null; });
    return passing;
  }
  function arm () {
    if (closed) return;
    levelTimer = setTimer(() => { arm(); pass().catch(() => {}); }, levelMs); levelTimer?.unref?.();
  }
  // An optional prefetch (the role passes none): these tenants are read once
  // before start resolves. A failure is left to the level pass.
  await Promise.allSettled(tenants.map(tenant => refresh(tenant)));
  arm();
  if (!primed) {
    primeTimer = setTimer(() => {
      primeTimer = null;
      const list = [...new Set(watched())];
      ready('realtime priming bound of ' + PRIME_BOUND_MS + ' ms reached: ' + list.filter(tenant => !cells.get(tenant)?.settled).length + ' of ' +
        list.length + ' watched tenants still loading; reporting ready');
    }, PRIME_BOUND_MS);
    primeTimer?.unref?.();
  }
  return Object.freeze({ refresh,
    // The role calls this once its socket server has attached: the settle
    // window starts here (priming only).
    listening () {
      if (primed || closed || settleFrom !== null) return;
      settleFrom = now();
      settleTimer = setTimer(() => { settleTimer = null; checkPrimed(); }, PRIME_SETTLE_MS); settleTimer?.unref?.();
    },
    // Tests and shutdown: one level pass, pending demand (debounced reads
    // included, started now), and every read and send they started.
    async tick () {
      await pass();
      const owed = () => [...cells].filter(([, cell]) => cell.debounceTimer);
      do {
        if (flushTimer) { clearTimer(flushTimer); flush(); }
        for (const [tenant, cell] of owed()) { quiet(cell); startRead(tenant, cell); }
        await Promise.allSettled([passing, ...flights]);
      } while (!closed && (flights.size || passing || flushTimer || owed().length));
    },
    // `hint`: a writer's or evaluator's wake (stamped for the frame trace);
    // a socket admission or resume wakes without it.
    wake (list, { hint = false } = {}) { request(Array.isArray(list) ? list : [list], hint); },
    addTenant (tenant) { cellOf(tenant); },
    async removeTenant (tenant) {
      const cell = cells.get(tenant); if (!cell) return;
      empty(cell); cells.delete(tenant); demand.delete(tenant); redeliver.delete(tenant);
    },
    // A restore or lifecycle change: the cell's frame and any read in flight
    // are abandoned, and the next check reads the tenant again.
    async invalidateTenant (tenant) {
      const cell = cells.get(tenant); if (!cell) return;
      empty(cell); cells.set(tenant, makeCell()); redeliver.delete(tenant);
    },
    has (tenant) { return !closed && cells.has(tenant); },
    last (tenant) { const cell = cells.get(tenant); return !closed && cell?.last && kept(cell) && (!operationWindow || operationWindow.current(tenant)) ? cell.last : null; },
    warm (tenant) { const cell = cells.get(tenant); return !closed && !!cell?.last && kept(cell); },
    stageOf (tenant) { const cell = cells.get(tenant); return cell ? { stage: cell.stage, at: cell.stageAt, active: cell.active } : null; },
    progress: () => Object.freeze({ entered: Object.freeze({ ...entered }), inflight: Object.freeze({ ...inflight }), deadlines, skippedPasses, queued: slots.length }),
    // Aggregate backlog as of the last level pass: no SQL, no walk, no tenant id.
    pendingSummary () { return { tenants: cells.size, pending: backlog.pending, oldestAgeMs: backlog.oldestAt === null ? 0 : Math.max(0, now() - backlog.oldestAt) }; },
    stats: () => Object.freeze({ ...counters }),
    probe () { return { live: !closed, readiness: primed ? 'serve' : 'priming', ready: !closed && primed, configured: cells.size, priming: { ...priming } }; },
    async close () {
      if (closed) return; closed = true;
      for (const timer of [levelTimer, flushTimer, catchUpTimer, primeTimer, settleTimer]) if (timer) clearTimer(timer);
      levelTimer = null; flushTimer = null; catchUpTimer = null; primeTimer = null; settleTimer = null;
      for (const cell of cells.values()) { cell.epoch++; quiet(cell); }
      // Bounded: each read in flight ends at its own deadline at the latest.
      await Promise.allSettled([passing, ...flights]);
    }
  });
};
module.exports.STAGES = STAGES;
module.exports.LEVEL_MS = LEVEL_MS;
module.exports.COLD_JITTER_MS = COLD_JITTER_MS;
module.exports.DEBOUNCE_WAIT_MS = DEBOUNCE_WAIT_MS;
module.exports.DEBOUNCE_MAX_WAIT_MS = DEBOUNCE_MAX_WAIT_MS;
module.exports.PRIME_BOUND_MS = PRIME_BOUND_MS;
module.exports.PRIME_SETTLE_MS = PRIME_SETTLE_MS;
module.exports.PRUNE_PASSES = PRUNE_PASSES;
