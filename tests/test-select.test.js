'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {referencesOf, repoFiles, reverseGraph} = require('../scripts/test-select');
const tiers = require('../scripts/test-tiers');

describe('Cut 2 test-selection graph', function () {
  const known = new Set(repoFiles());

  it('connects built-bundle tests to every page entry', function () {
    const refs = referencesOf('tests/browser/bundle.test.js', known);
    for (const entry of ['bundle.source', 'bundle.clocks.source', 'bundle.reports.source',
      'bundle.admin.source', 'bundle.profile.source', 'bundle.food.source']) {
      assert.ok(refs.has('bundle/' + entry + '.js'), 'Missing entry: ' + entry);
    }
  });

  it('keeps the narrowed D3 module connected to its browser consumer', function () {
    const refs = referencesOf('lib/client/index.js', known);
    assert.ok(refs.has('lib/d3.mjs'));
    const graph = reverseGraph(['lib/d3.mjs', 'lib/client/index.js']);
    assert.ok(graph.get('lib/d3.mjs').has('lib/client/index.js'));
  });

  it('finds a report change through its dedicated entry and a built-bundle test', function () {
    const graph = reverseGraph(repoFiles());
    const pending = ['lib/report/reportclient.js'], reached = new Set(pending);
    while (pending.length) {
      for (const file of graph.get(pending.shift()) || []) {
        if (!reached.has(file)) {reached.add(file); pending.push(file);}
      }
    }
    assert.ok(reached.has('bundle/bundle.reports.source.js'));
    assert.ok(reached.has('tests/browser/bundle.test.js'));
  });
});

describe('Test selection CLI validation', function () {
  this.timeout(15000);
  const root = path.resolve(__dirname, '..');
  const coreFile = 'tests/client-core/careportal-duration.test.js';
  const missing = 'tests/does-not-exist.test.js';
  function cli(script, args, input) {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
      cwd: root, encoding: 'utf8', input, timeout: 5000
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
  }

  for (const [name, script, args, expected, input] of [
    ['unknown tier', 'test-tiers.js', ['run', 'unti'], /unknown test tier.*unti/],
    ['mixed valid and unknown tiers', 'test-tiers.js', ['run', 'core,unti', coreFile], /unknown test tier.*unti/],
    ['missing explicit file', 'test-tiers.js', ['run', 'core', missing], /unknown test file/],
    ['mixed valid and missing files', 'test-tiers.js', ['run', 'core', coreFile, missing], /unknown test file/],
    ['file outside requested tiers', 'test-tiers.js', ['run', 'unit', coreFile], /belongs to tier core/],
    ['unknown list tier', 'test-tiers.js', ['list', 'unti'], /unknown test tier/],
    ['unknown sample tier', 'test-select.js', ['sample', '12', '--tier', 'unit,missing-tier', '--run'], /unknown test tier.*missing-tier/],
    ['partially invalid selection', 'test-select.js', ['run', coreFile, missing], /unknown test file/],
    ['invalid stdin selection', 'test-select.js', ['run', '-'], /unknown test file/, missing + '\n'],
    ['explicit run without files', 'test-select.js', ['run'], /specify test files/]
  ]) {
    it('rejects ' + name + ' before running any tests', function () {
      const result = cli(script, args, input);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expected);
      assert.doesNotMatch(result.stdout + result.stderr, /# core:|# unit:|passing/);
    });
  }

  for (const [script, args] of [
    ['test-tiers.js', ['run', 'core', coreFile]],
    ['test-select.js', ['run', '-']]
  ]) {
    it('still executes a valid explicit selection through ' + script, function () {
      const result = cli(script, args, coreFile + '\n');
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stderr, /# core: 1 test files/);
      assert.match(result.stdout, /client-core\/careportal\/duration/);
      assert.match(result.stdout, /passing/);
    });
  }

  it('fails instead of running nothing when git cannot list the test files', function () {
    // As in a CI container where git refuses a checkout another user owns.
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'test-tiers.js'), 'run', 'core'], {
      cwd: root, encoding: 'utf8', timeout: 5000,
      env: Object.assign({}, process.env, {GIT_DIR: path.join(root, 'no-such-git-dir')})
    });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /git ls-files tests/);
    assert.doesNotMatch(result.stdout + result.stderr, /passing/);
  });

  it('keeps empty automatic selections and stdin pipelines successful', function () {
    for (const [args, input] of [
      [['affected', '--files', '.gitignore', '--run'], undefined],
      [['run', '-'], '']
    ]) {
      const result = cli('test-select.js', args, input);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stderr, /no tests selected/);
      assert.doesNotMatch(result.stdout, /passing/);
    }
  });

  it('retains deterministic sampling within valid tiers', function () {
    const args = ['sample', '3', '--tier', 'core', '--seed', '8839'];
    const first = cli('test-select.js', args);
    const replay = cli('test-select.js', args);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(first.stdout, replay.stdout);
    const selected = first.stdout.trim().split('\n');
    assert.equal(selected.length, 3);
    assert.equal(new Set(selected).size, 3);
    assert.ok(selected.every(file => tiers.tierOf(file) === 'core'));
  });
});

