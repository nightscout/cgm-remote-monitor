'use strict';

// `test-tiers.js run <tiers> --needs <services>`: runs the opt-in suites of the
// named tiers (tests/tiers.json `needs`) against disposable services. The
// suites stay pending in the tier until an environment flag, a PostgreSQL
// admin URI, a MongoDB URI or a Vault address enables them
// (docs/multitenant-test-corpus.md holds the inventory as a table).
//
// A `needs` row names the flags the suite reads (`flags`), the services this
// script provides for it (`shared`: postgres sets NS_TEST_POSTGRES_ADMIN_URI,
// mongo sets CUSTOMCONNSTR_mongo, vault sets the `vaultEnv` pair), the
// containers the suite starts itself (`own`) and, when it is not the usual
// pending report, how it reports when disabled (`gate`). `--needs` lists the
// services to provide; a suite is selected when everything it shares is
// listed (a suite that provisions all its own containers is always selected).
//
// Unless NS_TEST_POSTGRES_ADMIN_URI is already set, one disposable PostgreSQL 16
// container is started for the suites that share an admin URI; one disposable
// MongoDB when a selected suite opens CUSTOMCONNSTR_mongo and the caller has
// not set it, and one disposable Vault dev server when a selected suite reads
// a Vault address from the environment. Every container runs on a random
// loopback port with generated credentials that live only in the child's
// environment; the script removes exactly the containers and anonymous volumes
// it created, by recorded id, and verifies they are gone. Exit status: 0 when
// every selected suite passed and at least one test ran; 1 on a failing test,
// zero passing tests or an unverifiable teardown; 2 on usage, inventory or
// provisioning errors.

const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const tiers = require('./test-tiers');
const parseEnv = require('../bin/with-env');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, 'tests/ci.test.env');
const LABEL = 'ns.multitenant.run';
const POSTGRES_DATABASE = 'nightscout_multitenant_test';
const SERVICES = ['postgres', 'mongo', 'vault'];
const IMAGES = {
  postgres: process.env.NS_MULTITENANT_POSTGRES_IMAGE || 'postgres:16',
  mongo: process.env.NS_MULTITENANT_MONGO_IMAGE || 'mongo:8.0',
  // The digest the suites pin for their own Vault containers.
  vault: process.env.NS_MULTITENANT_VAULT_IMAGE ||
    'hashicorp/vault@sha256:962a92876e168d68eaaa24b0b8b49bbce1cb63024060a67bba95cd158a366fc2'
};

// The corpus. `flags` are set in the child's environment; `shared` names the

function log (message) {
  console.error('# multitenant: ' + message);
}

function docker (args, options) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, ...options }).trim();
}

function dockerFails (args) {
  try { docker(args); return false; } catch (error) { return error; }
}

async function until (probe, what, ms = 60000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { if (await probe()) return; } catch (error) { last = error; }
    await delay(250);
  }
  throw new Error(what + ' not ready after ' + ms + ' ms' + (last ? ': ' + last.message : ''));
}

function publishedPort (id, port) {
  const line = docker(['port', id, port + '/tcp']).split('\n')[0];
  const value = Number(line.split(':').pop());
  if (!Number.isInteger(value) || value <= 0) throw new Error('docker port ' + id + ' ' + port + ': ' + JSON.stringify(line));
  return value;
}

