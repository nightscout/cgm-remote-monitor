'use strict';

// Fakes for the legacy move controller's ports (lane LM-K gate, roadmap 4.6):
// a clock; a multitenant side (activity flags under the shipping policy, the
// tenant's connector configuration, and per tick the uploads it stores and the
// evaluator outputs it produces); a legacy adapter; a credential carry; and the
// loader, comparator and catch-up as real commands (node scripts) whose
// verdicts a test sets. Each tool run and each verb boundary is appended, in
// order, to one journal.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const policy = require('../../lib/tenant-activity/policy');

const HOUR = 3600000;

function clock (start = Date.parse('2026-11-01T00:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance (ms) { t += ms; return t; } };
}

// The multitenant side of each tenant, as the controller's ports see it.
function multitenant () {
  const tenants = new Map();
  const of = tenant => { if (!tenants.has(tenant)) tenants.set(tenant, { paused: false, suspended: false, connector: false, stored: 0, outputs: 0, activity: [] }); return tenants.get(tenant); };
  const state = row => policy.stateOf(row);
  return {
    of,
    activity: {
      async pause (tenant) { const row = of(tenant); if (!row.paused) row.activity.push('pause'); row.paused = true; return state(row); },
      async unpause (tenant) { const row = of(tenant); if (row.paused) row.activity.push('unpause'); row.paused = false; return state(row); },
      async read (tenant) { const row = of(tenant); return { state: state(row) }; }
    },
    connector: {
      async set ({ tenant, legacy }) { const row = of(tenant); const was = row.connector; row.connector = legacy; return was ? 'already set' : 'set'; },
      async clear (tenant) { const row = of(tenant); const was = row.connector; row.connector = false; return was ? 'cleared' : 'already clear'; }
    },
    // One poll interval: the connector's pulled writes are stored when the
    // tenant admits ingest; the evaluator publishes only when it is eligible.
    tick () {
      for (const row of tenants.values()) {
        if (row.connector && policy.eligible('connector', state(row)) && policy.eligible('ingest', state(row))) row.stored++;
        if (policy.eligible('evaluator', state(row))) row.outputs++;
      }
    }
  };
}

function legacy () {
  const calls = [], replicas = new Map(), removed = new Set();
  return { calls, replicas, removed, fail: new Set(),
    async scale (tenant, n, { hostname }) { calls.push(['scale', tenant, n, hostname]); if (this.fail.has(tenant)) throw Object.assign(new Error(), { code: 'MIGRATION_LEGACY_FAILED', detail: 'exit 1' }); replicas.set(tenant, n); },
    async remove (tenant, { hostname }) { calls.push(['remove', tenant, hostname]); removed.add(tenant); replicas.delete(tenant); } };
}

function credentials () {
  const calls = [];
  return { calls, refuse: new Set(), async carry (input) {
    calls.push(input);
    if (this.refuse.has(input.tenant)) return { ok: false, checked: [{ name: 'credential import', ok: false, detail: 'root mismatch' }] };
    return { ok: true, checked: [{ name: 'provision', ok: true, detail: 'created' }, { name: 'credential import', ok: true, detail: 'imported' }] };
  } };
}

// Loader, comparator and catch-up commands. The comparator answers the
// verdict in <dir>/verdict-<tenant> ('clean' unless 'red'), with a structured
// detail; each run appends to <dir>/journal.jsonl.
function toolCommands () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmove-tools-'));
  const journal = path.join(dir, 'journal.jsonl');
  const script = (name, verb) => {
    const file = path.join(dir, name + '.js');
    fs.writeFileSync(file, `'use strict';
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), flag = name => args[args.indexOf('--' + name) + 1];
fs.appendFileSync(${JSON.stringify(journal)}, JSON.stringify({ tool: ${JSON.stringify(verb)}, args }) + '\\n');
const tenant = flag('tenant');
let verdict = 'clean'; try { verdict = fs.readFileSync(path.join(${JSON.stringify(dir)}, ${JSON.stringify(verb)} + '-' + tenant), 'utf8').trim(); } catch {}
const ok = verdict !== 'red';
const detail = ok ? { same: 12 } : { collection: 'entries', day: '2026-11-01', legacyOnly: 1, multitenantOnly: 0 };
process.stdout.write('progress line\\n' + JSON.stringify({ verb: ${JSON.stringify(verb)}, tenant, ok, before: null, after: null,
  checked: [{ name: 'entries', ok, detail }], next: ok ? null : 'repair', at: new Date().toISOString() }) + '\\n');
process.exit(ok ? 0 : 1);
`);
    return [process.execPath, file];
  };
  return {
    dir, loader: script('loader', 'load'), comparator: script('comparator', 'compare'), catchup: script('catchup', 'catchup'),
    verdict (tenant, value, tool = 'compare') { fs.writeFileSync(path.join(dir, tool + '-' + tenant), value); },
    mark (verb, phase) { fs.appendFileSync(journal, JSON.stringify({ verb, phase }) + '\n'); },
    journal () { try { return fs.readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } },
    close () { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

const SETTINGS = Object.freeze({ cleanPeriodMs: 24 * HOUR, drainMs: HOUR / 4, rollbackWindowMs: 72 * HOUR, multitenantUrl: 'http://127.0.0.1:9' });

function ports (lab) {
  return { activity: lab.mt.activity, connector: lab.mt.connector, legacy: lab.legacy, credentials: lab.credentials };
}

// The LMOVE-CONTROLLER gate (roadmap 4.6 sequence): a cohort of synthetic
// tenants through every verb in order; every verb repeated is idempotent; a
// fresh controller continues from the record; red controls: a flip whose final
// comparison is red refuses, the reverse catch-up runs only inside rollback,
// and a paused shadow tenant stores the connector's writes while its
// evaluator produces nothing. `drive` reaches the controller directly or over
// HTTP: { one(verb, tenant, input), many(verb, body), routes(), restart() }.
async function scenario ({ drive: raw, lab, tenants, cohort = 'wave1', legacyOf }) {
  const assert = require('node:assert/strict');
  const { clock: time, tools, mt } = lab;
  // Every verb is journalled around its run, so tool runs can be attributed.
  const drive = { ...raw,
    one: async (verb, tenant, input) => { tools.mark(verb, 'start'); try { return await raw.one(verb, tenant, input); } finally { tools.mark(verb, 'end'); } },
    many: async (verb, body) => { tools.mark(verb, 'start'); try { return await raw.many(verb, body); } finally { tools.mark(verb, 'end'); } } };
  const codes = receipt => receipt.checked.filter(row => !row.ok).map(row => row.name);
  const ok = (receipt, before, after) => {
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    if (before !== undefined) assert.equal(receipt.before, before);
    if (after !== undefined) assert.equal(receipt.after, after);
    for (const key of ['verb', 'tenant', 'ok', 'before', 'after', 'checked', 'next', 'at']) assert.ok(Object.hasOwn(receipt, key), key);
    return receipt;
  };
  const refused = (receipt, code) => { assert.equal(receipt.ok, false, JSON.stringify(receipt)); assert.ok(codes(receipt).includes(code), code + ' in ' + JSON.stringify(receipt)); return receipt; };
  const [A, B, C] = tenants;
  const host = tenant => 'site-' + tenant.slice(0, 8) + '.example.test';
  const legacyUrl = legacyOf || (tenant => 'http://legacy-' + tenant.slice(0, 8) + '.example.test:1337');
  const activeOf = async tenant => (await drive.routes()).routes.find(row => row.tenant === tenant).active;

  // enroll: credentials carried, multitenant paused, record written; repeated is a no-op.
  const generation0 = (await drive.routes()).generation;
  for (const tenant of tenants) ok(await drive.one('enroll', tenant, { hostname: host(tenant), legacyUpstream: legacyUrl(tenant), cohort, source: 'mongodb-tenant:' + tenant.slice(0, 8) }), null, 'enrolled');
  ok(await drive.one('enroll', A, { hostname: host(A), legacyUpstream: legacyUrl(A), cohort, source: 'mongodb-tenant:' + A.slice(0, 8) }), 'enrolled', 'enrolled');
  refused(await drive.one('enroll', A, { hostname: host(A), legacyUpstream: 'http://other.example.test', cohort }), 'MIGRATION_ENROLL_CONFLICT');
  for (const tenant of tenants) assert.equal((await mt.activity.read(tenant)).state, 'paused');
  const routes = await drive.routes();
  assert.ok(routes.generation >= generation0 + tenants.length);
  assert.deepEqual(routes.routes.filter(row => tenants.includes(row.tenant)).map(row => [row.hostname, row.active, row.legacy_upstream, row.tenant]),
    tenants.map(t => [host(t), 'legacy', legacyUrl(t), t]).sort((a, b) => a[0].localeCompare(b[0])));

  // load (cohort), repeated: the loader runs once per tenant.
  ok(await drive.many('load', { cohort }));
  ok(await drive.many('load', { cohort }));
  assert.equal(tools.journal().filter(row => row.tool === 'load').length, tenants.length);

  // follow: the tenant's connector is set (shadow); repeated is a no-op.
  ok(await drive.many('follow', { cohort }));
  ok(await drive.many('follow', { cohort }));
  for (const tenant of tenants) { assert.equal(mt.of(tenant).connector, legacyUrl(tenant)); assert.equal((await drive.one('status', tenant)).checked[0].detail, 'shadow'); }

  // RED CONTROL: a paused shadow tenant stores the connector's writes and its evaluator produces nothing.
  const before = Object.fromEntries(tenants.map(t => [t, { ...mt.of(t) }]));
  mt.tick(); mt.tick();
  for (const tenant of tenants) {
    assert.equal(mt.of(tenant).stored, before[tenant].stored + 2, 'connector writes stored while paused');
    assert.equal(mt.of(tenant).outputs, 0, 'no evaluator output while shadow');
  }

  // Clean period: a red comparison restarts it; flip needs it held.
  ok(await drive.many('compare', { cohort }));
  time.advance(23 * HOUR);
  refused(await drive.one('flip', A), 'MIGRATION_NOT_VERIFIED');
  tools.verdict(B, 'red');
  const red = refused(await drive.one('compare', B), 'comparator');
  assert.equal(red.checked.find(row => row.name === 'comparator').detail.failed[0].detail.collection, 'entries', 'structured comparator detail is stored as given');
  tools.verdict(B, 'clean');
  time.advance(HOUR);
  ok(await drive.one('compare', A), 'shadow', 'verified');
  const period = (await drive.one('compare', C)).checked.find(row => row.name === 'clean period').detail;
  assert.deepEqual(Object.keys(period).sort(), ['heldMs', 'periodMs']);
  assert.equal(period.periodMs, 24 * HOUR, 'the receipt states the period used');

  // RED CONTROL: flip with a red final comparison refuses; the route does not move.
  tools.verdict(C, 'red');
  time.advance(HOUR);
  refused(await drive.one('flip', C), 'MIGRATION_FINAL_COMPARE_RED');
  assert.equal(await activeOf(C), 'legacy');
  assert.equal(mt.of(C).paused, true);
  assert.equal(lab.legacy.calls.filter(call => call[1] === C).length, 0, 'no legacy scale on a refused flip');
  tools.verdict(C, 'clean');
  time.advance(25 * HOUR);
  ok(await drive.one('compare', B));
  ok(await drive.one('compare', C));
  time.advance(24 * HOUR);

  // flip (cohort): final comparison, route, legacy to 0, unpause; connector kept for the drain.
  const g = (await drive.routes()).generation;
  ok(await drive.many('flip', { cohort }));
  assert.equal((await drive.routes()).generation, g + tenants.length);
  for (const tenant of tenants) {
    assert.equal(await activeOf(tenant), 'multitenant');
    assert.equal(lab.legacy.replicas.get(tenant), 0);
    assert.equal((await mt.activity.read(tenant)).state, 'active');
    assert.ok(mt.of(tenant).connector, 'connector kept during the drain');
  }
  mt.tick();
  for (const tenant of tenants) assert.equal(mt.of(tenant).outputs, 1, 'the evaluator runs once multitenant is active');
  ok(await drive.many('flip', { cohort }));
  assert.equal((await drive.routes()).generation, g + tenants.length, 'a repeated flip does not change the route');
  for (const tenant of tenants) assert.ok(mt.of(tenant).connector, 'still draining');
  time.advance(HOUR / 2);
  await drive.restart();
  ok(await drive.many('flip', { cohort }));
  for (const tenant of tenants) assert.equal(mt.of(tenant).connector, false, 'connector cleared after the drain');
  // There is no reverse follow: follow on a flipped tenant sets nothing.
  ok(await drive.one('follow', A), 'flipped', 'flipped');
  assert.equal(mt.of(A).connector, false);

  // rollback A: red comparison after catch-up keeps multitenant active.
  tools.verdict(A, 'red');
  refused(await drive.one('rollback', A), 'MIGRATION_LEGACY_NOT_CURRENT');
  assert.equal(await activeOf(A), 'multitenant');
  assert.equal((await mt.activity.read(A)).state, 'active');
  assert.equal(lab.legacy.replicas.get(A), 0);
  tools.verdict(A, 'clean');
  ok(await drive.one('rollback', A), 'flipped', 'shadow');
  assert.equal(await activeOf(A), 'legacy');
  assert.equal(lab.legacy.replicas.get(A), 1);
  assert.equal((await mt.activity.read(A)).state, 'paused');
  assert.equal(mt.of(A).connector, legacyUrl(A), 'shadow again: connector set');
  refused(await drive.one('rollback', A), 'MIGRATION_NOT_FLIPPED');
  // Back to verified and flipped again.
  ok(await drive.one('compare', A));
  time.advance(24 * HOUR);
  ok(await drive.one('compare', A), 'shadow', 'verified');
  ok(await drive.one('flip', A), 'verified', 'flipped');

  // suspend B and resume it.
  ok(await drive.one('suspend', B), 'flipped', 'suspended');
  ok(await drive.one('suspend', B), 'suspended', 'suspended');
  refused(await drive.one('compare', B), 'MIGRATION_SUSPENDED');
  assert.equal(await activeOf(B), 'multitenant', 'suspend keeps the active side');
  ok(await drive.one('follow', B), 'suspended', 'flipped');

  // retire: refused inside the window, then for the cohort; repeated is a no-op.
  refused(await drive.one('retire', C), 'MIGRATION_ROLLBACK_WINDOW_OPEN');
  time.advance(73 * HOUR);
  refused(await drive.one('rollback', C), 'MIGRATION_ROLLBACK_WINDOW_CLOSED');
  ok(await drive.many('retire', { cohort }));
  ok(await drive.many('retire', { cohort }));
  refused(await drive.one('follow', C), 'MIGRATION_RETIRED');
  for (const tenant of tenants) { assert.ok(lab.legacy.removed.has(tenant)); assert.equal(mt.of(tenant).connector, false); assert.equal(await activeOf(tenant), 'multitenant'); }

  // RED CONTROL: the reverse catch-up runs only inside rollback.
  let current = null; const outside = [];
  for (const row of tools.journal()) {
    if (row.phase === 'start') current = row.verb; else if (row.phase === 'end') current = null;
    else if (row.tool === 'catchup' && current !== 'rollback') outside.push(current);
  }
  assert.deepEqual(outside, [], 'catch-up outside rollback');
  assert.equal(tools.journal().filter(row => row.tool === 'catchup').length, 3, 'rollback A: one catch-up refused by compare, then catch-up and the after-route catch-up');
  const compare = tools.journal().find(row => row.tool === 'compare').args;
  for (const flag of ['--tenant', '--legacy', '--multitenant', '--host', '--window', '--out']) assert.ok(compare.includes(flag), flag);
  const catchup = tools.journal().find(row => row.tool === 'catchup').args;
  for (const flag of ['--tenant', '--multitenant', '--host', '--legacy', '--credential-file']) assert.ok(catchup.includes(flag), flag);
}

module.exports = { HOUR, clock, multitenant, legacy, credentials, toolCommands, SETTINGS, ports, scenario };
