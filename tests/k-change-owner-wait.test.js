'use strict';
// covers: lib/server/serve/datastore-wait.js, lib/writer-driven/evaluator.js, lib/pgstream/assigned-worker.js, lib/realtime-ownership/owner.js, lib/server/serve/preview-realtime.js, lib/server/serve/index.js
// A K change is one apply that creates the new slice set and prunes the old
// (ruling 2026-12-02, declarative K change; BRIEF-K-CHANGE-A1). A process of
// the new set whose owner open refuses because the old set still holds
// (EVALUATOR_MIXED_LAYOUT_REFUSED, REALTIME_MIXED_LAYOUT_REFUSED,
// POSTGRES_OPERATIONAL_OWNER_CONFLICT) waits, not ready, re-running the whole
// open, until the old set is gone.
//
// Kept gate (one writer per tenant): the wait never admits a process beside an
// owner of another layout. The actual evaluator source open (typed checkpoint,
// assigned worker) and the actual realtime owner session run against one
// in-memory advisory lock table that answers the pg_locks read as PostgreSQL
// does. Red control: the layout check dropped after the first refusal (the
// re-check after the wait) admits a K=3 process beside live K=2 owners.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const wait = require('../lib/server/serve/datastore-wait');
const assigned = require('../lib/pgstream/assigned-worker');

const fast = { baseDelayMs: 1, maxDelayMs: 2, log: () => {} };
const code = value => Object.assign(new Error(value), { code: value });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// One advisory lock table shared by every session, as in one database.
function server () {
  const exclusive = new Map(), shared = new Map();
  let sessions = 0;
  const bits = key => { const v = BigInt.asUintN(64, BigInt(key)); return { classid: String(v >> 32n), objid: String(v & 0xffffffffn) }; };
  function granted (prefix) {
    return [...exclusive.keys(), ...[...shared].filter(([, holders]) => holders.size).map(([key]) => key)]
      .map(bits).filter(row => row.classid === prefix).map(row => row.objid);
  }
  function connection () {
    const session = ++sessions;
    return {
      async holdAdvisoryLock (key, onLoss, { sharedKey } = {}) {
        if (sharedKey !== undefined) {
          if (exclusive.has(sharedKey)) throw code('POSTGRES_OPERATIONAL_OWNER_CONFLICT');
          if (!shared.has(sharedKey)) shared.set(sharedKey, new Set());
          shared.get(sharedKey).add(session);
        }
        if (exclusive.has(key) || shared.get(key)?.size) {
          if (sharedKey !== undefined) shared.get(sharedKey).delete(session);
          throw code('POSTGRES_OPERATIONAL_OWNER_CONFLICT');
        }
        exclusive.set(key, session);
        let open = true;
        return { get available () { return open; }, withTenantTransaction: async (tenant, body) => body(), withTenant: async (tenant, body) => body(),
          async check () { if (!open) throw code('POSTGRES_OPERATIONAL_OWNER_LOST'); }, async alive () {},
          async close () { if (!open) return; open = false; exclusive.delete(key); if (sharedKey !== undefined) shared.get(sharedKey).delete(session); } };
      },
      async readOnly (text, [prefix]) {
        assert.match(text, /FROM pg_locks WHERE locktype='advisory'.* AND granted/);
        const column = /objid::text AS (\w+)/.exec(text)[1];
        this.reads = (this.reads || 0) + 1;
        return { rows: granted(prefix).map(objid => ({ [column]: objid })) };
      },
      async admitEvaluatorTyped () { return []; },
      async end () {}
    };
  }
  return { connection, granted };
}

function load (file, replacements, overrides = {}) {
  const filename = require.resolve(file);
  let source = fs.readFileSync(filename, 'utf8');
  for (const [from, to] of replacements) {
    assert.equal(source.split(from).length, 2, 'control seam must occur once: ' + from);
    source = source.replace(from, to);
  }
  const module = { exports: {} }, original = createRequire(filename);
  vm.runInThisContext('(function(require,module,exports){' + source + '\n})', { filename })(
    name => Object.hasOwn(overrides, name) ? overrides[name] : original(name), module, module.exports);
  return module.exports;
}

