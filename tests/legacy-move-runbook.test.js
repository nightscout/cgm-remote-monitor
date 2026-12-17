'use strict';

// LM-K2 gate (roadmap 4.10 and its rulings): docs/legacy-move-runbook.md, run
// step by step. Every `sh` block of a section runs in bash, in order, with the
// runbook's own curl, jq, xargs and `nightscout admin migrate`, against the
// controller's HTTP operations (lib/legacy-move/rest.js) on the memory record
// with the lab's fakes, a fake edge that serves the hostname by the route
// desired state, and a fake legacy site that answers only while its worker is
// active. Each block must exit 0: a step, then the check the runbook says to
// run before the next step.
// End states (the LM-J rehearsal's, 2026-11-27, with the order ruled after
// LM-K2): after the flip multitenant serves and delivers, legacy is stopped and
// follow is off; after the rollback legacy serves and runs and multitenant has
// no delivery; follow-on shadows again; a second flip and retire remove legacy.
// Red controls: the flip with "legacy inactive" skipped fails the runbook's last
// check and leaves "delivery on both sides" in status; retire runs without a
// route check, and the runbook's check before it fails while routed to legacy;
// a refused step exits non-zero and status --tsv has its columns.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const lab = require('./fixtures/legacy-move-lab');
const record = require('../lib/legacy-move/record');

const RUNBOOK = path.join(__dirname, '..', 'docs', 'legacy-move-runbook.md');
const BIN = path.join(__dirname, '..', 'bin', 'nightscout.js');
const listen = handler => new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
const origin = server => 'http://127.0.0.1:' + server.address().port;

