'use strict';
// covers: scripts/test-opt-in-check.js, scripts/test-needs.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const optIn = require('../scripts/test-opt-in-check');
const needs = require('../scripts/test-needs');
const tiers = require('../scripts/test-tiers');
const INVENTORY = tiers.needsRows();
const select = only => needs.select({names: ['integration', 'measurement'], needs: new Set(needs.SERVICES), only});
const root = path.resolve(__dirname, '..');
const readSource = file => fs.readFileSync(path.join(root, file), 'utf8');
const unlisted = (file, source) => optIn.checkInventory({inventory: [], testFiles: [file], tierOf: () => 'integration', readSource: () => source});

describe('multitenant inventory executable environment consumption', function () {
  // Check every file once. Missing or misplaced declarations still fail in the
  // integration group, including when that tier has no files on disk.
  const filesByTier = {
    integration: [],
    ...Object.groupBy(tiers.listTestFiles(), file => tiers.tierOf(file) || 'unassigned')
  };
  for (const [tier, testFiles] of Object.entries(filesByTier)) {
    it(`checks opt-in inventory for the ${tier} tier`, function () {
      const declarations = INVENTORY.filter(row => tiers.tierOf(row.file) === tier);
      assert.deepEqual(optIn.checkInventory({inventory: declarations, testFiles}), []);
    });
  }

  it('selects the new native groups with their required resources and detects their omission', function () {
    const rows=new Map(INVENTORY.map(row=>[row.file,row]));
    const pgstream=['tests/pgstream-bootstrap-batch.integration.test.js','tests/pgstream-checkpoint.integration.test.js','tests/pgstream-single-receipt.integration.test.js'];
    for(const file of pgstream){const row=rows.get(file);assert(row);assert.deepEqual(row.flags,{NS_PGSTREAM_ROLE_TEST:'1'});assert.deepEqual(row.shared,['postgres']);assert.deepEqual(row.own,[]);}
    const recovery=rows.get('tests/evaluator-recovery.integration.test.js');assert(recovery);assert.deepEqual(recovery.flags,{NS_EVALUATOR_RECOVERY_TEST:'1'});assert.deepEqual(recovery.shared,['postgres']);assert.deepEqual(recovery.own,[]);
    assert.equal(rows.has('tests/pgstream-recovery.integration.test.js'),false,'the retired stream recovery suite is not in the corpus');
    assert.equal(rows.has('tests/realtime-sharding-native.integration.test.js'),false,'the retired native sharding suite is not in the corpus');
    const rest=rows.get('tests/preview-entries-acquisition.integration.test.js');assert.deepEqual(rest.flags,{NS_REST_ACQUISITION_NATIVE:'1'});assert.deepEqual(rest.shared,['postgres']);assert.deepEqual(rest.own,[]);
    const missing = optIn.checkInventory({inventory: [], testFiles: pgstream});
    assert.deepEqual(missing, pgstream.map(file => file + ': opt-in test file missing from tests/tiers.json needs'), 'MISSING_NATIVE_GROUPS_MUST_REFUSE');
  });
  it('registers API history cost with its actual clock flag and catches omission before any allocation', function () {
    const file='tests/tenant-api-write-cost.integration.test.js';
    const selected=select([file]);assert.equal(selected.length,1);
    assert.deepEqual(selected[0].flags,{NS_TENANT_COMMIT_CLOCK_TEST:'1'});
    assert.deepEqual(selected[0].shared,['postgres']);assert.deepEqual(selected[0].own,[]);
    assert(optIn.classifyOptInSource(readSource(file)).optIn,'ACTUAL_API_COST_SUITE_IS_OPT_IN');
    const omitted=optIn.checkInventory({inventory:[], testFiles:[file]});
    assert.deepEqual(omitted,[file+': opt-in test file missing from tests/tiers.json needs'],'OMITTED_API_COST_SUITE_MUST_REFUSE');
    assert.deepEqual(optIn.checkInventory({inventory:selected, testFiles:[file]}),[],'RESTORED_API_COST_SUITE');
  });
  it('has no producer capability gate: no suite selection requires a stream binary, ports or a replication image', function () {
    assert.equal(needs.producerSelection, undefined, 'RETIRED_STREAM_PRODUCER_SELECTION_REMOVED');
    for (const file of ['tests/fixtures/pgstream-native.js', 'tests/fixtures/realtime-sharding-native.js']) assert.equal(fs.existsSync(path.join(root, file)), false, file + ' is deleted');
    for (const row of INVENTORY) assert(!Object.keys(row.flags).includes('NS_PGSTREAM_RECOVERY_TEST'), row.file + ' needs no stream recovery capability');
  });
  it('binds exact recovery source before allocation and refuses a caller mismatch', function () {
    const selected = select(['tenant-native-recommission.integration']);
    assert.equal(selected.length, 1);
    assert.deepEqual(selected[0].shared, []);
    assert.deepEqual(selected[0].own, ['postgres', 'vault']);
    const head = 'a'.repeat(40);
    assert.equal(needs.recommissionSelection(selected, {}, () => head), head);
    assert.equal(needs.recommissionSelection(selected, { NS_TENANT_RECOMMISSION_SOURCE_COMMIT: head }, () => head), head);
    assert.throws(() => needs.recommissionSelection(selected, { NS_TENANT_RECOMMISSION_SOURCE_COMMIT: 'b'.repeat(40) }, () => head), /RECOMMISSION_SOURCE_COMMIT_MISMATCH/);
    assert.throws(() => needs.recommissionSelection(selected, {}, () => 'bad'), /RECOMMISSION_SOURCE_COMMIT_MISMATCH/);
    assert.equal(needs.recommissionSelection([], {}, () => { throw new Error('unselected'); }), null);
  });

  it('accepts the actual source-only bootstrap test without hiding its synthetic admin URI document', function () {
    const file = 'tests/realtime-bootstrap.test.js', source = readSource(file);
    assert(source.includes('NS_TEST_POSTGRES_ADMIN_URI'), 'synthetic input remains explicit');
    assert.equal(optIn.classifyOptInSource(source).needed, false, 'INVENTORY_SYNTHETIC_DOCUMENT_IS_NOT_GLOBAL_ENV');
    assert.deepEqual(unlisted(file, source), []);
  });
  it('detects an unlisted actual admin-URI-only database suite', function () {
    const file = 'tests/postgres-entries-write.test.js', source = readSource(file);
    assert.equal(optIn.classifyOptInSource(source).needed, true, 'INVENTORY_UNLISTED_ADMIN_DETECTED');
    assert.match(unlisted(file, source)[0], /opt-in test file missing/);
  });
  it('detects unlisted actual flag-consuming database suites and a planted flag-only opt-in', function () {
    for (const file of ['tests/evaluator-consumers.integration.test.js', 'tests/tenant-current-state-recovery-proof.integration.test.js']) {
      assert.equal(optIn.classifyOptInSource(readSource(file)).needed, true);
      assert.match(unlisted(file, readSource(file))[0], /opt-in test file missing/);
    }
    const source = "const {optInSuite: selected} = require('./support/opt-in'); selected(process.env['NS_PLANTED_DATABASE_TEST'] === '1', 'explicit requirement');";
    assert.equal(optIn.classifyOptInSource(source).needed, true, 'INVENTORY_UNLISTED_FLAG_DETECTED');
    assert.match(unlisted('tests/planted-flag.test.js', source)[0], /opt-in test file missing/);
  });
  it('preserves direct bracket destructured aliased and imported process environment reads', function () {
    for (const source of [
      'const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;',
      "const uri = process['env']['NS_TEST_POSTGRES_ADMIN_URI'];",
      'const {NS_TEST_POSTGRES_ADMIN_URI: uri} = process.env;',
      "let uri; ({NS_TEST_POSTGRES_ADMIN_URI: uri} = process['env']);",
      'const env = process.env; const uri = env.NS_TEST_POSTGRES_ADMIN_URI;',
      'const copied = {...process.env}; const uri = copied.NS_TEST_POSTGRES_ADMIN_URI;',
      "const key = 'NS_TEST_POSTGRES_ADMIN_URI'; const uri = process.env[key];",
      "const {env: inherited} = process; const uri = inherited['NS_TEST_POSTGRES_ADMIN_URI'];",
      "const p = require('node:process'); const uri = p.env.NS_TEST_POSTGRES_ADMIN_URI;",
      "import process from 'node:process'; const uri = process.env.NS_TEST_POSTGRES_ADMIN_URI;"
    ]) assert.equal(optIn.classifyOptInSource(source).needed, true, source);
  });
  it('does not execute or count comments source examples synthetic environments shadowed process or write-only assignments', function () {
    for (const source of [
      '// process.env.NS_TEST_POSTGRES_ADMIN_URI\nconst value = 1;',
      'const example = "process.env.NS_TEST_POSTGRES_ADMIN_URI";',
      "const env = {NS_TEST_POSTGRES_ADMIN_URI: 'synthetic'}; const uri = env.NS_TEST_POSTGRES_ADMIN_URI;",
      'function example(process) { return process.env.NS_TEST_POSTGRES_ADMIN_URI; }',
      "process.env.NS_TEST_POSTGRES_ADMIN_URI = 'synthetic';",
      "throw new Error('Parsing must not execute source');"
    ]) assert.equal(optIn.classifyOptInSource(source).needed, false, source);
  });
  it('fails closed when candidate source cannot be parsed and preserves ordinary inventory membership checks', function () {
    assert.match(unlisted('tests/broken-source.test.js', 'const x = ; // process.env.NS_TEST_POSTGRES_ADMIN_URI')[0], /cannot classify opt-in source/);
    const listed = [{file: 'tests/listed.test.js'}];
    assert.match(optIn.checkInventory({inventory: listed, testFiles: [], tierOf: () => 'integration', readSource: () => ''})[0], /not a test file/);
    assert.match(optIn.checkInventory({inventory: listed, testFiles: ['tests/listed.test.js'], tierOf: () => 'unit', readSource: () => ''})[0], /not integration/);
  });
});
