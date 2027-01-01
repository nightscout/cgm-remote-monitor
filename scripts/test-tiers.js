#!/usr/bin/env node

'use strict';

// The test tier map, tests/tiers.json: which tier each test file belongs to
// and how that tier is run. The npm test:* scripts run tiers through this
// file, scripts/test-select.js groups the files it selects by it, and
// `check` keeps the map, the test files and the source they cover in step.
//
//   node scripts/test-tiers.js run <tier[,tier...]> [--ci] [--grep <text>] [--needs <services>] [files... | -]
//   node scripts/test-tiers.js isolated <tier[,tier...]> --summary <file> [--jobs N] [--ci] [files...]
//   node scripts/test-tiers.js list [tier]
//   node scripts/test-tiers.js check
//
// `run` with no files runs the whole tier; `-` reads the file list from stdin
// (`test-select.js affected | test-tiers.js run integration -`). --ci uses
// tests/ci.test.env; otherwise TEST_ENV_FILE, then ./my.test.env, then
// tests/ci.test.env. --grep passes a test-title filter to mocha.
//
// `isolated` runs each selected test file in its own mocha process against its
// own MongoDB and PostgreSQL databases, created from the servers in
// NS_TEST_MONGO_ADMIN_URI (or CUSTOMCONNSTR_mongo) and NS_TEST_POSTGRES_ADMIN_URI
// and dropped afterwards (in place of the tier's safety check and clean-up
// files), --jobs files at a time, and writes a JSON summary of the per-file
// results.
//
// --needs postgres,mongo,vault runs the opt-in suites of the named tiers
// (`needs` in tests/tiers.json) against disposable services of those kinds:
// see scripts/test-needs.js. It also takes --only <text> (path contains text,
// repeatable), --list and --record <file>.
// TEST_SHUFFLE_SEED=<integer> runs each tier's files in a seeded random order
// (its first and last files stay in place); the seed is printed for replay.

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const MAP = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/tiers.json'), 'utf8'));

function globToRegExp (glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$');
}

// The opt-in suites: tests/tiers.json `needs`, file -> { flags, shared, own,
// vaultEnv, gate, note }, in file order.
function needsRows () {
  return Object.entries(MAP.needs || {}).map(([file, row]) => ({ file, flags: {}, shared: [], own: [], ...row }));
}

const TEST_FILE = globToRegExp(MAP.testFiles);
const TIER_NAMES = Object.keys(MAP.tiers);
const MATCHERS = {};
TIER_NAMES.forEach(name => {
  MATCHERS[name] = MAP.tiers[name].files.map(glob => ({ glob, re: globToRegExp(glob) }));
});

function tiersOf (file) {
  return TIER_NAMES.filter(name => MATCHERS[name].some(m => m.re.test(file)));
}

function tierOf (file) {
  const tiers = tiersOf(file);
  return tiers.length === 1 ? tiers[0] : undefined;
}

// Throws when git fails: an empty list would let a tier run nothing and pass
// (git refuses a checkout owned by another user, as in CI containers).
function listTestFiles () {
  const result = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'tests'], { cwd: ROOT, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('git ls-files tests: ' + result.stderr.trim());
  return result.stdout.split('\n').filter(f => TEST_FILE.test(f) && fs.existsSync(path.join(ROOT, f))).sort();
}

function envFile (ci) {
  if (ci) return './tests/ci.test.env';
  if (process.env.TEST_ENV_FILE) return process.env.TEST_ENV_FILE;
  return fs.existsSync(path.join(ROOT, 'my.test.env')) ? './my.test.env' : './tests/ci.test.env';
}

// Files outside the tests' require graph that still change every test in a
// tier: its root hooks, its `covers` list and, for tiers that read one, the
// env files.
function infraFiles (name) {
  const tier = MAP.tiers[name];
  const files = (tier.require || []).map(f => path.normalize(f)).concat(tier.covers || [], ['scripts/execution-reporter.js']);
  if (tier.env) files.push('tests/ci.test.env', 'my.test.env');
  return files;
}