// Starts a container, records its id and anonymous volume ids, and returns
// the record. Secrets reach docker only through `-e NAME` (value from env).
function start (run, kind, { image, options = [], command = [], env = {} }) {
  const id = docker(['run', '--detach', '--label', LABEL + '=' + run.id, ...options, image, ...command],
    { env: { ...process.env, ...env } });
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('docker run ' + kind + ' returned ' + JSON.stringify(id));
  const volumes = docker(['inspect', '--format', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', id])
    .split(' ').filter(Boolean);
  const record = { kind, id, volumes, image };
  run.created.push(record);
  log('started ' + kind + ' container ' + id + (volumes.length ? ' with anonymous volumes ' + volumes.join(', ') : ''));
  return record;
}

async function provisionPostgres (run) {
  const password = crypto.randomBytes(24).toString('hex');
  const record = start(run, 'postgres', { image: IMAGES.postgres,
    options: ['--publish', '127.0.0.1::5432', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB'],
    env: { POSTGRES_PASSWORD: password, POSTGRES_DB: POSTGRES_DATABASE } });
  // The container's init pass starts a socket-only server and restarts; wait
  // for the TCP listener and for a real session, the way the fixtures do.
  const port = publishedPort(record.id, 5432);
  const uri = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/' + POSTGRES_DATABASE;
  await until(() => !dockerFails(['exec', record.id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', POSTGRES_DATABASE]), 'postgres');
  await until(() => reachablePostgres(uri).then(() => true), 'postgres session');
  log('postgres ready on 127.0.0.1:' + port);
  return uri;
}

async function reachablePostgres (uri) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: uri, connectionTimeoutMillis: 3000 });
  try { await client.connect(); await client.query('SELECT 1'); } finally { await client.end().catch(() => {}); }
}

async function reachableMongo (uri) {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
  try { await client.connect(); await client.db().admin().ping(); } finally { await client.close().catch(() => {}); }
}

async function provisionMongo (run) {
  const record = start(run, 'mongo', { image: IMAGES.mongo,
    options: ['--publish', '127.0.0.1::27017', '--ulimit', 'nofile=64000:64000'] });
  const port = publishedPort(record.id, 27017);
  const uri = 'mongodb://127.0.0.1:' + port + '/multitenant_test';
  await until(() => reachableMongo(uri).then(() => true), 'mongo');
  log('mongo ready on 127.0.0.1:' + port);
  return uri;
}

async function provisionVault (run) {
  const token = crypto.randomBytes(32).toString('hex');
  const record = start(run, 'vault', { image: IMAGES.vault,
    options: ['--publish', '127.0.0.1::8200', '--env', 'VAULT_DEV_ROOT_TOKEN_ID'],
    command: ['server', '-dev', '-dev-listen-address=0.0.0.0:8200'], env: { VAULT_DEV_ROOT_TOKEN_ID: token } });
  const port = publishedPort(record.id, 8200);
  const address = 'http://127.0.0.1:' + port;
  await until(async () => {
    const response = await fetch(address + '/v1/sys/health', { signal: AbortSignal.timeout(1000) });
    await response.body.cancel();
    return response.ok;
  }, 'vault');
  log('vault ready on 127.0.0.1:' + port);
  return { address, token };
}

// Removes what this run created, by id, and verifies each container and
// volume is gone. Returns the list of anything still present.
function teardown (run) {
  const remaining = [];
  for (const record of run.created.slice().reverse()) {
    const failed = dockerFails(['rm', '--force', '--volumes', record.id]);
    if (failed && !/No such container/i.test(String(failed.stderr))) log('docker rm ' + record.id + ': ' + String(failed.stderr).trim());
    const present = [];
    if (!dockerFails(['inspect', '--type', 'container', record.id])) present.push('container ' + record.id);
    for (const volume of record.volumes) if (!dockerFails(['volume', 'inspect', volume])) present.push('volume ' + volume);
    remaining.push(...present);
    run.removed.push({ kind: record.kind, id: record.id, volumes: record.volumes, verifiedAbsent: !present.length });
    log('removed ' + record.kind + ' ' + record.id + (present.length ? ', STILL PRESENT: ' + present.join(', ') : ', container and volumes verified absent'));
  }
  return remaining;
}

// The needs rows the options select, in tests/tiers.json order.
function select ({ names, needs, only = [], files = null }) {
  return tiers.needsRows().filter(row => names.includes(tiers.tierOf(row.file)) &&
    row.shared.every(service => needs.has(service)) &&
    (!only.length || only.some(text => row.file.includes(text))) &&
    (!files || files.includes(row.file)));
}

function list (suites) {
  for (const suite of suites) {
    const flags = Object.entries(suite.flags || {}).map(([k, v]) => k + '=' + v).join(' ') || (suite.shared.includes('postgres') ? '(admin URI only)' : '(none)');
    const provided = suite.shared.length ? suite.shared.join('+') : 'none';
    const own = suite.own.length ? suite.own.join('+') : 'none';
    console.log(suite.file + '\n  flags: ' + flags + '\n  provided by the script: ' + provided +
      '; starts its own: ' + own + '; disabled: ' + (suite.gate || 'pending opt-in') + (suite.note ? '\n  note: ' + suite.note : ''));
  }
  console.log('# ' + suites.length + ' opt-in suites (' + tiers.needsRows().length + ' in tests/tiers.json needs); ' +
    suites.filter(s => s.own.length).length + ' start their own containers');
}

function runMocha (name, files, grep, env, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'node_modules/mocha/bin/mocha.js'), ...tiers.optInArgs(name, files, grep)],
      { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
    signal.child = child;
    child.on('error', reject);
    child.on('exit', (code, sig) => {
      // The Spec epilogue: "  N passing (time)", "  N pending", "  N failing".
      const counts = { passing: 0, pending: 0, failing: 0 };
      for (const line of output.split('\n')) {
        const m = /^\s*(\d+) (passing|pending|failing)\b/.exec(line);
        if (m) counts[m[2]] = Number(m[1]);
      }
      resolve({ status: code === null ? 1 : code, signal: sig, ...counts });
    });
  });
}

