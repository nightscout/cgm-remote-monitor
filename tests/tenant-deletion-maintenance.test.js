'use strict';
// Controller composition/recording SQL. Actual held claims and PostgreSQL locks
// remain native criteria; a forged real claim is independently refused here.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const source = require('../lib/tenant-lifecycle/deletion-maintenance');
const profile = require('../lib/tenant-lifecycle/native-selection').create({ namespace: 'synthetic_checkpoint', lifecycleNamespace: 'synthetic_control', consumer: 'evaluator-synthetic' });
const A = '11111111-1111-4111-8111-111111111111';
const options = { tenant: A, ledgerNamespace: 'synthetic_control', artifact: { digest: 'a'.repeat(64) }, maintenanceClaim: 'recording-claim' };
function recording () {
  const trace = [], filename = require.resolve('../lib/tenant-lifecycle/deletion-maintenance'), compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = Module._nodeModulePaths(path.dirname(filename)); const original = compiled.require.bind(compiled);
  compiled.require = name => name === './maintenance-window' ? { assertHeld: async (claim, expected) => {
    assert.equal(claim, options.maintenanceClaim); assert.equal(expected.tenant, A); trace.push('held');
  } } : original(name);
  compiled._compile(fs.readFileSync(filename, 'utf8'), filename);
  const connection = { query: async (sql, values) => {
    if (sql.includes('deletion-maintenance-generation')) { assert.deepEqual(values, [A]); trace.push('generation'); return { rows: [{ generation: '8' }] }; }
    throw new Error('Unexpected SQL');
  } };
  return { trace, connection, module: compiled.exports };
}
describe('selected deletion real maintenance composition', function () {
  it('refuses a forged real maintenance claim before any data query', async function () {
    let queried = false;
    await assert.rejects(source.create({ nativeSelection: profile }).beforeExecution({ query: async () => { queried = true; } }, options), { code: 'LIFECYCLE_RESTORE_CLAIM_INVALID' });
    assert.equal(queried, false);
  });
  it('checks held lifetime before the generation read and again after it', async function () {
    const f = recording(), notificationBindings = [{ namespace: 'synthetic_outbox_a', consumer: 'same_route' }, { namespace: 'synthetic_outbox_b', consumer: 'same_route' }];
    await f.module.create({ nativeSelection: profile, notificationBindings }).beforeExecution(f.connection, options);
    assert.deepEqual(f.trace, ['held', 'generation', 'held']);
    assert.throws(() => source.create({ nativeSelection: profile, notificationBindings: [notificationBindings[0], notificationBindings[0]] }), { code: 'LIFECYCLE_DELETION_BINDING_MISMATCH' });
  });
  it('makes omission of real claim checks red, then restores refusal before SQL', async function () {
    const filename = require.resolve('../lib/tenant-lifecycle/deletion-maintenance'), text = fs.readFileSync(filename, 'utf8');
    const guard = 'await maintenance.assertHeld(options.maintenanceClaim, claim);'; assert.equal(text.split(guard).length, 3);
    const altered = new Module(filename, module); altered.filename = filename; altered.paths = Module._nodeModulePaths(path.dirname(filename));
    altered._compile(text.replaceAll(guard, ''), filename);
    const connection = { query: async () => ({ rows: [{ generation: '8' }] }) };
    let red = false;
    try { await assert.rejects(altered.exports.create({ nativeSelection: profile }).beforeExecution(connection, options)); }
    catch (error) { assert.equal(error.code, 'ERR_ASSERTION'); assert.match(error.message, /Missing expected rejection/); red = true; }
    assert(red); await assert.rejects(source.create({ nativeSelection: profile }).beforeExecution(connection, options), { code: 'LIFECYCLE_RESTORE_CLAIM_INVALID' });
  });
  it('commits the separate deletion claim before entering the controller and passes only its actual writer claim', async function () {
    const calls = [], connection = { query () {} }, writer = { query () {} };
    const ceremony = { claimDeletion: async conn => { assert.equal(conn, connection); calls.push('claim'); return { claimId: 'prior-deletion-claim' }; },
      executeDeletion: async (conn, input) => { assert.equal(conn, writer); assert.equal(input.claimId, 'prior-deletion-claim'); assert.equal(input.maintenanceClaim, 'actual-controller-claim'); calls.push('erase'); return 'erased'; } };
    const controller = { withRestore: async (tenant, current, body) => { assert.equal(tenant, A); assert.equal(current.artifactDigest, options.artifact.digest); calls.push('controller'); return body({ connection: writer, maintenanceClaim: 'actual-controller-claim' }); } };
    assert.equal(await source.create({ nativeSelection: profile }).run(connection, { ...options, controller }, ceremony), 'erased');
    assert.deepEqual(calls, ['claim', 'controller', 'erase']);
  });
});
