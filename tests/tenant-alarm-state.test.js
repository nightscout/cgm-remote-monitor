'use strict';

const assert = require('node:assert/strict');
const scope = require('../lib/storage/tenant-scope');
const protocol = require('./fixtures/tenant-alarm-protocol');
const c = require('../lib/tenant-alarms/contract');
const { createWriter, createReader } = require('../lib/tenant-alarms/postgres');

describe('durable tenant alarm state source protocol', function () {
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  it('requires explicit transaction authority and a bounded reader', function () {
    assert.throws(() => createWriter(), TypeError);
    const f = protocol();
    assert.throws(() => createWriter({ connection: f.db }), /authority/);
    assert.throws(() => createReader({ connection: f.db }), /bounds/);
  });
  it('requires the explicit read-only capability and binds the reader to it', async function () {
    const f = protocol();
    assert.throws(() => createReader({ connection: {query() {}, snapshotTransaction() {}}, maxRows: 1, maxBytes: 100 }), /explicit tenant transaction/);
    await f.reader.read({ tenant: f.A, at: f.now });
    assert.equal(f.calls.filter(call => call === 'READ_ONLY').length, 1, 'ALARM_READER_MUST_USE_READ_ONLY_PORT');
  });
  it('persists original expiry and ignores an active repeat across fresh writer handles', async function () {
    const f = protocol(), op = f.operation();
    const first = await f.writer.ack(op), expiry = first.rows[0].expiresAt;
    f.now += 100;
    const fresh = createWriter({ connection: f.db, authorizeInTransaction: async () => true });
    const repeated = await fresh.ack({ ...op, args: [1, 'default', 10000] });
    assert.equal(repeated.accepted, false, 'ALARM_REPEAT_NO_SLIDE active repeat is ignored');
    assert.equal(repeated.rows[0].expiresAt, expiry, 'ALARM_RESTART_ORIGINAL_EXPIRY restart retains absolute expiry');
    assert.equal(f.rows()[0].expires_at, String(expiry));
    f.now = expiry;
    const renewed = await fresh.ack(op);
    assert.equal(renewed.accepted, true, 'legacy ack repeat guard is strict < at expiry');
    assert.equal(renewed.rows[0].expiresAt, expiry + 1000);
  });
  it('serializes concurrent repeats without sliding the first accepted window', async function () {
    const f = protocol(), first = f.now;
    const results = await Promise.all([f.writer.ack(f.operation()), f.writer.ack(f.operation(1, 'default', 10000))]);
    assert.deepEqual(results.map(result => result.accepted), [true, false], 'ALARM_CONCURRENT_NO_SLIDE only the first window is accepted');
    assert.equal(f.rows()[0].expires_at, String(first + 1000));
  });
  it('applies level2 to level1 atomically while preserving already-active lower-level expiry', async function () {
    const f = protocol();
    const warn = await f.writer.ack(f.operation(1, 'pump', 5000)); f.now += 10;
    const urgent = await f.writer.ack(f.operation(2, 'pump', 1000));
    assert.deepEqual(urgent.rows.map(row => row.level), [2, 1], 'ALARM_LEVEL_CASCADE urgent suppression includes warning');
    assert.equal(urgent.rows[1].expiresAt, warn.rows[0].expiresAt);
    const urgentExpiry = urgent.rows[0].expiresAt;
    f.now += 100;
    assert.equal((await f.writer.ack(f.operation(2, 'pump', 10000))).accepted, false);
    assert.equal(f.rows().find(row => row.alarm_level === 2).expires_at, String(urgentExpiry));
    const g = protocol(); g.failCommit = true;
    await assert.rejects(g.writer.ack(g.operation(2)), /COMMIT_REFUSAL/);
    assert.deepEqual(g.rows(), [], 'both suppression rows roll back together');
  });
  it('keeps tenant/group state isolated and refuses foreign scope before SQL', async function () {
    const f = protocol();
    await f.writer.ack(f.operation(1, 'same', 1000));
    await f.writer.ack(f.operation(2, 'same', 2000, f.B));
    const a = await f.reader.read({ tenant: f.A, at: f.now });
    assert.deepEqual(a.map(row => [row.tenant, row.level]), [[f.A, 1]], 'ALARM_TENANT_ISOLATION no foreign suppression');
    const calls = f.calls.length;
    await assert.rejects(scope.withTenant(f.B, () => f.writer.ack(f.operation())), /TENANT_MISMATCH/);
    assert.equal(f.calls.length, calls);
  });
  it('leaves an omitted duration to the ACK decision and refuses null, zero, malformed or overflowing values', async function () {
    // A single site's ackFromClient chooses min(30 min, maximum) for an omitted
    // duration and refuses null and 0 (C2(8)); without a selected producer the
    // writer keeps 30 minutes.
    assert.equal(c.args([1, 'default']).duration, undefined);
    assert.equal(c.args([1, 'default', undefined]).duration, undefined);
    for (const args of [[0, 'default', 1], [1, '', 1], [1, 'x', -1], [1, 'x', '10'], [1, 'x', Infinity], [1, 'x', false], [1, 'x', null], [1, 'x', 0]]) assert.throws(() => c.args(args), /INVALID/);
    assert.equal((await protocol().writer.ack({ ...protocol().operation(), args: [1, 'default'] })).rows[0].expiresAt - 10000000, 1800000);
    const f = protocol(); f.now = c.LIMIT - 10;
    await assert.rejects(f.writer.ack(f.operation()), /TIME_INVALID/);
    assert.deepEqual(f.rows(), []);
    assert.throws(() => c.row({ tenant_id: f.A, alarm_group: 'x', alarm_level: 1, acked_at: null, expires_at: 10 }, f.A), /INVALID/);
  });
  it('takes a direction as the 4th ack value and keeps high and low snoozes apart', async function () {
    assert.equal(c.args([1, 'default', 1000, 'high']).eventName, 'high');
    for (const value of ['', 'HIGH', 'urgent', 1, null]) assert.throws(() => c.args([1, 'default', 1000, value]), /INVALID/);
    assert.throws(() => c.args([1, 'default', 1000, 'low', 'extra']), /ARGUMENTS_INVALID/);
    const f = protocol();
    const high = await f.writer.ack(f.operation(1, 'default', 1000, f.A, 'high'));
    const low = await f.writer.ack(f.operation(1, 'default', 1000, f.A, 'low'));
    assert.deepEqual([high.accepted, low.accepted], [true, true], 'a high snooze leaves the low timer free');
    assert.deepEqual(f.rows().map(row => row.alarm_direction).sort(), ['high', 'low']);
    const read = await f.reader.read({ tenant: f.A, at: f.now });
    assert.deepEqual(read.map(row => row.direction), ['high', 'low']);
  });
  it('extends a shorter same-direction warning snooze to an urgent ACK expiry, never shortening one', async function () {
    const f = protocol();
    const warn = await f.writer.ack(f.operation(1, 'default', 1000, f.A, 'low')); f.now += 10;
    const urgent = await f.writer.ack(f.operation(2, 'default', 5000, f.A, 'low'));
    assert.equal(urgent.rows[1].expiresAt, urgent.rows[0].expiresAt, 'ALARM_URGENT_EXTENDS_WARNING');
    assert.ok(urgent.rows[1].expiresAt > warn.rows[0].expiresAt);
    const other = await f.writer.ack(f.operation(1, 'default', 1000, f.A, 'high'));
    assert.equal(other.accepted, true, 'the opposite direction keeps its own warning timer');
  });
  it('refuses current authority inside the transaction before persistence', async function () {
    const f = protocol(); f.allowed = false;
    await assert.rejects(f.writer.ack(f.operation()), /AUTHORITY_REFUSED/);
    assert.deepEqual(f.rows(), []);
    assert.equal(f.calls.some(call => call.text?.startsWith('INSERT')), false);
  });
  it('enforces row and byte bounds without returning partial suppression', async function () {
    const f = protocol(); await f.writer.ack(f.operation(2));
    const rowReader = createReader({ connection: f.db, maxRows: 1, maxBytes: 10000 });
    await assert.rejects(rowReader.read({ tenant: f.A, at: f.now }), /READ_ROW_BOUND/);
    const byteReader = createReader({ connection: f.db, maxRows: 10, maxBytes: 1 });
    await assert.rejects(byteReader.read({ tenant: f.A, at: f.now }), /READ_BYTE_BOUND/);
  });
});
