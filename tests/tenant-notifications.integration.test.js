'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const path = require('node:path');
const scope = require('../lib/storage/tenant-scope');
const createLab = require('./fixtures/tenant-notifications-native');
const { notification } = createLab;
const { optInSuite } = require('./support/opt-in');

optInSuite(process.env.NS_TENANT_NOTIFICATIONS_TEST === '1' && !!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'NS_TENANT_NOTIFICATIONS_TEST=1 with disposable PostgreSQL')('durable tenant notification actual PostgreSQL', function () {
  this.timeout(30000);
  const lab = createLab();
  before(() => lab.open()); beforeEach(() => lab.reset()); after(() => lab.close());

  it('commits request and attempt before fake consumer entry and preserves admission/rearm across handles', async function () {
    lab.cycle(); const seen = [];
    const adapter = { id: 'synthetic', send (row, callback) {
      lab.rows().then(rows => { seen.push({ id: row.id, rows }); callback(null, { accepted: true, receipt: 'synthetic-receipt' }); }, callback);
    } };
    const first = lab.component({ adapter }); await first.run(lab.A);
    const saved = await lab.rows();
    lab.trace('commit-before-dispatch', { seen, saved, heads: await lab.heads() });
    assert.equal(seen[0].rows.length, 1, 'NOTIFICATION_NATIVE_DURABLE_REQUEST'); assert.equal(seen.length, 1);
    assert.equal(seen[0].rows[0].state, 'attempting', 'NOTIFICATION_NATIVE_COMMITTED_ATTEMPT');
    assert.equal(saved[0].state, 'accepted'); await first.close();
    lab.cycle(); await lab.component({ adapter }).run(lab.A); assert.equal(seen.length, 1);
    lab.now += 900001; lab.cycle(); await lab.component({ adapter }).run(lab.A);
    assert.equal(seen.length, 2); assert.notEqual(seen[1].id, seen[0].id, 'legitimate new alarm rearmed');
  });

  it('retries same durable identity after actual child death following fake acceptance without completion', async function () {
    const child = fork(path.join(__dirname, 'fixtures/tenant-notification-attempt-child.js'), [], {
      silent: true, env: { ...process.env, NS_NOTIFICATION_CHILD: JSON.stringify(lab.childConfig) }
    });
    let timer;
    const stopped = new Promise((resolve, reject) => {
      child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    try {
      const accepted = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('NATIVE_NOTIFICATION_CHILD_BOUNDARY_TIMEOUT')), 15000);
        child.once('message', resolve); child.once('error', reject);
      }); clearTimeout(timer);
      const before = await lab.rows();
      assert.equal(accepted.phase, 'synthetic-acceptance-no-completion');
      assert.equal(before.length, 1); assert.equal(before[0].state, 'attempting');
      child.kill('SIGKILL'); const died = await stopped; assert.equal(died.signal, 'SIGKILL');
      lab.now = Math.max(Number(before[0].attempt_until), Number(before[0].created_at) + 30000) + 1; lab.cycle(); const retried = [];
      await lab.component({ adapter: { id: 'synthetic', send (row, callback) { retried.push(row); callback(null, { accepted: true }); } } }).run(lab.A);
      const after = await lab.rows(); lab.trace('child-death-uncertain-retry', { accepted, before, died, retried: retried.map(row => ({ id: row.id, attempt: row.attempt })), after });
      assert.equal(retried.length, 1); assert.equal(retried[0].id, accepted.id, 'NOTIFICATION_NATIVE_RETRY_IDENTITY');
      assert.equal(after.length, 1); assert.equal(after[0].state, 'accepted'); assert.equal(after[0].attempt, 2);
    } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await stopped; }
  });

  it('rolls back inserted intent before failed transaction completion and persists uncertain callback instead of acceptance', async function () {
    lab.cycle(); let visibleDuringInsert;
    const observed = { ...lab.connection, transaction: fn => lab.connection.transaction(async () => {
      await fn(); visibleDuringInsert = await lab.rows(); throw new Error('SYNTHETIC_TRANSACTION_ABORT');
    }) };
    const failedStore = require('../lib/tenant-notifications/postgres')({ connection: observed, namespace: lab.name, maxRows: 10, maxBytes: 65536 });
    let attempts = 0;
    const adapter = { id: 'synthetic', send (row, callback) { attempts++; callback(new Error('synthetic uncertain callback')); } };
    await assert.rejects(lab.component({ store: failedStore, adapter }).run(lab.A), /SYNTHETIC_TRANSACTION_ABORT/);
    assert.deepEqual(visibleDuringInsert, []); assert.deepEqual(await lab.rows(), []);
    assert.equal(attempts, 0, 'NOTIFICATION_NATIVE_FAILED_COMMIT_NO_EFFECT');
    await lab.component({ adapter }).run(lab.A); const uncertain = await lab.rows();
    lab.trace('transaction-abort-and-uncertain-callback', { visibleDuringInsert, uncertain, attempts });
    assert.equal(uncertain.length, 1); assert.equal(uncertain[0].state, 'uncertain', 'NOTIFICATION_NATIVE_FAILED_SEND_NOT_ACCEPTED');
  });

  it('refuses new suppression and cleared condition on queued retry while foreign tenant is unchanged', async function () {
    lab.cycle(undefined, lab.B); await lab.component().run(lab.B); const foreign = await lab.rows(lab.B);
    lab.cycle(); let attempts = 0;
    const component = lab.component({ adapter: { id: 'synthetic', send (row, callback) { attempts++; callback(new Error('synthetic uncertain')); } } });
    await component.run(lab.A); const pending = await lab.rows(); lab.now += 30001; lab.suppressed = true;
    await component.retry(lab.A); const suppressed = await lab.rows();
    lab.trace('queued-suppression', { pending, suppressed, attempts, foreign, foreignAfter: await lab.rows(lab.B) });
    assert.equal(attempts, 1, 'NOTIFICATION_NATIVE_SUPPRESSION_NO_DISPATCH'); assert.equal(suppressed[0].state, 'cancelled');
    assert.deepEqual(await lab.rows(lab.B), foreign);
    lab.suppressed = false; lab.cycle([notification({ level: 2 })]);
    // Explicitly create another normal request, then make the current condition disappear.
    lab.current.result.emitted[0].level = 2; await component.run(lab.A); lab.now += 30001; lab.cycle([]);
    await component.retry(lab.A); assert.equal(attempts, 2, 'NOTIFICATION_NATIVE_NO_STALE_CONDITION');
  });

  it('enforces forced RLS and narrow SQL authority with actual denied writes', async function () {
    lab.cycle(); await lab.component().run(lab.A); const a = await lab.rows();
    lab.cycle(undefined, lab.B); await lab.component().run(lab.B); const b = await lab.rows(lab.B);
    // C6(4) as amended for round 6: the outbox login reads requests and producer state across tenants (discovery
    // policy, FOR SELECT only); the heads stay tenant-bound and every write stays bound.
    const observed = await scope.withTenant(lab.A, () => lab.connection.query(`SELECT DISTINCT tenant_id FROM "${lab.name}".tenant_notification_requests ORDER BY 1`));
    assert.deepEqual(observed.rows.map(row => row.tenant_id), [lab.A, lab.B].sort(), 'NOTIFICATION_NATIVE_DISCOVERY_READ');
    const heads = await scope.withTenant(lab.A, () => lab.connection.query(`SELECT DISTINCT tenant_id FROM "${lab.name}".tenant_notification_heads`));
    assert.deepEqual(heads.rows.map(row => row.tenant_id), [lab.A], 'NOTIFICATION_NATIVE_RLS_FOREIGN_READ');
    const foreignUpdate = await scope.withTenant(lab.A, () => lab.connection.query(`UPDATE "${lab.name}".tenant_notification_requests SET next_at=next_at WHERE tenant_id=$1`, [lab.B]));
    assert.equal(foreignUpdate.rowCount, 0, 'NOTIFICATION_NATIVE_FOREIGN_WRITE_BOUND');
    await assert.rejects(scope.withTenant(lab.A, () => lab.connection.query(`INSERT INTO "${lab.name}".tenant_notification_heads (tenant_id,consumer,dedup_key,blocked_until) VALUES($1,'foreign','foreign',0)`, [lab.B])), { code: '42501' });
    await assert.rejects(scope.withTenant(lab.A, () => lab.connection.query(`INSERT INTO "${lab.name}".forbidden_clinical VALUES($1,'synthetic')`, [lab.A])), { code: '42501' });
    await assert.rejects(scope.withTenant(lab.A, () => lab.connection.query(`CREATE TABLE "${lab.name}".forbidden_schema (value text)`)), { code: '42501' });
    const roles = (await lab.admin.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=$1', [lab.role])).rows;
    lab.trace('restricted-role-rls', { a, b, observed: observed.rows, roles, foreignAfter: await lab.rows(lab.B) });
    assert.deepEqual(roles, [{ rolsuper: false, rolbypassrls: false }]); assert.deepEqual(await lab.rows(lab.B), b);
  });

  it('persists selected consumer receipts and clears only explicitly acknowledged references without alarm fields', async function () {
    lab.cycle(); let clears = [];
    const component = lab.component({ adapter: { id: 'synthetic', send (row, callback) {
      if (row.notification.clear) clears = row.receipts;
      callback(null, { accepted: true, receipt: row.notification.clear ? null : 'native-synthetic-receipt',
        clearedRequestIds: row.notification.clear ? row.receipts.map(item => item.request_id) : [] });
    } } });
    await component.run(lab.A); const alarm = (await lab.rows())[0];
    lab.cycle([{ clear: true, title: 'All Clear', message: 'Synthetic clear' }]); await component.run(lab.A);
    const after = await lab.rows(); lab.trace('durable-receipt-clear', { alarm, clears, after });
    assert.deepEqual(clears, [{ request_id: alarm.request_id, receipt: 'native-synthetic-receipt' }]);
    assert.equal(Number(after.find(row => row.request_id === alarm.request_id).cleared_at), lab.now);
    assert.equal(after.find(row => row.payload.clear).state, 'accepted');
  });

// Lane plannable-scale H3 (producer `preread`, which the coordinator passes
// wherever the ACK witness holds; its switch was deleted, C8(2)): the producer
// may read ACKs before its outbox transaction. ACK admission takes the same producer lock, so
// an ACK admitted between that read and the lock must still be applied by the
// pass, or stay marked pending for the next one. Never consumed unapplied.
it('an ACK admitted between the suppression pre-read and the producer lock is applied or stays pending', async function () {
  const { randomBytes } = require('node:crypto');
  const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
  const ns = lab.name + '_h3', ackRole = lab.name + '_h3_ack', readRole = lab.name + '_h3_read';
  const scope = require('../lib/storage/tenant-scope');
  const { EventEmitter } = require('node:events');
  const admission = require('../lib/tenant-notifications/ack-admission');
  const { createWriter, createReader } = require('../lib/tenant-alarms/postgres');
  const connect = require('../lib/storage/postgres-connection');
  const productionProducer = require('../lib/tenant-notifications/producer');
  // Source-mutation control: the same producer without the ackPending witness.
  const withoutWitness = () => {
    const file = require.resolve('../lib/tenant-notifications/producer'), module = { exports: {} };
    const text = fs.readFileSync(file, 'utf8'), needle = 'previous.producer?.ackPending !== true';
    assert(text.includes(needle)); vm.runInThisContext('(function(require,module,exports){' + text.replace(needle, 'true') + '\n})', { filename: file })(createRequire(file), module, module.exports);
    return module.exports;
  };
  const dbs = [];
  try {
    await require('../lib/migrations/postgres').run('up', { direct: true, connectionString: process.env.NS_TEST_POSTGRES_ADMIN_URI,
      namespace: ns, catalogue: require('../migrations/candidates/postgres-alarm-suppression-v1.json') });
    const login = async role => {
      const password = randomBytes(24).toString('hex');
      await lab.admin.query('CREATE ROLE "' + role + '" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD \'' + password + '\'');
      const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = role; url.password = password; return url.toString();
    };
    const ackUrl = await login(ackRole), readUrl = await login(readRole);
    for (const namespace of [ns, lab.name]) await lab.admin.query('GRANT USAGE ON SCHEMA "' + namespace + '" TO "' + ackRole + '"');
    await lab.admin.query('GRANT EXECUTE ON FUNCTION "' + lab.name + '".tenant_notification_mark_ack(uuid,text) TO "' + ackRole + '"');
    for (const table of ['schema_migrations', 'tenant_notification_heads', 'tenant_notification_requests', 'tenant_notification_state']) {
      await lab.admin.query('GRANT SELECT ON "' + lab.name + '".' + table + ' TO "' + ackRole + '"');
    }
    await lab.admin.query('GRANT SELECT,INSERT,UPDATE(acked_at,expires_at) ON "' + ns + '".tenant_alarm_suppression TO "' + ackRole + '"');
    await lab.admin.query('GRANT USAGE ON SCHEMA "' + ns + '" TO "' + readRole + '"');
    await lab.admin.query('GRANT SELECT ON "' + ns + '".tenant_alarm_suppression,"' + ns + '".schema_migrations TO "' + readRole + '"');
    const ackDb = await connect({ connectionString: ackUrl, max: 1, statement_timeout: 5000 }); dbs.push(ackDb);
    const readDb = await connect({ connectionString: readUrl, max: 1, statement_timeout: 5000 }); dbs.push(readDb);
    const consumer = 'h3-preread', identity = 'h3-config';
    const admit = admission({ namespace: lab.name, consumer, alarmNamespace: ns, maxRows: 10, maxBytes: 65536, maxPayloadBytes: 10000 });
    const writer = createWriter({ connection: ackDb, namespace: ns, authorizeInTransaction: async () => true,
      admitAckInTransaction: args => admit({ ...args, configIdentity: identity }) });
    const reader = createReader({ connection: readDb, namespace: ns, maxRows: 10, maxBytes: 65536 });
    const state = async () => (await lab.admin.query('SELECT producer FROM "' + lab.name + '".tenant_notification_state WHERE tenant_id=$1 AND consumer=$2', [lab.A, consumer])).rows[0]?.producer;

    // One run: an active urgent alarm in producer state, then a pass whose ACK
    // read is followed by an ACK admission before the pass takes the lock.
    async function criterion (makeProducer, preread) {
      await lab.admin.query('TRUNCATE "' + lab.name + '".tenant_notification_state,"' + ns + '".tenant_alarm_suppression');
      const at = Date.now(), bus = new EventEmitter();
      const service = require('../lib/notifications').privateState({}, { bus, levels: require('../lib/levels'), ddata: { lastUpdated: at } }, { clock: () => at, maxRows: 10, maxBytes: 65536 });
      service.notifications.requestNotify({ level: 2, title: 'Synthetic urgent', message: 'Synthetic', plugin: { name: 'synthetic' } });
      service.notifications.process();
      const seeded = { alarms: service.snapshot(), effects: [], acks: [], output: null }; bus.emit('teardown');
      await scope.withTenant(lab.A, () => lab.store.consume({ tenant: lab.A, consumer, at: lab.now, transform: async () => ({ configIdentity: identity, producer: seeded, intents: [] }) }));
      let ack = null;
      const racing = { allows: reader.allows, async read (args) {
        const rows = await reader.read(args);
        if (!ack) {
          // Without preread this read is under the producer lock, so the ACK
          // waits for this pass; with it the ACK commits before the lock.
          ack = writer.ack({ tenant: lab.A, args: [2, 'default', 600000] });
          await Promise.race([ack.catch(() => {}), new Promise(resolve => setTimeout(resolve, 750))]);
        }
        return rows;
      } };
      const p = makeProducer({ store: lab.store, reader: racing, current: async () => null, version: async () => null,
        currentConfig: async tenant => ({ tenant, identity }), isCurrent: async () => true, consumer, now: () => Date.now(),
        maxRows: 10, maxBytes: 65536, maxPayloadBytes: 10000, ...(preread ? { preread: true } : {}) });
      try { await p.select(lab.A); } finally { p.close(); }
      const admitted = await ack;
      assert.equal(admitted.accepted, true, 'ACK_ADMITTED');
      const after = await state();
      lab.trace('h3-ack-preread', { preread, acks: after.acks.length, ackPending: after.ackPending === true });
      assert(after.acks.length > 0 || after.ackPending === true, 'ADMITTED_ACK_APPLIED_OR_PENDING');
    }
    await criterion(productionProducer, false);
    await criterion(productionProducer, true);
    await assert.rejects(criterion(withoutWitness(), true), /ADMITTED_ACK_APPLIED_OR_PENDING/);
    await criterion(productionProducer, true);
  } finally {
    for (const db of dbs) await db.end();
    await lab.admin.query('DROP SCHEMA IF EXISTS "' + ns + '" CASCADE');
    for (const role of [ackRole, readRole]) {
      await lab.admin.query('DROP OWNED BY "' + role + '"').catch(() => {});
      await lab.admin.query('DROP ROLE IF EXISTS "' + role + '"');
    }
  }
});

// Lane INC-C: one producer selection per consumer pass (the coordinator's
// only path; the NS_CONSUMER_ONE_SELECT switch and its two-selection arm here
// were deleted, C8(2), round-5 delta B1). An ACK admitted after the pass's selection, before its attempt, must
// still stop the alarm and stay pending (or applied) for the next selection.
// Control: the same component without the attempt's own suppression read (the
// naive move of the ACK read into the pass's selection) dispatches the alarm.
it('one select per pass: an ACK admitted after the pass selection stops the attempt and stays pending; control without the attempt read is red', async function () {
  const { randomBytes } = require('node:crypto');
  const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
  const ns = lab.name + '_onesel', ackRole = lab.name + '_onesel_ack', readRole = lab.name + '_onesel_read';
  const admission = require('../lib/tenant-notifications/ack-admission');
  const { createWriter, createReader } = require('../lib/tenant-alarms/postgres');
  const connect = require('../lib/storage/postgres-connection');
  const makeProducer = require('../lib/tenant-notifications/producer');
  const productionComponent = require('../lib/tenant-notifications/component');
  const withoutAttemptRead = () => {
    const file = require.resolve('../lib/tenant-notifications/component'), module = { exports: {} };
    const text = fs.readFileSync(file, 'utf8'), needle = 'return await allows({ tenant, notification: payload, at: c.instant(now()) }) === true && !closed;';
    assert(text.includes(needle)); vm.runInThisContext('(function(require,module,exports){' + text.replace(needle, 'return !closed;') + '\n})', { filename: file })(createRequire(file), module, module.exports);
    return module.exports;
  };
  const dbs = [];
  try {
    await require('../lib/migrations/postgres').run('up', { direct: true, connectionString: process.env.NS_TEST_POSTGRES_ADMIN_URI,
      namespace: ns, catalogue: require('../migrations/candidates/postgres-alarm-suppression-v1.json') });
    const login = async role => {
      const password = randomBytes(24).toString('hex');
      await lab.admin.query('CREATE ROLE "' + role + '" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD \'' + password + '\'');
      const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = role; url.password = password; return url.toString();
    };
    const ackUrl = await login(ackRole), readUrl = await login(readRole);
    for (const namespace of [ns, lab.name]) await lab.admin.query('GRANT USAGE ON SCHEMA "' + namespace + '" TO "' + ackRole + '"');
    await lab.admin.query('GRANT EXECUTE ON FUNCTION "' + lab.name + '".tenant_notification_mark_ack(uuid,text) TO "' + ackRole + '"');
    for (const table of ['schema_migrations', 'tenant_notification_heads', 'tenant_notification_requests', 'tenant_notification_state']) {
      await lab.admin.query('GRANT SELECT ON "' + lab.name + '".' + table + ' TO "' + ackRole + '"');
    }
    await lab.admin.query('GRANT SELECT,INSERT,UPDATE(acked_at,expires_at) ON "' + ns + '".tenant_alarm_suppression TO "' + ackRole + '"');
    await lab.admin.query('GRANT USAGE ON SCHEMA "' + ns + '" TO "' + readRole + '"');
    await lab.admin.query('GRANT SELECT ON "' + ns + '".tenant_alarm_suppression,"' + ns + '".schema_migrations TO "' + readRole + '"');
    const ackDb = await connect({ connectionString: ackUrl, max: 1, statement_timeout: 5000 }); dbs.push(ackDb);
    const readDb = await connect({ connectionString: readUrl, max: 1, statement_timeout: 5000 }); dbs.push(readDb);
    const consumer = 'inc-c-one-select', identity = 'inc-c-config';
    const admit = admission({ namespace: lab.name, consumer, alarmNamespace: ns, maxRows: 10, maxBytes: 65536, maxPayloadBytes: 10000 });
    const writer = createWriter({ connection: ackDb, namespace: ns, authorizeInTransaction: async () => true,
      admitAckInTransaction: args => admit({ ...args, configIdentity: identity }) });
    const reader = createReader({ connection: readDb, namespace: ns, maxRows: 10, maxBytes: 65536 });
    const state = async () => (await lab.admin.query('SELECT producer FROM "' + lab.name + '".tenant_notification_state WHERE tenant_id=$1 AND consumer=$2', [lab.A, consumer])).rows[0]?.producer;

    async function criterion (makeComponent) {
      await lab.admin.query('TRUNCATE "' + lab.name + '".tenant_notification_requests,"' + lab.name + '".tenant_notification_heads,"' + lab.name + '".tenant_notification_state,"' + ns + '".tenant_alarm_suppression');
      const output = Object.freeze({ tenant: lab.A, identity, runtimeId: 'inc-c-runtime', outputRevision: 1, inputCheckpoint: 0, eligible: true, contentDigest: 'c'.repeat(64),
        result: { now: Date.now(), requested: [{ kind: 'notify', level: 2, group: 'default', title: 'Synthetic urgent', message: 'Synthetic', plugin: { name: 'synthetic' } }] } });
      const p = makeProducer({ store: lab.store, reader, current: async () => output, version: async () => output,
        currentConfig: async tenant => ({ tenant, identity }), isCurrent: async () => true, consumer, now: () => Date.now(),
        maxRows: 10, maxBytes: 65536, maxPayloadBytes: 10000 });
      let selections = 0; const sends = [];
      const component = makeComponent({ store: lab.store, adapter: { id: consumer, send (row, callback) { sends.push(row.notification); callback(null, { accepted: true }); } },
        selectCycle: tenant => { selections++; return p.select(tenant); }, isCurrent: async () => true, allows: request => reader.allows(request),
        now: () => Date.now(), normalPolicy: 'realtime-cycle', requireIntentOrigin: true, maxRows: 10, maxPayloadBytes: 10000, maxInflight: 1,
        attemptTimeoutMs: 1000, retryDelayMs: 1, revalidate: (tenant, selection) => p.revalidate(selection) });
      try {
        // A pass: the coordinator's selection, an ACK admitted, then the attempt.
        selections++; const first = await p.select(lab.A);
        assert(first.result.emitted.some(row => row.level === 2), 'the pass selected the urgent alarm');
        const admitted = await writer.ack({ tenant: lab.A, args: [2, 'default', 600000] });
        assert.equal(admitted.accepted, true, 'ACK_ADMITTED');
        const attempted = await component.retry(lab.A, first);
        const between = await state();
        lab.trace('inc-c-one-select', { selections, sends: sends.length, results: attempted.results.map(row => row.state), ackPending: between.ackPending === true, acks: between.acks.length });
        assert.equal(selections, 1, 'SELECTIONS_PER_PASS');
        assert.equal(sends.filter(row => row.level === 2).length, 0, 'ACKED_ALARM_NOT_DISPATCHED');
        assert(between.acks.length > 0 || between.ackPending === true, 'ADMITTED_ACK_APPLIED_OR_PENDING');
        // The next pass's selection applies it.
        const next = await p.select(lab.A);
        await component.retry(lab.A, next);
        const after = await state();
        assert(after.acks.length > 0 && after.ackPending !== true, 'ACK_APPLIED_BY_NEXT_SELECTION');
        assert.equal(sends.filter(row => row.level === 2).length, 0, 'ACKED_ALARM_NOT_DISPATCHED');
      } finally { p.close(); await component.close(); }
    }
    await criterion(productionComponent);
    await assert.rejects(criterion(withoutAttemptRead()), /ACKED_ALARM_NOT_DISPATCHED/);
    await criterion(productionComponent);
  } finally {
    for (const db of dbs) await db.end();
    await lab.admin.query('DROP SCHEMA IF EXISTS "' + ns + '" CASCADE');
    for (const role of [ackRole, readRole]) {
      await lab.admin.query('DROP OWNED BY "' + role + '"').catch(() => {});
      await lab.admin.query('DROP ROLE IF EXISTS "' + role + '"');
    }
  }
});

// The selected ACK ledger is read without evaluator/pool membership. Real SQL
// proves the narrow reader/writer grants; transport/client admission stays separate.
it('native stream ACK reads persisted producer state without a live evaluator or pool and refuses a bypassed admission control', async function () {
  const { randomBytes } = require('node:crypto');
  const ns = lab.name + '_ack', role = lab.name + '_ack_reader';
  const password = randomBytes(24).toString('hex');
  const scope = require('../lib/storage/tenant-scope');
  const { EventEmitter } = require('node:events');
  const admission = require('../lib/tenant-notifications/ack-admission');
  const writerFactory = require('../lib/tenant-alarms/postgres').createWriter;
  let db;
  try {
    await require('../lib/migrations/postgres').run('up', { direct: true, connectionString: process.env.NS_TEST_POSTGRES_ADMIN_URI,
      namespace: ns, catalogue: require('../migrations/candidates/postgres-alarm-suppression-v1.json') });
    await lab.admin.query('CREATE ROLE "' + role + '" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD \'' + password + '\'');
    for (const namespace of [ns, lab.name]) await lab.admin.query('GRANT USAGE ON SCHEMA "' + namespace + '" TO "' + role + '"');
    await lab.admin.query('GRANT EXECUTE ON FUNCTION "' + lab.name + '".tenant_notification_mark_ack(uuid,text) TO "' + role + '"');
    for (const table of ['schema_migrations', 'tenant_notification_heads', 'tenant_notification_requests', 'tenant_notification_state']) {
      await lab.admin.query('GRANT SELECT ON "' + lab.name + '".' + table + ' TO "' + role + '"');
    }
    await lab.admin.query('GRANT SELECT,INSERT,UPDATE(acked_at,expires_at) ON "' + ns + '".tenant_alarm_suppression TO "' + role + '"');
    const url = new URL(process.env.NS_TEST_POSTGRES_ADMIN_URI); url.username = role; url.password = password;
    db = await require('../lib/storage/postgres-connection')({connectionString: url.toString(), max: 1, statement_timeout: 5000});
    const consumer = 'native-stream-ack', at = Date.now();
    const bus = new EventEmitter();
    const service = require('../lib/notifications').privateState({}, {bus, levels: require('../lib/levels'), ddata: {lastUpdated: at}}, {
      clock: () => at, maxRows: 20, maxBytes: 100000
    });
    service.notifications.requestNotify({level: 1, title: 'Synthetic', message: 'Synthetic', plugin: {name: 'synthetic'}});
    service.notifications.requestSnooze({level: 1, title: 'Synthetic', message: 'Synthetic', lengthMills: 120000});
    service.notifications.process();
    const producer = {alarms: service.snapshot(), effects: [], acks: [], output: null}; bus.emit('teardown');
    await scope.withTenant(lab.A, () => lab.store.consume({tenant: lab.A, consumer, at: lab.now,
      transform: async () => ({configIdentity: 'native-stream-current', producer, intents: []})}));
    const originalState = (await lab.admin.query('SELECT producer FROM "' + lab.name + '".tenant_notification_state WHERE tenant_id=$1 AND consumer=$2', [lab.A, consumer])).rows;
    const admit = admission({namespace: lab.name, consumer, alarmNamespace: ns, maxRows: 20, maxBytes: 100000, maxPayloadBytes: 10000});
    const operation = {tenant: lab.A, args: [1, 'default', 60000]};
    const writer = bypass => writerFactory({connection: db, namespace: ns, authorizeInTransaction: async () => true,
      ...(bypass ? {} : {admitAckInTransaction: args => admit({...args, configIdentity: 'native-stream-current'})})});
    const saved = () => lab.admin.query('SELECT tenant_id,alarm_group,alarm_level FROM "' + ns + '".tenant_alarm_suppression ORDER BY tenant_id,alarm_group,alarm_level');
    const normal = await writer(false).ack(operation); assert.equal(normal.accepted, false); assert.deepEqual((await saved()).rows, []);
    async function criterion (bypass) { const result = await writer(bypass).ack(operation); assert.equal(result.accepted, false, 'NATIVE_ACK_ACTIVE_PRODUCER_MUST_REFUSE'); }
    await assert.rejects(criterion(true), /NATIVE_ACK_ACTIVE_PRODUCER_MUST_REFUSE/);
    assert((await saved()).rows.length > 0, 'actual bypass wrote suppression');
    await lab.admin.query('DELETE FROM "' + ns + '".tenant_alarm_suppression');
    await criterion(false); assert.deepEqual((await saved()).rows, []);
    assert.deepEqual((await lab.admin.query('SELECT producer FROM "' + lab.name + '".tenant_notification_state WHERE tenant_id=$1 AND consumer=$2', [lab.A, consumer])).rows, originalState);
    const foreign = await writer(false).ack({...operation, tenant: lab.B}); assert.equal(foreign.accepted, true);
    assert((await saved()).rows.every(row => row.tenant_id === lab.B), 'A producer state never controls B');
  } finally {
    if (db) await db.end();
    await lab.admin.query('DROP SCHEMA IF EXISTS "' + ns + '" CASCADE');
    await lab.admin.query('DROP OWNED BY "' + role + '"').catch(() => {});
    await lab.admin.query('DROP ROLE IF EXISTS "' + role + '"');
  }
});

// OUTBOX-SCAN (2026-12-04): the evaluator's discovery sweep (evaluator-consumers.js
// notificationDeadlinesSql) takes the earliest 64 per arm. Each arm must read its
// due range in deadline order and stop at 64; reading every pending, attempting or
// producer-deadline row of the slice and sorting it makes the per-call cost grow with
// the backlog (PG-SCALE 2B: 2.8k -> 39k buffers per call as never-resolved rows
// accumulated). Kept gate, red on b192e8152 (0007 indexes have no deadline column).
it('reads at most 64 rows per discovery arm whatever the due backlog, in K=1 and K=4 slices', async function () {
  const { Client } = require('pg');
  const slice = require('../lib/pool-membership/slice');
  const { notificationDeadlinesSql } = require('../lib/server/serve/evaluator-consumers');
  const ns = '"' + lab.name + '"', route = 'synthetic-route', now = lab.now, tenants = 400, backlog = 3000;
  const tenant = 'md5(\'scan-\' || (g % ' + tenants + '))::uuid';
  const insert = (state, count, deadline, extra) => lab.admin.query('INSERT INTO ' + ns + '.tenant_notification_requests' +
    ' (tenant_id,request_id,consumer,dedup_key,origin,config_identity,payload,state,created_at,next_at,attempt,attempt_token,attempt_until)' +
    ' SELECT ' + tenant + ',gen_random_uuid(),$1,\'realtime-cycle:\' || g,\'synthetic\',\'scan-config\',\'{}\'::jsonb,$2,$3::bigint - g,' + deadline +
    ',0,' + extra + ' FROM generate_series(1,$4) g', [route, state, now, count]);
  await insert('pending', backlog, '$3::bigint - g', 'NULL,NULL');                       // due retries
  await insert('uncertain', backlog, '$3::bigint + 60000 + g', 'NULL,NULL');           // retries not yet due
  await insert('attempting', backlog, '$3::bigint', 'gen_random_uuid(),$3::bigint - g'); // expired attempts
  await insert('accepted', backlog, '$3::bigint - g', 'NULL,NULL');                      // history
  await lab.admin.query('INSERT INTO ' + ns + '.tenant_notification_state (tenant_id,consumer,revision,config_identity,producer)' +
    ' SELECT md5(\'scan-\' || g)::uuid,$1,1,\'scan-config\',CASE WHEN g % 10 = 0 THEN \'{"ackPending":true}\'::jsonb' +
    ' ELSE jsonb_build_object(\'repeatAt\',$2::bigint - g) END FROM generate_series(0,$3) g', [route, now, tenants - 1]);
  await lab.admin.query('ANALYZE ' + ns + '.tenant_notification_requests'); await lab.admin.query('ANALYZE ' + ns + '.tenant_notification_state');
  const candidates = (await lab.admin.query('SELECT tenant_id::text AS tenant,next_at AS deadline FROM ' + ns + '.tenant_notification_requests' +
    ' WHERE consumer=$1 AND state IN (\'pending\',\'uncertain\') AND next_at<=$2 UNION ALL SELECT tenant_id::text,attempt_until FROM ' + ns +
    '.tenant_notification_requests WHERE consumer=$1 AND state=\'attempting\' AND attempt_until<=$2 UNION ALL SELECT tenant_id::text,' +
    'CASE WHEN producer @> \'{"ackPending":true}\'::jsonb THEN 0 ELSE (producer->>\'repeatAt\')::bigint END FROM ' + ns +
    '.tenant_notification_state WHERE consumer=$1', [route, now])).rows.map(row => ({ tenant: row.tenant, at: Number(row.deadline) }));
  const worker = new Client({ connectionString: lab.childConfig.connectionString }); await worker.connect();
  try {
    for (const [count, ordinal] of [[1, 0], [4, 1]]) {
      const sql = notificationDeadlinesSql(ns, count, ordinal), values = [route, [], now, ...sql.values];
      const expected = candidates.filter(row => slice.bucket(row.tenant, count) === ordinal)
        .sort((a, b) => a.at - b.at || (a.tenant < b.tenant ? -1 : a.tenant > b.tenant ? 1 : 0)).slice(0, 64);
      const got = (await lab.connection.readOnly(sql.text, values)).rows.map(row => ({ tenant: row.tenant, at: Number(row.deadline) }));
      assert.deepEqual(got, expected, 'NOTIFICATION_DEADLINES_EARLIEST_64');
      const plan = (await worker.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql.text, values)).rows[0]['QUERY PLAN'][0];
      const arms = [];
      (function walk (node) {
        if (node['Node Type'] === 'Append' || node['Node Type'] === 'Merge Append') { arms.push(...node.Plans); return; }
        for (const child of node.Plans || []) walk(child);
      })(plan.Plan);
      const read = arms.map(arm => {
        let rows = 0;
        (function walk (node) {
          if (/Scan$/.test(node['Node Type'])) rows += node['Actual Rows'] * node['Actual Loops'] + (node['Rows Removed by Filter'] || 0) + (node['Rows Removed by Index Recheck'] || 0);
          for (const child of node.Plans || []) walk(child);
        })(arm);
        return rows;
      });
      lab.trace('discovery-scan', { count, ordinal, backlog, read, buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'], ms: plan['Execution Time'] });
      assert.equal(arms.length, 3);
      for (const rows of read) assert(rows <= 64, 'NOTIFICATION_DEADLINES_BOUNDED_SCAN: an arm read ' + rows + ' rows for a LIMIT 64 (K=' + count + ')');
    }
  } finally { await worker.end(); }
});

// Retention (option B, 2026-12-04; lib/tenant-notifications/postgres.js
// retainIn). Each producer consume pass deletes up to 64 accepted or
// cancelled realtime requests older than 24 h that no current producer effect
// names, with the heads that point at them, under the tenant binding.
const RETAIN_DAY = 24 * 60 * 60 * 1000;
async function seedOutbox (rows, heads, states) {
  for (const row of rows) {
    await lab.admin.query(`INSERT INTO "${lab.name}".tenant_notification_requests (tenant_id,request_id,consumer,dedup_key,origin,config_identity,payload,state,created_at,next_at,attempt,accepted_at,receipt)
      VALUES ($1,$2,$3,$4,$5,'retention-config',$6::jsonb,$7,$8,$8,1,$9,'null'::jsonb)`,
    [row.tenant, row.id, row.consumer, row.key, row.origin, JSON.stringify(notification()), row.state, row.at, row.state === 'accepted' ? row.at : null]);
  }
  for (const head of heads) await lab.admin.query(`INSERT INTO "${lab.name}".tenant_notification_heads (tenant_id,consumer,dedup_key,request_id,blocked_until) VALUES ($1,$2,$3,$4,0)`,
    [head.tenant, head.consumer, head.key, head.id]);
  for (const state of states) await lab.admin.query(`INSERT INTO "${lab.name}".tenant_notification_state (tenant_id,consumer,revision,config_identity,producer) VALUES ($1,$2,1,'retention-config',$3::jsonb)`,
    [state.tenant, state.consumer, JSON.stringify({ alarms: [], acks: [], output: null, effects: state.origins.map(origin => ({ origin, payload: { clear: true, title: 'All Clear', message: 'Synthetic', group: 'default' } })) })]);
}
const unchangedPass = (tenant, consumer, at) => scope.withTenant(tenant, () => lab.store.consume({ tenant, consumer, at,
  transform: async previous => ({ configIdentity: previous.config_identity, producer: previous.producer, intents: [] }) }));

it('retention deletes old finished unreferenced requests with their own heads, and keeps referenced, young, active, superseded heads and other tenants', async function () {
  const { randomUUID } = require('node:crypto');
  const consumer = 'retention-route', now = lab.now, old = now - RETAIN_DAY - 1, young = now - RETAIN_DAY + 60000, ancient = now - 30 * RETAIN_DAY;
  const rows = [], heads = [], named = {};
  const add = (tenant, label, state, at, { head = true, policy = 'realtime-cycle', origin = label + '-origin' } = {}) => {
    const row = { tenant, id: randomUUID(), consumer, key: policy + ':retention:' + label, origin, state, at };
    rows.push(row); if (head) heads.push({ tenant, consumer, key: row.key, id: row.id });
    named[tenant + ':' + label] = row; return row;
  };
  for (const tenant of [lab.A, lab.B]) {
    add(tenant, 'old-accepted', 'accepted', old);
    add(tenant, 'old-cancelled', 'cancelled', old);
    add(tenant, 'referenced-accepted', 'accepted', ancient);
    add(tenant, 'young-accepted', 'accepted', young);
    for (const state of ['pending', 'uncertain', 'attempting']) add(tenant, 'old-' + state, state, old);
    add(tenant, 'old-pushnotify', 'accepted', old, { policy: 'pushnotify' });
    // A cancelled request superseded under the same key: its head has moved on
    // to the current (pending) request, so only the cancelled request goes.
    const current = add(tenant, 'superseded-current', 'pending', old);
    rows.push({ ...current, id: randomUUID(), state: 'cancelled', at: old - 1000 }); named[tenant + ':superseded-old'] = rows.at(-1);
  }
  await seedOutbox(rows, heads, [lab.A, lab.B].map(tenant => ({ tenant, consumer, origins: ['referenced-accepted-origin'] })));
  const result = await unchangedPass(lab.A, consumer, now);
  const left = new Set((await lab.rows(lab.A)).map(row => row.request_id));
  const leftHeads = new Set((await lab.heads(lab.A)).map(head => head.request_id));
  lab.trace('retention-selection', { retired: result.retired, left: left.size, heads: leftHeads.size });
  for (const label of ['old-accepted', 'old-cancelled', 'superseded-old']) assert(!left.has(named[lab.A + ':' + label].id), 'NOTIFICATION_RETENTION_DELETES ' + label);
  for (const label of ['old-accepted', 'old-cancelled']) assert(!leftHeads.has(named[lab.A + ':' + label].id), 'NOTIFICATION_RETENTION_DELETES_OWN_HEAD ' + label);
  for (const label of ['referenced-accepted', 'young-accepted', 'old-pending', 'old-uncertain', 'old-attempting', 'old-pushnotify', 'superseded-current']) {
    assert(left.has(named[lab.A + ':' + label].id), 'NOTIFICATION_RETENTION_KEEPS ' + label);
    assert(leftHeads.has(named[lab.A + ':' + label].id), 'NOTIFICATION_RETENTION_KEEPS_HEAD ' + label);
  }
  assert.deepEqual(result.retired, { requests: 3, heads: 2 });
  assert.equal((await lab.rows(lab.B)).length, rows.filter(row => row.tenant === lab.B).length, 'NOTIFICATION_RETENTION_TENANT_BOUND');
  assert.equal((await lab.heads(lab.B)).length, heads.filter(head => head.tenant === lab.B).length, 'NOTIFICATION_RETENTION_TENANT_BOUND_HEADS');
});

it('retention deletes at most 64 requests per pass whatever the backlog', async function () {
  const { randomUUID } = require('node:crypto');
  const consumer = 'retention-route', old = lab.now - 2 * RETAIN_DAY, rows = [];
  for (let i = 0; i < 200; i++) rows.push({ tenant: lab.A, id: randomUUID(), consumer, key: 'realtime-cycle:retention:' + i, origin: 'backlog-' + i, state: i % 5 ? 'accepted' : 'cancelled', at: old + i });
  await seedOutbox(rows, rows, [{ tenant: lab.A, consumer, origins: [] }]);
  const passes = [];
  for (let i = 0; i < 4; i++) passes.push((await unchangedPass(lab.A, consumer, lab.now)).retired);
  lab.trace('retention-backlog', { passes });
  assert.deepEqual(passes.map(pass => pass.requests), [64, 64, 64, 8], 'NOTIFICATION_RETENTION_BOUNDED_PASS');
  assert.deepEqual(passes.map(pass => pass.heads), [64, 64, 64, 8]);
  assert.equal((await lab.rows()).length, 0); assert.equal((await lab.heads()).length, 0);
});

// The safety gate. An ACK's clear stays a current producer effect, and its
// accepted request is that effect's dedup record, for as long as the group
// emits nothing new (producer-state.js). Retention must keep it at any age:
// the next passes neither refuse (NOTIFICATION_REQUEST_MISSING) nor deliver the
// clear twice. Control: the same store without the reference check is red.
it('retention keeps a finished request that a current producer effect names at any age; control without the reference check delivers the clear twice', async function () {
  const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
  const makeProducer = require('../lib/tenant-notifications/producer');
  const makeNotifier = require('../lib/tenant-notifications/component');
  const { contentDigest } = require('../lib/server/serve/evaluator-runtime');
  const { filterEmitted } = require('../lib/tenant-alarms/cycle');
  const levels = require('../lib/levels');
  const env = require('../lib/server/tenant-app/environment')({ settings: { enable: ['simplealarms'] } });
  const view = require('../lib/data/views')(env, { language: require('../lib/language')(), levels, moment: require('moment-timezone') });
  const withoutReferenceCheck = () => {
    const file = require.resolve('../lib/tenant-notifications/postgres'), module = { exports: {} };
    const text = fs.readFileSync(file, 'utf8');
    const needle = " AND NOT EXISTS (SELECT 1 FROM ' + states + ' s WHERE s.tenant_id=$1 AND s.consumer=$2' +\n    ' AND s.producer->\\'effects\\' @> jsonb_build_array(jsonb_build_object(\\'origin\\',r.origin)))";
    assert(text.includes(needle), 'retention reference check present');
    vm.runInThisContext('(function(require,module,exports){' + text.replace(needle, "' + '") + '\n})', { filename: file })(createRequire(file), module, module.exports);
    return module.exports({ connection: lab.connection, namespace: lab.name, maxRows: 10, maxBytes: 65536 });
  };
  async function scenario (store) {
    await lab.reset();
    const consumer = 'retention-realtime', start = lab.now; let at = start, source, acks = [];
    const clinical = mgdl => {
      const ddata = require('../lib/data/ddata')(); ddata.lastUpdated = at;
      ddata.sgvs = [{ _id: 'synthetic', mgdl, mills: at - 1000, type: 'sgv', direction: 'Flat' }];
      const result = { tenant: lab.A, ...view.evaluateCycle({ now: at, ddata }) };
      source = { tenant: lab.A, identity: 'retention-config', runtimeId: 'retention-runtime', outputRevision: 1, inputCheckpoint: 0, eligible: true, contentDigest: contentDigest(result), result };
    };
    const reader = { read: async () => acks, allows: async ({ tenant, notification, at }) => filterEmitted([notification], acks, { tenant, at }).length === 1 };
    const delivered = [];
    const producer = makeProducer({ store, reader, current: () => source, currentConfig: async () => ({ tenant: lab.A, identity: source.identity }), isCurrent: async () => true,
      consumer, now: () => at, maxRows: 10, maxBytes: 65536, maxPayloadBytes: 10000 });
    const notifier = makeNotifier({ store, adapter: { id: consumer, send (row, callback) { delivered.push({ id: row.id, clear: row.notification.clear === true }); callback(null, { accepted: true }); } },
      selectCycle: producer.select, isCurrent: async () => true, allows: reader.allows, now: () => at, normalPolicy: 'realtime-cycle', requireIntentOrigin: true,
      maxRows: 10, maxPayloadBytes: 10000, maxInflight: 1, attemptTimeoutMs: 1000, retryDelayMs: 1 });
    const pass = async () => { await producer.select(lab.A); await notifier.retry(lab.A); };
    try {
      clinical(50); await pass();
      assert.deepEqual(delivered.map(row => row.clear), [false], 'urgent alarm delivered');
      at += 1000; acks = [{ tenant: lab.A, group: 'default', level: 2, ackedAt: at, expiresAt: start + 3 * RETAIN_DAY }];
      at += 1000; await pass();
      assert.deepEqual(delivered.map(row => row.clear), [false, true], 'ACK clear delivered');
      const clear = delivered[1].id;
      // A quiet day and more: the same acknowledged condition, repeated on the heartbeat.
      const outcomes = [];
      for (const step of [RETAIN_DAY + 60000, 60000, 60000]) {
        at += step;
        try { await pass(); outcomes.push('ok'); } catch (error) { outcomes.push(error.message); }
      }
      const effects = (await lab.admin.query(`SELECT producer FROM "${lab.name}".tenant_notification_state WHERE tenant_id=$1`, [lab.A])).rows[0].producer.effects;
      const rows = await lab.rows(), heads = await lab.heads();
      return { delivered, clear, outcomes, effects, rows, heads };
    } finally { producer.close(); await notifier.close(); }
  }
  const control = await scenario(withoutReferenceCheck());
  lab.trace('retention-reference-control', { delivered: control.delivered.length, outcomes: control.outcomes, rows: control.rows.map(row => row.state) });
  assert(control.delivered.length > 2 || control.outcomes.some(outcome => outcome !== 'ok'), 'control without the reference check must deliver twice or refuse');
  const kept = await scenario(lab.store);
  lab.trace('retention-reference-kept', { delivered: kept.delivered.length, outcomes: kept.outcomes, rows: kept.rows.map(row => [row.state, row.request_id === kept.clear]) });
  assert.deepEqual(kept.outcomes, ['ok', 'ok', 'ok'], 'NOTIFICATION_RETENTION_NO_REQUEST_MISSING');
  assert.equal(kept.delivered.length, 2, 'NOTIFICATION_RETENTION_NO_DOUBLE_DELIVERY');
  assert.equal(kept.effects.length, 1); assert.equal(kept.effects[0].payload.clear, true, 'the clear is still a current producer effect');
  assert.deepEqual(kept.rows.map(row => [row.request_id, row.state]), [[kept.clear, 'accepted']], 'NOTIFICATION_RETENTION_KEEPS_REFERENCED (the alarm request is retired)');
  assert.deepEqual(kept.heads.map(head => head.request_id), [kept.clear]);
});
});
