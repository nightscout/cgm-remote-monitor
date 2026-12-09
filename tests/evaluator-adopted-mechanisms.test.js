'use strict';

// The level evaluator's adopted mechanisms (decision evaluator-switches-adopted):
// the window levers (fitted device statuses, shared copies), the resident
// working set, the acquisition delta and the canonical prepass are the only
// path. Their on/off differentials went with their switches; what stays is one
// fixed-fixture check per mechanism, each with a red control.
//
// The evaluator mechanisms: every cycle result of the fixed scenarios
// (tests/lib/evaluator-adopted/scenarios.js) has the text recorded at core
// c0c460d82 with the switches off, the full rebuild (and the same with them
// on): tests/fixtures/evaluator-adopted-mechanisms.json. A legitimate change
// to what the plugins compute changes these texts; re-record them only with
// the reason in the commit.
//
// The canonical prepass: the recursive definition's text on edge shapes and
// seeded random values.
//
// Also kept from the INC-E2 hotspots: dataloader mergeProcessSort against the
// quadratic loop it replaced (no switch); and the strict-mode precondition
// of the resident working set's sharing.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const runtime = require('../lib/server/serve/evaluator-runtime');
const windowLevers = require('../lib/data/window-levers');
const residentSet = require('../lib/data/resident-working-set');
const memoryRead = require('../lib/storage/projection-memory-read');
const dataloader = require('../lib/data/dataloader');
const { jsonCopy } = require('../lib/data/json-copy');
const brokenModule = require('./lib/clinical-working-set/control');
const scenarios = require('./lib/evaluator-adopted/scenarios');
const RECORDED = require('./fixtures/evaluator-adopted-mechanisms.json').cycles;

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const SCENARIOS = {
  'loopingDay loop warm': s => s.loopingDay('loop'),
  'loopingDay loop cold': s => s.loopingDay('loop', { cold: true }),
  'loopingDay defaults warm': s => s.loopingDay('defaults'),
  'loopingDay defaults cold': s => s.loopingDay('defaults', { cold: true }),
  residentDay: s => s.residentDay()
};
// The labels of the cycles whose text differs from the recorded text.
async function differing (name, options) {
  const cycles = await SCENARIOS[name](scenarios(options));
  assert.equal(cycles.length, RECORDED[name].length, name + ': cycles');
  return cycles.filter((cycle, i) => sha(cycle.text) !== RECORDED[name][i]).map(cycle => cycle.label);
}
const seeded = seed => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