const shipping = {
  evaluator: require('../lib/writer-driven/evaluator'),
  owner: require('../lib/realtime-ownership/owner')
};
// The re-check after the wait dropped: the layout check runs on the first
// open only, so the retry after the wait locks and is admitted unchecked.
function withoutRecheck () {
  const worker = load('../lib/pgstream/assigned-worker', [["'use strict';", "'use strict';let checked=0;"],
    ['if(!markers.length||markers.some(', 'if(!checked++&&(!markers.length||markers.some('],
    ['shape.count)))throw Object.assign', 'shape.count))))throw Object.assign']]);
  const typed = load('../lib/pgstream/typed-checkpoint', [], { './assigned-worker': worker });
  const evaluator = load('../lib/writer-driven/evaluator', [], { '../pgstream/checkpoint': { create: options => typed.create(options) } });
  const owner = load('../lib/realtime-ownership/owner', [["'use strict';", "'use strict';let checked=0;"],
    ['if (!rows.length || rows.some(row => row.count !== String(layout))) fail();', 'if (!checked++ && (!rows.length || rows.some(row => row.count !== String(layout)))) fail();']]);
  return { evaluator, owner };
}

const NAMESPACE = 'synthetic_checkpoint', CONSUMER = 'evaluator-kchange';
function evaluatorOpen (modules, db, count, { ordinal = 0, signal, log = () => {} } = {}) {
  const connection = db.connection();
  const config = { writerDriven: true, namespaces: { checkpoint: NAMESPACE }, consumer: CONSUMER, maxBytes: 1024, timeIntervalMs: 1000, tenants: new Map() };
  const assignment = count === 1 ? undefined : { slice: { count, ordinal }, roster: () => [], currentGeneration: () => 1 };
  return { connection, opened: modules.evaluator.open({ config, connection, assignment, onRecovered: async () => {},
    ownerWait: { ...fast, signal, log } }) };
}
// The evaluator marker prefix (assigned-worker.js), to read the granted layouts.
const evaluatorPrefix = String(BigInt.asUintN(64, BigInt(assigned.configure({ slice: { count: 2, ordinal: 0 }, roster: () => [], currentGeneration: () => 1 },
  { namespace: NAMESPACE, consumer: CONSUMER }).key)) >> 32n);
const evaluatorLayouts = db => [...new Set(db.granted(evaluatorPrefix).map(marker => Math.floor(Number(marker) / 1024) % 1024))].sort();

function realtimeStart (modules, db, count, ordinal, { signal, log = () => {} } = {}) {
  const observer = db.connection();
  const session = modules.owner.hold({ connect: async () => db.connection(), observer: () => observer, consumer: 'realtime-kchange',
    shape: { count, ordinal }, onExhausted: () => {}, checkMs: 60000 });
  return { session, observer, started: wait.owner(() => session.start(), { ...fast, signal, log }).then(() => session) };
}
const realtimePrefix = String(require('../lib/realtime-ownership/owner').keys('realtime-kchange', { count: 2, ordinal: 0 }).prefix);
const realtimeLayouts = db => [...new Set(db.granted(realtimePrefix).map(marker => Number(marker) % 1024))].sort();

async function settle (promise, ms) {
  let state = 'pending';
  promise.then(() => { state = 'admitted'; }, () => { state = 'refused'; });
  await delay(ms);
  return state;
}

