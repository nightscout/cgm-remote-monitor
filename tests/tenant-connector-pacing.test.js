'use strict';

// vcpool poll pacing: a member that starts with many tenants does not reach the vendors as one burst.
// Synthetic tenants, an injected clock and a stand-in frame; no network.
const assert = require('node:assert/strict');
const config = require('../lib/tenant-connector/config');
const runtime = require('../lib/tenant-connector/runtime');

const INTERVAL = 300000, CYCLE = 15000;
const ids = n => Array.from({ length: n }, (_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0'));

function lab (count, { random = () => 0.5, newest = () => undefined } = {}) {
  const connector = config.connectorOf({ collections: ['entries'], sourceEndpoint: 'a', sourceCredential: 'b', sourceCredentialKind: 'token', writeCredential: 'c' });
  const map = new Map(ids(count).map(id => [id, Object.freeze({ id, host: 'h', connector, binding: Object.freeze({ tenant: id, principal: 'vcpool', consumer: 'tenant-connector' }) })]));
  let t = 1e12;
  const start = t, firstPoll = new Map(), polls = [];
  const parsed = { tenants: map, api: 'http://127.0.0.1:1/', sources: { allowHosts: ['x.example.test'], allowInsecureHttp: false }, egress: { proxy: null },
    cycleMs: CYCLE, pollIntervalMs: INTERVAL, retryMs: 150000 };
  const member = { configured: { mode: 'standalone', members: 1, ordinal: 0 }, slice: async () => ({ eligible: true, includes: () => true }), heartbeat: async () => ({}),
    inspect: async () => ({ kind: 'vcpool', configured: { mode: 'standalone', members: 1, ordinal: 0, rule: null }, observed: null }) };
  const activity = require('../lib/tenant-activity/eligibility').create({ read: async () => ({ state: 'active' }) });
  const frame = { create: options => ({ run: async () => { polls.push([options.tenant, t - start]); if (!firstPoll.has(options.tenant)) firstPoll.set(options.tenant, t - start);
    return { counts: { entries: 1, treatments: 0, devicestatus: 0, profiles: 0 }, alignTo: null }; },
  ...(newest(options.tenant, start) === undefined ? {} : { newestReading: async () => newest(options.tenant, start) }) }) };
  const r = runtime.create({ config: parsed, member, activity, log: () => {}, now: () => t, random, frame,
    decrypt: async (tenant, ref) => Buffer.from(ref === 'a' ? 'http://x.example.test/' : 'synthetic') });
  parsed.sources = { allowHosts: ['x.example.test'], allowInsecureHttp: true };
  return { r, firstPoll, polls, step: () => { t += CYCLE; } };
}

// O3 (round 3): a definition added while the pool runs is polled on the next cycle; an activation keeps
// its spread offset. The tenant set comes from config.currentTenants, as the registry view supplies it.
function liveLab () {
  const connector = config.connectorOf({ collections: ['entries'], sourceEndpoint: 'a', sourceCredential: 'b', sourceCredentialKind: 'token', writeCredential: 'c' });
  const definition = id => Object.freeze({ id, host: 'h', connector, binding: Object.freeze({ tenant: id, principal: 'vcpool', consumer: 'tenant-connector' }) });
  // Tenants whose spread offset is late in the interval, so an offset poll and a next-cycle poll differ.
  const late = ids(400).filter(id => phase(id) >= INTERVAL / 2);
  const current = new Map([[late[0], definition(late[0])]]);
  const states = new Map();
  let t = 1e12;
  const start = t, firstPoll = new Map();
  const parsed = { tenants: new Map(current), currentTenants: () => current, api: 'http://127.0.0.1:1/', egress: { proxy: null },
    sources: { allowHosts: ['x.example.test'], allowInsecureHttp: true }, cycleMs: CYCLE, pollIntervalMs: INTERVAL, retryMs: 150000 };
  const member = { configured: { mode: 'standalone', members: 1, ordinal: 0 }, slice: async () => ({ eligible: true, includes: () => true }), heartbeat: async () => ({}),
    inspect: async () => ({ kind: 'vcpool', configured: { mode: 'standalone', members: 1, ordinal: 0, rule: null }, observed: null }) };
  const activity = require('../lib/tenant-activity/eligibility').create({ read: async tenant => ({ state: states.get(tenant) || 'active' }) });
  const frame = { create: options => ({ run: async () => { if (!firstPoll.has(options.tenant)) firstPoll.set(options.tenant, t - start);
    return { counts: { entries: 1, treatments: 0, devicestatus: 0, profiles: 0 }, alignTo: null }; } }) };
  const r = runtime.create({ config: parsed, member, activity, log: () => {}, now: () => t, random: () => 0.5, frame,
    decrypt: async (tenant, ref) => Buffer.from(ref === 'a' ? 'http://x.example.test/' : 'synthetic') });
  return { r, firstPoll, late, add: id => current.set(id, definition(id)), states, step: () => { t += CYCLE; }, at: () => t - start };
}
function phase (id) {
  return require('node:crypto').createHash('sha256').update(String(id)).digest().readUInt32BE(0) % INTERVAL;
}

describe('vcpool poll pacing', function () {
  it('polls a definition added while the pool runs on the next cycle, not at its spread offset', async function () {
    const { r, firstPoll, late, add, step, at } = liveLab();
    await r.cycle(); step();
    add(late[1]);
    const added = at();
    await r.cycle();
    assert.equal(firstPoll.get(late[1]), added, 'polled by the cycle after it was added (offset would be ' + phase(late[1]) + ' ms)');
    assert.equal(firstPoll.has(late[0]), false, 'the cold-start tenant keeps its spread offset');
  });
  it('keeps the spread offset for an activation (skipped, then eligible)', async function () {
    const { r, firstPoll, late, add, states, step } = liveLab();
    await r.cycle(); step();
    states.set(late[2], 'suspended');
    add(late[2]);
    await r.cycle(); step();
    assert.equal(firstPoll.has(late[2]), false, 'a suspended definition is not polled');
    states.delete(late[2]);
    for (let i = 0; i < 3; i++) { await r.cycle(); step(); }
    assert.equal(firstPoll.has(late[2]), false, 'the activation waits for its offset (' + phase(late[2]) + ' ms)');
  });

  it('spreads the first polls of 100 tenants started at once across the interval', async function () {
    const { r, firstPoll, step } = lab(100);
    for (let i = 0; i <= INTERVAL / CYCLE + 1; i++) { await r.cycle(); step(); }
    assert.equal(firstPoll.size, 100, 'every tenant polled once within the interval');
    const slots = new Array(INTERVAL / CYCLE).fill(0);
    for (const at of firstPoll.values()) slots[Math.min(slots.length - 1, Math.floor(at / CYCLE))] += 1;
    const busiest = Math.max(...slots), used = slots.filter(count => count > 0).length;
    assert.ok(busiest <= 20, 'no cycle takes more than a fifth of the tenants: ' + JSON.stringify(slots));
    assert.ok(used >= slots.length * 0.75, 'most cycles carry first polls: ' + JSON.stringify(slots));
  });
  it('is stable per tenant: a second member start places a tenant at the same offset', async function () {
    const a = lab(10), b = lab(10);
    for (const x of [a, b]) for (let i = 0; i <= INTERVAL / CYCLE + 1; i++) { await x.r.cycle(); x.step(); }
    assert.deepEqual([...a.firstPoll], [...b.firstPoll]);
  });
  // Ruling 2026-12-02 (5): a fresh row is due at the tenant's resume point (newest stored reading
  // + 5 min + 18-36 s) when that is sooner than its offset.
  it('polls an overdue tenant at once after a start, not at its offset', async function () {
    const late = ids(400).filter(id => phase(id) >= INTERVAL / 2).slice(0, 20);
    const { r, firstPoll, step } = lab(400, { newest: (id, start) => late.includes(id) ? start - 7 * 60000 : null });
    await r.cycle(); step();
    for (const id of late) assert.equal(firstPoll.get(id), 0, 'overdue tenant polled by the first cycle (offset ' + phase(id) + ' ms)');
    assert.ok([...firstPoll.keys()].every(id => late.includes(id) || phase(id) === 0), 'a tenant with no stored reading keeps its offset');
  });
  it('polls at the resume point when it falls before the offset, with 18-36 s after the next reading', async function () {
    const late = ids(400).filter(id => phase(id) >= 270000).slice(0, 5);
    for (const [random, extra] of [[0, 18000], [0.999, 35982]]) {
      // Newest reading 2 min before the start: next reading at +3 min, resume point +3 min + 18-36 s.
      const { r, firstPoll, step } = lab(400, { random: () => random, newest: (id, start) => late.includes(id) ? start - 120000 : null });
      for (let i = 0; i <= INTERVAL / CYCLE; i++) { await r.cycle(); step(); }
      const due = 180000 + extra;
      for (const id of late) assert.equal(firstPoll.get(id), Math.ceil(due / CYCLE) * CYCLE, 'first poll on the cycle after ' + due + ' ms');
    }
  });
  it('keeps the offset when the resume point comes after it', async function () {
    const early = ids(400).filter(id => phase(id) > 0 && phase(id) < 60000).slice(0, 5);
    const { r, firstPoll, step } = lab(400, { newest: (id, start) => early.includes(id) ? start : null });
    for (let i = 0; i <= INTERVAL / CYCLE; i++) { await r.cycle(); step(); }
    for (const id of early) assert.equal(firstPoll.get(id), Math.ceil(phase(id) / CYCLE) * CYCLE);
  });

  it('adds random jitter to each later interval, never shortening it', async function () {
    const low = lab(1, { random: () => 0 }), high = lab(1, { random: () => 0.999 });
    for (const x of [low, high]) for (let i = 0; i < 40; i++) { await x.r.cycle(); x.step(); }
    const gap = x => x.polls[1][1] - x.polls[0][1];
    assert.ok(low.polls.length >= 2 && high.polls.length >= 2);
    assert.ok(gap(low) >= INTERVAL && gap(high) > gap(low), gap(low) + ' ' + gap(high));
  });
});