function recommissionSelection (suites, env, readHead = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()) {
  if (!suites.some(suite => suite.flags?.NS_TENANT_RECOMMISSION_PG_VAULT_TEST === '1')) return null;
  const head = readHead();
  const requested = env.NS_TENANT_RECOMMISSION_SOURCE_COMMIT;
  if (!/^[a-f0-9]{40}$/.test(head) || (requested !== undefined && requested !== head)) {
    throw new Error('RECOMMISSION_SOURCE_COMMIT_MISMATCH');
  }
  return head;
}


// options: { names: [tier], needs: Set(service), only: [text], files: [path]|null,
// grep: string|null, list: bool, record: path|null }
async function runNeeds (options) {
  const { names, needs, grep = null } = options;
  const unknown = [...needs].filter(service => !SERVICES.includes(service));
  if (unknown.length) {
    log('unknown service in --needs: ' + unknown.join(', ') + '; expected ' + SERVICES.join(', '));
    return 2;
  }
  const problems = require('./test-opt-in-check').checkInventory();
  if (problems.length) {
    problems.forEach(p => log(p));
    return 2;
  }
  const suites = select(options);
  if (options.list) { list(suites); return 0; }
  if (!suites.length) {
    log('no opt-in suite matches the selection (--needs ' + [...needs].join(',') + (options.only.length ? ', --only ' + options.only.join(',') : '') + '); nothing ran');
    return 2;
  }
  const recommission = recommissionSelection(suites, process.env);
  if (dockerFails(['version', '--format', '{{.Server.Version}}'])) {
    log('docker is not available; every suite in the corpus needs it');
    return 2;
  }

  const provided = new Set(suites.flatMap(suite => suite.shared));
  const run = { id: crypto.randomBytes(6).toString('hex'), startedAt: new Date().toISOString(), suites: suites.map(s => s.file),
    created: [], removed: [], env: {} };
  const env = { ...process.env, ...parseEnv(fs.readFileSync(ENV_FILE, 'utf8')) };
  // Nothing in this run may reach a MongoDB the caller did not name: the env
  // file's default points at whatever listens on 127.0.0.1:27017.
  delete env.CUSTOMCONNSTR_mongo;
  // The CI jobs run every tier under TZ=UTC; the corpus runs the same way
  // wherever the machine's zone points, so a zone-dependent suite fails
  // the same way locally as it would in CI.
  env.TZ = 'UTC';
  if (recommission) env.NS_TENANT_RECOMMISSION_SOURCE_COMMIT = recommission;
  for (const suite of suites) Object.assign(env, suite.flags);

  const signal = { child: null };
  let interrupted = null;
  const onSignal = name => { interrupted = name; if (signal.child) signal.child.kill('SIGTERM'); };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  let status = 2;
  try {
    if (provided.has('postgres')) {
      if (process.env.NS_TEST_POSTGRES_ADMIN_URI) {
        try { await reachablePostgres(process.env.NS_TEST_POSTGRES_ADMIN_URI); } catch (error) {
          log('NS_TEST_POSTGRES_ADMIN_URI is set but no PostgreSQL session could be opened on it (' + error.message + '); nothing ran');
          return 2;
        }
        run.env.NS_TEST_POSTGRES_ADMIN_URI = 'caller-provided';
        log('using the caller\'s NS_TEST_POSTGRES_ADMIN_URI (no PostgreSQL container started)');
      } else {
        env.NS_TEST_POSTGRES_ADMIN_URI = await provisionPostgres(run);
        run.env.NS_TEST_POSTGRES_ADMIN_URI = 'disposable';
      }
    }
    if (provided.has('mongo')) {
      if (process.env.CUSTOMCONNSTR_mongo) {
        try { await reachableMongo(process.env.CUSTOMCONNSTR_mongo); } catch (error) {
          log('CUSTOMCONNSTR_mongo is set but no MongoDB answered on it (' + error.message + '); nothing ran');
          return 2;
        }
        env.CUSTOMCONNSTR_mongo = process.env.CUSTOMCONNSTR_mongo;
        run.env.CUSTOMCONNSTR_mongo = 'caller-provided';
        log('using the caller\'s CUSTOMCONNSTR_mongo (no MongoDB container started)');
      } else {
        env.CUSTOMCONNSTR_mongo = await provisionMongo(run);
        run.env.CUSTOMCONNSTR_mongo = 'disposable';
        if (!env.NS_TEST_MONGO_ADMIN_URI) env.NS_TEST_MONGO_ADMIN_URI = env.CUSTOMCONNSTR_mongo;
      }
    }
    if (provided.has('vault')) {
      const vault = await provisionVault(run);
      for (const suite of suites) {
        if (!suite.vaultEnv) continue;
        env[suite.vaultEnv.address] = vault.address;
        env[suite.vaultEnv.token] = vault.token;
        run.env[suite.vaultEnv.address] = 'disposable';
      }
    }
    if (interrupted) throw new Error('interrupted by ' + interrupted + ' during provisioning');

    log('running ' + suites.length + ' suites with ' + Object.keys(env).filter(k => /^NS_/.test(k)).sort().join(' '));
    // One mocha process per tier, with that tier's settings. The tier's first
    // and last files (the shared-database safety gate and its clean-up) guard
    // a database the operator owns; this run's databases are created and
    // destroyed here, so they do not run.
    const result = { status: 0, passing: 0, pending: 0, failing: 0 };
    for (const name of tiers.TIER_NAMES.filter(n => names.includes(n))) {
      const files = suites.filter(s => tiers.tierOf(s.file) === name).map(s => s.file);
      if (!files.length || interrupted) continue;
      const part = await runMocha(name, files, grep, env, signal);
      result.status = result.status || part.status;
      for (const k of ['passing', 'pending', 'failing']) result[k] += part[k];
    }
    run.result = result;
    if (interrupted) {
      log('interrupted by ' + interrupted);
      status = 1;
    } else if (result.status !== 0) {
      log('mocha exited ' + result.status + ' (' + result.passing + ' passing, ' + result.pending + ' pending, ' + result.failing + ' failing)');
      status = 1;
    } else if (!result.passing) {
      log('zero tests passed (' + result.pending + ' pending); a run that executes nothing is not green');
      status = 1;
    } else {
      log(result.passing + ' passing, ' + result.pending + ' pending, ' + result.failing + ' failing');
      status = 0;
    }
  } catch (error) {
    log(error.message);
    status = 2;
  } finally {
    const remaining = teardown(run);
    run.finishedAt = new Date().toISOString();
    run.remaining = remaining;
    if (remaining.length) {
      log('teardown could not verify absence of: ' + remaining.join(', ') + ' (docker ps -a --filter label=' + LABEL + '=' + run.id + ')');
      if (status === 0) status = 1;
    } else if (run.created.length) {
      log('every container and volume this run created is verified absent');
    }
    if (options.record) {
      fs.writeFileSync(options.record, JSON.stringify({ ...run, status }, null, 2) + '\n');
      log('run record written to ' + options.record);
    }
  }
  return status;
}

module.exports = { SERVICES, select, recommissionSelection, runNeeds };
