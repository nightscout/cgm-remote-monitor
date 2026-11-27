'use strict';
/* eslint-disable security/detect-non-literal-fs-filename -- All filesystem paths are owned private temporary fixtures. */
// covers: lib/storage/postgres-relation-inventory.js, lib/tenant-operations/catalogues.js, lib/tenant-operations/deployment.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const common = require('../lib/tenant-operations/common');
const operations = require('../lib/tenant-operations');
const { checksum } = require('../lib/migrations/catalogue');
const { createdTables } = require('../lib/tenant-operations/catalogues');
const { legacyInsertionCatalogue } = require('./fixtures/legacy-insertion-catalogue');
const A = '11111111-1111-4111-8111-111111111111';
const COMMIT = '74d7b3fc25c7e3c496c438847c95e89ec7fe6061';
const KINDS = ['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity', 'settings', 'clock', 'checkpoint',
  'authorization', 'access', 'human_session', 'subject_policy', 'operator_policy', 'tenant_settings', 'owner_configuration', 'legacy', 'secrets', 'lifecycle', 'alarm_suppression', 'notification_outbox'];
const namespaces = () => Object.fromEntries(KINDS.map(kind => [kind, 'deploy_' + kind]));
const ROOT = path.resolve(__dirname, '..');
function defaultExtensions () {
  return [require('./fixtures/tenant-deployment-alarm').alarmInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000, writerRole: 'alarm_writer', readerRole: 'alarm_reader' }).extension,
    require('./fixtures/tenant-deployment-notifications').notificationInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000, outboxRole: 'outbox_writer', checkpointWriterRole: 'checkpoint_writer', ackReaderRole: 'ack_reader' }).extension];
}
function admit ({ extensions = [], ...options }) {
  const selected = new Map(defaultExtensions().map(entry => [entry.kind, entry]));
  for (const entry of extensions) selected.set(entry.kind, entry);
  return operations.deploymentAdmission({ ...options, extensions: [...selected.values()] });
}

