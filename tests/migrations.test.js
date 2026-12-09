'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { run } = require('../lib/migrations/postgres');
const { files } = require('../lib/migrations/postgres-check');
const { parse } = require('../lib/cli/commands/migrate');

const args = ['up', '--backend', 'postgres', '--connection-env', 'OPERATOR_DATABASE', '--direct'];

describe('operator migration foundation', function () {
  it('reads the baseline as ordered plain SQL files checksummed by their bytes (C3(7))', function () {
    const baseline = files();
    assert.ok(baseline.length >= 8);
    assert.deepEqual(baseline.map(m => m.name), baseline.map(m => m.name).slice().sort());
    for (const m of baseline) {
      assert.match(m.name, /^\d{4}_[a-z0-9_]+$/);
      assert.equal(m.checksum, require('node:crypto').createHash('sha256').update(m.sql).digest('hex'));
    }
  });

  it('requires explicit operator arguments and does not fall back to application environment', function () {
    const env = { OPERATOR_DATABASE: 'postgres://operator:secret@localhost/db', DATABASE_URL: 'ignored' };
    assert.equal(parse(args, env).connectionString, env.OPERATOR_DATABASE);
    assert.throws(() => parse(args, { DATABASE_URL: env.OPERATOR_DATABASE }), /explicitly named/);
    assert.throws(() => parse(args.slice(0, -1), env), /Usage/);
    assert.throws(() => parse([...args, '--backend', 'postgres'], env), /Usage/);
    assert.throws(() => parse([...args, '--bogus'], env), /Usage/);
    assert.throws(() => parse([...args, '--namespace', 'reviewed'], env), /Usage/);
    assert.throws(() => parse(['up', '--backend', 'mongo'], env), /Usage/);
    assert.throws(() => parse(['up', '--backend', 'mongodb', '--connection-env', 'OPERATOR_DATABASE', '--direct'], env), /Usage/);
  });

  it('refuses pooler ambiguity, incomplete connection URLs and rollback before connecting', async function () {
    const base = { direct: true, connectionString: 'postgres://operator:secret@localhost/db' };
    for (const change of [{ direct: false }, { connectionString: 'postgres:///db' },
      { connectionString: 'postgres://operator@localhost/db' },
      { connectionString: base.connectionString + '?options=-csearch_path=public' }]) {
      await assert.rejects(run('up', { ...base, ...change }), /explicit|connection/);
    }
    await assert.rejects(run('down', base), /rollback is not enabled/);
  });

  it('dispatches migrate visibly without leaking supplied credentials', function () {
    const result = spawnSync(process.execPath, ['bin/nightscout.js', ...['migrate', ...args]], {
      cwd: require('node:path').resolve(__dirname, '..'),
      env: { ...process.env, OPERATOR_DATABASE: 'postgres://operator:do-not-print-me@127.0.0.1:1/db' },
      encoding: 'utf8'
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /MIG_FAILED/);
    assert.doesNotMatch(result.stdout + result.stderr, /do-not-print-me|postgres:\/\/|ECONNREFUSED/);
    const unsupported = spawnSync(process.execPath, ['bin/nightscout.js', 'migrate', 'up', '--backend', 'mongodb'], { encoding: 'utf8' });
    assert.ifError(unsupported.error);
    assert.equal(unsupported.status, 64);
    assert.match(unsupported.stderr, /Usage/);
  });
});
