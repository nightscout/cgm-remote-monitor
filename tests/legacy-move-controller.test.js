'use strict';

// LMOVE-CONTROLLER gate, controller level: the scenario of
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

  it('LMK_CLEAN_PERIOD_ZERO: with period 0 the flip\'s own clean final comparison is enough', async function () {
    const store = record.memory(), controller = build(store, p, { ...lab.SETTINGS, cleanPeriodMs: 0, drainMs: 0 }), tenant = randomUUID();
    await controller.apply('enroll', tenant, { hostname: 'z.example.test', legacyUpstream: 'http://legacy-z.example.test', source: 'rest:z' });
    await controller.apply('load', tenant); await controller.apply('follow', tenant);
    const flip = await controller.apply('flip', tenant);
    assert.equal(flip.ok, true, JSON.stringify(flip)); assert.equal(flip.after, 'flipped');
    assert.deepEqual(flip.checked.find(row => row.name === 'clean period').detail, { heldMs: 0, periodMs: 0 });
    assert.equal(p.mt.of(tenant).connector, false, 'drain 0 clears the connector at the flip');
    // RED CONTROL with no clean period to fall back on: a red final comparison alone refuses the flip.
    const other = randomUUID();
    await controller.apply('enroll', other, { hostname: 'w.example.test', legacyUpstream: 'http://legacy-w.example.test', source: 'rest:w' });
    await controller.apply('load', other); await controller.apply('follow', other);
    p.tools.verdict(other, 'red');
    const refused = await controller.apply('flip', other);
    assert.equal(refused.ok, false); assert.equal(refused.after, 'shadow');
    assert.ok(refused.checked.some(row => row.name === 'MIGRATION_FINAL_COMPARE_RED'), JSON.stringify(refused));
    assert.equal((await controller.routes()).routes.find(row => row.tenant === other).active, 'legacy');
    assert.equal(p.mt.of(other).delivery, null);
  });

  it('LMK_ACTIVITY_UNCHANGED: a suspended legacy site enrolled, loaded, followed and flipped stays suspended (RED CONTROL)', async function () {
    const store = record.memory(), controller = build(store, p, { ...lab.SETTINGS, cleanPeriodMs: 0, drainMs: 0 }), tenant = randomUUID();
    const steps = [['enroll', { hostname: 's.example.test', legacyUpstream: 'http://legacy-s.example.test', source: 'rest:s', activity: 'suspended' }], ['load'], ['follow'], ['compare'], ['flip'], ['flip']];
    for (const [verb, input] of steps) {
      const result = await controller.apply(verb, tenant, input);
      assert.equal(result.ok, true, verb + ' ' + JSON.stringify(result));
      assert.equal((await p.mt.activity.read(tenant)).state, 'suspended', 'after ' + verb);
    }
    assert.equal((await controller.apply('status', tenant)).checked.find(row => row.name === 'multitenant activity').detail, 'suspended');
    assert.deepEqual(p.mt.of(tenant).activity, ['suspended'], 'written once, at enroll');
    assert.equal((await controller.apply('enroll', randomUUID(), { hostname: 'q.example.test', legacyUpstream: 'http://legacy-q.example.test', activity: 'frozen' })).ok, false);
  });

  it('LMK_ENROLL_CREDENTIALS: a refused credential carry records nothing and writes no activity or settings; a re-run enrolls', async function () {
    const store = record.memory(), controller = build(store, p), tenant = randomUUID();
    p.credentials.refuse.add(tenant);
    const input = { hostname: 'site-x.example.test', legacyUpstream: 'http://legacy-x.example.test' };
    const refused = await controller.apply('enroll', tenant, input);
    assert.equal(refused.ok, false);
    assert.ok(refused.checked.some(row => row.name === 'MIGRATION_CREDENTIALS_REFUSED'));
    assert.equal(await store.get(tenant), null);
    assert.deepEqual(p.mt.of(tenant).activity, [], 'no activity written');
    assert.equal(p.mt.of(tenant).clinical, null, 'no settings applied');
    p.credentials.refuse.delete(tenant);
    assert.equal((await controller.apply('enroll', tenant, input)).after, 'enrolled');
    assert.equal((await controller.apply('enroll', randomUUID(), input)).checked.at(-1).name, 'MIGRATION_HOSTNAME_TAKEN');
  });

  it('LMK_LEGACY_ADAPTER_FAILS: a flip whose legacy scale fails is flipped and re-running flip finishes it', async function () {
    const store = record.memory(), controller = build(store, p, { ...lab.SETTINGS, cleanPeriodMs: 0 }), tenant = randomUUID();
    await controller.apply('enroll', tenant, { hostname: 'y.example.test', legacyUpstream: 'http://legacy-y.example.test', source: 'rest:y' });
    await controller.apply('load', tenant); await controller.apply('follow', tenant);
    p.legacy.fail.add(tenant);
    const flip = await controller.apply('flip', tenant);
    assert.equal(flip.ok, false); assert.equal(flip.after, 'flipped');
    assert.equal(p.mt.of(tenant).delivery, null, 'no delivery settings before legacy stops');
    assert.equal(flip.next.startsWith('flip'), true);
    p.legacy.fail.delete(tenant);
    const again = await controller.apply('flip', tenant);
    assert.equal(again.ok, true); assert.equal(p.legacy.replicas.get(tenant), 0); assert.ok(p.mt.of(tenant).delivery);
  });

  it('LMK_INPUT: refuses credentials in a source or an upstream, a bad tenant id and a load without a source', async function () {
    const controller = build(record.memory(), p), tenant = randomUUID();
    const codes = async (...args) => (await controller.apply(...args)).checked.filter(row => !row.ok).map(row => row.name + ' ' + JSON.stringify(row.detail));
    assert.match((await codes('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://user:pw@legacy.example.test' })).join(), /MIGRATION_INPUT_INVALID "legacyUpstream/);
    assert.match((await codes('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test', source: 'mongodb://u:secret@db/x' })).join(), /MIGRATION_INPUT_INVALID "source/);
    assert.match((await codes('status', 'not-a-uuid')).join(), /MIGRATION_INPUT_INVALID/);
    assert.match((await codes('follow', tenant)).join(), /MIGRATION_NOT_ENROLLED/);
    assert.equal((await controller.apply('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test' })).ok, true);
    assert.match((await codes('load', tenant)).join(), /MIGRATION_SOURCE_REQUIRED/);
    assert.match((await codes('follow', tenant)).join(), /MIGRATION_NOT_LOADED/);
  });

  it('LMK_TOOL_RECEIPT: a tool that prints no receipt is a failed load, and the state stays', async function () {
    const store = record.memory(), tenant = randomUUID();
    const controller = controllerOf.create({ store, ...lab.ports(p), settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: [process.execPath, '-e', 'console.log("not json")'], comparator: [], outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    await controller.apply('enroll', tenant, { hostname: 'b.example.test', legacyUpstream: 'http://legacy-b.example.test', source: 'rest:legacy-b' });
    const load = await controller.apply('load', tenant);
    assert.equal(load.ok, false); assert.equal(load.after, 'enrolled');
    assert.match(JSON.stringify(load.checked[0].detail), /MIGRATION_TOOL_NO_RECEIPT/);
  });
});
