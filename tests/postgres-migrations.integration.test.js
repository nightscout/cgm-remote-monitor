'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { run } = require('../lib/migrations/postgres');
const { files: baseline } = require('../lib/migrations/postgres-check');
const { optInSuite } = require('./support/opt-in');

// The PostgreSQL schema is migrations/postgres/*.sql applied into schema nightscout with one ledger (contracts C3(7),
// amended 2026-12-07). The runner's properties are shown with small synthetic files; the baseline itself is installed
// once through the operator CLI.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const files = (...bodies) => bodies.map((sql, i) => ({ name: String(i + 1).padStart(4, '0') + '_test', sql,
  checksum: crypto.createHash('sha256').update(sql).digest('hex') }));

// Opt-in: these tests own a disposable container, loopback-only random port,
// random credentials, no persistent volume, and remove precisely that resource.
optInSuite(process.env.NS_MIGRATION_DOCKER_TEST === '1', 'NS_MIGRATION_DOCKER_TEST=1')('operator PostgreSQL migrations (disposable Docker)', function () {
  this.timeout(30000);
  const name = 'ns-migration-test-' + crypto.randomBytes(8).toString('hex');
  let admin;
  let server;
  let owned = false;
  let sequence = 0;
  const clients = [];

  // Each test installs into its own database: the schema name is fixed.
  async function database () {
    const db = 'test_' + (++sequence);
    await admin.query('CREATE DATABASE ' + db);
    const url = new URL(server);
    url.pathname = '/' + db;
    const observer = new Client({ connectionString: url.toString() });
    await observer.connect();
    clients.push(observer);
    return { connectionString: url.toString(), observer };
  }
  const opts = (connectionString, set) => ({ direct: true, connectionString, files: set });

  async function eventually (fn, timeout = 10000) {
    const deadline = Date.now() + timeout;
    do {
      if (await fn()) return;
      await sleep(25);
    } while (Date.now() < deadline);
    throw new Error('test condition did not become true before deadline');
  }

  async function sleepingMigration () {
    const state = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'nightscout-operator-migrations' AND wait_event = 'PgSleep'");
    return state.rows[0].n > 0;
  }

  before(async function () {
    const password = crypto.randomBytes(24).toString('hex');
    execFileSync('docker', ['run', '--rm', '--name', name, '-d', '-p', '127.0.0.1::5432',
      '-e', 'POSTGRES_USER=operator', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB=migrations', 'postgres:16'],
    { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
    owned = true;
    const port = docker(['port', name, '5432/tcp']).split(':').pop();
    server = 'postgres://operator:' + password + '@127.0.0.1:' + port + '/migrations';
    await eventually(async () => {
      assert.equal(docker(['inspect', '--format', '{{.State.Running}}', name]), 'true');
      try { docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'operator', '-d', 'migrations']); return true; } catch (error) {
        if (error.status !== 1 && error.status !== 2) throw error;
        return false;
      }
    });
    admin = new Client({ connectionString: server });
    await admin.connect();
  });

  after(async function () {
    try { for (const client of [...clients, admin]) if (client) await client.end(); } finally {
      if (owned) docker(['rm', '-f', '-v', name]);
    }
  });

  it('status/check are read-only even before the schema and ledger exist', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.sample (id integer);'));
    assert.deepEqual(await run('status', o), { current: false, applied: [], pending: ['0001_test'] });
    await assert.rejects(run('check', o), /schema is stale/);
    assert.equal((await observer.query("SELECT to_regnamespace('nightscout') AS schema")).rows[0].schema, null);
  });

  it('installs the baseline through the operator CLI as a role that is not a superuser, then finds it current', async function () {
    const { connectionString: superuser, observer } = await database();
    // What a managed PostgreSQL gives its administrator: no SUPERUSER. The baseline needs CREATEROLE, CREATE on
    // the database, BYPASSRLS and the ADMIN option on the two predefined roles it grants (0001_tenancy.sql).
    const password = crypto.randomBytes(12).toString('hex');
    await admin.query("CREATE ROLE installer LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS PASSWORD '" + password + "'");
    await admin.query('GRANT pg_use_reserved_connections, pg_read_all_stats TO installer WITH ADMIN OPTION');
    await admin.query('GRANT CREATE ON DATABASE ' + new URL(superuser).pathname.slice(1) + ' TO installer');
    const target = new URL(superuser);
    target.username = 'installer'; target.password = password;
    const connectionString = target.toString();
    const cli = action => spawnSync(process.execPath, ['bin/nightscout.js', 'migrate', action, '--backend', 'postgres',
      '--connection-env', 'NS_OPERATOR_TEST_URL', '--direct'], {
      cwd: require('node:path').resolve(__dirname, '..'),
      env: { ...process.env, NS_OPERATOR_TEST_URL: connectionString },
      encoding: 'utf8',
      timeout: 25000
    });
    const names = baseline().map(m => m.name);
    const stale = cli('status');
    assert.equal(stale.status, 1, stale.stderr);
    assert.deepEqual(JSON.parse(stale.stdout).pending, names);
    // Control: without BYPASSRLS the installer may not create the seal owner, and nothing is applied.
    const refused = cli('up');
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /MIG_FAILED/);
    assert.deepEqual(JSON.parse(cli('status').stdout).applied, []);
    await admin.query('ALTER ROLE installer BYPASSRLS');
    const applied = cli('up');
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).done, names);
    const again = cli('up');
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).done, []);
    const check = cli('check');
    assert.equal(check.status, 0, check.stderr);
    assert.doesNotMatch(stale.stdout + stale.stderr + applied.stdout + applied.stderr + check.stdout + check.stderr,
      /postgres:\/\/|password|127\.0\.0\.1/);
    // Objects belong to the NOLOGIN owners, never to the installer (C6(1)).
    const owners = await observer.query("SELECT DISTINCT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relnamespace = 'nightscout'::regnamespace AND relkind IN ('r','p','v') AND relname <> 'schema_migrations' ORDER BY 1");
    assert.deepEqual(owners.rows.map(r => r.owner), ['nightscout_devicestatus_owner', 'nightscout_owner']);
    assert.equal((await observer.query("SELECT rolsuper FROM pg_roles WHERE rolname = 'installer'")).rows[0].rolsuper, false);
  });

  it('does not silently inherit ambient application or PG connection configuration', async function () {
    const { connectionString } = await database();
    const variables = {
      DATABASE_URL: 'postgres://wrong:wrong@127.0.0.1:1/wrong',
      PGHOST: 'wrong.invalid', PGPORT: '1', PGUSER: 'wrong', PGPASSWORD: 'wrong', PGDATABASE: 'wrong',
      PGSSLMODE: 'require', PGSSLNEGOTIATION: 'direct', PGCLIENTENCODING: 'LATIN1',
      PGOPTIONS: '-c default_transaction_read_only=on'
    };
    const previous = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, variables);
      assert.equal((await run('up', opts(connectionString, files('CREATE TABLE nightscout.explicit (id integer);')))).current, true);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('serializes overlapping runners, commits exactly once and accepts current schema', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.events (id integer);',
      'INSERT INTO nightscout.events SELECT 1 FROM pg_sleep(0.5);'));
    const first = run('up', o);
    await eventually(sleepingMigration);
    const states = await Promise.all([first, run('up', o), run('up', o), run('up', o)]);
    assert.deepEqual(states.map(s => s.done.length).sort(), [0, 0, 0, 2]);
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM nightscout.events')).rows[0].n, 1);
    assert.equal((await observer.query('SELECT count(*)::int AS n FROM nightscout.schema_migrations')).rows[0].n, 2);
    assert.equal((await run('check', o)).current, true);
  });

  it('has a bounded lock wait and leaves the lock holder unaffected', async function () {
    const { connectionString } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.events AS SELECT 1 AS id FROM pg_sleep(0.5);'));
    const first = run('up', o);
    await eventually(sleepingMigration);
    await assert.rejects(run('up', { ...o, waitMs: 40 }), /lock deadline/);
    assert.equal((await first).current, true);
    assert.deepEqual((await run('up', o)).done, []);
  });

  it('rolls a failed file and its ledger row back together and resumes without rewriting prior history', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.good (id integer);',
      'CREATE TABLE nightscout.rolled_back (id integer); INSERT INTO nightscout.absent VALUES (1);'));
    await assert.rejects(run('up', o), /absent/);
    assert.equal((await observer.query("SELECT to_regclass('nightscout.rolled_back') AS t")).rows[0].t, null);
    assert.deepEqual((await run('status', o)).applied, ['0001_test']);
    const repaired = opts(connectionString, files('CREATE TABLE nightscout.good (id integer);', 'CREATE TABLE nightscout.rolled_back (id integer);'));
    assert.deepEqual((await run('up', repaired)).done, ['0002_test']);
  });

  it('refuses applied checksum drift and unknown history on both inspection and mutation', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.sample (id integer);'));
    await run('up', o);
    const drift = opts(connectionString, files('CREATE TABLE nightscout.sample (id bigint);'));
    for (const action of ['status', 'check', 'up']) await assert.rejects(run(action, drift), /checksum drift/);
    await observer.query('INSERT INTO nightscout.schema_migrations (name, checksum) VALUES ($1, $2)', ['9999_unknown', '0'.repeat(64)]);
    for (const action of ['status', 'check', 'up']) await assert.rejects(run(action, o), /unknown/);
  });

  it('refuses non-prefix ledger history instead of applying files out of order', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.first (id integer);', 'CREATE TABLE nightscout.second (id integer);'));
    await run('up', o);
    await observer.query('DELETE FROM nightscout.schema_migrations WHERE name = $1', ['0001_test']);
    await assert.rejects(run('check', o), /not a prefix/);
    await assert.rejects(run('up', o), /not a prefix/);
  });

  it('survives SIGKILL mid-file without committed DDL or ledger, then restarts', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.killed (id integer); INSERT INTO nightscout.killed SELECT 1 FROM pg_sleep(1);'));
    const script = "require('./lib/migrations/postgres').run('up', JSON.parse(process.env.NS_TEST_MIGRATION_OPTIONS)).then(() => process.exit(0), () => process.exit(1))";
    const child = spawn(process.execPath, ['-e', script], {
      cwd: require('node:path').resolve(__dirname, '..'),
      env: { ...process.env, NS_TEST_MIGRATION_OPTIONS: JSON.stringify(o) },
      stdio: 'ignore'
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    try {
      await eventually(sleepingMigration);
      child.kill('SIGKILL');
      assert.equal((await exited).signal, 'SIGKILL');
      await eventually(async () => !(await sleepingMigration()));
      assert.deepEqual((await run('status', o)).applied, []);
      assert.equal((await observer.query("SELECT to_regclass('nightscout.killed') AS t")).rows[0].t, null);
      assert.equal((await run('up', o)).current, true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  });

  it('lets a serving identity that reads the ledger check, and refuses its mutation attempt', async function () {
    const { connectionString, observer } = await database();
    const o = opts(connectionString, files('CREATE TABLE nightscout.sample (id integer);'));
    await run('up', o);
    const password = crypto.randomBytes(24).toString('hex');
    const role = 'reader_' + crypto.randomBytes(8).toString('hex');
    await observer.query('CREATE ROLE "' + role + '" LOGIN PASSWORD \'' + password + '\'');
    await observer.query('GRANT USAGE ON SCHEMA nightscout TO "' + role + '"');
    await observer.query('GRANT SELECT ON nightscout.schema_migrations TO "' + role + '"');
    const url = new URL(connectionString);
    url.username = role;
    url.password = password;
    const reader = { ...o, connectionString: url.toString() };
    assert.equal((await run('check', reader)).current, true);
    await assert.rejects(run('up', reader), /permission denied/);
    assert.equal((await run('check', reader)).current, true);
  });
});
