'use strict';

// Fakes for the legacy move controller's ports (lanes LM-K and LM-K2, roadmap
// 4.6, 4.7 and 4.10): a clock; a multitenant side (activity flags under the shipping
// policy, clinical and delivery settings, the tenant's connector
// configuration, and per tick the uploads it stores, the evaluator outputs it
// produces and the notifications it sends, which need delivery settings); a
// legacy adapter; a credential carry; and the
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
  const of = tenant => {
    if (!tenants.has(tenant)) tenants.set(tenant, { paused: false, suspended: false, connector: false, clinical: null, delivery: null,
      stored: 0, outputs: 0, sends: 0, activity: [], generation: 1, digests: [] });
    return tenants.get(tenant);
  };
  const state = row => policy.stateOf(row);
  return {
    of,
    // The restore window's generation: advanced by a load; never the activity state.
    generation: {
      fail: new Set(),
      async advance (tenant, { artifactDigest }) {
        if (this.fail.has(tenant)) throw Object.assign(new Error('LIFECYCLE_RESTORE_DRAIN_TIMEOUT'), { code: 'LIFECYCLE_RESTORE_DRAIN_TIMEOUT' });
        const row = of(tenant); row.generation += 1; row.digests.push(artifactDigest);
        return { generation: String(row.generation), state: 'activated' };
      }
    },
    activity: {
      // Every activity write is logged: migration may write it once, at enroll.
      async carry (tenant, target) {
        const row = of(tenant);
        row.activity.push(target);
        row.suspended = target === 'suspended'; row.paused = target === 'paused';
        return state(row);
      },
      async read (tenant) { return { state: state(of(tenant)) }; }
    },
    settings: {
      async applyClinical (tenant, source) { of(tenant).clinical = source; return 'applied'; },
      fail: new Set(),
      async applyDelivery (tenant, source) {
        if (this.fail.has(tenant)) throw Object.assign(new Error('MIGRATION_SETTINGS_REFUSED'), { code: 'MIGRATION_SETTINGS_REFUSED', detail: 'TENANT_ENVIRONMENT_REQUIRES_ACTIVE' });
        const row = of(tenant); const was = row.delivery; row.delivery = source; return was ? 'already applied' : 'applied';
      },
      async removeDelivery (tenant) { const row = of(tenant); const was = row.delivery; row.delivery = null; return was ? 'removed' : 'already removed'; }
    },
    connector: {
      async set ({ tenant, legacy }) { const row = of(tenant); const was = row.connector; row.connector = legacy; return was ? 'already set' : 'set'; },
      async clear (tenant) { const row = of(tenant); const was = row.connector; row.connector = false; return was ? 'cleared' : 'already clear'; }
    },
    // One poll interval: the connector's pulled writes are stored when the
    // tenant admits them; the evaluator runs when eligible, and a notification
    // is sent only with delivery settings.
    tick () {
      for (const row of tenants.values()) {
        if (row.connector && policy.eligible('connector', state(row)) && policy.eligible('ingest', state(row))) row.stored++;
        if (policy.eligible('evaluator', state(row))) {
          row.outputs++;
          if (row.delivery && policy.eligible('notification', state(row))) row.sends++;
        }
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
// A plan: one verdict per line, consumed one run at a time.
const plan = path.join(${JSON.stringify(dir)}, ${JSON.stringify(verb)} + '-plan-' + tenant);
try { const lines = fs.readFileSync(plan, 'utf8').split('\\n').filter(Boolean); if (lines.length) { verdict = lines.shift(); fs.writeFileSync(plan, lines.join('\\n')); } } catch {}
// A partial import (the loader's shape, lib/cli/commands/load.js): rows imported, values refused, ok false.
let refused = null; try { refused = JSON.parse(fs.readFileSync(path.join(${JSON.stringify(dir)}, 'refused-' + tenant), 'utf8')); } catch {}
if (${JSON.stringify(verb)} === 'load' && refused) {
  process.stdout.write(JSON.stringify({ verb: 'load', tenant, ok: false, before: null, after: null, checked: [
    { name: 'transform', ok: false, detail: { refused: refused.length, first: refused } },
    { name: 'import', ok: true, detail: { mode: 'initial', manifestSha256: 'a'.repeat(64), rows: { entries: 12 } } }], next: 'inspect', at: new Date().toISOString() }) + '\\n');
  process.exit(1);
}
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
    refuse (tenant, values) { fs.writeFileSync(path.join(dir, 'refused-' + tenant), JSON.stringify(values)); },
    plan (tenant, verdicts, tool = 'catchup') { fs.writeFileSync(path.join(dir, tool + '-plan-' + tenant), verdicts.join('\n')); },
    mark (verb, phase) { fs.appendFileSync(journal, JSON.stringify({ verb, phase }) + '\n'); },
    journal () { try { return fs.readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } },
    close () { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

const SETTINGS = Object.freeze({ multitenantUrl: 'http://127.0.0.1:9' });

function ports (lab) {
  return { activity: lab.mt.activity, settingsPort: lab.mt.settings, connector: lab.mt.connector, legacy: lab.legacy, credentials: lab.credentials, generation: lab.mt.generation };
}

// The steps gate (roadmap 4.10): a cohort of synthetic tenants through every
// step; every step repeated is idempotent; a fresh controller continues from
// the record; no step refuses for being early or late, and what the bundled
// sequences enforced is reported as signals instead. Red controls: a shadow
// tenant has no delivery settings and sends nothing; "delivery on both sides"
// shows in status; retire refuses while the hostname is routed to legacy; no
// step after enroll writes activity state. `drive` reaches the controller
// directly or over HTTP: { one(verb, tenant, input), many(verb, body), routes(), restart() }.
async function scenario ({ drive: raw, lab, tenants, cohort = 'wave1', legacyOf }) {
  const assert = require('node:assert/strict');
  const { tools, mt } = lab;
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
  const signal = (receipt, name) => receipt.checked.find(row => row.name === 'signals').detail[name];
  const row = async (tenant, name) => (await drive.one('status', tenant)).checked.find(item => item.name === name);
  const [A, B, C] = tenants;
  const host = tenant => 'site-' + tenant.slice(0, 8) + '.example.test';
  const legacyUrl = legacyOf || (tenant => 'http://legacy-' + tenant.slice(0, 8) + '.example.test:1337');
  const activeOf = async tenant => (await drive.routes()).routes.find(item => item.tenant === tenant).active;
  const flipSteps = ['compare', 'route-multitenant', 'legacy-inactive', 'delivery-on', 'follow-off'];

  // enroll: credentials carried, activity carried, clinical settings, record written; repeated is a no-op.
  const generation0 = (await drive.routes()).generation;
  for (const tenant of tenants) ok(await drive.one('enroll', tenant, { hostname: host(tenant), legacyUpstream: legacyUrl(tenant), cohort, source: 'mongodb-tenant:' + tenant.slice(0, 8) }), null, 'enrolled');
  ok(await drive.one('enroll', A, { hostname: host(A), legacyUpstream: legacyUrl(A), cohort, source: 'mongodb-tenant:' + A.slice(0, 8) }), 'enrolled', 'enrolled');
  refused(await drive.one('enroll', A, { hostname: host(A), legacyUpstream: 'http://other.example.test', cohort }), 'MIGRATION_ENROLL_CONFLICT');
  for (const tenant of tenants) {
    assert.equal((await mt.activity.read(tenant)).state, 'active', 'the legacy state (default active) is carried over');
    assert.deepEqual(mt.of(tenant).clinical, { legacy: legacyUrl(tenant), hostname: host(tenant) }, 'clinical settings at enroll');
    assert.equal(mt.of(tenant).delivery, null, 'no delivery settings at enroll');
    assert.equal((await drive.one('status', tenant)).ok, true, 'an enrolled tenant raises no signal');
  }
  const routes = await drive.routes();
  assert.ok(routes.generation >= generation0 + tenants.length);
  assert.deepEqual(routes.routes.filter(item => tenants.includes(item.tenant)).map(item => [item.hostname, item.active, item.legacy_upstream, item.tenant]),
    tenants.map(t => [host(t), 'legacy', legacyUrl(t), t]).sort((a, b) => a[0].localeCompare(b[0])));

  // load (cohort): every call runs the loader (a window replaces within it).
  ok(await drive.many('load', { cohort }));
  ok(await drive.many('load', { cohort, window: '2026-10-01T00:00:00Z/2026-10-02T00:00:00Z' }));
  const loads = tools.journal().filter(item => item.tool === 'load');
  assert.equal(loads.length, 2 * tenants.length);
  assert.ok(loads.at(-1).args.includes('--window'), 'the window reaches the loader');
  for (const tenant of tenants) {
    assert.equal(mt.of(tenant).generation, 3, 'each load advances the generation');
    assert.ok(mt.of(tenant).digests.every(digest => /^[a-f0-9]{64}$/.test(digest)));
  }

  // follow-on (cohort), repeated: the connector is set once.
  ok(await drive.many('follow-on', { cohort }));
  ok(await drive.one('follow-on', A), 'on', 'on');
  for (const tenant of tenants) { assert.equal(mt.of(tenant).connector, legacyUrl(tenant)); assert.equal((await row(tenant, 'follow')).detail.on, true); }

  // RED CONTROL: a shadow tenant has no delivery settings and sends nothing,
  // while the connector's writes are stored (its evaluator runs: accepted cost).
  const before = Object.fromEntries(tenants.map(t => [t, { ...mt.of(t) }]));
  mt.tick(); mt.tick();
  for (const tenant of tenants) {
    assert.equal(mt.of(tenant).stored, before[tenant].stored + 2, 'connector writes stored in shadow');
    assert.equal(mt.of(tenant).delivery, null, 'no delivery settings in shadow');
    assert.equal(mt.of(tenant).sends, 0, 'no notification sent in shadow');
  }

  // compare: a verdict and a signal, never a gate.
  ok(await drive.many('compare', { cohort }));
  tools.verdict(C, 'red');
  const red = refused(await drive.one('compare', C), 'comparator');
  assert.equal(red.before, 'clean'); assert.equal(red.after, 'red');
  assert.equal(red.checked.find(item => item.name === 'comparator').detail.failed[0].detail.collection, 'entries', 'structured comparator detail is stored as given');
  assert.equal((await row(C, 'comparison')).ok, false, 'a red comparison is a status signal');
  // No ordering guard: the route moves with a red comparison; the signal says so.
  const g0 = (await drive.routes()).generation;
  const moved = ok(await drive.one('route-multitenant', C), 'legacy', 'multitenant');
  assert.equal(signal(moved, 'comparison').verdict, 'red');
  assert.equal((await drive.routes()).generation, g0 + 1);
  ok(await drive.one('route-legacy', C), 'multitenant', 'legacy');
  ok(await drive.one('route-legacy', C), 'legacy', 'legacy');
  assert.equal((await drive.routes()).generation, g0 + 2, 'an unchanged route keeps its generation');
  tools.verdict(C, 'clean');

  // RED CONTROL: delivery on while legacy is active is "delivery on both sides".
  const both = ok(await drive.one('delivery-on', B), 'off', 'on');
  assert.equal(signal(both, 'delivery').problem, 'delivery on both sides');
  const status = await drive.one('status', B);
  assert.equal(status.ok, false);
  assert.equal(status.checked.find(item => item.name === 'delivery').detail.problem, 'delivery on both sides');
  ok(await drive.one('delivery-off', B), 'on', 'off');
  assert.equal(mt.of(B).delivery, null);

  // The flip as the runbook composes it, for the cohort; then repeated after a restart.
  for (const verb of flipSteps) ok(await drive.many(verb, { cohort }));
  const g1 = (await drive.routes()).generation;
  for (const tenant of tenants) {
    assert.equal(await activeOf(tenant), 'multitenant');
    assert.equal(lab.legacy.replicas.get(tenant), 0);
    assert.ok(mt.of(tenant).delivery, 'delivery settings applied');
    assert.equal(mt.of(tenant).connector, false, 'follow off');
    assert.equal((await drive.one('status', tenant)).ok, true, 'a flipped tenant raises no signal');
  }
  mt.tick();
  for (const tenant of tenants) assert.equal(mt.of(tenant).sends, 1, 'multitenant delivers once it is active');
  await drive.restart();
  for (const verb of flipSteps) ok(await drive.many(verb, { cohort }));
  assert.equal((await drive.routes()).generation, g1, 'repeated steps do not change the route');

  // A failing provider operation changes nothing; running it again finishes it.
  lab.legacy.fail.add(B);
  refused(await drive.one('legacy-active', B), 'MIGRATION_LEGACY_FAILED');
  assert.equal((await row(B, 'legacy')).detail, 'inactive');
  lab.legacy.fail.delete(B);

  // The rollback as the runbook composes it, for A.
  for (const verb of ['delivery-off', 'legacy-active', 'catch-up', 'route-legacy', 'follow-on']) ok(await drive.one(verb, A));
  assert.equal(await activeOf(A), 'legacy');
  assert.equal(lab.legacy.replicas.get(A), 1);
  assert.equal(mt.of(A).delivery, null, 'delivery settings removed');
  assert.equal(mt.of(A).connector, legacyUrl(A), 'shadow again: connector set');
  assert.equal((await drive.one('status', A)).ok, true, 'a rolled-back tenant raises no signal');

  // retire: no route check (the edge's concern; status flags a route to an inactive legacy); repeated is a no-op.
  ok(await drive.one('retire', B), 'present', 'retired');
  ok(await drive.one('retire', B), 'retired', 'retired');
  ok(await drive.one('retire', C), 'present', 'retired');
  refused(await drive.one('follow-on', C), 'MIGRATION_RETIRED');
  refused(await drive.one('legacy-active', C), 'MIGRATION_RETIRED');
  for (const tenant of [B, C]) {
    assert.ok(lab.legacy.removed.has(tenant)); assert.equal(await activeOf(tenant), 'multitenant');
    const retired = await drive.one('status', tenant);
    assert.equal(retired.ok, true, JSON.stringify(retired));
    assert.equal(retired.checked.find(item => item.name === 'legacy').detail, 'removed');
  }

  // No step after enroll writes activity state.
  for (const tenant of tenants) assert.deepEqual(mt.of(tenant).activity, ['active'], 'activity written once, at enroll');
  const compare = tools.journal().find(item => item.tool === 'compare').args;
  for (const flag of ['--tenant', '--legacy', '--multitenant', '--host', '--window', '--out']) assert.ok(compare.includes(flag), flag);
  const catchup = tools.journal().find(item => item.tool === 'catchup').args;
  for (const flag of ['--tenant', '--multitenant', '--host', '--legacy', '--credential-file']) assert.ok(catchup.includes(flag), flag);
}

module.exports = { HOUR, clock, multitenant, legacy, credentials, toolCommands, SETTINGS, ports, scenario };