// The gate's scenarios. Each returns the layouts granted when the new process
// was admitted while the old set still ran; [] is the property.
async function evaluatorBeside (modules, oldCount, newCount) {
  const db = server(), old = [];
  for (let ordinal = 0; ordinal < oldCount; ordinal++) old.push(await evaluatorOpen(modules, db, oldCount, { ordinal }).opened);
  const lines = [];
  const next = evaluatorOpen(modules, db, newCount, { log: (...args) => lines.push(args.join(' ')) });
  const state = await settle(next.opened, 40);
  const beside = state === 'admitted' ? evaluatorLayouts(db) : [], attempts = next.connection.reads || 0;
  for (const source of old) await source.close();
  const source = await next.opened;
  await source.ready();
  return { state, beside, attempts, lines, after: evaluatorLayouts(db), source };
}
async function realtimeBeside (modules, oldCount, newCount, ordinal) {
  const db = server(), old = [];
  for (let o = 0; o < oldCount; o++) old.push(await realtimeStart(modules, db, oldCount, o).started);
  const lines = [];
  const next = realtimeStart(modules, db, newCount, ordinal, { log: (...args) => lines.push(args.join(' ')) });
  const state = await settle(next.started, 40);
  const beside = state === 'admitted' ? realtimeLayouts(db) : [];
  for (const session of old) await session.close();
  const session = await next.started;
  return { state, beside, lines, after: realtimeLayouts(db), session };
}