// bash, asynchronously: the servers answering it live in this process.
function bash (script, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-o', 'pipefail', '-c', script], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

// The sh blocks of one `## <title>` section, in order.
function blocks (title) {
  const text = fs.readFileSync(RUNBOOK, 'utf8');
  const start = text.indexOf('\n## ' + title + '\n');
  assert.ok(start >= 0, 'runbook section ' + title);
  const end = text.indexOf('\n## ', start + 1);
  const section = text.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1].split('\n').map(line => line.trim()).join('\n').replace(/\\\n/g, ' ').trim());
}
const stepOf = block => (/\/([a-z-]+)"/.exec(block) || [])[1];

describe('legacy move runbook (LM-K2 gate: the runbook, step by step, against fakes)', function () {
  this.timeout(90000);
  let p, controller, admin, edge, tenant, env, work;
  const legacySites = new Map();
  const host = 'runbook.example.test';

  beforeEach(async function () {
    p = { clock: lab.clock(), mt: lab.multitenant(), legacy: lab.legacy(), credentials: lab.credentials(), tools: lab.toolCommands() };
    controller = require('../lib/legacy-move/controller').create({ store: record.memory(), ...lab.ports(p), settings: lab.SETTINGS, now: p.clock.now,
      tools: require('../lib/legacy-move/tools').create({ loader: p.tools.loader, comparator: p.tools.comparator, catchup: p.tools.catchup,
        credentialsDir: p.tools.dir, outputDir: p.tools.dir + '/out', timeoutMs: 20000 }) });
    const rest = require('../lib/legacy-move/rest').create({ controller });
    admin = await listen((req, res) => rest.matches(req.url) ? rest.handle(req, res) : (res.writeHead(404), res.end()));
    // The edge: the site (named by the x-site header the curl shim adds, as DNS would) by the route desired state.
    edge = await listen(async (req, res) => {
      const route = (await controller.routes()).routes.find(row => row.hostname === req.headers['x-site']);
      if (!route) { res.writeHead(404); return res.end(); }
      if (route.active === 'legacy') {
        const upstream = await fetch(route.legacy_upstream + req.url);
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        return res.end(await upstream.text());
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', settings: { units: 'mg/dl' } }));
    });
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'lmk2-runbook-'));
    fs.mkdirSync(path.join(work, 'bin'));
    fs.writeFileSync(path.join(work, 'bin', 'nightscout'), '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(BIN) + ' "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(work, 'bin', 'curl'), '#!/bin/sh\nexec /usr/bin/curl -H "x-site: $PUBLIC_HOST" "$@"\n', { mode: 0o755 });
    tenant = randomUUID();
    env = await envFor(tenant, host);
    await run('Shadow');
  });
  afterEach(async function () {
    for (const server of [admin, edge, ...legacySites.values()]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    p.tools.close(); fs.rmSync(work, { recursive: true, force: true }); legacySites.clear();
  });

  // The runbook's Setup variables for one tenant, with its own legacy site answering while its worker is active.
  async function envFor (id, name) {
    const legacySite = await listen((req, res) => {
      if (p.legacy.replicas.get(id) === 0 || p.legacy.removed.has(id)) { res.writeHead(502); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', settings: { authDefaultRoles: 'readable' } }));
    });
    legacySites.set(id, legacySite);
    return { ...process.env, PATH: path.join(work, 'bin') + ':' + process.env.PATH, ADMIN: origin(admin), TENANT: id, PUBLIC_HOST: name, SITE: origin(edge),
      LEGACY: origin(legacySite), SOURCE: 'rest:runbook', COHORT: 'wave-runbook', API_SECRET_SHA1: 'synthetic-sha1' };
  }
  async function run (title, { skip = () => false, after = async () => {} } = {}) {
    const ran = [];
    for (const block of blocks(title)) {
      if (skip(block)) continue;
      const result = await bash(block, env, work);
      assert.equal(result.status, 0, title + ' block failed:\n' + block + '\n' + result.stdout + result.stderr);
      ran.push(block); await after(block);
    }
    return ran;
  }
  const status = (id = tenant) => controller.apply('status', id);
  const served = async () => { const res = await fetch(origin(edge) + '/api/v1/status.json', { headers: { 'x-site': host } }); return res.status !== 200 ? 'none' : Object.hasOwn((await res.json()).settings, 'authDefaultRoles') ? 'legacy' : 'multitenant'; };
  const problemAfter = list => async block => { if (/ -X POST /.test(block)) list.push([stepOf(block), (await status()).checked.find(row => row.name === 'delivery').detail.problem || null]); };

  async function flipped (generation) {
    assert.equal(await served(), 'multitenant');
    assert.equal(p.legacy.replicas.get(tenant), 0, 'legacy stopped');
    assert.ok(p.mt.of(tenant).delivery, 'multitenant holds delivery');
    assert.equal(p.mt.of(tenant).connector, false, 'follow off');
    if (generation !== undefined) assert.equal((await controller.routes()).generation, generation);
    const result = await status();
    assert.equal(result.ok, true, JSON.stringify(result));
  }

  it('LMK2_RUNBOOK: shadow, flip, rollback, shadow again, flip and retire reach the rehearsal\'s end states; both sides deliver only between the activate and deactivate steps', async function () {
    assert.equal((await status()).checked.find(row => row.name === 'state').detail, 'shadow');
    assert.equal(p.mt.of(tenant).generation, 2, 'the load advanced the generation');
    const g0 = (await controller.routes()).generation;
    const forward = [];
    const flip = await run('Flip', { after: problemAfter(forward) });
    assert.equal(flip.filter(block => / -X POST /.test(block)).length, 5, 'five flip steps');
    assert.deepEqual(forward, [['compare', null], ['delivery-on', 'delivery on both sides'], ['route-multitenant', 'delivery on both sides'], ['legacy-inactive', null], ['follow-off', null]],
      'both sides deliver between delivery-on and legacy-inactive, and the runbook\'s checks pass through it');
    await flipped(g0 + 1);
    p.mt.tick();
    assert.equal(p.mt.of(tenant).sends, 1, 'multitenant delivers after the flip');

    const back = [];
    await run('Rollback', { after: problemAfter(back) });
    assert.deepEqual(back, [['legacy-active', 'delivery on both sides'], ['catch-up', 'delivery on both sides'], ['route-legacy', 'delivery on both sides'], ['delivery-off', null]]);
    assert.equal(await served(), 'legacy');
    assert.equal(p.legacy.replicas.get(tenant), 1, 'legacy running');
    assert.equal(p.mt.of(tenant).delivery, null, 'no multitenant delivery');
    assert.equal(p.mt.of(tenant).connector, false, 'rollback ends at delivery off: no follow');
    assert.equal(p.tools.journal().filter(row => row.tool === 'catchup').length, 1, 'one catch-up');
    assert.equal((await controller.routes()).generation, g0 + 2);
    assert.equal((await status()).ok, true);
    const sendsBefore = p.mt.of(tenant).sends;
    p.mt.tick();
    assert.equal(p.mt.of(tenant).sends, sendsBefore, 'multitenant silent after the rollback');

    // Shadow again: the ordinary follow-on step and its check.
    await run('Shadow', { skip: block => !block.includes('follow') });
    assert.equal(p.mt.of(tenant).connector, origin(legacySites.get(tenant)), 'shadowing legacy again');

    await run('Flip');
    await flipped(g0 + 3);
    await run('Retire');
    assert.ok(p.legacy.removed.has(tenant), 'legacy removed');
    assert.equal(await served(), 'multitenant');
    assert.deepEqual(p.mt.of(tenant).activity, ['active'], 'activity written once, at enroll');
  });

  it('LMK2_SKIPPED_STEP: the flip without "legacy inactive" fails the runbook\'s last check and leaves "delivery on both sides" (RED CONTROL)', async function () {
    const failedAt = [];
    for (const block of blocks('Flip').filter(item => !item.includes('/legacy-inactive') && !item.includes('.ok and .detail.multitenant'))) {
      if ((await bash(block, env, work)).status !== 0) { failedAt.push(block); break; }
    }
    assert.deepEqual(failedAt, [blocks('Flip').at(-1)], 'only the final check fails');
    const result = await status();
    assert.equal(result.ok, false);
    assert.equal(result.checked.find(row => row.name === 'delivery').detail.problem, 'delivery on both sides');
    const listed = await bash(blocks('Finding problems across a cohort')[0], env, work);
    assert.equal(listed.stdout.trim(), tenant, 'the cohort query names the tenant ' + listed.stderr);
  });

  it('LMK2_RETIRE_NO_ROUTE_CHECK: retire has no route check; the runbook\'s check before it fails while routed to legacy (RED CONTROL)', async function () {
    const [check, retire] = blocks('Retire');
    assert.notEqual((await bash(check, env, work)).status, 0, 'the check before retire fails while the hostname routes to legacy');
    const result = await bash(retire, env, work);
    assert.equal(result.status, 0, 'retire itself runs: the route is the edge\'s concern ' + result.stdout);
    assert.ok(p.legacy.removed.has(tenant));
    assert.equal((await status()).checked.find(row => row.name === 'legacy').ok, false, 'status flags the hostname routed to a removed legacy');
  });

  it('LMK2_BATCH: list, xargs one step per tenant, inspect with jq and status --tsv; a refused step exits non-zero (RED CONTROL)', async function () {
    const other = randomUUID();
    const otherEnv = await envFor(other, 'runbook-b.example.test');
    for (const block of blocks('Shadow')) assert.equal((await bash(block, otherEnv, work)).status, 0, block);
    p.mt.settings.fail.add(other);
    const [collect, step, inspect] = blocks('Batches: list, run, inspect, next');
    assert.equal((await bash(collect, env, work)).status, 0);
    assert.deepEqual(fs.readFileSync(path.join(work, 'batch.txt'), 'utf8').trim().split('\n').sort(), [tenant, other].sort());
    // The batch step: xargs exits non-zero because one tenant's step was refused.
    const batch = await bash(step, env, work);
    assert.match(batch.stdout, /some steps were refused/);
    const receipts = fs.readFileSync(path.join(work, 'receipts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(receipts.length, 2, 'one JSON line per tenant');
    assert.deepEqual(receipts.filter(row => !row.ok).map(row => row.tenant), [other]);
    // One refused step on its own exits 1 and still prints its receipt.
    const single = await bash('nightscout admin migrate delivery-on --id ' + other + ' --url "$ADMIN"', env, work);
    assert.equal(single.status, 1); assert.equal(JSON.parse(single.stdout).ok, false);
    // Inspect: the refused list, then the table.
    const shown = await bash(inspect, env, work);
    const [refusedLine, header, ...rows] = shown.stdout.trim().split('\n');
    assert.deepEqual(JSON.parse(refusedLine).tenant, other);
    assert.ok(JSON.parse(refusedLine).failed.includes('MIGRATION_SETTINGS_REFUSED'), refusedLine);
    assert.deepEqual(header.split('\t'), ['tenant', 'state', 'active', 'follower_lag_ms', 'comparison', 'comparison_age_s', 'last_ok']);
    const table = Object.fromEntries(rows.map(line => { const cells = line.split('\t'); return [cells[0], cells]; }));
    assert.deepEqual(table[tenant].slice(1), ['shadow', 'legacy', '-', 'none', '-', 'true']);
    assert.deepEqual(table[other].slice(1), ['shadow', 'legacy', '-', 'none', '-', 'false']);
  });
});
