'use strict';

// Fakes for the legacy move controller's ports (lane LM-K gate): a clock, a
// follower that records every start/stop and counts any moment both
// directions of one tenant run, a credential carry, and the loader and
// comparator as real commands (node scripts) whose verdicts a test sets.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOUR = 3600000;

function clock (start = Date.parse('2026-11-01T00:00:00.000Z')) {
  let t = start;
  return { now: () => t, advance (ms) { t += ms; return t; }, set (ms) { t = ms; } };
}

function follower (now) {
  const rows = new Map(), stuck = new Set(), events = [];
  let overlaps = 0;
  const of = tenant => { if (!rows.has(tenant)) rows.set(tenant, { forward: { running: false }, reverse: { running: false } }); return rows.get(tenant); };
  return {
    events, stuck,
    get overlaps () { return overlaps; },
    async start (tenant, direction, endpoints) {
      const row = of(tenant), other = direction === 'forward' ? 'reverse' : 'forward';
      if (row[direction].running) return;
      if (row[other].running) overlaps++;
      row[direction] = { running: true, healthySince: now(), lastSuccessAt: now(), error: null };
      events.push(['start', tenant, direction, endpoints.legacy, endpoints.multitenant, endpoints.hostname]);
    },
    async stop (tenant, direction) {
      if (stuck.has(tenant + ':' + direction)) return;
      const row = of(tenant);
      if (row[direction].running) events.push(['stop', tenant, direction]);
      row[direction] = { running: false };
    },
    async status (tenant) { const row = of(tenant); return { forward: { ...row.forward }, reverse: { ...row.reverse } }; },
    fail (tenant, direction, code) { const row = of(tenant); row[direction] = { ...row[direction], error: code, healthySince: null }; },
    heal (tenant, direction) { const row = of(tenant); row[direction] = { ...row[direction], error: null, healthySince: now(), lastSuccessAt: now() }; },
    forget () { for (const row of rows.values()) { row.forward = { running: false }; row.reverse = { running: false }; } }
  };
}

function credentials () {
  const calls = [];
  return { calls, refuse: new Set(), async carry (input) {
    calls.push(input);
    if (this.refuse.has(input.tenant)) return { ok: false, checked: [{ name: 'credential import', ok: false, detail: 'root mismatch' }] };
    return { ok: true, checked: [{ name: 'provision', ok: true, detail: 'created' }, { name: 'credential import', ok: true, detail: 'imported' }] };
  } };
}