describe('K change: the new slice set waits at owner open until the old set is gone (BRIEF-K-CHANGE-A1)', function () {
  describe('datastore-wait owner', function () {
    it('retries the three owner-held refusals, logs them once per code, and resolves once the open succeeds', async function () {
      const failures = ['EVALUATOR_MIXED_LAYOUT_REFUSED', 'EVALUATOR_MIXED_LAYOUT_REFUSED', 'REALTIME_MIXED_LAYOUT_REFUSED', 'POSTGRES_OPERATIONAL_OWNER_CONFLICT'].map(code);
      const lines = [];
      let calls = 0;
      await wait.owner(async () => { calls++; if (failures.length) throw failures.shift(); }, { ...fast, log: (...args) => lines.push(args.join(' ')) });
      assert.equal(calls, 5);
      assert.equal(lines.filter(line => /^Slice owner held by another process at start \(EVALUATOR_MIXED_LAYOUT_REFUSED\); not ready, retrying/.test(line)).length, 1);
      assert.ok(lines.some(line => /\(POSTGRES_OPERATIONAL_OWNER_CONFLICT\)/.test(line)));
      assert.match(lines.at(-1), /^Slice owner opened after \d+ ms, 4 failed attempt\(s\); starting the role$/);
    });
    it('any other refusal ends the start at once, an outage and an untyped error included', async function () {
      for (const error of [code('EVALUATOR_ASSIGNMENT_RESTORE_REFUSED'), code('POSTGRES_OPERATIONAL_OWNER_LOST'), code('ECONNREFUSED'),
        new Error('EVALUATOR_MIXED_LAYOUT_REFUSED'), code('28P01')]) {
        let calls = 0;
        await assert.rejects(wait.owner(async () => { calls++; throw error; }, fast), error);
        assert.equal(calls, 1, error.code || error.message);
      }
      // The datastore wait is unchanged: it does not wait on an owner refusal.
      await assert.rejects(wait.until(async () => { throw code('EVALUATOR_MIXED_LAYOUT_REFUSED'); }, fast), { code: 'EVALUATOR_MIXED_LAYOUT_REFUSED' });
    });
    it('SIGTERM (the startup abort) ends the wait with STARTUP_CANCELLED and closes the refused open', async function () {
      const db = server(), old = await evaluatorOpen(shipping, db, 2).opened, controller = new AbortController();
      const next = evaluatorOpen(shipping, db, 3, { signal: controller.signal });
      await delay(20); controller.abort();
      await assert.rejects(next.opened, { code: 'STARTUP_CANCELLED' });
      assert.deepEqual(evaluatorLayouts(db), [2], 'the waiting process holds nothing after cancel');
      await old.close();
      assert.deepEqual(db.granted(evaluatorPrefix), []);
    });
  });

  describe('kept gate: the wait never admits a process beside another layout (one writer per tenant)', function () {
    for (const [from, to] of [[2, 3], [3, 2]]) {
      it('evaluator K ' + from + ' -> ' + to + ': the new process waits on EVALUATOR_MIXED_LAYOUT_REFUSED, then opens alone', async function () {
        const result = await evaluatorBeside(shipping, from, to);
        assert.equal(result.state, 'pending');
        assert.deepEqual(result.beside, []);
        assert.ok(result.attempts >= 3, 'the layout check re-ran on every attempt: ' + result.attempts);
        assert.ok(result.lines.some(line => /\(EVALUATOR_MIXED_LAYOUT_REFUSED\); not ready/.test(line)));
        assert.deepEqual(result.after, [to]);
        await result.source.close();
      });
    }
    it('evaluator K 1 -> 2 and 2 -> 1: the global key excludes, the wait is on POSTGRES_OPERATIONAL_OWNER_CONFLICT', async function () {
      for (const [from, to] of [[1, 2], [2, 1]]) {
        const result = await evaluatorBeside(shipping, from, to);
        assert.equal(result.state, 'pending', from + '->' + to);
        assert.ok(result.lines.some(line => /\(POSTGRES_OPERATIONAL_OWNER_CONFLICT\); not ready/.test(line)), from + '->' + to);
        await result.source.close();
      }
    });
    it('realtime K 2 -> 3: a new ordinal waits on REALTIME_MIXED_LAYOUT_REFUSED, a shared ordinal on POSTGRES_OPERATIONAL_OWNER_CONFLICT', async function () {
      for (const [ordinal, refusal] of [[2, 'REALTIME_MIXED_LAYOUT_REFUSED'], [0, 'POSTGRES_OPERATIONAL_OWNER_CONFLICT']]) {
        const result = await realtimeBeside(shipping, 2, 3, ordinal);
        assert.equal(result.state, 'pending', 'ordinal ' + ordinal);
        assert.deepEqual(result.beside, []);
        assert.ok(result.lines.some(line => line.includes('(' + refusal + '); not ready')), 'ordinal ' + ordinal);
        assert.deepEqual(result.after, [3]);
        await result.session.close();
      }
    });
    it('control: with the re-check after the wait dropped, a K=3 process is admitted beside live K=2 owners (red); the shipping open is not', async function () {
      const broken = withoutRecheck();
      const evaluator = await evaluatorBeside(broken, 2, 3);
      assert.equal(evaluator.state, 'admitted');
      assert.deepEqual(evaluator.beside, [2, 3]);
      await evaluator.source.close();
      const realtime = await realtimeBeside(broken, 2, 3, 2);
      assert.equal(realtime.state, 'admitted');
      assert.deepEqual(realtime.beside, [2, 3]);
      await realtime.session.close();
      assert.equal((await evaluatorBeside(shipping, 2, 3)).state, 'pending');
      assert.equal((await realtimeBeside(shipping, 2, 3, 2)).state, 'pending');
    });
  });

  describe('per-K set names', function () {
    it('reads the ordinal from evaluator-k<K>-<i> as from evaluator-<i> (Compose)', function () {
      for (const [host, ordinal] of [['evaluator-k3-0', 0], ['evaluator-k3-2', 2], ['evaluator-k12-11', 11], ['evaluator-2', 2]]) {
        assert.deepEqual({ ...assigned.hostAssignment({ NS_EVALUATOR_SLICES: '3' }, host) }, { count: 3, ordinal }, host);
      }
      assert.throws(() => assigned.hostAssignment({ NS_EVALUATOR_SLICES: '3' }, 'evaluator-k3-01'), /ASSIGNMENT_CONFIG/);
    });
  });

  describe('serve passes the startup abort to the role boot', function () {
    it('role boot receives ownerWait with the start signal and the boot-wait timing', async function () {
      const seen = [];
      const path = require('node:path');
      const file = path.resolve(__dirname, '../lib/server/serve/index.js');
      const standIn = (config, options) => { seen.push(options.ownerWait); return { health: () => ({ storageReady: true, ready: true }), ready: () => true, close: async () => {} }; };
      const serve = load(file, [], { './listeners': { resolve: () => [], close: async () => {} }, './evaluator-preview': { boot: standIn } });
      const controller = new AbortController();
      const started = await serve.start(['evaluator'], {}, null, {}, { evaluatorPreview: {}, signal: controller.signal, datastoreWait: fast });
      await started.stop();
      assert.equal(seen.length, 1);
      assert.equal(seen[0].signal, controller.signal);
      assert.equal(seen[0].baseDelayMs, fast.baseDelayMs);
    });
  });
});
