'use strict';

// LM-K2 gate (roadmap 4.10): docs/legacy-move-runbook.md, run step by step.
// Every `sh` block of the runbook's Flip, Rollback and Retire sections runs in
// bash, in order, with the runbook's own curl and jq, against the controller's
// HTTP operations (lib/legacy-move/rest.js) on the memory record with the lab's
// fakes, a fake edge that serves the hostname by the route desired state, and a
// fake legacy site that answers only while its worker is active. Each block
// must exit 0: a step's call, then the check the runbook says to run before the
// next step. The end states are the LM-J rehearsal's (2026-11-27,
// artifacts/lmove-join-20261127/rehearsal): after the flip, multitenant serves,
// legacy is stopped and multitenant holds delivery with follow off; after the
// rollback, legacy serves and runs, multitenant has no delivery and follows
// legacy again; after a second flip and retire, legacy is removed.
// Red control: the flip with its "legacy inactive" step skipped leaves
// "delivery on both sides" in status.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

// bash, asynchronously: the servers answering it live in this process.
function bash (script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-o', 'pipefail', '-c', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');

const RUNBOOK = path.join(__dirname, '..', 'docs', 'legacy-move-runbook.md');
const listen = handler => new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
const origin = server => 'http://127.0.0.1:' + server.address().port;

// The sh blocks of one `## <title>` section, in order.
function blocks (title) {
  const text = fs.readFileSync(RUNBOOK, 'utf8');
  const start = text.indexOf('\n## ' + title + '\n');
  assert.ok(start >= 0, 'runbook section ' + title);
  const end = text.indexOf('\n## ', start + 1);
  const section = text.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1].split('\n').map(line => line.trim()).join('\n').trim());
}

