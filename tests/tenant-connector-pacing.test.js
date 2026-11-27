'use strict';

// vcpool poll pacing: a member that starts with many tenants does not reach the vendors as one burst.
// Synthetic tenants, an injected clock and a stand-in frame; no network.
const assert = require('node:assert/strict');
const config = require('../lib/tenant-connector/config');
const runtime = require('../lib/tenant-connector/runtime');

const INTERVAL = 300000, CYCLE = 15000;
const ids = n => Array.from({ length: n }, (_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0'));

function lab (count, { random = () => 0.5 } = {}) {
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
    return { counts: { entries: 1, treatments: 0, devicestatus: 0, profiles: 0 }, alignTo: null }; } }) };
  const r = runtime.create({ config: parsed, member, activity, log: () => {}, now: () => t, random, frame,
    decrypt: async (tenant, ref) => Buffer.from(ref === 'a' ? 'http://x.example.test/' : 'synthetic') });
  parsed.sources = { allowHosts: ['x.example.test'], allowInsecureHttp: true };
  return { r, firstPoll, polls, step: () => { t += CYCLE; } };
}

describe('vcpool poll pacing', function () {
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
  it('adds random jitter to each later interval, never shortening it', async function () {
    const low = lab(1, { random: () => 0 }), high = lab(1, { random: () => 0.999 });
    for (const x of [low, high]) for (let i = 0; i < 40; i++) { await x.r.cycle(); x.step(); }
    const gap = x => x.polls[1][1] - x.polls[0][1];
    assert.ok(low.polls.length >= 2 && high.polls.length >= 2);
    assert.ok(gap(low) >= INTERVAL && gap(high) > gap(low), gap(low) + ' ' + gap(high));
  });
});
