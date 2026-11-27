'use strict';

// LMOVE-CONTROLLER gate, controller level: the scenario of
// tests/fixtures/legacy-move-lab.js on the memory record, with the loader and
// comparator as real commands and a recording follower. The PostgreSQL record,
// the HTTP operations and the CLI run the same scenario in
// legacy-move.integration.test.js.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');
const controllerOf = require('../lib/legacy-move/controller');

function build (store, parts) {
  return controllerOf.create({ store, follower: parts.follower, credentials: parts.credentials, settings: lab.SETTINGS, now: parts.clock.now,
    tools: require('../lib/legacy-move/tools').create({ loader: parts.tools.loader, comparator: parts.tools.comparator, outputDir: parts.tools.dir + '/out', timeoutMs: 20000 }) });
}

describe('legacy move controller (LMOVE-CONTROLLER gate, memory record)', function () {
  this.timeout(60000);
  let parts;
  beforeEach(function () {
    const clock = lab.clock();
    parts = { clock, follower: lab.follower(clock.now), credentials: lab.credentials(), tools: lab.toolCommands() };
  });
  afterEach(function () { parts.tools.close(); });

  it('LMK_SCENARIO: a cohort through every verb, idempotent, restartable, never both followers, red controls refuse', async function () {
    const store = record.memory();
    let controller = build(store, parts);
    const drive = {
      one: (verb, tenant, input) => controller.apply(verb, tenant, input),
      many: (verb, body) => controller.cohort(verb, body),
      routes: () => controller.routes(),
      async restart () { parts.follower.forget(); controller = build(store, parts); await controller.resume(); }
    };
    const tenants = [randomUUID(), randomUUID(), randomUUID()].sort();
    await lab.scenario({ drive, lab: { clock: parts.clock, follower: parts.follower, tools: parts.tools }, tenants });
    assert.equal(parts.credentials.calls.length, 3, 'credentials carried once per tenant; a repeated enroll does not carry again');
  });

  it('LMK_ENROLL_CREDENTIALS: a refused credential carry records nothing and a re-run enrolls', async function () {
    const store = record.memory(), controller = build(store, parts), tenant = randomUUID();
    parts.credentials.refuse.add(tenant);
    const input = { hostname: 'site-x.example.test', legacyUpstream: 'http://legacy-x.example.test' };
    const refused = await controller.apply('enroll', tenant, input);
    assert.equal(refused.ok, false);
    assert.ok(refused.checked.some(row => row.name === 'MIGRATION_CREDENTIALS_REFUSED'));
    assert.equal(refused.after, null);
    assert.equal(await store.get(tenant), null);
    assert.equal((await controller.routes()).routes.length, 0);
    parts.credentials.refuse.delete(tenant);
    assert.equal((await controller.apply('enroll', tenant, input)).after, 'enrolled');
    assert.equal((await controller.apply('enroll', randomUUID(), input)).checked.at(-1).name, 'MIGRATION_HOSTNAME_TAKEN');
  });

  it('LMK_INPUT: refuses credentials in a source or an upstream, a bad tenant id and a load without a source', async function () {
    const controller = build(record.memory(), parts), tenant = randomUUID();
    const codes = async (...args) => (await controller.apply(...args)).checked.filter(row => !row.ok).map(row => row.name + ' ' + row.detail);
    assert.match((await codes('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://user:pw@legacy.example.test' })).join(), /MIGRATION_INPUT_INVALID legacyUpstream/);
    assert.match((await codes('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test', source: 'mongodb://u:secret@db/x' })).join(), /MIGRATION_INPUT_INVALID source/);
    assert.match((await codes('status', 'not-a-uuid')).join(), /MIGRATION_INPUT_INVALID/);
    assert.match((await codes('follow', tenant)).join(), /MIGRATION_NOT_ENROLLED/);
    assert.equal((await controller.apply('enroll', tenant, { hostname: 'a.example.test', legacyUpstream: 'http://legacy.example.test' })).ok, true);
    assert.match((await codes('load', tenant)).join(), /MIGRATION_SOURCE_REQUIRED/);
    assert.match((await codes('follow', tenant)).join(), /MIGRATION_NOT_LOADED/);
  });

  it('LMK_TOOL_RECEIPT: a tool that prints no receipt or exits non-zero is a failed load, and the state stays', async function () {
    const store = record.memory(), tenant = randomUUID();
    const controller = controllerOf.create({ store, follower: parts.follower, credentials: parts.credentials, settings: lab.SETTINGS, now: parts.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: [process.execPath, '-e', 'console.log("not json")'], comparator: [], outputDir: parts.tools.dir + '/out', timeoutMs: 20000 }) });
    await controller.apply('enroll', tenant, { hostname: 'b.example.test', legacyUpstream: 'http://legacy-b.example.test', source: 'rest:legacy-b' });
    const load = await controller.apply('load', tenant);
    assert.equal(load.ok, false); assert.equal(load.after, 'enrolled');
    assert.match(load.checked[0].detail, /MIGRATION_TOOL_NO_RECEIPT/);
    assert.equal((await store.get(tenant)).loadReceipt.ok, false);
  });
});