// mulberry32: small seeded PRNG so a shuffled order or a sample can be
// replayed from its seed.
function prng (seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A seeded Fisher-Yates shuffle of a copy of list.
function shuffle (list, seed) {
  const random = prng(seed);
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
  }
  return out;
}

function shuffleSeed () {
  const value = process.env.TEST_SHUFFLE_SEED;
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value)) throw new Error('TEST_SHUFFLE_SEED must be a non-negative integer, not ' + JSON.stringify(value));
  return Number(value);
}

function bin (name) {
  return path.join(ROOT, 'node_modules', '.bin', name);
}

// Runs mocha with a tier's env file: bin/with-env.js where the repository has
// it (it replaces env-cmd), env-cmd otherwise.
function withEnv (file, args) {
  const loader = path.join(ROOT, 'bin', 'with-env.js');
  if (fs.existsSync(loader)) return [process.execPath, [loader, file, path.join(ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js')].concat(args)];
  return [bin('env-cmd'), ['-f', file, bin('mocha')].concat(args)];
}

function command (name, files, ci, seed, grep) {
  const tier = MAP.tiers[name];
  // A tier's first and last files run around any subset of it; they may
  // belong to another tier (the database safety check and clean-up).
  const first = tier.first || [];
  const last = tier.last || [];
  let body = files.filter(f => !first.includes(f) && !last.includes(f));
  if (seed !== undefined) body = shuffle(body, seed);
  const args = ['--fail-zero', '--reporter', './scripts/execution-reporter.js', '--timeout', String(tier.timeout)];
  (tier.require || []).forEach(r => args.push('--require', r));
  if (tier.exit) args.push('--exit');
  if (tier.parallel) args.push('--parallel', '--jobs', String(tier.parallel));
  if (grep) args.push('--grep', grep);
  const ordered = first.concat(body, last).map(f => './' + f);
  if (tier.env) return withEnv(envFile(ci), args.concat(ordered));
  return [bin('mocha'), args.concat(ordered)];
}

// Mocha arguments for an opt-in run: the tier's settings without its first and
// last files, which guard a database the operator owns.
function optInArgs (name, files, grep) {
  const tier = MAP.tiers[name];
  const args = ['--fail-zero', '--reporter', './scripts/execution-reporter.js', '--timeout', String(tier.timeout)];
  (tier.require || []).forEach(r => args.push('--require', r));
  if (tier.exit) args.push('--exit');
  if (grep) args.push('--grep', grep);
  return args.concat(files.map(f => './' + f));
}

function isolatedConfig (argv) {
  const options = { jobs: 2, summary: null, files: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--jobs') options.jobs = Number(argv[++i]);
    else if (argv[i] === '--summary') options.summary = argv[++i];
    else options.files.push(argv[i]);
  }
  if (!Number.isInteger(options.jobs) || options.jobs < 1 || options.jobs > 32) throw new Error('--jobs must be an integer from 1 to 32');
  if (!options.summary) throw new Error('--summary is required');
  return options;
}

function databaseUrl (source, name) {
  const url = new URL(source);
  url.pathname = '/' + name;
  return url.toString();
}

async function isolatedDatabases (label) {
  const postgresAdmin = process.env.NS_TEST_POSTGRES_ADMIN_URI;
  const mongoAdmin = process.env.NS_TEST_MONGO_ADMIN_URI || process.env.CUSTOMCONNSTR_mongo;
  if (!mongoAdmin) {
    throw new Error('isolated mode needs injected NS_TEST_MONGO_ADMIN_URI (or CUSTOMCONNSTR_mongo); PostgreSQL is optional, and without NS_TEST_POSTGRES_ADMIN_URI the files that need it are not run');
  }
  const suffix = crypto.createHash('sha256').update(label + process.pid + crypto.randomBytes(8).toString('hex')).digest('hex').slice(0, 16);
  const pgName = 'nightscout_test_' + suffix;
  const mongoName = 'nightscout_test_' + suffix;
  const { MongoClient } = require('mongodb');
  const mongo = new MongoClient(mongoAdmin);
  if (postgresAdmin) {
    const { Client } = require('pg');
    const pg = new Client({ connectionString: postgresAdmin });
    await pg.connect();
    try { await pg.query('CREATE DATABASE "' + pgName + '"'); } finally { await pg.end(); }
  }
  const cleanup = async () => {
    const errors = [];
    try { await mongo.db(mongoName).dropDatabase(); } catch (error) { errors.push('MongoDB: ' + error.message); }
    try { await mongo.close(); } catch (error) { errors.push('MongoDB close: ' + error.message); }
    if (postgresAdmin) {
      const { Client } = require('pg');
      const admin = new Client({ connectionString: postgresAdmin });
      try {
        await admin.connect();
        await admin.query('DROP DATABASE IF EXISTS "' + pgName + '" WITH (FORCE)');
      } catch (error) { errors.push('PostgreSQL: ' + error.message); } finally { try { await admin.end(); } catch (_) {} }
    }
    return errors;
  };
  try { await mongo.connect(); } catch (error) { await cleanup(); throw error; }
  return {
    env: {
      ...(postgresAdmin ? { NS_TEST_POSTGRES_ADMIN_URI: databaseUrl(postgresAdmin, pgName) } : {}),
      NS_TEST_MONGO_ADMIN_URI: databaseUrl(mongoAdmin, mongoName),
      CUSTOMCONNSTR_mongo: databaseUrl(mongoAdmin, mongoName),
      MONGODB_URI: databaseUrl(mongoAdmin, mongoName)
    },
    cleanup
  };
}

function isolatedMocha (name, file, ci, executionJson, databaseEnv) {
  const tier = MAP.tiers[name];
  const args = ['--fail-zero', '--reporter', './scripts/execution-reporter.js', '--timeout', String(tier.timeout)];
  (tier.require || []).forEach(r => args.push('--require', r));
  if (tier.exit) args.push('--exit');
  // The tier's support files are not run here. Each boots a server inside a
  // 10 s hook: the safety check (`first`) to confirm a shared database is a
  // small test database, the clean-up (`last`) to wipe it. This runner creates
  // the file's own empty nightscout_test_* databases and drops them afterwards
  // (isolatedDatabases), which answers both; under --jobs those boots on a new
  // database could outlast their hooks and fail a file whose own tests passed.
  args.push('./' + file);
  let env = { ...process.env };
  if (tier.env) {
    const parseEnv = require('../bin/with-env');
    env = { ...env, ...parseEnv(fs.readFileSync(path.resolve(ROOT, envFile(ci)), 'utf8')) };
  }
  Object.assign(env, databaseEnv, { NS_TEST_EXECUTION_JSON: executionJson, NS_TEST_ISOLATED_FILE: file });
  return [process.execPath, [path.join(ROOT, 'node_modules/mocha/bin/mocha.js'), ...args], env];
}

function spawnResult (executable, args, env, log) {
  return new Promise(resolve => {
    const output = fs.openSync(log, 'w');
    const child = spawn(executable, args, { cwd: ROOT, env, stdio: ['ignore', output, output] });
    child.once('error', error => { fs.closeSync(output); resolve({ status: 1, error: error.message }); });
    child.once('exit', (code, signal) => { fs.closeSync(output); resolve({ status: code === 0 ? 0 : (code || 1), signal }); });
  });
}

async function isolated (names, requested, ci, options) {
  if (!validateTiers(names)) return 2;
  const all = listTestFiles();
  const support = new Set(names.flatMap(name => [].concat(MAP.tiers[name].first || [], MAP.tiers[name].last || [])));
  const files = (requested.length ? requested : all.filter(file => names.includes(tierOf(file))))
    .map(f => path.relative(ROOT, path.resolve(f)).split(path.sep).join('/'));
  const problems = [];
  files.forEach(file => {
    if (!all.includes(file)) problems.push('unknown test file: ' + file);
    else if (!names.includes(tierOf(file))) problems.push(file + ' does not belong to a requested tier');
    else if (requested.length && support.has(file)) problems.push(file + ' is tier support and runs around each selected test file');
  });
  if (problems.length) { problems.forEach(p => console.error('# ' + p)); return 2; }
  let units = files.filter(file => names.includes(tierOf(file)) && !support.has(file));
  // Without a PostgreSQL server a single-site contributor needs only MongoDB: the
  // files tests/tiers.json `needs` lists as using PostgreSQL are left out, as
  // `run` leaves out every `needs` file unless --needs asks for it.
  if (!process.env.NS_TEST_POSTGRES_ADMIN_URI) {
    const withPostgres = new Set(needsRows().filter(row => row.shared.concat(row.own).includes('postgres')).map(row => row.file));
    const left = units.filter(file => withPostgres.has(file));
    if (left.length) console.error('# isolated: NS_TEST_POSTGRES_ADMIN_URI not set; ' + left.length + ' file(s) that need PostgreSQL not run');
    units = units.filter(file => !withPostgres.has(file));
  }
  if (!units.length) { console.error('# isolated mode selected no test files'); return 2; }
  const summaryPath = path.resolve(options.summary);
  const outputDir = summaryPath + '.files';
  fs.mkdirSync(outputDir, { recursive: true });
  const results = new Array(units.length);
  let cursor = 0;
  async function worker () {
    while (cursor < units.length) {
      const index = cursor++, file = units[index], tier = tierOf(file);
      const executionJson = path.join(outputDir, index + '.json'), log = path.join(outputDir, index + '.log');
      const started = new Date().toISOString();
      let databases, run = { status: 1 }, cleanupErrors = [];
      try {
        databases = await isolatedDatabases(file);
        const cmd = isolatedMocha(tier, file, ci, executionJson, databases.env);
        run = await spawnResult(cmd[0], cmd[1], cmd[2], log);
      } catch (error) { run.error = error.message; }
      finally { if (databases) cleanupErrors = await databases.cleanup(); }
      let measured = {};
      try { measured = JSON.parse(fs.readFileSync(executionJson, 'utf8')); } catch (_) {}
      results[index] = { file, tier, status: run.status ? 'fail' : 'pass', exitCode: run.status, signal: run.signal,
        passes: measured.passes || 0, failures: measured.failures || 0, pending: measured.pending || 0,
        failingTests: measured.failingTests || [], supportFailures: measured.supportFailures || [], executionFailures: measured.executionFailures || 0,
        error: run.error, cleanupErrors, startedAt: started, finishedAt: new Date().toISOString(), log };
      console.error('# isolated ' + (index + 1) + '/' + units.length + ' ' + file + ': ' + results[index].status);
    }
  }
  await Promise.all(Array.from({ length: Math.min(options.jobs, units.length) }, worker));
  const totals = results.reduce((out, row) => { out.files++; out[row.status]++; out.passes += row.passes; out.failures += row.failures; out.pending += row.pending; return out; }, { files: 0, pass: 0, fail: 0, passes: 0, failures: 0, pending: 0 });
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  fs.writeFileSync(summaryPath, JSON.stringify({ version: 1, sourceCommit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim(),
    supportFilesExcludedFromCounts: [...support], totals, files: results }, null, 2) + '\n');
  console.error('# isolated summary ' + summaryPath + ': ' + JSON.stringify(totals));
  return totals.fail ? 1 : 0;
}

// Share tier-name validation with the selection CLI before it samples files.
function validateTiers (names) {
  const unknown = names.filter(name => !TIER_NAMES.includes(name));
  if (!names.length || unknown.length) {
    console.error('# unknown test tier: ' + (unknown.length ? unknown.map(name => name || '(empty)').join(', ') : '(none)') +
      '; expected ' + TIER_NAMES.join(', '));
    return false;
  }
  return true;
}

// Runs each named tier in map order; with files, only those files (plus the
// tier's first and last files). Returns the first non-zero exit status.
function run (names, files, ci, grep) {
  if (!validateTiers(names)) return 2;
  let seed, all;
  try {
    seed = shuffleSeed();
    all = listTestFiles();
  } catch (err) {
    console.error('# ' + err.message);
    return 2;
  }
  const known = new Set(all);
  const problems = [];
  // Validate the complete request before starting any tier. A mixed valid and
  // invalid selection must not run a partial suite and report success.
  (files || []).forEach(file => {
    if (!known.has(file)) problems.push('unknown test file: ' + file);
    else if (!tierOf(file)) problems.push('test file must belong to exactly one tier: ' + file);
    else if (!names.includes(tierOf(file))) problems.push(file + ' belongs to tier ' + tierOf(file) + ', not a requested tier');
  });
  // A whole tier that matches no files ran nothing; that is a failure, not a
  // pass. (With explicit files, tiers they do not touch are skipped.)
  if (!files) {
    names.filter(name => !all.some(f => tierOf(f) === name)).forEach(name => {
      problems.push('tier ' + name + ' matches no test files');
    });
  }
  if (problems.length) {
    problems.forEach(problem => console.error('# ' + problem));
    return 2;
  }
  let status = 0;
  TIER_NAMES.filter(name => names.includes(name)).forEach(name => {
    const members = (files ? files : all).filter(f => tierOf(f) === name);
    if (!members.length) return;
    const cmd = command(name, members, ci, seed, grep);
    console.error('# ' + name + ': ' + members.length + ' test files' +
      (seed === undefined ? '' : ', shuffled; replay with TEST_SHUFFLE_SEED=' + seed));
    const result = spawnSync(cmd[0], cmd[1], { cwd: ROOT, stdio: 'inherit' });
    if (result.status !== 0 && !status) status = result.status || 1;
  });
  return status;
}

// Every test file in exactly one tier, every glob matching a file, and every
// test reaching some non-test file through the require graph, declaring what
// it covers with a `// covers:` line, or in a tier with a `covers` list, so
// that test-select.js can find it from a change.
function check () {
  const { repoFiles, referencesOf } = require('./test-select');
  const problems = [];
  const tests = listTestFiles();

  tests.forEach(f => {
    const tiers = tiersOf(f);
    if (tiers.length === 0) problems.push(f + ': in no tier; add it to tests/tiers.json');
    if (tiers.length > 1) problems.push(f + ': in more than one tier (' + tiers.join(', ') + ')');
  });
  TIER_NAMES.forEach(name => {
    MATCHERS[name].forEach(m => {
      if (!tests.some(f => m.re.test(f))) problems.push('tests/tiers.json ' + name + ': "' + m.glob + '" matches no test file');
    });
    [].concat(MAP.tiers[name].first || [], MAP.tiers[name].last || []).forEach(f => {
      if (!tests.includes(f)) problems.push('tests/tiers.json ' + name + ': first/last file ' + f + ' is not a test file');
    });
  });

  const files = repoFiles();
  const known = new Set(files);
  const refs = new Map();
  const refsOf = f => {
    if (!refs.has(f)) refs.set(f, /\.m?js$/.test(f) ? referencesOf(f, known) : new Set());
    return refs.get(f);
  };
  tests.forEach(t => {
    const tier = MAP.tiers[tierOf(t)];
    const declared = [];
    const coversRe = /\/\/\s*covers:\s*(.+)$/gm;
    let m;
    while ((m = coversRe.exec(fs.readFileSync(path.join(ROOT, t), 'utf8')))) {
      m[1].split(',').map(p => p.trim()).forEach(p => {
        if (known.has(p)) declared.push(p);
        else problems.push(t + ': covers ' + p + ', which is not a file in the repository');
      });
    }
    if (declared.length || (tier && tier.covers)) return;
    const seen = new Set([t]);
    const queue = [t];
    let reaches = false;
    while (queue.length && !reaches) {
      refsOf(queue.shift()).forEach(next => {
        if (seen.has(next)) return;
        seen.add(next);
        if (!next.startsWith('tests/')) reaches = true;
        else queue.push(next);
      });
    }
    if (!reaches) problems.push(t + ': reaches no source file; add a `// covers: <path>` line naming what it tests');
  });

  problems.forEach(p => console.error(p));
  console.error('# ' + tests.length + ' test files, ' + TIER_NAMES.length + ' tiers: ' + (problems.length ? problems.length + ' problems' : 'ok'));
  return problems.length ? 1 : 0;
}

module.exports = { MAP, TIER_NAMES, tierOf, tiersOf, listTestFiles, infraFiles, validateTiers, shuffle, command, run,
  isolatedConfig, databaseUrl, isolatedMocha, needsRows, optInArgs };

// Options that take a value; --ci and --list are switches.
const VALUED = ['--grep', '--needs', '--only', '--record'];

function parseRun (argv) {
  const options = { ci: false, list: false, grep: null, needs: null, only: [], record: null, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ci') options.ci = true;
    else if (arg === '--list') options.list = true;
    else if (VALUED.includes(arg)) {
      if (i + 1 >= argv.length) throw new Error(arg + ' needs a value');
      const value = argv[++i];
      if (arg === '--only') options.only.push(value);
      else if (arg === '--needs') options.needs = new Set(value.split(',').filter(Boolean));
      else options[arg.slice(2)] = arg === '--record' ? path.resolve(value) : value;
    } else options.rest.push(arg);
  }
  return options;
}

const relative = f => path.relative(ROOT, path.resolve(f)).split(path.sep).join('/');

if (require.main === module) {
  const argv = process.argv.slice(2);
  const cmd = argv.shift();
  const ci = argv.includes('--ci');
  const rest = argv.filter(a => a !== '--ci');
  if (cmd === 'run' && rest.length) {
    let options;
    try { options = parseRun(argv); } catch (error) { console.error('# ' + error.message); process.exit(2); }
    const [tierList, ...given] = options.rest;
    if (!tierList) { console.error('# run needs a tier'); process.exit(2); }
    const names = tierList.split(',');
    const listed = given.length === 1 && given[0] === '-'
      ? fs.readFileSync(0, 'utf8').split('\n').map(f => f.trim()).filter(Boolean)
      : given;
    if (given.length === 1 && given[0] === '-' && !listed.length) { console.error('# the file list on stdin is empty; nothing to run'); process.exit(2); }
    const files = listed.length ? listed.map(relative) : null;
    if (options.needs) {
      if (!validateTiers(names)) process.exit(2);
      require('./test-needs').runNeeds({ names, needs: options.needs, only: options.only, files, grep: options.grep,
        list: options.list, record: options.record }).then(status => { process.exitCode = status; }, error => { console.error('# ' + error.stack); process.exitCode = 2; });
    } else {
      process.exit(run(names, files, options.ci, options.grep));
    }
  } else if (cmd === 'isolated' && rest.length) {
    let options;
    try { options = isolatedConfig(rest.slice(1)); } catch (error) { console.error('# ' + error.message); process.exit(2); }
    isolated(rest[0].split(','), options.files, ci, options).then(status => { process.exitCode = status; }, error => { console.error('# ' + error.message); process.exitCode = 2; });
  } else if (cmd === 'list') {
    if (rest.length && !validateTiers([rest[0]])) process.exit(2);
    listTestFiles().filter(f => !rest[0] || tierOf(f) === rest[0]).forEach(f => console.log(f));
  } else if (cmd === 'check') {
    process.exit(check());
  } else {
    console.error('usage: test-tiers.js run <tier[,tier...]> [--ci] [--grep text] [--needs services [--only text] [--list] [--record file]] [files... | -] | isolated <tier[,tier...]> --summary FILE [--jobs N] [--ci] [files...] | list [tier] | check');
    process.exit(2);
  }
}