// Loader and comparator commands. The comparator answers the verdict in
// <dir>/verdict-<tenant> ('clean' unless set to 'red'); each run appends its
// argv to <dir>/calls.jsonl.
function toolCommands () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmove-tools-'));
  const script = (name, verb) => {
    const file = path.join(dir, name + '.js');
    fs.writeFileSync(file, `'use strict';
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), flag = name => args[args.indexOf('--' + name) + 1];
fs.appendFileSync(path.join(${JSON.stringify(dir)}, 'calls.jsonl'), JSON.stringify({ tool: ${JSON.stringify(verb)}, args }) + '\\n');
const tenant = flag('tenant');
let verdict = 'clean'; try { verdict = fs.readFileSync(path.join(${JSON.stringify(dir)}, 'verdict-' + tenant), 'utf8').trim(); } catch {}
const ok = verdict !== 'red';
process.stdout.write('progress line\\n' + JSON.stringify({ verb: ${JSON.stringify(verb)}, tenant, ok, before: null, after: null,
  checked: [{ name: 'entries', ok, detail: ok ? 'same' : '2 differ on 2026-11-01' }], next: ok ? null : 'repair', at: new Date().toISOString() }) + '\\n');
process.exit(ok ? 0 : 1);
`);
    return [process.execPath, file];
  };
  return {
    dir, loader: script('loader', 'load'), comparator: script('comparator', 'compare'),
    verdict (tenant, value) { fs.writeFileSync(path.join(dir, 'verdict-' + tenant), value); },
    calls () { try { return fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } },
    close () { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

const SETTINGS = Object.freeze({ cleanPeriodMs: 24 * HOUR, drainMs: HOUR / 4, rollbackWindowMs: 72 * HOUR, multitenantUrl: 'http://127.0.0.1:9' });

module.exports = { HOUR, clock, follower, credentials, toolCommands, SETTINGS };

// The LMOVE-CONTROLLER gate: a cohort of synthetic tenants through every verb
// in order; every verb repeated is idempotent; a fresh controller (a restarted
// process) continues from the record; the two followers of a tenant never run
// at once; and the two red controls refuse. `drive` reaches the controller
// directly or over HTTP: { one(verb, tenant, input), many(verb, body), routes(), restart() }.
async function scenario ({ drive, lab, tenants, cohort = 'wave1', legacyOf }) {
  const assert = require('node:assert/strict');
  const { clock: time, follower: follow, tools } = lab;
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
  const legacy = legacyOf || (tenant => 'http://legacy-' + tenant.slice(0, 8) + '.example.test:1337');

  // enroll: idempotent; a conflicting re-enroll refuses; a refused credential carry records nothing.
  const generation0 = (await drive.routes()).generation;
  for (const tenant of tenants) ok(await drive.one('enroll', tenant, { hostname: host(tenant), legacyUpstream: legacy(tenant), cohort, source: 'mongodb-tenant:' + tenant.slice(0, 8) }), null, 'enrolled');
  ok(await drive.one('enroll', A, { hostname: host(A), legacyUpstream: legacy(A), cohort, source: 'mongodb-tenant:' + A.slice(0, 8) }), 'enrolled', 'enrolled');
  refused(await drive.one('enroll', A, { hostname: host(A), legacyUpstream: 'http://other.example.test', cohort }), 'MIGRATION_ENROLL_CONFLICT');
  let routes = await drive.routes();
  assert.ok(routes.generation >= generation0 + tenants.length);
  assert.deepEqual(routes.routes.filter(row => tenants.includes(row.tenant)).map(row => [row.hostname, row.active, row.legacy_upstream, row.tenant]),
    tenants.map(t => [host(t), 'legacy', legacy(t), t]).sort((a, b) => a[0].localeCompare(b[0])));

  // load (cohort), repeated.
  const loaded = ok(await drive.many('load', { cohort }));
  assert.equal(loaded.checked.length, tenants.length);
  ok(await drive.many('load', { cohort }));
  assert.equal(tools.calls().filter(call => call.tool === 'load').length, tenants.length, 'a repeated load does not re-run the loader');
  for (const tenant of tenants) ok(await drive.one('status', tenant));

  // follow (cohort): forward starts once.
  ok(await drive.many('follow', { cohort }));
  ok(await drive.many('follow', { cohort }));
  assert.equal(follow.events.filter(event => event[0] === 'start').length, tenants.length);
  for (const tenant of tenants) assert.equal((await drive.one('status', tenant)).checked[0].detail, 'shadow');

  // RED CONTROL: flip without a clean 24-hour comparison refuses.
  refused(await drive.one('flip', A), 'MIGRATION_NOT_VERIFIED');
  ok(await drive.many('compare', { cohort }));
  time.advance(23 * HOUR);
  ok(await drive.many('compare', { cohort }));
  refused(await drive.one('flip', A), 'MIGRATION_NOT_VERIFIED');
  // A red comparison restarts the period; so does an unhealthy follower.
  tools.verdict(B, 'red');
  time.advance(HOUR / 2);
  refused(await drive.one('compare', B), 'comparator');
  tools.verdict(B, 'clean');
  follow.fail(C, 'forward', 'CONNECTOR_WRITE_FAILED');
  refused(await drive.one('compare', C), 'follower forward');
  follow.heal(C, 'forward');
  time.advance(HOUR / 2);
  ok(await drive.one('compare', A), 'shadow', 'verified');
  ok(await drive.one('compare', B), 'shadow', 'shadow');
  ok(await drive.one('compare', C), 'shadow', 'shadow');
  refused(await drive.one('flip', B), 'MIGRATION_NOT_VERIFIED');
  time.advance(24 * HOUR);
  ok(await drive.one('compare', B), 'shadow', 'verified');
  ok(await drive.one('compare', C), 'shadow', 'verified');

  // flip (cohort): the route moves, notifications on, repeated is a no-op.
  const before = (await drive.routes()).generation;
  ok(await drive.many('flip', { cohort }));
  routes = await drive.routes();
  assert.equal(routes.generation, before + tenants.length);
  assert.ok(routes.routes.filter(row => tenants.includes(row.tenant)).every(row => row.active === 'multitenant'));
  ok(await drive.many('flip', { cohort }));
  assert.equal((await drive.routes()).generation, before + tenants.length, 'a repeated flip does not change the route');
  assert.ok((await drive.one('status', A)).checked.some(row => row.name === 'notifications' && row.detail === 'on'));

  // RED CONTROL: reverse follow while forward follow runs refuses: during the
  // drain, and when the forward follower does not stop.
  refused(await drive.one('follow', A), 'MIGRATION_DRAINING');
  time.advance(HOUR / 2);
  follow.stuck.add(A + ':forward');
  refused(await drive.one('follow', A), 'MIGRATION_FOLLOWERS_EXCLUSIVE');
  follow.stuck.delete(A + ':forward');

  // A restarted controller continues from the record.
  await drive.restart();
  // follow stops forward; reverse needs a clean comparison made after that stop.
  ok(await drive.many('follow', { cohort }));
  refused(await drive.one('follow', A), 'MIGRATION_COMPARE_REQUIRED');
  time.advance(60000);
  ok(await drive.many('compare', { cohort }));
  ok(await drive.many('follow', { cohort }));
  ok(await drive.many('follow', { cohort }));
  for (const tenant of tenants) {
    const status = await drive.one('status', tenant);
    assert.match(status.checked.find(row => row.name === 'follower').detail, /^reverse since/);
  }

  // rollback A: needs a clean comparison since reverse follow started.
  time.advance(60000);
  refused(await drive.one('rollback', A), 'MIGRATION_LEGACY_NOT_CURRENT');
  ok(await drive.one('compare', A), 'flipped', 'flipped');
  ok(await drive.one('rollback', A), 'flipped', 'shadow');
  refused(await drive.one('rollback', A), 'MIGRATION_NOT_FLIPPED');
  assert.equal((await drive.routes()).routes.find(row => row.tenant === A).active, 'legacy');
  refused(await drive.one('follow', A), 'MIGRATION_DRAINING');
  time.advance(HOUR / 2);
  ok(await drive.one('follow', A));
  ok(await drive.one('compare', A));
  ok(await drive.one('follow', A));
  time.advance(60000);
  ok(await drive.one('compare', A));
  time.advance(24 * HOUR);
  ok(await drive.one('compare', A), 'shadow', 'verified');
  ok(await drive.one('flip', A), 'verified', 'flipped');

  // suspend B and resume it.
  ok(await drive.one('suspend', B), 'flipped', 'suspended');
  ok(await drive.one('suspend', B), 'suspended', 'suspended');
  refused(await drive.one('compare', B), 'MIGRATION_SUSPENDED');
  assert.equal((await drive.routes()).routes.find(row => row.tenant === B).active, 'multitenant', 'suspend keeps the active side');
  // Resuming the same direction needs no comparison (no other direction ran).
  ok(await drive.one('follow', B), 'suspended', 'flipped');
  assert.match((await drive.one('status', B)).checked.find(row => row.name === 'follower').detail, /^reverse since/);

  // retire: refused inside the rollback window, then for the cohort; repeated is a no-op.
  refused(await drive.one('retire', C), 'MIGRATION_ROLLBACK_WINDOW_OPEN');
  time.advance(73 * HOUR);
  refused(await drive.one('rollback', C), 'MIGRATION_ROLLBACK_WINDOW_CLOSED');
  ok(await drive.many('retire', { cohort }));
  ok(await drive.many('retire', { cohort }));
  refused(await drive.one('follow', C), 'MIGRATION_RETIRED');
  const end = await drive.many('status', { cohort });
  assert.ok(end.checked.every(row => row.detail.startsWith('retired')), JSON.stringify(end));
  assert.ok((await drive.routes()).routes.filter(row => tenants.includes(row.tenant)).every(row => row.active === 'multitenant'));
  for (const tenant of tenants) assert.deepEqual(Object.values(await lab.follower.status(tenant)).map(row => row.running), [false, false]);

  // Never both directions at once, for any tenant, over the whole run.
  assert.equal(follow.overlaps, 0);
  // The comparator received the two sites, the public host and a window.
  const compare = tools.calls().find(call => call.tool === 'compare').args;
  for (const flag of ['--tenant', '--legacy', '--multitenant', '--host', '--window', '--out']) assert.ok(compare.includes(flag), flag);
}

module.exports.scenario = scenario;