describe('evaluator adopted mechanisms (fixed fixtures)', function () {
  this.timeout(120000);

  describe('the evaluator gives the recorded cycles', function () {
    // What each mechanism did on the way, so a scenario cannot pass with one idle.
    const did = () => ({ ...residentSet.counters, ...Object.fromEntries(Object.entries(memoryRead.delta.counters).map(([k, v]) => ['delta.' + k, v])) });
    const since = before => { const now = did(); return Object.fromEntries(Object.keys(now).map(k => [k, now[k] - before[k]])); };
    for (const name of Object.keys(SCENARIOS)) {
      it(name, async function () {
        const before = did();
        assert.deepEqual(await differing(name), []);
        const moved = since(before);
        // The looping day's window is not resident: levers only.
        if (name === 'residentDay') assert.ok(moved['delta.carried'] > 0 && moved.placed > 0 && moved.reused > 0, 'the resident working set and the acquisition delta ran: ' + JSON.stringify(moved));
      });
    }
  });

  describe('window levers: fitted device statuses', function () {
    it('control: statuses fitted past the frame\'s ten per device and type are detected', async function () {
      const real = windowLevers.fitStatuses;
      windowLevers.fitStatuses = (rows, { at }) => rows.map(row => {
        const mills = windowLevers.ordinaryMills(row.doc);
        return Number.isFinite(mills) && mills < at - 7 * 3600000 ? { ...row, doc: windowLevers.fitted(row.doc) } : row;
      });
      try {
        assert.notDeepEqual(await differing('loopingDay loop warm'), []);
      } finally { windowLevers.fitStatuses = real; }
    });
  });

  describe('window levers: shared copies', function () {
    // views/index.js privatise gives every read the loader keeps its own
    // children; without it the loader's write into a newest-of-a-kind
    // treatment (normalizeTreatments) meets a frozen retained child.
    // Run as its own process (tests/lib/evaluator-adopted/copies-control.js):
    // the refused write throws in a loader callback, outside any promise.
    const control = mode => require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'lib/evaluator-adopted/copies-control.js'), ...(mode ? [mode] : [])],
      { env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 60000 });
    it('the control script gives the recorded cycles intact', function () {
      const intact = control('intact');
      assert.equal(intact.status, 0, intact.stderr);
      assert.deepEqual(JSON.parse(intact.stdout.split('\n').find(line => line.startsWith('cycles ')).slice(7)), RECORDED['loopingDay loop warm']);
    });
    it('control: a kept read handed the retained source\'s frozen children is detected', function () {
      const broken = control();
      assert.notEqual(broken.status, 0);
      assert.match(broken.stderr, /TypeError: Cannot add property absolute, object is not extensible[\s\S]*normalizeTreatments/);
    });
  });

  describe('resident working set', function () {
    it('control: a changed status that keeps its resident copy is detected', async function () {
      const broken = brokenModule('../lib/data/resident-working-set', '    const prepared = memo.get(source);',
        '    const prepared = memo.get(source) || ([...memo].find(([known]) => known._id === source._id) || [])[1];');
      const real = residentSet.plan;
      residentSet.plan = broken.plan;
      try {
        assert.notDeepEqual(await differing('residentDay'), []);
      } finally { residentSet.plan = real; }
    });

    it('runs the plugin pass in strict code only, where a frozen object refuses a write aloud', function () {
      const fs = require('node:fs'), root = path.join(__dirname, '../lib');
      const files = ['sandbox.js', 'profilefunctions.js', 'notifications.js', 'data/evaluator-due.js', 'data/ddata.js', 'plugins/index.js']
        .concat(...['plugins', 'client-core/devicestatus'].map(dir => fs.readdirSync(path.join(root, dir)).filter(name => name.endsWith('.js')).map(name => dir + '/' + name)));
      const first = name => fs.readFileSync(path.join(root, name), 'utf8').split('\n').map(line => line.trim()).find(line => line && !line.startsWith('//'));
      const sloppy = files.filter(name => !["'use strict';", '"use strict";', "'use strict'"].includes(first(name)));
      // The two voice-assistant plugins take no part in the plugin pass.
      assert.deepEqual(sloppy, ['plugins/alexa.js', 'plugins/googlehome.js']);
      for (const name of sloppy) assert.doesNotMatch(fs.readFileSync(path.join(root, name), 'utf8'), /setProperties|checkNotifications/);
    });
  });

  describe('acquisition delta', function () {
    it('control: a changed row handed the row its identity had before is detected', async function () {
      const real = memoryRead.delta.lookup, byIdentity = new Map();
      memoryRead.delta.lookup = (known, given) => {
        const name = given.id_kind + ':' + given.doc._id, hit = real(known, given) || byIdentity.get(name);
        if (hit) byIdentity.set(name, hit);
        return hit;
      };
      try {
        assert.notDeepEqual(await differing('residentDay'), []);
      } finally { memoryRead.delta.lookup = real; }
    });
  });

  describe('canonical prepass', function () {
    class Instance { constructor () { this.b = 1; this.a = 2; } }
    function shapes () {
      const dated = new Date(5); dated.z = 1; dated.a = 2;
      const deep = []; let at = deep; for (let i = 0; i < 300; i++) { const next = { z: i, a: [] }; at.push(next); at = next.a; }
      const holes = [1, , { b: 1, a: 2 }]; // eslint-disable-line no-sparse-arrays
      return [undefined, null, 0, -0, NaN, Infinity, 'x', [], {}, [undefined, () => 1, Symbol('s')], new Date(0), dated, [dated], { d: dated },
        { b: 1, a: { d: [3, { z: 1, y: undefined, x: () => 1 }], c: null } }, { 10: 'a', 2: 'b', x: 1 }, { ['__proto__']: 1, a: 2 },
        JSON.parse('{"z":{"b":1,"a":2},"__proto__":{"b":1,"a":2},"a":0}'), { t: { toJSON () { return { z: 1, a: 2 }; } } }, { s: Symbol('s'), a: 1 },
        { é: 1, e: 2, E: 3, 'a b': 4, '': 5 }, Object.assign(Object.create(null), { b: 1, a: 2 }), { n: new Number(5), b: 1, a: 1 },
        { s: new String('ab') }, { i: new Instance(), b: [new Instance()] }, deep, holes, { f () {}, b: 1, a: 1 }, [function g () {}],
        { toJSON: 5, b: 1, a: 2 }, { b: [{ d: 1, c: [{ f: 1, e: 2 }] }], a: { ordered: true } }];
    }
    function randomValue (random) {
      const leaves = [1, 'x', null, true, undefined, 1.5, -0, NaN, 'é"\\ ', new Date(0), () => 1, Infinity];
      const names = ['b', 'a', '__proto__', '10', '2', 'z y', 'ä', '01', '-1', 'B', 'toJSON'];
      const make = depth => {
        const r = random();
        if (depth > 4 || r < 0.3) return leaves[Math.floor(random() * leaves.length)];
        if (r < 0.6) return Array.from({ length: Math.floor(random() * 4) }, () => make(depth + 1));
        const out = random() < 0.1 ? Object.create(null) : {};
        for (let i = Math.floor(random() * 5); i > 0; i--) {
          Object.defineProperty(out, names[Math.floor(random() * names.length)], { value: make(depth + 1), enumerable: true, configurable: true, writable: true });
        }
        return out;
      };
      return make(0);
    }
    // The first value on which canonical's text is not the replacer pass's (edge
    // shapes, some of which the recursive form writes otherwise: boxed values,
    // a toJSON object) and the recursive definition's (random values), or null.
    function disagreement (canonical) {
      for (const value of shapes()) if (canonical(value) !== runtime.replacerCanonical(value)) return value;
      const random = seeded(7);
      for (let i = 0; i < 20000; i++) { const value = randomValue(random); if (canonical(value) !== runtime.recursiveCanonical(value) || canonical(value) !== runtime.replacerCanonical(value)) return value; }
      return null;
    }

    it('is the canonical text of the content digest and the typed checkpoint', function () {
      assert.equal(runtime.canonical, runtime.prepassCanonical);
      assert.equal(runtime.canonical({ b: [{ d: 1, c: 2 }], a: Object.freeze({ z: 1, y: 2 }) }), '{"a":{"y":2,"z":1},"b":[{"c":2,"d":1}]}');
    });
    it('gives the replacer pass\'s and the recursive definition\'s text on edge shapes and seeded random values', function () {
      assert.equal(disagreement(runtime.prepassCanonical), null);
    });
    it('control: a pass that does not sort is detected', function () {
      assert.notEqual(disagreement(value => { const json = JSON.stringify(value); return json === undefined ? 'null' : json; }), null);
    });
    it('fails as the replacer pass does, and does not change what it is given', function () {
      const outcome = fn => { try { return { value: fn() }; } catch (error) { return { error: error.constructor.name }; } };
      const cyclic = { a: 1 }; cyclic.self = cyclic;
      for (const value of [cyclic, { b: 1n }, [1n]]) {
        assert.deepStrictEqual(outcome(() => runtime.prepassCanonical(value)), outcome(() => runtime.replacerCanonical(value)));
      }
      const value = { b: [{ d: 1, c: 2 }], a: Object.freeze({ z: 1, y: 2 }) }, before = JSON.stringify(value);
      runtime.prepassCanonical(value);
      assert.equal(JSON.stringify(value), before);
    });
  });

  describe('dataloader mergeProcessSort (INC-E2, no switch)', function () {
    function byMillsThenId (a, b) {
      const byMills = a.mills - b.mills;
      if (byMills) return byMills;
      const aId = String(a._id), bId = String(b._id);
      return aId < bId ? -1 : aId > bId ? 1 : 0;
    }
    // The quadratic loop it replaced, verbatim.
    function referenceMergeProcessSort (oldData, newData, ageLimit) {
      Object.keys(newData).forEach(key => {
        if (typeof newData[key] === 'object' && newData[key]) {
          if (Object.prototype.hasOwnProperty.call(newData[key], '_id') && newData[key]._id != null) newData[key]._id = newData[key]._id.toString();
          if (Object.prototype.hasOwnProperty.call(newData[key], 'created_at') && !Object.prototype.hasOwnProperty.call(newData[key], 'mills')) {
            newData[key].mills = new Date(newData[key].created_at).getTime();
          }
        }
      });
      const filtered = newData.filter(object => object._id != null && ((ageLimit && object.mills >= ageLimit) || !ageLimit));
      let merged;
      if (oldData && filtered) {
        merged = filtered;
        for (let i = 0; i < oldData.length; i++) {
          const oldElement = oldData?.[i];
          let found = false;
          for (let j = 0; j < filtered.length; j++) {
            if (oldElement?._id == filtered[j]._id) { found = true; break; }
          }
          if (!found) merged.push(oldElement);
        }
      } else merged = filtered;
      return merged.sort(byMillsThenId);
    }
    const outcome = fn => { try { return { value: fn() }; } catch (error) { return { error: error.constructor.name }; } };

    it('keeps the quadratic loop\'s records in its order, over repeated, numeric, missing and null ids', function () {
      const random = seeded(11);
      const ids = ['a', 'b', 'c', 'd', 'e', '1', 1, 2, null, undefined];
      const record = (k, stringOnly) => {
        const id = stringOnly ? ids[Math.floor(random() * 6)] : ids[Math.floor(random() * ids.length)];
        const out = { k, mills: Math.floor(random() * 4) };
        if (id !== undefined || random() < 0.5) out._id = id;
        if (random() < 0.2) { delete out.mills; out.created_at = new Date(Math.floor(random() * 4)).toISOString(); }
        return out;
      };
      let fast = 0, errors = 0;
      for (let i = 0; i < 4000; i++) {
        const stringOnly = i % 2 === 0;
        let k = 0;
        const old = Array.from({ length: Math.floor(random() * 12) }, () => (stringOnly || random() > 0.05 ? record(k++, stringOnly) : null));
        const fresh = Array.from({ length: Math.floor(random() * 5) }, () => record(k++, stringOnly));
        const age = random() < 0.2 ? 2 : undefined;
        const oldArg = random() < 0.05 ? undefined : old;
        const a = outcome(() => referenceMergeProcessSort(oldArg && jsonCopy(oldArg), jsonCopy(fresh), age));
        const b = outcome(() => dataloader.mergeProcessSort(oldArg && jsonCopy(oldArg), jsonCopy(fresh), age));
        assert.deepStrictEqual(b, a, 'case ' + i);
        if (a.error) errors += 1;
        if (stringOnly && oldArg) fast += 1;
      }
      assert.ok(fast > 1500 && errors > 0, 'both paths ran, and the loop\'s own failures were reproduced: ' + fast + ' ' + errors);
    });

    it('is linear where every id is a string', function () {
      const old = Array.from({ length: 20000 }, (_, i) => ({ _id: 'o' + i, mills: i }));
      const started = process.hrtime.bigint();
      const merged = dataloader.mergeProcessSort(old, [{ _id: 'o5', mills: 5, k: 'new' }]);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.equal(merged.length, 20000);
      assert.equal(merged[5].k, 'new');
      assert.ok(ms < 1000, 'linear: ' + ms + ' ms');
    });
  });
});