const candidate = () => {
  const up = ['CREATE TABLE synthetic_state (tenant_id uuid NOT NULL, value jsonb NOT NULL)'];
  return { version: 1, migrations: [{ name: '0001_synthetic_state', up, checksum: checksum(up) }] };
};
describe('deployment catalogue admission and tenant fixture controls', function () {
  let scratch;
  beforeEach(async function () { scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tenant-deployment-unit-')); });
  afterEach(async function () { await fs.promises.rm(scratch, { recursive: true, force: true }); });

  it('admits only exact ordinary reviewed relations plus the ordinary migration ledger', async function () {
    const { assertRelationInventory } = require('../lib/storage/postgres-relation-inventory');
    const expected = [{ name: 'schema_migrations', kind: 'r', partition: false, inherited: false }, { name: 'entries', kind: 'r', partition: false, inherited: false }];
    const calls = [];
    const check = rows => assertRelationInventory({ query: async (sql, values) => { calls.push({ sql, values }); return { rows }; } }, { namespace: 'owned_entries', tables: ['entries'], fail: (reason, name) => Object.assign(new Error(reason), { code: reason, detail: name }) });
    await check(expected);
    for (const kind of ['r','p','f','m','v']) await assert.rejects(check([...expected, { name: 'unreviewed', kind, partition: false, inherited: false }]), { code: 'UNADMITTED', detail: 'unreviewed' });
    for (const variant of [{ kind: 'p' }, { kind: 'f' }, { kind: 'v' }, { kind: 'm' }, { partition: true }, { inherited: true }]) await assert.rejects(check([expected[0], { ...expected[1], ...variant }]), { code: 'UNSUPPORTED', detail: 'entries' });
    await assert.rejects(check([{ ...expected[0], partition: true }, expected[1]]), { code: 'UNSUPPORTED', detail: 'schema_migrations' });
    await assert.rejects(check([expected[0]]), { code: 'MISSING', detail: 'entries' });
    await assert.rejects(check([...expected, expected[1]]), { code: 'UNSUPPORTED', detail: 'entries' });
    assert.ok(calls.every(call => call.sql.startsWith('SELECT') && call.values[0] === 'owned_entries'));
    assert.ok(calls[0].sql.includes("c.relkind IN ('r','p','f','m','v')"));
    assert.ok(calls[0].sql.includes('i.inhrelid=c.oid OR i.inhparent=c.oid'));
    await assert.rejects(check([{ ...expected[0], inherited: true }, expected[1]]), { code: 'UNSUPPORTED', detail: 'schema_migrations' });
  });

  it('stages a private cached-allocator counterexample without application grants or an import workaround', async function () {
    const { cachedAllocatorCounterexample } = require('../tools/lab/tenant-whole-c/allocator-research');
    const calls = [];
    let clients = 0, counter = '8';
    class AllocatorProtocol {
      constructor () { this.index = clients++; this.calls = 0; }
      async connect () {}
      async end () {}
      async query (sql) { calls.push(sql); return { rows: [{ value: this.index === 0 ? (++this.calls === 1 ? '1' : '2') : '101' }] }; }
    }
    const admin = { query: async sql => { calls.push(sql); if (sql.startsWith('SELECT setval')) counter = '108'; return { rows: [] }; } };
    const observer = { query: async sql => { calls.push(sql); return { rows: sql.includes('to_regclass') ? [{ found: null }] : [{ last_value: counter, is_called: true }] }; } };
    const events = [];
    const result = await cachedAllocatorCounterexample({ admin, observer, connectionString: 'synthetic-source-only', namespace: 'private_fixture', emit: (phase, value) => events.push({ phase, value }), ClientType: AllocatorProtocol });
    assert.equal(result.cached, '2'); assert.equal(result.newer, '101');
    assert.equal(calls.some(sql => /GRANT|ALTER TABLE|INSERT|UPDATE/.test(sql)), false);
    assert.ok(calls.at(-1).startsWith('DROP SEQUENCE'));
    assert.ok(events.some(event => event.phase === 'C5-private-cache-counterexample-before-verdict'));
  });

  it('whole-C fixture authority locks the current SQL policy and rereads revocation on the same connection', async function () {
    const { currentAuthority } = require('../tools/lab/tenant-whole-c/authority');
    const actor = { principal: 'fixture_operator', consumer: 'fixture_core', plane: 'operator' };
    const calls = [];
    let active = true;
    const connection = { query: async (text, values) => {
      calls.push({ text, values });
      return text.startsWith('SELECT generation') ? { rows: [{ generation: 1, policy: { wholeCFixtureActors: [{ ...actor, active, actions: ['execute'] }] } }] } : { rows: [] };
    } };
    const authority = currentAuthority({ namespace: 'fixture_policy', ...actor });
    assert.deepEqual(await authority({ connection, tenant: A, action: 'execute' }), { ...actor, tenant: A, allowed: true, current: true });
    assert.ok(calls[0].text.includes('pg_advisory_xact_lock'));
    assert.equal(calls[0].values[0], 'nightscout:tenant-operator-policy:' + A);
    assert.ok(calls[1].text.includes('tenant_operator_policy'));
    active = false;
    assert.equal(await authority({ connection, tenant: A, action: 'execute' }), null);
    assert.equal(await authority({ connection, tenant: A, action: 'confirm' }), null);
    assert.equal(calls.length, 6, 'no cached authority or out-of-transaction connection fallback');
  });

  it('whole-C window refuses real running process, reused birth and changed identity; only stopped/absent owned births pass', async function () {
    const { processIdentity, stoppedWindow } = require('../tools/lab/tenant-whole-c/window');
    const birth = { ...processIdentity(process.pid), kind: 'owned-sql-fixture-writer' };
    assert.equal((await stoppedWindow({ tenant: A, births: [birth] })({ tenant: A })).quiesced, false);
    const stopped = { ...birth, state: 'T' };
    assert.equal((await stoppedWindow({ tenant: A, births: [birth], observe: () => stopped })({ tenant: A })).quiesced, true);
    for (const changed of [{ startTicks: String(BigInt(birth.startTicks) + 1n) }, { uid: birth.uid + 1 }, { commandDigest: 'a'.repeat(64) }, { state: 'S' }]) {
      assert.equal((await stoppedWindow({ tenant: A, births: [birth], observe: () => ({ ...stopped, ...changed }) })({ tenant: A })).quiesced, false);
    }
    assert.equal((await stoppedWindow({ tenant: A, births: [birth], observe: () => null })({ tenant: A })).quiesced, true);
    assert.equal((await stoppedWindow({ tenant: A, births: [birth], observe: () => stopped })({ tenant: '22222222-2222-4222-8222-222222222222' })).quiesced, false);
    assert.throws(() => stoppedWindow({ tenant: A, births: [] }), /WHOLE_C_WRITER_BIRTHS/);
  });

  it('whole-C independent physical oracle exposes second-instance row loss and preserves typed values', function () {
    const { sameRows, sorted, preserved } = require('../tools/lab/tenant-whole-c/oracle');
    const before = { 'evaluator_checkpoint.tenant_consumer_checkpoint': { rows: sorted([{ tenant_id: A, checkpoint: '9007199254740993', projection: [false, 0, null] }]), ledger: [], columns: [{ attname: 'tenant_id' }, { attname: 'checkpoint' }, { attname: 'projection' }], policies: [], isolation: [] } };
    const after = structuredClone(before);
    sameRows(before, after);
    after['evaluator_checkpoint.tenant_consumer_checkpoint'].rows = [];
    assert.throws(() => sameRows(before, after), /WHOLE_C_PHYSICAL_ROWS evaluator_checkpoint/);
    assert.throws(() => preserved(before, after), /WHOLE_C_OLD_ROWS evaluator_checkpoint/);
  });

  it('whole-C runtime config binds immutable heads, role manifest and explicit loopback fixture without opening services', async function () {
    const { parse, OLD } = require('../tools/lab/tenant-whole-c/config');
    const source = path.join(scratch, 'source'), oldRoot = path.join(scratch, 'old'), captureDirectory = path.join(scratch, 'capture');
    for (const directory of [source, oldRoot, captureDirectory]) await fs.promises.mkdir(directory, { mode: 0o700 });
    const head = 'a'.repeat(40);
    await fs.promises.writeFile(path.join(source, 'whole-c-source.json'), JSON.stringify({ head }));
    await fs.promises.writeFile(path.join(oldRoot, 'whole-c-source.json'), JSON.stringify({ head: OLD }));
    const acl = ['api', 'readiness', 'alarm', 'realtime', 'evaluator', 'suppression', 'outbox'].map(role => ({ role, kind: 'entries', table: 'entries', privileges: ['SELECT'] }));
    const manifest = JSON.stringify({ versionedAclVersion: 1, grants: acl, contexts: Object.fromEntries([['CURRENT', head], ['OLD', OLD]].map(([context, sourceHead]) => [context, { sourceHead, catalogues: [{ kind: 'entries' }], grants: acl }])) }), actualRoleManifestPath = path.join(captureDirectory, 'roles.json');
    await fs.promises.writeFile(actualRoleManifestPath, manifest);
    const config = { version: 1, sourceHead: head, oldHead: OLD, oldRoot, captureDirectory, prefix: 'wc_0123456789ab', adminEnv: 'WHOLE_C_FIXTURE_URI',
      expectedEndpoint: { host: '127.0.0.1', port: 5432, database: 'whole_c_test' }, grant: 'synthetic-source-contract-only',
      acl, actualRoleManifestPath, actualRoleManifestSha256: common.sha256(manifest), outageContract: { status: 'approved-by-root', reference: 'synthetic-source-test' },
      parentResource: { containerId: 'synthetic', image: 'synthetic', owner: 'synthetic', database: 'whole_c_test' } };
    const env = { WHOLE_C_FIXTURE_URI: 'postgres://synthetic:synthetic@127.0.0.1:5432/whole_c_test' };
    assert.equal(parse(config, env, source).classes.length, 9);
    assert.throws(() => parse({ ...config, grant: '' }, env, source));
    assert.throws(() => parse({ ...config, outageContract: { ...config.outageContract, status: 'pending' } }, env, source));
    assert.throws(() => parse({ ...config, acl: [{ ...acl[0], kind: 'rt_checkpoint' }, ...acl.slice(1)] }, env, source), /WHOLE_C_UNMAPPED_ACL_KIND/);
    assert.throws(() => parse(config, { WHOLE_C_FIXTURE_URI: env.WHOLE_C_FIXTURE_URI.replace('127.0.0.1', 'example.test') }, source));
    await fs.promises.writeFile(actualRoleManifestPath, JSON.stringify({ grants: [] }));
    assert.throws(() => parse(config, env, source));
  });

  function versionedAclFixture () {
    const versioned = require('../tools/lab/tenant-whole-c/versioned-acl');
    const old = { catalogues: [{ kind: 'profile', namespace: 'fixture_profile', tables: ['profile'], catalogue: require('../migrations/candidates/postgres-profile-v1.json') }] };
    const current = { catalogues: [{ ...old.catalogues[0], catalogue: legacyInsertionCatalogue(require('../migrations/candidates/postgres-profile-socket-order-v1.json')) }] };
    const baseGrant = { role: 'api', kind: 'profile', table: 'profile', privileges: ['SELECT', 'INSERT'] };
    const grants = [{ ...baseGrant, sequencePrivileges: ['USAGE'] }];
    const manifest = { versionedAclVersion: 1, grants, contexts: {
      CURRENT: { sourceHead: COMMIT, catalogues: versioned.fingerprint(current), grants },
      OLD: { sourceHead: 'a7f5cbf71ab9016855976fae74730727d0a78024', catalogues: versioned.fingerprint(old), grants: [baseGrant] }
    } };
    return { versioned, old, current, manifest, names: { api: 'fixture_api' } };
  }

  it('binds OLD and CURRENT ACL contexts to exact selected catalogues without copying identity rights', function () {
    const { versioned, old, current, manifest, names } = versionedAclFixture();
    versioned.validateManifest(manifest, COMMIT, manifest.contexts.OLD.sourceHead);
    const oldPlan = versioned.project(manifest, old, 'OLD', names), currentPlan = versioned.project(manifest, current, 'CURRENT', names);
    assert.equal(oldPlan.grants[0].sequencePrivileges, undefined);
    assert.deepEqual(currentPlan.grants[0].sequencePrivileges, ['USAGE']);
    assert.equal(oldPlan.grants[0].role, 'fixture_api');
    assert.notEqual(oldPlan.evidence.candidateSetDigest, currentPlan.evidence.candidateSetDigest);
  });

  it('refuses unknown, crossed or changed ACL catalogue contexts and operational role substitution', function () {
    const { versioned, old, current, manifest, names } = versionedAclFixture();
    assert.throws(() => versioned.project(manifest, old, 'CURRENT', names), /WHOLE_C_ACL_CATALOGUE_CHANGED/);
    assert.throws(() => versioned.project(manifest, current, 'OLD', names), /WHOLE_C_ACL_CATALOGUE_CHANGED/);
    assert.throws(() => versioned.project(manifest, old, 'FALLBACK', names), /WHOLE_C_ACL_CONTEXT_UNKNOWN/);
    const changed = JSON.parse(JSON.stringify(current)); changed.catalogues[0].tables.push('unreviewed');
    assert.throws(() => versioned.project(manifest, changed, 'CURRENT', names), /WHOLE_C_ACL_CATALOGUE_CHANGED/);
    const widened = JSON.parse(JSON.stringify(manifest)); widened.contexts.OLD.grants[0].role = 'lifecycle_operator';
    assert.throws(() => versioned.project(widened, old, 'OLD', { ...names, lifecycle_operator: 'fixture_operator' }), /WHOLE_C_ACL_ROLE_CLASS/);
    assert.throws(() => versioned.validateManifest({ ...manifest, versionedAclVersion: 0 }, COMMIT, manifest.contexts.OLD.sourceHead), /WHOLE_C_VERSIONED_ACL_REQUIRED/);
  });

  it('retains strict sequence and column guards while the explicit OLD ACL compiles without a sequence', async function () {
    const { versioned, old, manifest, names } = versionedAclFixture();
    const restore = require('../tools/lab/tenant-whole-c/fixture-acl'), steps = common.plan(old.catalogues);
    const work = [{ kind: 'profile', table: 'profile', columns: [{ name: 'doc', identity: false }] }];
    const connection = { query: async () => { throw new Error('OLD profile must not resolve any identity sequence'); } };
    const selected = versioned.project(manifest, old, 'OLD', names).grants;
    const compiled = await restore.prepareAcl(connection, steps, work, { grants: selected });
    assert.equal(compiled.statements.some(sql => sql.includes('ON SEQUENCE')), false);
    await assert.rejects(() => restore.prepareAcl(connection, steps, work, { grants: [{ ...selected[0], sequencePrivileges: ['USAGE'] }] }), { code: 'RESTORE_ACL_SEQUENCE_INVALID' });
    await assert.rejects(() => restore.prepareAcl(connection, steps, work, { grants: [{ ...selected[0], columnPrivileges: { UPDATE: ['unknown'] } }] }), { code: 'RESTORE_ACL_COLUMN_INVALID' });
  });

  it('censuses all selected A74/R69 kinds, owner configuration and the independent lifecycle ledger', function () {
    const admission = admit({ namespaces: namespaces() });
    assert.deepEqual(admission.census.selected.map(entry => entry.kind), KINDS);
    assert.equal(admission.census.tables, 53);
    assert.equal(admission.census.candidates.length, 33);
    assert.equal(admission.census.candidates.filter(entry => entry.disposition === 'reviewed alternative').length, 8);
    // Pool membership and registry metadata are deployment-operational:
    // censused, digest-pinned and never part of a tenant artifact.
    assert.deepEqual(admission.census.candidates.filter(entry => entry.disposition === 'operational, no tenant data').map(entry => entry.file),
      ['lib/legacy-move/postgres-candidate.json', 'lib/pool-membership/postgres-candidate.json', 'lib/tenant-registry/postgres-candidate.json', 'migrations/candidates/postgres-pool-mutation-v1.json']);
    assert.ok(!admission.catalogues.some(entry => entry.candidatePath === 'lib/pool-membership/postgres-candidate.json'));
    assert.ok(!admission.lifecycle.CATALOGUE.some(entry => entry.tables.includes('pool_membership')));
    assert.ok(admission.lifecycle.CATALOGUE.some(entry => entry.tables.includes('tenant_owner_configuration_authority')));
    assert.ok(!admission.lifecycle.CATALOGUE.some(entry => entry.tables.includes('tenant_lifecycle_requests')));
    assert.deepEqual(admission.catalogues.find(entry => entry.kind === 'lifecycle').tables, ['tenant_lifecycle_requests', 'tenant_lifecycle_ceremony', 'tenant_lifecycle_windows', 'tenant_lifecycle_operations', 'tenant_lifecycle_restore_authority', 'tenant_lifecycle_restore_audit', 'tenant_lifecycle_key_retention', 'tenant_activity', 'tenant_activity_audit', 'tenant_lifecycle_restore_resume', 'tenant_lifecycle_operation_clearance']);
  });

  it('selects both lean domains and their physical key map while exporting logical tenant rows', function () {
    const ns = { ...namespaces(), storageKeys: 'installation_dictionary' };
    const { catalogues, census, lifecycle } = admit({ namespaces: ns });
    assert.equal(catalogues[0].kind, 'storage_keys');
    assert.deepEqual(catalogues[0].tables, ['storage_tenant_keys', 'storage_labels']);
    assert.equal(census.candidates.find(c => c.file === catalogues[0].candidatePath).disposition, 'selected');
    assert.ok(!lifecycle.CATALOGUE.some(c => c.kind === 'storage_keys'));
    for (const domain of ['entries', 'treatments']) {
      const physical = census.selected.find(row => row.kind === domain), logical = lifecycle.CATALOGUE.find(row => row.kind === domain);
      assert.equal(physical.storageKeysNamespace, ns.storageKeys);
      assert.deepEqual(physical.tables, [domain + '_rows']);
      assert.deepEqual(logical.tables, [domain]);
      assert.equal(logical.candidate.migrations[0].operation.kind, 'lean-clinical-v1');
      const unbound = { [domain]: physical.candidatePath };
      assert.throws(() => admit({ namespaces: namespaces(), selection: unbound }), { code: 'OPERATIONS_STORAGE_KEYS_REQUIRED' });
      assert.throws(() => admit({ namespaces: ns, selection: { [domain]: 'migrations/candidates/postgres-' + domain + '-v1.json' } }),
        { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
    }
    assert.throws(() => admit({ namespaces: { ...ns, storageKeys: ns.entries } }), { code: 'OPERATIONS_NAMESPACE_SHARED' });
  });

  it('grants ordinary restore against the deployed lean relations and referenced helpers', function () {
    const plan = require('./fixtures/multitenant-plan'), base = plan.layout('synthetic');
    const storageKeys = 'installation_dictionary';
    const deployed = require('../lib/server/serve/deployment-settings').layout({ NS_PG_PREFIX: base.prefix, NS_STORAGE_KEYS_NAMESPACE: storageKeys });
    const roles = Object.fromEntries(plan.roleNames(base).map(role => [role, base.prefix + '_' + role]));
    const layout = { ...base, namespaces: deployed.namespaces, roles };
    const sql = require('../lib/server/ordinary-deployment-grants').grants(layout);
    const operator = sql.filter(statement => statement.endsWith(' TO "' + layout.roles.operator + '"'));
    assert(!operator.some(statement => statement.includes('.window_time_ms(')));
    assert(!operator.some(statement => statement.includes('ALL TABLES IN SCHEMA "' + storageKeys + '"')));
    for (const domain of ['entries','treatments']) {
      assert(operator.some(statement => statement.includes(domain + '_lean_iso_ms(bigint)')));
      assert(!operator.some(statement => statement.includes(domain + '_lean_window_time(')));
      assert(operator.some(statement => statement.includes('INSERT(') && statement.includes(domain + '_rows')));
      assert(!operator.some(statement => statement.includes('received_ms') && statement.includes(domain + '_rows')));
    }
  });

  it('builds private recommission grants from the deployed lean inventory and the logical lifecycle catalogue', function () {
    const ns = { ...namespaces(), storageKeys: 'installation_dictionary' };
    const nativeSelection = require('../lib/tenant-lifecycle/native-selection').create({
      namespace: ns.checkpoint, lifecycleNamespace: ns.lifecycle, consumer: 'evaluator-native'
    });
    const deployed = admit({ namespaces: ns, nativeSelection,
      selection: { checkpoint: 'migrations/candidates/postgres-evaluator-work-v2.json' },
      notificationBindings: [{ namespace: ns.notification_outbox, consumer: 'synthetic_receiver' }] });
    const options = { namespaces: ns, nativeSelection, registryNamespace: 'synthetic_registry', role: 'synthetic_maintenance' };
    const build = catalogues => require('../lib/tenant-lifecycle/recommission-grants').build({ ...options, catalogues });
    const physical = build(deployed.catalogues);
    assert.deepEqual(physical, build(deployed.lifecycle.CATALOGUE));
    for (const statement of require('../lib/storage/lean-storage-keys').erasureGrants({ namespace: ns.storageKeys, role: options.role })) {
      assert(physical.includes(statement));
    }
    for (const domain of ['entries','treatments']) {
      const grants = physical.filter(sql => sql.includes('ON "' + ns[domain] + '"."' + domain + '_rows"'));
      assert(grants.some(sql => sql.includes('DELETE')));
      assert(!grants.some(sql => sql.includes('received_ms')));
      assert(!grants.some(sql => sql.includes('resend_order')));
    }
    const crossed = deployed.catalogues.map(entry => entry.kind === 'storage_keys' ? { ...entry, namespace: 'other_installation' } : entry);
    assert.throws(() => build(crossed), /storage-key catalogue/);
  });

  it('admits an older source without lean files and pins the shared tenant-data catalogue even when unselected', async function () {
    const keyPath = 'migrations/candidates/postgres-lean-storage-keys-v1.json';
    for (const { file, candidate } of operations.discoverCatalogues()) {
      if (file === keyPath || /postgres-(entries|treatments)-lean-v1\.json$/.test(file)) continue;
      const dest = path.join(scratch, file);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, JSON.stringify(candidate));
    }
    const old = admit({ namespaces: namespaces(), root: scratch });
    assert.equal(old.census.candidates.length, 30);
    assert.equal(old.census.tables, 53);
    assert.throws(() => admit({ namespaces: { ...namespaces(), storageKeys: 'storage_dictionary' }, root: scratch }),
      { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
    const input = structuredClone(require('../migrations/candidates/postgres-lean-storage-keys-v1.json'));
    input.migrations[0].up.push('CREATE TABLE other (tenant_id uuid)');
    input.migrations[0].checksum = checksum(input.migrations[0].up);
    await fs.promises.writeFile(path.join(scratch, keyPath), JSON.stringify(input));
    assert.throws(() => admit({ namespaces: namespaces(), root: scratch }), { code: 'OPERATIONS_CENSUS_ALTERNATIVE_CHANGED', detail: keyPath });
  });

  it('has an explicit two-tenant populated seed for every selected table; no empty-domain acceptance', function () {
    const { A, B, populatedRows } = require('./fixtures/tenant-deployment-data');
    const rows = populatedRows();
    const tables = [...new Set(admit({ namespaces: namespaces() }).catalogues.flatMap(entry => entry.tables))];
    assert.deepEqual(Object.keys(rows).sort(), tables.slice().sort());
    for (const table of tables) {
      assert.ok(rows[table].some(row => row.tenant_id === A), table + ' missing A');
      assert.ok(rows[table].some(row => row.tenant_id === B), table + ' missing B');
    }
  });

  it('control: adding a candidate refuses until its exact extension, namespace and table list are admitted', async function () {
    for (const entry of operations.discoverCatalogues()) {
      await fs.promises.mkdir(path.dirname(path.join(scratch, entry.file)), { recursive: true });
      await fs.promises.copyFile(path.join(ROOT, entry.file), path.join(scratch, entry.file));
    }
    const oldEntryFile = 'migrations/candidates/postgres-entries-v1.json';
    const older = JSON.parse(await fs.promises.readFile(path.join(scratch, oldEntryFile), 'utf8'));
    older.migrations = older.migrations.slice(0, 1);
    await fs.promises.writeFile(path.join(scratch, oldEntryFile), JSON.stringify(older));
    const oldAdmission = admit({ root: scratch, namespaces: namespaces() });
    assert.equal(oldAdmission.catalogues.find(entry => entry.kind === 'entries').catalogue.migrations.length, 1, 'old archive retains actual old SQL');
    const file = 'lib/synthetic-extension/postgres-candidate.json';
    await fs.promises.mkdir(path.dirname(path.join(scratch, file)));
    await fs.promises.writeFile(path.join(scratch, file), JSON.stringify(candidate()));
    const options = { root: scratch, namespaces: namespaces() };
    assert.throws(() => operations.deploymentAdmission(options), { code: 'OPERATIONS_CATALOGUE_UNADMITTED' });
    assert.throws(() => admit(options), { code: 'OPERATIONS_CATALOGUE_UNADMITTED', detail: file });
    const extension = { kind: 'synthetic', candidatePath: file, candidateDigest: common.sha256(common.canonical(candidate())), tables: ['synthetic_state'] };
    assert.throws(() => admit({ ...options, extensions: [extension] }), { code: 'OPERATIONS_NAMESPACE_INVALID' });
    const admitted = { ...options, namespaces: { ...namespaces(), synthetic: 'deploy_synthetic' }, extensions: [extension] };
    assert.throws(() => admit({ ...admitted, extensions: [{ ...extension, tables: [] }] }), { code: 'OPERATIONS_CENSUS_TABLES_MISMATCH' });
    const plan = admit(admitted);
    assert.equal(plan.census.tables, 54);
    // An operational catalogue changed without moving its reviewed pin refuses.
    const pool = 'lib/pool-membership/postgres-candidate.json';
    const changed = JSON.parse(await fs.promises.readFile(path.join(scratch, pool), 'utf8'));
    changed.migrations[0].up = changed.migrations[0].up.slice(0, 2);
    changed.migrations[0].checksum = require('crypto').createHash('sha256').update(JSON.stringify(changed.migrations[0].up)).digest('hex');
    await fs.promises.writeFile(path.join(scratch, pool), JSON.stringify(changed));
    assert.throws(() => admit(admitted), { code: 'OPERATIONS_CENSUS_OPERATIONAL_CHANGED', detail: pool });
    assert.ok(plan.lifecycle.CATALOGUE.some(entry => entry.kind === 'synthetic'));
  });

  it('pins the global pool-mutation successor and refuses a changed or omitted pin', function () {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-successor-census-'));
    try {
      for (const entry of operations.discoverCatalogues()) {
        fs.mkdirSync(path.dirname(path.join(scratch, entry.file)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, entry.file), path.join(scratch, entry.file));
      }
      const file = 'migrations/candidates/postgres-pool-mutation-v1.json';
      const original = fs.readFileSync(path.join(scratch, file), 'utf8');
      const options = { root: scratch, namespaces: namespaces() };
      const plan = admit(options);
      assert(plan.census.candidates.some(entry => entry.file === file && entry.disposition === 'operational, no tenant data'));
      assert(!plan.catalogues.some(entry => entry.candidatePath === file));
      assert(!plan.lifecycle.CATALOGUE.some(entry => entry.tables.includes('pool_desired')));
      const changed = JSON.parse(original);
      changed.migrations.at(-1).up.push("COMMENT ON TABLE pool_desired IS 'synthetic pin control'");
      changed.migrations.at(-1).checksum = checksum(changed.migrations.at(-1).up);
      fs.writeFileSync(path.join(scratch, file), JSON.stringify(changed));
      assert.throws(() => admit(options), { code: 'OPERATIONS_CENSUS_OPERATIONAL_CHANGED', detail: file });
      fs.writeFileSync(path.join(scratch, file), original);
      const Module = require('node:module'), filename = path.join(ROOT, 'lib/tenant-operations/catalogues.js');
      const loaded = new Module(filename, module);
      loaded.filename = filename; loaded.paths = Module._nodeModulePaths(path.dirname(filename));
      const source = fs.readFileSync(filename, 'utf8');
      const pin = "  'migrations/candidates/postgres-pool-mutation-v1.json': '" + require('../lib/tenant-operations/catalogues').OPERATIONAL[file] + "',\n";
      assert.equal(source.split(pin).length, 2, 'control removes exactly one reviewed pin');
      loaded._compile(source.replace(pin, ''), filename);
      assert.throws(() => loaded.exports.deploymentAdmission({ ...options, extensions: defaultExtensions() }),
        { code: 'OPERATIONS_CATALOGUE_UNADMITTED', detail: file });
      assert(admit(options).census.candidates.some(entry => entry.file === file));
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  });

  it('enumerates both actual checkpoint instances with independent tenants, consumers and precise grants', function () {
    const { checkpointInputs, populatedInstanceRows } = require('./fixtures/tenant-deployment-checkpoints');
    const input = { namespaces: { ...namespaces(), evaluator_checkpoint: 'deploy_eval_checkpoint' },
      tenants: [A, '22222222-2222-4222-8222-222222222222'], realtimeRole: 'realtime_reader', evaluatorRole: 'evaluator_reader',
      realtime: { namespace: namespaces().checkpoint, consumer: 'realtime-joined-fixture', contractDigest: 'a'.repeat(64) },
      evaluator: { namespace: 'deploy_eval_checkpoint', consumer: 'evaluator-joined-fixture', contractDigest: 'b'.repeat(64) } };
    const checkpoints = checkpointInputs(input);
    const admission = admit({ namespaces: input.namespaces, instances: checkpoints.instances });
    assert.equal(admission.census.selected.length, 22);
    assert.equal(admission.census.tables, 54);
    assert.equal(admission.census.candidates.length, 33);
    assert.deepEqual(admission.census.selected.filter(entry => entry.kind.includes('checkpoint')).map(entry => [entry.kind, entry.namespace, entry.instanceOf]),
      [['checkpoint', input.realtime.namespace, null], ['evaluator_checkpoint', input.evaluator.namespace, 'checkpoint']]);
    assert.ok(admission.lifecycle.CATALOGUE.some(entry => entry.kind === 'evaluator_checkpoint'));
    const seed = populatedInstanceRows(admission, require('./fixtures/tenant-deployment-data').populatedRows(), checkpoints);
    for (const [index, kind] of ['checkpoint', 'evaluator_checkpoint'].entries()) {
      const key = kind + '.tenant_consumer_checkpoint';
      assert.equal(seed[key].length, 2);
      assert.ok(seed[key].every(row => row.consumer === [input.realtime, input.evaluator][index].consumer));
      assert.equal(checkpoints.acl.grants.filter(grant => grant.kind === kind).length, 2);
      assert.ok(checkpoints.acl.grants.filter(grant => grant.kind === kind).every(grant => grant.role === [input.realtimeRole, input.evaluatorRole][index]));
    }
    assert.throws(() => populatedInstanceRows(admit({ namespaces: namespaces() }), require('./fixtures/tenant-deployment-data').populatedRows(), checkpoints), { code: 'CHECKPOINT_INPUT_INSTANCE_OMITTED' });
    assert.throws(() => admit({ namespaces: { ...input.namespaces, evaluator_checkpoint: input.namespaces.checkpoint }, instances: checkpoints.instances }), { code: 'OPERATIONS_NAMESPACE_SHARED' });
    assert.throws(() => admit({ namespaces: input.namespaces }), { code: 'OPERATIONS_CENSUS_NAMESPACE_UNADMITTED', detail: 'evaluator_checkpoint' });
    assert.throws(() => checkpointInputs({ ...input, evaluator: { ...input.evaluator, namespace: input.realtime.namespace } }), { code: 'CHECKPOINT_INPUT_INVALID' });
    assert.throws(() => checkpointInputs({ ...input, evaluatorRole: input.realtimeRole }), { code: 'CHECKPOINT_INPUT_INVALID' });
    assert.throws(() => admit({ namespaces: input.namespaces, instances: [{ kind: 'extra', of: 'secrets' }] }), { code: 'OPERATIONS_CENSUS_INSTANCE_INVALID' });
    assert.throws(() => admit({ namespaces: input.namespaces, instances: [{ kind: 'checkpoint', of: 'checkpoint' }] }), { code: 'OPERATIONS_CENSUS_INSTANCE_INVALID' });
  });

  it('selects pinned typed checkpoint families independently and checks fixture values and grants', async function () {
    const { checkpointInputs } = require('./fixtures/tenant-deployment-checkpoints');
    const rt = 'migrations/candidates/postgres-realtime-output-v2.json', ev = 'migrations/candidates/postgres-evaluator-work-v2.json';
    const input = { namespaces: { ...namespaces(), evaluator_checkpoint: 'deploy_eval_checkpoint' },
      tenants: [A, '22222222-2222-4222-8222-222222222222'], realtimeRole: 'realtime_reader', evaluatorRole: 'evaluator_reader',
      realtime: { namespace: namespaces().checkpoint, consumer: 'realtime-typed', contractDigest: 'a'.repeat(64), candidatePath: rt },
      evaluator: { namespace: 'deploy_eval_checkpoint', consumer: 'evaluator-typed-completed', contractDigest: 'b'.repeat(64), candidatePath: ev } };
    const checkpoints = checkpointInputs(input);
    const admission = admit({ namespaces: input.namespaces, instances: checkpoints.instances, selection: checkpoints.selection });
    const chosen = admission.census.selected.filter(entry => ['checkpoint', 'evaluator_checkpoint'].includes(entry.kind));
    assert.deepEqual(chosen.map(entry => entry.candidatePath), [rt, ev]);
    assert(chosen.every(entry => entry.tables.includes('tenant_consumer_checkpoint')));
    assert.equal(admission.census.candidates.find(entry => entry.file === rt).disposition, 'selected');
    assert.equal(admission.census.candidates.find(entry => entry.file === ev).disposition, 'selected');
    assert(admission.lifecycle.CATALOGUE.some(entry => entry.kind === 'evaluator_checkpoint' && entry.candidate.migrations.length === 5));
    const legacy = admit({ namespaces: input.namespaces, instances: checkpoints.instances });
    assert(legacy.catalogues.filter(entry => entry.kind.includes('checkpoint')).every(entry => entry.candidatePath === 'migrations/candidates/postgres-consumer-checkpoint-v1.json'));
    const partial = admit({ namespaces: input.namespaces, instances: checkpoints.instances, selection: { checkpoint: rt } });
    assert.equal(partial.catalogues.find(entry => entry.kind === 'evaluator_checkpoint').candidatePath, 'migrations/candidates/postgres-consumer-checkpoint-v1.json', 'an instance does not inherit a typed selection implicitly');
    assert.throws(() => admit({ namespaces: input.namespaces, instances: checkpoints.instances, selection: { evaluator_checkpoint: 'migrations/candidates/postgres-profile-v1.json' } }), { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
    assert.throws(() => admit({ namespaces: namespaces(), selection: { evaluator_checkpoint: ev } }), { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
    for (const [key, rows] of Object.entries(checkpoints.rows)) {
      if (key.startsWith('evaluator_')) {
        assert.equal(rows[0].work_observed[0], '9007199254740993');assert.equal(rows[0].work_observed[1], null);
        assert.equal(rows[0].output_restore_generation, '9223372036854775807');assert.deepEqual(rows[0].projection[0].output.frame.values, [false, 0, null, '9007199254740993']);
        assert.throws(() => require('../lib/pgstream/checkpoint').create({typed:false}), /EVALUATOR_CHECKPOINT_TYPED_REQUIRED/, 'retired reader is refused before it can consume a restored projection');
      } else assert.equal('output_received' in rows[0], false, 'realtime rows carry no receipt');
    }
    const selected = admission.catalogues.filter(entry => entry.kind.includes('checkpoint'));
    const work = selected.map(entry => ({ kind: entry.kind, table: 'tenant_consumer_checkpoint', columns: Object.keys(checkpoints.rows[entry.kind + '.tenant_consumer_checkpoint'][0]).map(name => ({ name, identity: false })) }));
    const compiled = await require('../tools/lab/tenant-whole-c/fixture-acl').prepareAcl({ query: async () => { throw Error('no identity sequence permitted'); } }, common.plan(selected), work, checkpoints.acl);
    assert(!compiled.statements.some(sql => sql.includes('"output_received"')), 'realtime holds no receipt column right');assert(compiled.statements.some(sql => sql.includes('"work_observed"')));
    assert(!compiled.statements.some(sql => /GRANT (?:ALL|UPDATE) ON/.test(sql)));
    const mutated = structuredClone(checkpoints.acl);mutated.grants.find(grant => grant.kind === 'checkpoint' && grant.columnPrivileges).columnPrivileges.UPDATE.push('work_observed');
    await assert.rejects(require('../tools/lab/tenant-whole-c/fixture-acl').prepareAcl({}, common.plan(selected), work, mutated), { code: 'RESTORE_ACL_COLUMN_INVALID' });
  });

  it('refuses checksum-valid changed typed pins, restores admission, and reads an old archive without optional typed files', async function () {
    for (const entry of operations.discoverCatalogues()) {
      await fs.promises.mkdir(path.dirname(path.join(scratch, entry.file)), { recursive: true });
      await fs.promises.copyFile(path.join(ROOT, entry.file), path.join(scratch, entry.file));
    }
    const files = ['migrations/candidates/postgres-realtime-output-v2.json', 'migrations/candidates/postgres-evaluator-work-v2.json'];
    for (const file of files) {
      const original = await fs.promises.readFile(path.join(scratch, file), 'utf8');
      assert.equal(admit({ root: scratch, namespaces: namespaces(), selection: { checkpoint: file } }).catalogues.find(entry => entry.kind === 'checkpoint').candidatePath, file);
      const changed = JSON.parse(original);changed.migrations[1].up[0] += ' ';changed.migrations[1].checksum = checksum(changed.migrations[1].up);
      await fs.promises.writeFile(path.join(scratch, file), JSON.stringify(changed));
      assert.throws(() => admit({ root: scratch, namespaces: namespaces() }), { code: 'OPERATIONS_CENSUS_ALTERNATIVE_CHANGED' });
      await fs.promises.writeFile(path.join(scratch, file), original);
      assert.equal(admit({ root: scratch, namespaces: namespaces(), selection: { checkpoint: file } }).catalogues.find(entry => entry.kind === 'checkpoint').candidatePath, file);
    }
    for (const file of files) await fs.promises.unlink(path.join(scratch, file));
    const old = admit({ root: scratch, namespaces: namespaces() });
    assert.equal(old.catalogues.find(entry => entry.kind === 'checkpoint').catalogue.migrations.length, 1);
    for (const file of files) assert.throws(() => admit({ root: scratch, namespaces: namespaces(), selection: { checkpoint: file } }), { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
  });

  it('prepares the frozen alarm extension, both-tenant expiry seeds and narrowly separated roles', function () {
    const { alarmInputs } = require('./fixtures/tenant-deployment-alarm');
    const inputs = alarmInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000,
      writerRole: 'alarm_writer', readerRole: 'alarm_reader', realtimeRole: 'realtime' });
    const candidate = require('./fixtures/tenant-deployment-alarm-candidate.json');
    assert.equal(inputs.extension.candidateDigest, common.sha256(common.canonical(candidate)));
    assert.equal(inputs.extension.sourceCommit, 'e9121a6e2e4b857701df8e443d831e794b68c03c');
    assert.equal(inputs.extension.sourceSha256, common.sha256(fs.readFileSync(require.resolve('./fixtures/tenant-deployment-alarm-candidate.json'), 'utf8')));
    assert.equal(inputs.rows.tenant_alarm_suppression.length, 4);
    for (const tenant of [A, '22222222-2222-4222-8222-222222222222']) {
      const rows = inputs.rows.tenant_alarm_suppression.filter(row => row.tenant_id === tenant);
      assert.deepEqual(rows.map(row => row.alarm_level), [1, 2]);
      assert.ok(rows.some(row => Number(row.expires_at) > 1700000000000));
      assert.ok(rows.some(row => Number(row.expires_at) < 1700000000000));
      for (const row of rows) assert.equal(Number(row.expires_at) - Number(row.acked_at), 1800000);
    }
    assert.deepEqual(inputs.acl.grants, [
      { role: 'alarm_writer', kind: 'alarm_suppression', table: 'tenant_alarm_suppression', privileges: ['SELECT', 'INSERT'], columnPrivileges: { UPDATE: ['acked_at', 'expires_at'] } },
      { role: 'alarm_reader', kind: 'alarm_suppression', table: 'tenant_alarm_suppression', privileges: ['SELECT'] },
      { role: 'alarm_writer', kind: 'alarm_suppression', table: 'schema_migrations', privileges: ['SELECT'] }
    ]);
    assert.ok(!inputs.acl.grants.some(grant => grant.role === 'realtime'));
    assert.throws(() => alarmInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000, writerRole: 'shared', readerRole: 'shared' }), { code: 'ALARM_INPUT_ROLES_INVALID' });
  });

  it('refuses a changed pinned extension even when its new migration checksum and table inventory are valid', async function () {
    for (const entry of operations.discoverCatalogues()) {
      await fs.promises.mkdir(path.dirname(path.join(scratch, entry.file)), { recursive: true });
      await fs.promises.copyFile(path.join(ROOT, entry.file), path.join(scratch, entry.file));
    }
    const { alarmInputs } = require('./fixtures/tenant-deployment-alarm');
    const inputs = alarmInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000,
      writerRole: 'alarm_writer', readerRole: 'alarm_reader', realtimeRole: 'realtime' });
    const file = inputs.extension.candidatePath;
    const candidate = JSON.parse(JSON.stringify(require('./fixtures/tenant-deployment-alarm-candidate.json')));
    await fs.promises.writeFile(path.join(scratch, file), JSON.stringify(candidate));
    const options = { root: scratch, namespaces: { ...namespaces(), alarm_suppression: 'deploy_alarm' }, extensions: [inputs.extension] };
    const admitted = admit(options);
    assert.equal(admitted.census.tables, 53);
    assert.equal(admitted.census.selected.find(entry => entry.kind === 'alarm_suppression').candidateDigest, inputs.extension.candidateDigest);
    const added = ['ALTER TABLE tenant_alarm_suppression ADD COLUMN synthetic_flag boolean'];
    candidate.migrations.push({ name: '0002_changed_shape', up: added, checksum: checksum(added) });
    await fs.promises.writeFile(path.join(scratch, file), JSON.stringify(candidate));
    assert.throws(() => admit(options), { code: 'OPERATIONS_CENSUS_EXTENSION_CHANGED', detail: file });
    const changed = { ...inputs.extension, candidateDigest: common.sha256(common.canonical(candidate)) };
    assert.equal(admit({ ...options, extensions: [changed] }).census.tables, 53, 'explicit new admission required');
  });

  it('pins the actual notifier catalogue and preserves both normalPolicy key families with narrow outbox grants', function () {
    const { notificationInputs } = require('./fixtures/tenant-deployment-notifications');
    const inputs = notificationInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000,
      outboxRole: 'outbox_writer', checkpointWriterRole: 'checkpoint_writer', ackReaderRole: 'ack_reader' });
    const file = path.join(ROOT, inputs.extension.candidatePath);
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(common.sha256(text), inputs.extension.sourceSha256);
    assert.equal(common.sha256(common.canonical(JSON.parse(text))), inputs.extension.candidateDigest);
    const records = inputs.rows.tenant_notification_requests;
    assert.deepEqual([...new Set(records.map(row => row.state))].sort(), ['accepted', 'attempting', 'cancelled', 'pending', 'uncertain']);
    assert.deepEqual([...new Set(records.map(row => row.dedup_key.split(':')[0]))].sort(), ['pushnotify', 'realtime-cycle']);
    assert.ok(records.every(row => !Object.hasOwn(row, 'normalPolicy') && !Object.hasOwn(row, 'policy')));
    assert.ok(records.some(row => row.receipt !== null && row.accepted_at !== null));
    assert.deepEqual(inputs.acl.grants.map(grant => grant.privileges), [['SELECT'], ['SELECT', 'INSERT'], ['SELECT', 'INSERT'], ['SELECT', 'INSERT'], ['SELECT'], ['SELECT']]);
    assert.deepEqual(inputs.acl.grants[1].columnPrivileges.UPDATE, ['request_id', 'blocked_until']);
    assert.deepEqual(inputs.acl.grants[2].columnPrivileges.UPDATE, ['state', 'next_at', 'attempt', 'attempt_token', 'attempt_until', 'accepted_at', 'receipt', 'cleared_at']);
    assert.throws(() => notificationInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000, outboxRole: 'same', checkpointWriterRole: 'same' }), { code: 'NOTIFICATION_INPUT_ROLES_INVALID' });
  });

  it('admits bounded producer recovery fields and distinct SELECT-only ACK state without broadening old request columns', function () {
    const { notificationInputs } = require('./fixtures/tenant-deployment-notifications');
    const inputs = notificationInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000, outboxRole: 'outbox_writer', checkpointWriterRole: 'checkpoint_writer', ackReaderRole: 'ack_reader' });
    assert.equal(inputs.extension.sourceCommit, '5600192558a10462c159d00ef53ba770a647765d');
    const candidate = require('../lib/tenant-notifications/postgres-candidate.json');
    assert.equal(candidate.migrations[0].checksum, 'fb87dbc786bef689cb33c35e15c0927bdec2f0f81dda173b3c40af1a4fb5c59d');
    const up = candidate.migrations[1].up;
    const created = up.findIndex(sql => sql.startsWith('CREATE TABLE tenant_notification_state'));
    for (const table of ['tenant_notification_heads', 'tenant_notification_requests']) {
      const checked = up.indexOf('ALTER TABLE ' + table + ' VALIDATE CONSTRAINT notification_state_empty_upgrade');
      assert.ok(checked >= 0 && checked < created, 'both populated predecessor guards precede state creation');
    }
    const states = inputs.rows.tenant_notification_state;
    assert.equal(states.length, 4);
    assert.equal(new Set(states.map(row => row.tenant_id)).size, 2);
    for (const row of states) {
      assert.ok(Number(row.revision) > 1);
      assert.ok(row.producer.alarms[0].lastEmitTime > 0);
      assert.equal(row.producer.effects[0].payload.clear, true);
      assert.equal(row.producer.acks.length, 1);
      assert.equal(row.producer.output.length, 4);
      assert.equal(row.producer.clinicalIdentity, row.producer.output[0]);
    }
    assert.deepEqual(inputs.acl.grants.filter(grant => grant.role === 'ack_reader'), [
      { role: 'ack_reader', kind: 'notification_outbox', table: 'schema_migrations', privileges: ['SELECT'] },
      { role: 'ack_reader', kind: 'notification_outbox', table: 'tenant_notification_state', privileges: ['SELECT'] }
    ]);
    assert.throws(() => notificationInputs({ tenants: [A, '22222222-2222-4222-8222-222222222222'], now: 1700000000000, outboxRole: 'worker', checkpointWriterRole: 'checkpoint', ackReaderRole: 'worker' }), { code: 'NOTIFICATION_INPUT_ROLES_INVALID' });
  });

  it('refuses a changed valid outbox successor until new producer fields are explicitly readmitted', async function () {
    for (const entry of operations.discoverCatalogues()) {
      await fs.promises.mkdir(path.dirname(path.join(scratch, entry.file)), { recursive: true });
      await fs.promises.copyFile(path.join(ROOT, entry.file), path.join(scratch, entry.file));
    }
    const file = 'lib/tenant-notifications/postgres-candidate.json';
    const candidate = JSON.parse(await fs.promises.readFile(path.join(scratch, file), 'utf8'));
    candidate.migrations[1].up.push('CREATE TABLE synthetic_state (tenant_id uuid NOT NULL, value jsonb NOT NULL)');
    candidate.migrations[1].checksum = checksum(candidate.migrations[1].up);
    await fs.promises.writeFile(path.join(scratch, file), JSON.stringify(candidate));
    assert.throws(() => admit({ root: scratch, namespaces: namespaces() }), { code: 'OPERATIONS_CENSUS_EXTENSION_CHANGED', detail: file });
  });

  it('pins the profile successor and gives its writer column-scoped writes that preserve resend order', function () {
    const { profileInputs } = require('./fixtures/tenant-deployment-profile');
    const inputs = profileInputs({ writerRole: 'profile_writer', readerRole: 'profile_reader', realtimeRole: 'realtime' });
    const selected = admit({ namespaces: namespaces(), selection: inputs.selection });
    const profile = selected.catalogues.find(entry => entry.kind === 'profile');
    const base = require('../migrations/candidates/postgres-profile-v1.json');
    assert.deepEqual(profile.catalogue.migrations[0], base.migrations[0]);
    assert.equal(common.sha256(common.canonical(profile.catalogue)), inputs.candidateDigest);
    assert.equal(common.sha256(fs.readFileSync(path.join(ROOT, inputs.selection.profile), 'utf8')), inputs.sourceSha256);
    assert.equal(selected.census.tables, 53);
    assert.equal(profile.catalogue.migrations.length, 7);
    assert.deepEqual(profile.catalogue.migrations.slice(-5),base.migrations.slice(-5),'shared identifier-array, storage-size and its removal tails and the start-time indexes retain exact reviewed SQL/checksums');
    const up = profile.catalogue.migrations[1].up;
    assert.ok(up.includes('ALTER TABLE profile VALIDATE CONSTRAINT socket_order_requires_empty'));
    assert.ok(up.includes('ALTER TABLE profile ADD COLUMN resend_order bigint GENERATED BY DEFAULT AS IDENTITY'));
    assert.deepEqual(inputs.acl.grants.filter(grant => grant.sequencePrivileges), []);
    const writer = inputs.acl.grants.find(grant => grant.role === 'profile_writer' && grant.table === 'profile');
    assert.deepEqual(writer.privileges, ['SELECT', 'DELETE']);
    assert.deepEqual(writer.columnPrivileges, { INSERT: ['tenant_id', 'id_kind', 'doc'], UPDATE: ['doc', 'id_kind'] });
    const { populatedRows } = require('./fixtures/tenant-deployment-data');
    assert.deepEqual(populatedRows({ profileSocketOrder: true }).profile.map(row => row.resend_order), ['11', '3', '29', '17']);
    assert.ok(populatedRows().profile.every(row => !Object.hasOwn(row, 'resend_order')));
  });

  it('refuses a changed valid profile successor pin and still admits an OLD archive without that optional file', async function () {
    for (const entry of operations.discoverCatalogues()) {
      await fs.promises.mkdir(path.dirname(path.join(scratch, entry.file)), { recursive: true });
      await fs.promises.copyFile(path.join(ROOT, entry.file), path.join(scratch, entry.file));
    }
    const file = 'migrations/candidates/postgres-profile-socket-order-v1.json';
    const candidate = JSON.parse(await fs.promises.readFile(path.join(scratch, file), 'utf8'));
    candidate.migrations[0].up[0] += ' ';
    candidate.migrations[0].checksum = checksum(candidate.migrations[0].up);
    await fs.promises.writeFile(path.join(scratch, file), JSON.stringify(candidate));
    assert.throws(() => admit({ root: scratch, namespaces: namespaces() }), { code: 'OPERATIONS_CENSUS_ALTERNATIVE_CHANGED' });
    await fs.promises.unlink(path.join(scratch, file));
    const standardFile = path.join(scratch, 'migrations/candidates/postgres-profile-v1.json');
    const historical = JSON.parse(await fs.promises.readFile(standardFile, 'utf8'));
    historical.migrations = historical.migrations.slice(0, 1);
    await fs.promises.writeFile(standardFile, JSON.stringify(historical));
    assert.equal(admit({ root: scratch, namespaces: namespaces() }).catalogues.find(entry => entry.kind === 'profile').catalogue.migrations.length, 1);
    assert.throws(() => admit({ root: scratch, namespaces: namespaces(), selection: { profile: file } }), { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
  });

  it('requires an explicit reviewed selection and refuses omitted namespace mappings', function () {
    const ns = namespaces(); delete ns.owner_configuration;
    assert.throws(() => admit({ namespaces: ns }), { code: 'OPERATIONS_NAMESPACE_INVALID' });
    assert.throws(() => admit({ namespaces: namespaces(), selection: { unknown: 'ignored' } }), { code: 'OPERATIONS_CENSUS_SELECTION_INVALID' });
    const plan = admit({ namespaces: namespaces(), selection: { treatments: 'migrations/candidates/postgres-treatments-socket-order-v1.json' } });
    assert.match(plan.census.selected.find(entry => entry.kind === 'treatments').candidatePath, /socket-order/);
    assert.equal(plan.census.tables, 53);
    assert.throws(() => createdTables({ version: 1, migrations: [{ name: '0001_bad', up: ['CREATE TABLE unbound (value text)'], checksum: checksum(['CREATE TABLE unbound (value text)']) }] }), { code: 'OPERATIONS_CENSUS_DDL_UNSUPPORTED' });
  });

});