describe('Seeded test-file order', function () {
  this.timeout(15000);
  const root = path.resolve(__dirname, '..');
  const files = tiers.listTestFiles().filter(file => tiers.tierOf(file) === 'integration');

  function orderOf(seed) {
    return tiers.command('integration', files, true, seed)[1].filter(arg => arg.endsWith('.test.js'));
  }

  it('replays the same order from the same seed and keeps every file', function () {
    const first = orderOf(8839), replay = orderOf(8839);
    assert.deepEqual(first, replay);
    assert.deepEqual(first.slice().sort(), orderOf(undefined).slice().sort());
    assert.notDeepEqual(first, orderOf(8840));
  });

  it('keeps the database safety check first and the clean-up last', function () {
    for (const seed of [0, 1, 8839, 4294967296]) {
      const order = orderOf(seed);
      assert.equal(order[0], './tests/00_production-safety.test.js');
      assert.equal(order[order.length - 1], './tests/XX_clean.test.js');
    }
  });

  it('leaves the order alone without a seed', function () {
    const plain = orderOf(undefined);
    const body = plain.slice(1, -1);
    assert.deepEqual(body, files.filter(file => !/00_production-safety|XX_clean\./.test(file)).map(file => './' + file));
  });

  it('prints the seed and rejects one that is not an integer', function () {
    const coreFile = 'tests/client-core/careportal-duration.test.js';
    const run = seed => spawnSync(process.execPath, [path.join(root, 'scripts', 'test-tiers.js'), 'run', 'core', coreFile], {
      cwd: root, encoding: 'utf8', timeout: 10000, env: Object.assign({}, process.env, {TEST_SHUFFLE_SEED: seed})
    });
    const ok = run('8839');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /shuffled; replay with TEST_SHUFFLE_SEED=8839/);
    const bad = run('soon');
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /TEST_SHUFFLE_SEED must be a non-negative integer/);
    assert.doesNotMatch(bad.stdout + bad.stderr, /passing/);
  });
});


