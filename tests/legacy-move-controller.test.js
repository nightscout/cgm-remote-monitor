'use strict';

// LMOVE-CONTROLLER gate (LM-K2: independent steps, roadmap 4.10), controller level: the scenario of
// tests/fixtures/legacy-move-lab.js on the memory record, with the loader,
// comparator and catch-up as real commands and fakes for the multitenant
// activity and connector, the legacy adapter and the credential carry. The
// PostgreSQL record, the HTTP operations and the CLI run the same scenario in
// legacy-move.integration.test.js.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');
const controllerOf = require('../lib/legacy-move/controller');

function parts () {
  const clock = lab.clock();
  return { clock, mt: lab.multitenant(), legacy: lab.legacy(), credentials: lab.credentials(), tools: lab.toolCommands() };
}
function build (store, p, settings = lab.SETTINGS) {
  return controllerOf.create({ store, ...lab.ports(p), settings, now: p.clock.now,
    tools: require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup,
      credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
}

describe('legacy move controller (LMOVE-CONTROLLER gate, memory record)', function () {
  this.timeout(60000);
  let p;
  beforeEach(function () { p = parts(); });
  afterEach(function () { p.tools.close(); });

  it('LMK_SCENARIO: a cohort through every verb, idempotent, restartable; red controls refuse', async function () {
    const store = record.memory();
    let controller = build(store, p);
    const drive = {
      one: (verb, tenant, input) => controller.apply(verb, tenant, input),
      many: (verb, body) => controller.cohort(verb, body),
      routes: () => controller.routes(),
      async restart () { controller = build(store, p); }
    };
    await lab.scenario({ drive, lab: p, tenants: [randomUUID(), randomUUID(), randomUUID()].sort() });
    assert.equal(p.credentials.calls.length, 3, 'credentials carried once per tenant');
  });

  // Enroll takes no activity state (maintainer 2026-12-18, alignment decisions-in-force
  // switchover-duplicate-not-missing, amendment): every enrolled tenant starts active, as any
  // provisioned tenant does, and the operator suspends a stopped site before routing to it.
  it('LMK_ENROLL_ACTIVE: enroll leaves the tenant active, carries no activity and needs no activity writer (RED CONTROL)', async function () {
    const store = record.memory(), tenant = randomUUID();
    // The activity port reads only: a controller composed without a writer is accepted.
    const controller = controllerOf.create({ store, ...lab.ports(p), activity: { read: p.mt.activity.read }, settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup, credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    // An `activity` field is refused by name (LMK_ENROLL_NO_ACTIVITY); enroll without it succeeds.
    const enrolled = await controller.apply('enroll', tenant, { hostname: 'e.example.test', legacyUpstream: 'http://legacy-e.example.test' });
    assert.equal(enrolled.ok, true, JSON.stringify(enrolled));
    assert.deepEqual(enrolled.checked.map(row => row.name).filter(name => /activity/.test(name)), [], 'no activity row in the enroll receipt');
    assert.equal((await p.mt.activity.read(tenant)).state, 'active');
    assert.equal((await controller.apply('status', tenant)).checked.find(row => row.name === 'multitenant activity').detail, 'active');
    // The CLI refuses --activity as it refuses any unknown argument.
    assert.throws(() => require('../lib/cli/commands/admin-migrate').parse('enroll', ['--id', tenant, '--hostname', 'e.example.test',
      '--legacy-upstream', 'http://legacy-e.example.test', '--activity', 'suspended']), /unknown argument "--activity"/);
  });

  it('LMK_ACTIVITY_UNCHANGED: a tenant the operator suspended stays suspended through every step', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    const steps = [['enroll', { hostname: 's.example.test', legacyUpstream: 'http://legacy-s.example.test', source: 'rest:s' }], ['load'], ['follow-on'], ['compare'],
      ['route-multitenant'], ['legacy-inactive'], ['delivery-on'], ['follow-off'], ['retire']];
    for (const [verb, input] of steps) {
      const result = await controller.apply(verb, tenant, input);
      assert.equal(result.ok, true, verb + ' ' + JSON.stringify(result));
      // The operator's step, after enroll and before the route (operations runbook).
      if (verb === 'enroll') p.mt.operator.suspend(tenant);
      assert.equal((await p.mt.activity.read(tenant)).state, 'suspended', 'after ' + verb);
    }
    assert.equal((await controller.apply('status', tenant)).checked.find(row => row.name === 'multitenant activity').detail, 'suspended');
  });

  it('LMK_SIGNALS: a skipped step shows in status; the bundled guards are gone', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    await controller.apply('enroll', tenant, { hostname: 'n.example.test', legacyUpstream: 'http://legacy-n.example.test', source: 'rest:n' });
    // No ordering refusal: every step runs straight after enroll.
    for (const verb of ['route-multitenant', 'delivery-on', 'catch-up']) assert.equal((await controller.apply(verb, tenant)).ok, true, verb);
    const both = await controller.apply('status', tenant);
    assert.equal(both.ok, false);
    assert.deepEqual(both.checked.find(row => row.name === 'delivery').detail, { legacy: true, multitenant: true, problem: 'delivery on both sides' });
    await controller.apply('legacy-inactive', tenant);
    assert.equal((await controller.apply('status', tenant)).ok, true);
    await controller.apply('delivery-off', tenant);
    assert.equal((await controller.apply('status', tenant)).checked.find(row => row.name === 'delivery').detail.problem, 'delivery on neither side');
    await controller.apply('route-legacy', tenant);
    const dark = await controller.apply('status', tenant);
    assert.equal(dark.checked.find(row => row.name === 'legacy').ok, false, 'routed to an inactive legacy');
    assert.equal(p.tools.journal().filter(row => row.tool === 'catchup').length, 1, 'catch-up runs whenever it is called');
  });

  it('LMK_FOLLOWER_LAG: status reports follower lag while follow is on', async function () {
    const store = record.memory(), tenant = randomUUID();
    const lag = async rec => ({ legacyNewest: '2026-11-01T00:10:00.000Z', multitenantNewest: '2026-11-01T00:05:00.000Z', lagMs: 300000, host: rec.hostname });
    const controller = controllerOf.create({ store, ...lab.ports(p), lag, settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup, credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    await controller.apply('enroll', tenant, { hostname: 'l.example.test', legacyUpstream: 'http://legacy-l.example.test' });
    assert.equal((await controller.apply('status', tenant)).checked.some(row => row.name === 'follower lag'), false, 'no lag without follow');
    await controller.apply('follow-on', tenant);
    assert.equal((await controller.apply('status', tenant)).checked.find(row => row.name === 'follower lag').detail.lagMs, 300000);
  });

  it('LMK2_PARTIAL_LOAD: a partial import is ok false, its refused values are served by status over HTTP, and its generation advances (RED CONTROL)', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    const rest = require('../lib/legacy-move/rest').create({ controller });
    const server = await new Promise(resolve => { const s = require('node:http').createServer((req, res) => rest.handle(req, res)); s.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      await controller.apply('enroll', tenant, { hostname: 'p.example.test', legacyUpstream: 'http://legacy-p.example.test', source: 'rest:p' });
      const refusedValues = [{ collection: 'treatments', _id: '5f00000000000000000000aa', field: 'created_at', reason: 'unreadable time' }];
      p.tools.refuse(tenant, refusedValues);
      const load = await controller.apply('load', tenant);
      assert.equal(load.ok, false);
      assert.deepEqual(load.checked.find(row => row.name === 'generation').detail, { generation: '2', state: 'activated' });
      assert.deepEqual(p.mt.of(tenant).digests, ['a'.repeat(64)], 'the archive digest names the window');
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/migration/tenants/' + tenant);
      assert.equal(res.status, 409, 'status is not ok while the load is partial');
      const row = (await res.json()).checked.find(item => item.name === 'load');
      assert.equal(row.ok, false);
      assert.equal(row.detail.refused, 1);
      assert.deepEqual(row.detail.first, refusedValues);
      assert.deepEqual(row.detail.failed, ['transform']);
      // A window that cannot be advanced is a failed load, and says so.
      p.mt.generation.fail.add(tenant);
      const stuck = await controller.apply('load', tenant);
      assert.equal(stuck.ok, false);
      assert.equal(stuck.checked.find(item => item.name === 'generation').detail, 'LIFECYCLE_RESTORE_DRAIN_TIMEOUT');
      assert.equal(p.mt.of(tenant).generation, 2);
    } finally { await new Promise(resolve => server.close(resolve)); }
  });

  it('LMK_ENROLL_CREDENTIALS: a refused credential carry records nothing and applies no settings; a re-run enrolls', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    p.credentials.refuse.add(tenant);
    const input = { hostname: 'site-x.example.test', legacyUpstream: 'http://legacy-x.example.test' };
    const refused = await controller.apply('enroll', tenant, input);
    assert.equal(refused.ok, false);
    assert.ok(refused.checked.some(row => row.name === 'MIGRATION_CREDENTIALS_REFUSED'));
    assert.equal(await store.get(tenant), null);
    assert.equal(p.mt.of(tenant).clinical, null, 'no settings applied');
    p.credentials.refuse.delete(tenant);
    assert.equal((await controller.apply('enroll', tenant, input)).after, 'enrolled');
    assert.equal((await controller.apply('enroll', randomUUID(), input)).checked.at(-1).name, 'MIGRATION_HOSTNAME_TAKEN');
  });

  it('LMK_LEGACY_ADAPTER_FAILS: a failed legacy operation records nothing and running the step again finishes it', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    await controller.apply('enroll', tenant, { hostname: 'y.example.test', legacyUpstream: 'http://legacy-y.example.test', source: 'rest:y' });
    p.legacy.fail.add(tenant);
    const failed = await controller.apply('legacy-inactive', tenant);
    assert.equal(failed.ok, false); assert.equal(failed.next, 'legacy-inactive');
    assert.equal((await store.get(tenant)).legacyActive, true);
    p.legacy.fail.delete(tenant);
    const again = await controller.apply('legacy-inactive', tenant);
    assert.equal(again.ok, true); assert.equal(again.after, 'inactive'); assert.equal(p.legacy.replicas.get(tenant), 0);
  });

  it('LMK_INPUT: refuses credentials in a source or an upstream, a bad tenant id and a load without a source', async function () {
    const controller = build(record.memory(), p), tenant = randomUUID();
    const codes = async (...args) => (await controller.apply(...args)).checked.filter(row => !row.ok).map(row => row.name + ' ' + JSON.stringify(row.detail));
    assert.match((await codes('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://user:pw@legacy.example.test' })).join(), /MIGRATION_INPUT_INVALID "legacyUpstream/);
    assert.match((await codes('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test', source: 'mongodb://u:secret@db/x' })).join(), /MIGRATION_INPUT_INVALID "source/);
    assert.match((await codes('status', 'not-a-uuid')).join(), /MIGRATION_INPUT_INVALID/);
    assert.match((await codes('follow-on', tenant)).join(), /MIGRATION_NOT_ENROLLED/);
    assert.equal((await controller.apply('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test' })).ok, true);
    assert.match((await codes('load', tenant)).join(), /MIGRATION_SOURCE_REQUIRED/);
    assert.match((await codes('load', tenant, { source: 'rest:a', window: 'yesterday' })).join(), /MIGRATION_INPUT_INVALID "window"/);
  });

  it('LMK_ENROLL_NO_ACTIVITY: enroll refuses an activity field by name and enrolls nothing', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    const refused = await controller.apply('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test', activity: 'suspended' });
    assert.equal(refused.ok, false);
    assert.ok(refused.checked.some(row => row.name === 'MIGRATION_INPUT_INVALID' && /^activity/.test(row.detail)));
    assert.equal(await store.get(tenant), null);
    assert.equal((await store.list()).length, 0);
  });

  it('LMK_STATUS_DURING_LOAD: status answers from the committed record while a cohort load runs; a changing verb still waits (RED CONTROL)', async function () {
    const store = record.memory();
    const real = require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup,
      credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 });
    // The first tenant's load is held open, as a long history load is.
    let release, started;
    const held = new Promise(resolve => { release = resolve; }), loading = new Promise(resolve => { started = resolve; });
    const tools = { ...real, async load (input) { started(input.tenant); await held; return real.load(input); } };
    const controller = controllerOf.create({ store, ...lab.ports(p), settings: lab.SETTINGS, now: p.clock.now, tools });
    const [A, B] = [randomUUID(), randomUUID()].sort();
    for (const [tenant, name] of [[A, 'sa'], [B, 'sb']]) {
      await controller.apply('enroll', tenant, { hostname: name + '.example.test', legacyUpstream: 'http://legacy-' + name + '.example.test', source: 'rest:' + name, cohort: 'wave-s' });
    }
    const within = (promise, what) => Promise.race([promise,
      new Promise((resolve, reject) => setTimeout(() => reject(new Error(what + ' waited for the running load')), 2000))]);
    const load = controller.cohort('load', { cohort: 'wave-s' });
    try {
      assert.equal(await loading, A);
      const one = await within(controller.apply('status', A), 'status');
      assert.equal(one.checked.find(row => row.name === 'state').detail, 'enrolled', 'the committed record, not the running load');
      assert.equal(one.checked.find(row => row.name === 'running').detail.verb, 'load');
      const all = await within(controller.cohort('status', { cohort: 'wave-s' }), 'cohort status');
      assert.deepEqual(all.checked.map(row => row.name), [A, B]);
      assert.equal(all.checked[1].detail.status.some(row => row.name === 'running'), false, 'B is not running yet');
      // One writer per tenant: a changing verb on the loading tenant waits for the load.
      let followed = false;
      const follow = controller.apply('follow-on', A).then(result => { followed = true; return result; });
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(followed, false, 'a changing verb ran beside the load');
      release();
      assert.equal((await load).ok, true);
      assert.equal((await follow).ok, true);
    } finally { release(); await load.catch(() => {}); }
    const after = await controller.cohort('status', { cohort: 'wave-s' });
    assert.deepEqual(after.checked.map(row => row.detail.status.find(item => item.name === 'state').detail), ['shadow', 'loaded']);
    assert.equal(after.checked.some(row => row.detail.status.some(item => item.name === 'running')), false, 'nothing running after the load');
  });

  it('LMK_TOOL_RECEIPT: a tool that prints no receipt is a failed load, and the state stays', async function () {
    const store = record.memory(), tenant = randomUUID();
    const controller = controllerOf.create({ store, ...lab.ports(p), settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: [process.execPath, '-e', 'console.log("not json")'], comparator: [], outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    await controller.apply('enroll', tenant, { hostname: 'b.example.test', legacyUpstream: 'http://legacy-b.example.test', source: 'rest:legacy-b' });
    const load = await controller.apply('load', tenant);
    assert.equal(load.ok, false); assert.equal(load.next, 'load');
    assert.match(JSON.stringify(load.checked[0].detail), /MIGRATION_TOOL_NO_RECEIPT/);
  });
});
