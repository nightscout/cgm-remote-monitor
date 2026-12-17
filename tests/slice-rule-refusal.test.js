'use strict';
// Kept gate (contract C3 Open, round 6): the slice rule changes only at a
// planned restart, and an evaluator or realtime process refuses to run beside
// a live owner of a different rule, at the same K as at a different K. The
// owner markers pack the rule id beside K (slice.layout).
// Red control: a check that compares K only admits an owner of another rule.
// covers: lib/pool-membership/slice.js, lib/pgstream/assigned-worker.js, lib/realtime-ownership/owner.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const slice = require('../lib/pool-membership/slice');
const assigned = require('../lib/pgstream/assigned-worker');
const owner = require('../lib/realtime-ownership/owner');
const A = '11111111-1111-4111-8111-111111111111';

function mutated (file, from, to) {
  const filename = require.resolve(file), source = fs.readFileSync(filename, 'utf8');
  assert.equal(source.split(from).length, 2, 'control seam must occur once: ' + from);
  const module = { exports: {} };
  vm.runInThisContext('(function(require,module,exports){' + source.replace(from, to) + '\n})', { filename })(createRequire(filename), module, module.exports);
  return module.exports;
}

// Another rule's id: modulo (0) once the range rule ships, and the range id before.
const OTHER = slice.RULE_ID === 0 ? 1 : 0;
const evaluatorMarker = (rule, count, ordinal) => String((rule * slice.MAX_MEMBERS + count) * slice.MAX_MEMBERS + ordinal);
const realtimeMarker = (rule, count) => String(rule * slice.MAX_MEMBERS + count);

async function evaluatorOpen (module, markers) {
  const worker = module.configure({ slice: { count: 2, ordinal: 0 }, roster: () => [], currentGeneration: () => 1 },
    { namespace: 'synthetic_checkpoint', consumer: 'evaluator-static' });
  return worker.open({ readOnly: async () => ({ rows: markers.map(marker => ({ marker })) }) },
    { available: true, withTenantTransaction: async () => {} });
}
async function realtimeAcquire (module, counts) {
  let closed = 0;
  const connection = { holdAdvisoryLock: async () => ({ check: async () => {}, close: async () => { closed++; } }) };
  const observer = { readOnly: async () => ({ rows: counts.map(count => ({ count })) }) };
  try { await module.acquire({ connection, observer, consumer: 'realtime-synthetic', shape: { count: 2, ordinal: 0 }, onLoss () {} }); return 'held'; }
  finally { if (closed > 1) throw new Error('released twice'); }
}

describe('slice rule: mixed-rule refusal', function () {
  it('packs the rule id beside K below 2^32 for every K', function () {
    assert.equal(slice.RULE_IDS[slice.RULE], slice.RULE_ID);
    for (const k of [1, 2, 32, slice.MAX_MEMBERS]) {
      assert(evaluatorMarker(2, k, k - 1) < 2 ** 32);
      assert.equal(slice.sameLayout(slice.layout(k), k), true);
      assert.equal(slice.sameLayout(OTHER * slice.MAX_MEMBERS + k, k), false);
    }
  });
  it('the evaluator admits its own rule and refuses another rule at the same K and a different K', async function () {
    await evaluatorOpen(assigned, [evaluatorMarker(slice.RULE_ID, 2, 0), evaluatorMarker(slice.RULE_ID, 2, 1)]);
    await assert.rejects(evaluatorOpen(assigned, [evaluatorMarker(slice.RULE_ID, 2, 0), evaluatorMarker(OTHER, 2, 1)]), /EVALUATOR_MIXED_LAYOUT_REFUSED/);
    await assert.rejects(evaluatorOpen(assigned, [evaluatorMarker(slice.RULE_ID, 2, 0), evaluatorMarker(slice.RULE_ID, 3, 1)]), /EVALUATOR_MIXED_LAYOUT_REFUSED/);
  });
  it('realtime admits its own rule and refuses another rule at the same K and a different K', async function () {
    assert.equal(await realtimeAcquire(owner, [realtimeMarker(slice.RULE_ID, 2)]), 'held');
    await assert.rejects(realtimeAcquire(owner, [realtimeMarker(slice.RULE_ID, 2), realtimeMarker(OTHER, 2)]), /REALTIME_MIXED_LAYOUT_REFUSED/);
    await assert.rejects(realtimeAcquire(owner, [realtimeMarker(slice.RULE_ID, 3)]), /REALTIME_MIXED_LAYOUT_REFUSED/);
  });
  it('control: a check that compares K only admits an owner of another rule (red); the shipping check refuses', async function () {
    const kOnly = mutated('../lib/pgstream/assigned-worker',
      '!slice.sameLayout(Math.floor(Number(row.marker)/slice.MAX_MEMBERS),shape.count)',
      'Math.floor(Number(row.marker)/slice.MAX_MEMBERS)%slice.MAX_MEMBERS!==shape.count');
    await evaluatorOpen(kOnly, [evaluatorMarker(slice.RULE_ID, 2, 0), evaluatorMarker(OTHER, 2, 1)]);
    const realtimeKOnly = mutated('../lib/realtime-ownership/owner', "rows.some(row => row.count !== String(layout))",
      "rows.some(row => Number(row.count) % slice.MAX_MEMBERS !== shape.count)");
    assert.equal(await realtimeAcquire(realtimeKOnly, [realtimeMarker(OTHER, 2)]), 'held');
    await assert.rejects(evaluatorOpen(assigned, [evaluatorMarker(OTHER, 2, 1)]), /EVALUATOR_MIXED_LAYOUT_REFUSED/);
    await assert.rejects(realtimeAcquire(owner, [realtimeMarker(OTHER, 2)]), /REALTIME_MIXED_LAYOUT_REFUSED/);
  });
});