describe('Non-vacuous test lanes', function () {
  const fs = require('node:fs');
  const os = require('node:os');
  it('puts the zero-test guard on every tier command', function () {
    const map = require('./tiers.json');
    for (const name of Object.keys(map.tiers)) {
      assert.ok(tiers.command(name, [], true)[1].includes('--fail-zero'), name);
    }
  });

  it('fails an empty suite, with an unguarded control that passes', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightscout-zero-tests-'));
    try {
      const file = path.join(dir, 'empty.cjs');
      fs.writeFileSync(file, "describe('empty suite', function () {});\n");
      const args = [require.resolve('mocha/bin/mocha'), '--no-config', '--no-package', file];
      for (const [guard, expected] of [[[], 0], [['--fail-zero'], 1]]) {
        const run = spawnSync(process.execPath, args.concat(guard), {encoding: 'utf8', timeout: 5000});
        assert.ifError(run.error);
        assert.equal(run.status, expected, run.stdout + run.stderr);
        assert.match(run.stdout, /0 passing/);
      }
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('Isolated test-file commands', function () {
  it('runs the file alone on its own database (no safety check or clean-up) and leaves concurrency to the outer runner', function () {
    const execution = path.join(require('node:os').tmpdir(), 'execution.json');
    const [program, args, env] = tiers.isolatedMocha('integration', 'tests/api.test.js', true, execution, {
      CUSTOMCONNSTR_mongo: 'mongodb://127.0.0.1/nightscout_test_unique'
    });
    assert.equal(program, process.execPath);
    assert.ok(!args.includes('./tests/00_production-safety.test.js'));
    assert.ok(args.includes('./tests/api.test.js'));
    assert.ok(!args.includes('./tests/XX_clean.test.js'));
    assert.ok(!args.includes('--parallel'));
    assert.equal(env.CUSTOMCONNSTR_mongo, 'mongodb://127.0.0.1/nightscout_test_unique');
    assert.equal(env.NS_TEST_EXECUTION_JSON, execution);
    assert.equal(env.NS_TEST_ISOLATED_FILE, 'tests/api.test.js');
  });

  it('replaces only the database path in injected service URLs', function () {
    assert.equal(tiers.databaseUrl('mongodb://operator:secret@127.0.0.1:27017/admin?tls=false', 'nightscout_test_a'),
      'mongodb://operator:secret@127.0.0.1:27017/nightscout_test_a?tls=false');
    assert.equal(tiers.databaseUrl('postgres://operator:secret@127.0.0.1:5432/admin?sslmode=disable', 'nightscout_test_a'),
      'postgres://operator:secret@127.0.0.1:5432/nightscout_test_a?sslmode=disable');
    assert.throws(() => tiers.isolatedConfig(['--jobs', '0', '--summary', 'out.json']), /--jobs/);
    assert.throws(() => tiers.isolatedConfig(['--jobs', '2']), /--summary/);
  });
});


describe('Executed test-file accounting', function () {
  this.timeout(15000);
  const fs = require('node:fs'), os = require('node:os');
  const reporter = path.resolve(__dirname, '../scripts/execution-reporter.js');
  it('accounts for disabled opt-in labs but still rejects enabled skips, failures and empty labs', function () {
    const fixture = path.join(__dirname, 'fixtures/opt-in.fixture.js');
    for (const parallel of [[], ['--parallel', '--jobs', '2']]) {
      for (const [settings, expected] of [
        [{NS_OPT_IN_FIXTURE: ''}, 0],
        [{NS_OPT_IN_FIXTURE: '1'}, 0],
        [{NS_OPT_IN_FIXTURE: '1', NS_OPT_IN_SKIP: '1'}, 1],
        [{NS_OPT_IN_FIXTURE: '1', NS_OPT_IN_FAIL: '1'}, 1],
        [{NS_OPT_IN_FIXTURE: '', NS_OPT_IN_EMPTY: '1'}, 1]
      ]) {
        const env = {...process.env, NS_OPT_IN_SKIP: '', NS_OPT_IN_FAIL: '', NS_OPT_IN_EMPTY: '', ...settings};
        const run = spawnSync(process.execPath, [require.resolve('mocha/bin/mocha'), '--no-config', '--no-package',
          '--fail-zero', '--reporter', reporter, ...parallel, fixture], {env, encoding: 'utf8', timeout: 5000});
        assert.ifError(run.error);
        assert.equal(run.status === 0, expected === 0, run.stdout + run.stderr);
        if (!settings.NS_OPT_IN_FIXTURE && !settings.NS_OPT_IN_EMPTY) {
          assert.match(run.stdout, /0 passing/);
          assert.match(run.stdout, /1 pending/);
          assert.match(run.stdout, /\[pending opt-in: NS_OPT_IN_FIXTURE=1\]/);
        }
        if (settings.NS_OPT_IN_SKIP || settings.NS_OPT_IN_EMPTY) {
          assert.match(run.stderr, /TEST_EXECUTION: no test body completed/);
        }
      }
    }
  });

  it('fails empty/pending intended files even alongside passing helpers, serially and in parallel', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-execution-'));
    try {
      const sources = {
        'empty.cjs': "describe('empty',()=>{});",
        'pending.cjs': "describe('pending',()=>it.skip('behavior',()=>{}));",
        'pass.cjs': "describe('pass',()=>it('behavior',()=>{}));"
      };
      for (const [file, source] of Object.entries(sources)) fs.writeFileSync(path.join(dir, file), source);
      for (const parallel of [[], ['--parallel', '--jobs', '2']]) {
        for (const [files, ok] of [[['empty.cjs', 'pass.cjs'], false], [['pending.cjs'], false], [['pass.cjs'], true]]) {
          const run = spawnSync(process.execPath, [require.resolve('mocha/bin/mocha'), '--no-config', '--no-package',
            '--fail-zero', '--reporter', reporter, ...parallel, ...files.map(file => path.join(dir, file))],
          {encoding: 'utf8', timeout: 5000});
          assert.ifError(run.error);
          assert.equal(run.status === 0, ok, run.stdout + run.stderr);
          if (!ok) assert.match(run.stderr, /TEST_EXECUTION: no test body completed/);
        }
      }
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  });

  it('does not count the database safety/cleanup files as intended coverage', function () {
    const Reporter = require('../scripts/execution-reporter');
    const EventEmitter = require('node:events');
    const runner = new EventEmitter();
    runner.stats = {}; runner.failures = 0;
    const files = ['00_production-safety.test.js', 'XX_clean.test.js'].map(f => path.join(__dirname, f));
    const reporter = new Reporter(runner, {files});
    files.forEach(file => runner.emit('pass', {file, title: 'helper', slow: () => 1000, duration: 0}));
    reporter.done(0, failures => assert(failures > 0));
  });
});

describe('Opt-in needs, title filter and stdin list in test-tiers', function () {
  this.timeout(30000);
  const root = path.resolve(__dirname, '..');
  const cli = (args, input) => spawnSync(process.execPath, [path.join(root, 'scripts', 'test-tiers.js'), ...args], {cwd: root, encoding: 'utf8', input, timeout: 25000});
  const listed = result => result.stdout.split('\n').filter(line => /^tests\//.test(line));

  it('selects an opt-in suite when every service it shares is named, and always one that shares none', function () {
    const run = needs => listed(cli(['run', 'integration,measurement', '--needs', needs, '--list']));
    const rows = new Map(tiers.needsRows().map(row => [row.file, row]));
    const postgresOnly = run('postgres'), all = run('postgres,mongo,vault');
    assert.equal(all.length, rows.size, 'every row is selected when all three services are named');
    assert(postgresOnly.length > 0 && postgresOnly.length < all.length);
    for (const file of all) assert.equal(postgresOnly.includes(file), rows.get(file).shared.every(s => s === 'postgres'), file);
    assert(postgresOnly.includes('tests/postgres-migrations.integration.test.js'), 'a suite that starts its own containers needs no service');
  });
  it('refuses an unknown service and an empty stdin list', function () {
    assert.equal(cli(['run', 'integration', '--needs', 'redis', '--list']).status, 2);
    const empty = cli(['run', 'unit', '-'], '');
    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /file list on stdin is empty/);
  });
  it('reads the file list from stdin and narrows it with --only', function () {
    const result = cli(['run', 'integration', '--needs', 'postgres,mongo,vault', '--list', '-'], 'tests/tenant-archive.integration.test.js\ntests/role-readiness.integration.test.js\n');
    assert.deepEqual(listed(result), ['tests/tenant-archive.integration.test.js', 'tests/role-readiness.integration.test.js']);
    assert.deepEqual(listed(cli(['run', 'integration', '--needs', 'postgres,mongo,vault', '--list', '--only', 'role-readiness'])), ['tests/role-readiness.integration.test.js']);
  });
  it('passes --grep to mocha in a tier run and an opt-in run, and drops first/last in the opt-in run', function () {
    assert(tiers.command('unit', ['tests/bus.test.js'], true, undefined, '@shape').slice(1)[0].join(' ').includes('--grep @shape'));
    const args = tiers.optInArgs('integration', ['tests/role-readiness.integration.test.js'], 'x');
    assert.deepEqual(args.slice(-3), ['--grep', 'x', './tests/role-readiness.integration.test.js']);
    for (const f of tiers.MAP.tiers.integration.first.concat(tiers.MAP.tiers.integration.last)) assert(!args.includes('./' + f));
  });
});
