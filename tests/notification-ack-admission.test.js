'use strict';
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const scope = require('../lib/storage/tenant-scope');
const notificationFixture = require('./fixtures/tenant-notifications');
const alarmFixture = require('./fixtures/tenant-alarm-protocol');
const privateService = require('../lib/tenant-notifications/private-state');
const levels = require('../lib/levels');
const makeWriter = require('../lib/tenant-alarms/postgres').createWriter;
const admission = require('../lib/tenant-notifications/ack-admission');

describe('selected ACK and producer share durable state admission', function () {
  let mode;
  beforeEach(function () {mode = scope.getTenancyMode(); scope.setTenancyMode('multi');});
  afterEach(function () {scope.setTenancyMode(mode);});
  // C2(8) as amended 2026-12-16: the decision is ackFromClient on the locked
  // producer state, with the tenant's snooze choices (30-120 min by default).
  const env = require('../lib/server/tenant-app/environment')({settings: {}});
  function setup (notice) {
    const n = notificationFixture(), a = alarmFixture(), consumer = 'realtime-selected', at = a.now;
    const bus = new EventEmitter(), service = privateService(env, {bus, levels, ddata: {lastUpdated: at}}, {
      clock: () => at, maxRows: 20, maxBytes: 100000
    });
    service.notifications.requestNotify({level:1,title:'Synthetic',message:'Synthetic',plugin:{name:'synthetic'},...notice});
    service.notifications.process();
    const producer = {alarms: service.snapshot(), effects: [], acks: [], output:null}; bus.emit('teardown');
    return {n, a, consumer, at, producer};
  }
  async function writerFor ({n, a, consumer, producer}, stored = true) {
    if (stored) await scope.withTenant(n.A, () => n.store.consume({tenant:n.A,consumer,at:n.now(),transform:async () => ({configIdentity:'config-current',producer,intents:[]})}));
    const selectedKeys = n.calls.filter(row => row.sql?.includes('notification-producer-lock')).map(row => row.values[0]);
    const seen = {locks: [], writes: 0, selectedKeys};
    const connection = {transaction: fn => n.connection.transaction(() => a.db.transaction(fn)), async query (sql, values) {
      if (sql.includes('notification-ack-time')) return a.db.query(sql, values);
      if (sql.includes('notification-') || sql.includes('tenant_notification_state')) {
        assert.ok(!sql.includes('FOR UPDATE'), 'ACK state SELECT must require no UPDATE authority');
        if (sql.includes('notification-producer-lock')) seen.locks.push(values[0]);
        const result = await n.connection.query(sql, values);
        if (sql.includes('notification-readiness-table')) for (const row of result.rows) {
          row.inserts = false; row.any_writes = false; row.columns.forEach(column => {column.inserts = false; column.updates = false;});
        }
        return result;
      }
      if (sql.startsWith('INSERT')) seen.writes++;
      return a.db.query(sql, values);
    }};
    const admit = admission({consumer,maxRows:20,maxBytes:100000,maxPayloadBytes:10000});
    const writer = makeWriter({connection,authorizeInTransaction:async () => true,
      admitAckInTransaction: args => admit({...args,configIdentity:'config-current',env})});
    return {writer, seen};
  }
  it('uses the same STATE advisory key and actual shipping ACK decision before suppression write without UPDATE authority', async function () {
    const f = setup(), {n, a, at, producer} = f, {writer, seen} = await writerFor(f);
    a.now = at + 100;
    const refused = await writer.ack(a.operation(2,'default',1000));
    assert.equal(refused.accepted,false,'ACK_LEVEL_NOT_ACTIVE'); assert.equal(seen.writes,0);
    assert.deepEqual(a.rows(),[]); assert.deepEqual(seen.locks,[seen.selectedKeys[0]], 'ACK_SHARED_PRODUCER_LOCK_KEY');
    assert.deepEqual(n.producerStates()[0].producer,producer,'ACK_STATE_SELECT_ONLY');
    a.now = at + 1000; const accepted = await writer.ack(a.operation(1,'default',1000));
    assert.equal(accepted.accepted,true); assert.equal(a.rows().length,1);
    assert.ok(a.rows().every(row => Number(row.acked_at) === at + 1000 && Number(row.expires_at) === at + 2000 && row.alarm_direction === ''));
    assert.deepEqual(n.producerStates()[0].producer.alarms,producer.alarms,'ACK admission never writes producer state');
  });
  it('refuses an ACK without an active alarm', async function () {
    const f = setup(), {a} = f, {writer, seen} = await writerFor(f, false);
    assert.equal((await writer.ack(a.operation(1,'default',1000))).accepted,false,'ACK_NO_PRODUCER_STATE');
    const g = setup({level:0}), cleared = await writerFor(g);
    assert.equal((await cleared.writer.ack(g.a.operation(1,'default',1000))).accepted,false,'ACK_NO_ACTIVE_ALARM');
    assert.equal(seen.writes + cleared.seen.writes,0);
  });
  it('refuses a duration over the tenant snooze choices and chooses min(30 min, maximum) when omitted', async function () {
    const f = setup(), {a, at} = f, {writer, seen} = await writerFor(f);
    assert.equal((await writer.ack(a.operation(1,'default',121 * 60000))).accepted,false,'ACK_DURATION_BOUND');
    assert.equal(seen.writes,0);
    const omitted = await writer.ack({...a.operation(), args:[1,'default']});
    assert.equal(omitted.accepted,true); assert.equal(omitted.rows[0].expiresAt - at, 30 * 60000);
  });
  // C2(8) as amended 2026-12-16: on a single site an ACK retires the active
  // alarm; with no producer pass since, a later ACK finds none and is refused,
  // also after the first ACK's row has expired.
  it('refuses an ACK after the active alarm\'s ACK row expired with no producer pass since', async function () {
    const f = setup({eventName:'high'}), {a, at} = f, {writer} = await writerFor(f);
    a.now = at + 1000; assert.equal((await writer.ack(a.operation(1,'default',60000,a.A,'high'))).accepted,true);
    a.now = at + 1000 + 60000 + 1;
    const again = await writer.ack(a.operation(1,'default',60000,a.A,'high'));
    assert.equal(again.accepted,false,'ACK_AFTER_UNREPEATED_EXPIRY');
    assert.equal(Number(a.rows()[0].acked_at),at + 1000,'the expired row is not replaced');
  });
  it('admits an ACK of an alarm delivered again after an earlier ACK row', async function () {
    const f = setup({eventName:'high'}), {a, at, producer} = f;
    const timer = producer.alarms.alarms.find(row => row.level === 1);
    timer.lastEmitTime = at + 5000; producer.ackPending = true;
    const {writer} = await writerFor(f);
    await scope.withTenant(a.A, () => a.db.transaction(() => a.db.query('INSERT', [a.A,'default',1,'high',at + 1000,at + 2000])));
    a.now = at + 6000;
    assert.equal((await writer.ack(a.operation(1,'default',60000,a.A,'high'))).accepted,true,'ACK_AFTER_REDELIVERY');
  });
  it('stores the active alarm direction and refuses the opposite one', async function () {
    const f = setup({eventName:'high'}), {a} = f, {writer} = await writerFor(f);
    assert.equal((await writer.ack(a.operation(1,'default',1000,a.A,'low'))).accepted,false,'ACK_DIRECTION_MISMATCH');
    const accepted = await writer.ack(a.operation(1,'default',1000,a.A,'high'));
    assert.equal(accepted.accepted,true); assert.deepEqual(a.rows().map(row => row.alarm_direction),['high']);
    const g = setup({eventName:'low'}), other = await writerFor(g);
    const untagged = await other.writer.ack(g.a.operation(1,'default',1000));
    assert.equal(untagged.accepted,true,'an older client omits the direction'); assert.deepEqual(g.a.rows().map(row => row.alarm_direction),['low']);
  });
});
