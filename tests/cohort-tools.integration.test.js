'use strict';
// covers: tools/audits/cohort/leakproof-lint.cjs, tools/audits/cohort/cohort-sweep.cjs

// Round-4 smoke for the cohort tools (S4 brief, Shared; contracts C3(1),
// C3(2)): the leakproof lint passes the baseline (migrations/postgres) with the ruled
// allow-list, and the cohort sweep's label lookup and intern stay flat from
// 1,000 to 10,000 unrelated tenants with its isolation controls passing.
// Page counts are signals; the test fails only on an unruled lint finding, a
// failed control, or a lookup or intern that grows between 1k and 10k.
// The lint's red control ran once in phase 0 (S4 handoff §2).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { optInSuite } = require('./support/opt-in');

const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;
const TOOLS = path.join(__dirname, '..', 'tools', 'audits', 'cohort');

optInSuite(!!uri, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('round-4 cohort tools (smoke)', function () {
  this.timeout(300000);
  const db = 'cohort_lint_' + crypto.randomBytes(5).toString('hex') + '_test';
  let admin, out;
  const dbUri = name => { const u = new URL(uri); u.pathname = '/' + name; return u.toString(); };

  before(async function () {
    admin = new Client({ connectionString: uri }); await admin.connect();
    await admin.query('CREATE DATABASE ' + db);
    out = fs.mkdtempSync(path.join(os.tmpdir(), 'cohort-sweep-'));
  });
  after(async function () {
    if (admin) { await admin.query('DROP DATABASE IF EXISTS ' + db + ' WITH (FORCE)').catch(() => {}); await admin.end(); }
    if (out) fs.rmSync(out, { recursive: true, force: true });
  });

  it('lint: no unruled finding on the baseline, in under 100 ms', function () {
    const run = spawnSync(process.execPath, [path.join(TOOLS, 'leakproof-lint.cjs'), '--db=' + dbUri(db), '--install',
      '--allow=' + path.join(TOOLS, 'allow-ruled.json')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const ms = Number((/, (\d+) ms/.exec(run.stdout) || [])[1]);
    assert.ok(ms < 100, 'lint took ' + ms + ' ms');
  });

  it('sweep at N = 0, 1,000 and 10,000: controls pass, label lookup and intern flat from 1k to 10k', function () {
    const run = spawnSync(process.execPath, [path.join(TOOLS, 'cohort-sweep.cjs'), '--n=0,1000,10000', '--out=' + out],
      { encoding: 'utf8', env: { ...process.env, NS_COHORT_ADMIN_URI: dbUri(db) } });
    assert.equal(run.status, 0, run.stderr.slice(-2000));
    const result = JSON.parse(fs.readFileSync(path.join(out, 'sweep-freeze.json'), 'utf8'));
    for (const point of result.points) assert.ok(point.controls.pass, 'controls at N=' + point.n);
    const pages = (n, op) => result.points.find(p => p.n === n).ops[op].reduce((a, s) => a + s.pages, 0);
    // Flat: the b-tree height may add a page or so per level; a dictionary scan adds about 1,100.
    for (const op of ['inner: label key lookup (tenant_id, kind, value)', 'KL 1739396dbf ensure + intern 3 labels (held)']) {
      assert.ok(pages(10000, op) - pages(1000, op) <= 10, op + ': ' + pages(1000, op) + ' -> ' + pages(10000, op));
    }
  });
});