describe('legacy move runbook (LM-K2 gate: the runbook\'s flip and rollback, step by step, against fakes)', function () {
  this.timeout(60000);
  let p, controller, admin, edge, legacySite, tenant, env;
  const host = 'runbook.example.test';

  beforeEach(async function () {
    p = { clock: lab.clock(), mt: lab.multitenant(), legacy: lab.legacy(), credentials: lab.credentials(), tools: lab.toolCommands() };
    tenant = randomUUID();
    legacySite = await listen((req, res) => {
      if (p.legacy.replicas.get(tenant) === 0 || p.legacy.removed.has(tenant)) { res.writeHead(502); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', settings: { authDefaultRoles: 'readable' } }));
    });
    controller = require('../lib/legacy-move/controller').create({ store: record.memory(), ...lab.ports(p), settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup,
        credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    const rest = require('../lib/legacy-move/rest').create({ controller });
    admin = await listen((req, res) => rest.matches(req.url) ? rest.handle(req, res) : (res.writeHead(404), res.end()));
    // The edge: the hostname's side by the route desired state; legacy through its own address.
    edge = await listen(async (req, res) => {
      const route = (await controller.routes()).routes.find(row => row.hostname === host);
      if (!route) { res.writeHead(404); return res.end(); }
      if (route.active === 'legacy') {
        const upstream = await fetch(origin(legacySite) + req.url);
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        return res.end(await upstream.text());
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', settings: { units: 'mg/dl' } }));
    });
    env = { ...process.env, ADMIN: origin(admin), TENANT: tenant, SITE: origin(edge), LEGACY: origin(legacySite), API_SECRET_SHA1: 'synthetic-sha1' };
    // Before the first flip: enrolled, loaded and followed.
    for (const [verb, input] of [['enroll', { hostname: host, legacyUpstream: origin(legacySite), source: 'rest:runbook' }], ['load'], ['follow-on']]) {
      assert.equal((await controller.apply(verb, tenant, input)).ok, true, verb);
    }
  });
  afterEach(async function () {
    for (const server of [admin, edge, legacySite]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    p.tools.close();
  });

  // Each block in bash, as an operator would paste it; jq -e makes a failed check a non-zero exit.
  const run = async (title, { skip = () => false } = {}) => {
    const ran = [];
    for (const block of blocks(title)) {
      if (skip(block)) continue;
      const result = await bash(block, env);
      assert.equal(result.status, 0, title + ' block failed:\n' + block + '\n' + result.stdout + result.stderr);
      ran.push(block);
    }
    return ran;
  };
  const status = () => controller.apply('status', tenant);
  const served = async () => { const res = await fetch(origin(edge) + '/api/v1/status.json'); return res.status !== 200 ? 'none' : Object.hasOwn((await res.json()).settings, 'authDefaultRoles') ? 'legacy' : 'multitenant'; };

  async function flipped (generation) {
    assert.equal(await served(), 'multitenant');
    assert.equal(p.legacy.replicas.get(tenant), 0, 'legacy stopped');
    assert.ok(p.mt.of(tenant).delivery, 'multitenant holds delivery');
    assert.equal(p.mt.of(tenant).connector, false, 'follow off');
    if (generation !== undefined) assert.equal((await controller.routes()).generation, generation);
    assert.equal((await status()).ok, true, JSON.stringify(await status()));
  }

  it('LMK2_RUNBOOK: flip, rollback, flip again and retire reach the rehearsal\'s end states', async function () {
    const g0 = (await controller.routes()).generation;
    const flip = await run('Flip');
    assert.equal(flip.filter(block => / -X POST /.test(block)).length, 5, 'five flip steps');
    await flipped(g0 + 1);
    p.mt.tick();
    assert.equal(p.mt.of(tenant).sends, 1, 'multitenant delivers after the flip');

    await run('Rollback');
    assert.equal(await served(), 'legacy');
    assert.equal(p.legacy.replicas.get(tenant), 1, 'legacy running');
    assert.equal(p.mt.of(tenant).delivery, null, 'no multitenant delivery');
    assert.equal(p.mt.of(tenant).connector, origin(legacySite), 'shadowing legacy again');
    assert.equal(p.tools.journal().filter(row => row.tool === 'catchup').length, 1, 'one catch-up');
    assert.equal((await controller.routes()).generation, g0 + 2);
    const back = await status();
    assert.equal(back.ok, true, JSON.stringify(back));
    const sendsBefore = p.mt.of(tenant).sends;
    p.mt.tick();
    assert.equal(p.mt.of(tenant).sends, sendsBefore, 'multitenant silent after the rollback');

    await run('Flip');
    await flipped(g0 + 3);
    await run('Retire');
    assert.ok(p.legacy.removed.has(tenant), 'legacy removed');
    assert.equal(await served(), 'multitenant');
    assert.deepEqual(p.mt.of(tenant).activity, ['active'], 'activity written once, at enroll');
  });

  it('LMK2_SKIPPED_STEP: the flip without "legacy inactive" shows "delivery on both sides" in status (RED CONTROL)', async function () {
    // The flip's blocks without step 3 and its check: the step after it, delivery on, is refused by its own check.
    const failedAt = [];
    for (const block of blocks('Flip').filter(item => !item.includes('/legacy-inactive') && !item.includes('select(.name == "legacy")'))) {
      if ((await bash(block, env)).status !== 0) { failedAt.push(block); break; }
    }
    assert.equal(failedAt.length, 1, 'a runbook check fails');
    assert.match(failedAt[0], /select\(\.name == "delivery"\)/, 'the check after delivery on');
    const result = await status();
    assert.equal(result.ok, false);
    const delivery = result.checked.find(row => row.name === 'delivery');
    assert.equal(delivery.ok, false);
    assert.equal(delivery.detail.problem, 'delivery on both sides');
    // The cohort query in the runbook names the tenant.
    const query = blocks('Finding problems across a cohort')[0].replace('<label>', 'none');
    const listed = await bash(query.replace('?cohort=none', ''), env);
    assert.equal(listed.stdout.trim(), tenant, listed.stderr);
    assert.equal(p.legacy.replicas.get(tenant), undefined, 'legacy never scaled');
  });

  it('LMK2_RETIRE_REFUSES_LEGACY_ROUTE: retire before any flip refuses and removes nothing', async function () {
    const [retire] = blocks('Retire');
    const result = await bash(retire.replace('| jq .', ''), env);
    assert.match(result.stdout, /MIGRATION_ROUTE_LEGACY/);
    assert.equal(p.legacy.removed.has(tenant), false);
  });
});
