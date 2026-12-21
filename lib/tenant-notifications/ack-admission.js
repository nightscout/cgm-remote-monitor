'use strict';

const producer = require('./producer-state');
const alarm = require('../tenant-alarms/contract');
const c = require('./contract');
const alarmDirection = require('../alarm-direction');
const { SCHEMA } = require('../migrations/postgres-check');

// The original socket authority is checked in this transaction before this
// hook. Its restricted function marks only that tenant's producer for selection.
// An ACK admitted since the last producer pass (the ackPending mark) is not
// yet in the producer state; on a single site it retired the active alarm. The
// active alarm's own row, written after that alarm was last delivered and not
// among the ACKs the producer has seen, is applied as the producer would apply
// it, so a later ACK is decided as on a single site, also once the row has
// expired. The row is read in this transaction, under the producer lock.
async function unseenAck (connection, tenant, group, previous, service) {
  if (Array.isArray(previous.alarms)) return;
  const event = previous.alarms.active.find(row => row.group === group);
  if (!event) return;
  const direction = alarmDirection(event.eventName) || '';
  const timer = previous.alarms.alarms.find(row => row.level === event.level && row.group === group && (row.direction || '') === direction);
  if (timer?.lastEmitTime === undefined) return;
  const found = (await connection.query('SELECT tenant_id,alarm_group,alarm_level,alarm_direction,acked_at,expires_at FROM ' + alarm.TABLE +
    ' WHERE tenant_id=$1 AND alarm_group=$2 AND alarm_level=$3 AND alarm_direction=$4', [tenant, group, event.level, direction])).rows;
  if (found.length !== 1) return;
  const row = alarm.row(found[0], tenant);
  if (row.ackedAt < timer.lastEmitTime || previous.acks.includes(producer.ackKey(row))) return;
  service.ackAt(row.level, row.group, row.expiresAt - row.ackedAt, row.direction, row.ackedAt);
}
module.exports = function ackAdmission ({consumer, maxRows, maxBytes, maxPayloadBytes}) {
  if (typeof consumer !== 'string' || !c.NAME.test(consumer)) throw new TypeError('Explicit selected notification ACK state required');
  for (const [name, value] of Object.entries({maxRows, maxBytes, maxPayloadBytes})) c.integer(value, name);
  // User ACK does not require a live evaluator, assignment or notification owner.
  const table = SCHEMA + '.tenant_notification_state';
  // The decision is a single site's ackFromClient (lib/notifications.js) on the
  // locked producer state: an active alarm of that level, the direction when
  // given, a duration bounded by the tenant's snooze choices (`env`, from the
  // same config read as `configIdentity`). It returns the direction and
  // duration the suppression row stores.
  return async function admitAck ({connection, operation, at, configIdentity, env}) {
    if (typeof configIdentity !== 'string' || !configIdentity) throw new TypeError('Fresh selected producer config identity required');
    if (typeof env?.settings?.snoozeMinsForAlarmEvent !== 'function') throw new TypeError('Selected producer settings required');
    const tenant = alarm.tenant(operation?.tenant), input = alarm.args(operation?.args);
    await producer.lock(connection, tenant, consumer);
    const rows = (await connection.query('SELECT * FROM ' + table + ' WHERE tenant_id=$1 AND consumer=$2', [tenant, consumer])).rows;
    const pending = rows[0]?.producer?.ackPending === true;
    if (pending) delete rows[0].producer.ackPending;
    if (rows.length > 1 || Buffer.byteLength(JSON.stringify(rows)) > maxBytes) throw new Error('NOTIFICATION_ACK_STATE_BOUND');
    const time = (await connection.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms /* notification-ack-time */')).rows;
    if (time.length !== 1) throw new Error('NOTIFICATION_ACK_TIME_INVALID');
    at = alarm.storedInstant(time[0].now_ms);
    // No producer state: no alarm was delivered, so there is nothing to acknowledge.
    if (!rows.length) return {accepted:false,at};
    const emitted = [], previous = producer.bounded(rows[0].producer, {maxRows, maxBytes});
    const service = producer.service(previous.alarms, at, {maxRows, maxBytes, maxPayloadBytes}, emitted, undefined, env);
    try {
      if (pending) await unseenAck(connection, tenant, input.group, previous, service);
      const decided = service.decideAt(input.level, input.group, input.duration, input.eventName, at);
      if (!decided) return {accepted:false,at};
      await connection.query(
        'SELECT /* notification-ack-discovery */ ' + SCHEMA + '.tenant_notification_mark_ack($1,$2)', [tenant, consumer]);
      return {accepted:true,at,direction:decided.direction,duration:decided.duration};
    }
    finally { service.close(); }
  };
};
