'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { run } = require('../lib/migrations/postgres');
const { files } = require('../lib/migrations/postgres-check');
const { parse } = require('../lib/cli/commands/migrate');
const mongoCatalogue = require('../lib/migrations/mongo-catalogue');
const mongo = require('../lib/migrations/mongodb');
const { checksum } = mongoCatalogue;

const args = ['up', '--backend', 'postgres', '--connection-env', 'OPERATOR_DATABASE', '--direct'];
const mongoArgs = ['up', '--backend', 'mongodb', '--namespace', 'reviewed', '--catalogue', 'reviewed.json',
  '--connection-env', 'OPERATOR_DATABASE', '--direct'];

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
    assert.equal(parse(mongoArgs, env).backend, 'mongodb');
    assert.throws(() => parse(mongoArgs.filter(arg => !['--catalogue', 'reviewed.json'].includes(arg)), env), /Usage/);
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

  it('snapshots bounded transactional MongoDB steps and refuses unsafe operation shapes', function () {
    const up = [{ collection: 'samples', filter: { kind: 'old' }, set: { kind: 'new' } }];
    const input = { version: 1, backend: 'mongodb',
      migrations: [{ name: '0001_backfill', transactional: true, up, checksum: checksum(up) }] };
    const snapshot = mongoCatalogue.validateCatalogue(input);
    up[0].set.kind = 'edited';
    assert.equal(snapshot[0].up[0].set.kind, 'new');
    input.migrations[0].checksum = checksum(up);
    for (const step of [{ ...up[0], filter: {} }, { ...up[0], set: { _id: 'changed' } },
      { ...up[0], filter: { $where: 'unsafe' } }, { ...up[0], set: { count: { $inc: 1 } } },
      { ...up[0], operation: 'drop' }, { ...up[0], collection: 'system_users' }]) {
      const bad = [step];
      assert.throws(() => mongoCatalogue.validateCatalogue({ ...input,
        migrations: [{ ...input.migrations[0], up: bad, checksum: checksum(bad) }] }), /MongoDB steps/);
    }
    assert.throws(() => mongoCatalogue.validateCatalogue({ ...input,
      migrations: [{ ...input.migrations[0], transactional: false }] }), /transactional/);
    assert.throws(() => mongoCatalogue.validateCatalogue({ ...input,
      migrations: [{ ...input.migrations[0], checksum: '0'.repeat(64) }] }), /checksum/);
  });

  it('rejects unsafe MongoDB configuration and coordination writes before connecting', async function () {
    const up = [{ collection: 'samples', filter: { kind: 'old' }, set: { kind: 'new' } }];
    const base = { direct: true, connectionString: 'mongodb://operator:synthetic@127.0.0.1:1/lab',
      namespace: 'reviewed', catalogue: { version: 1, backend: 'mongodb',
        migrations: [{ name: '0001_backfill', transactional: true, up, checksum: checksum(up) }] } };
    for (const change of [{ direct: false }, { namespace: 'system_users' }, { leaseMs: 1 },
      { connectionString: 'mongodb://127.0.0.1/lab' },
      { connectionString: base.connectionString + '?tlsAllowInvalidCertificates=true' },
      { connectionString: base.connectionString + '?authSource=admin&authSource=lab' }]) {
      await assert.rejects(mongo.run('up', { ...base, ...change }), /explicit|operator|namespace|range|URL/);
    }
    up[0].collection = 'reviewed_migration_state';
    base.catalogue.migrations[0].checksum = checksum(up);
    await assert.rejects(mongo.run('up', base), /coordination/);
    await assert.rejects(mongo.run('down', base), /rollback is not enabled/);
  });
});
