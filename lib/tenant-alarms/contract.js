'use strict';

const scope = require('../storage/tenant-scope');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LIMIT = 8640000000000000;
const DEFAULT_DURATION = 30 * 60 * 1000;
const fail = code => { throw Object.assign(new Error(code), { code }); };
function tenant (value) {
  if (typeof value !== 'string' || !UUID.test(value)) fail('ALARM_TENANT_INVALID');
  const current = scope.currentTenant();
  if (current && current !== value) fail('ALARM_TENANT_MISMATCH');
  return value;
}
function instant (value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= LIMIT) fail('ALARM_TIME_INVALID');
  return value;
}
function group (value) {
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > 512 || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) fail('ALARM_GROUP_INVALID');
  return value;
}
function level (value) {
  if (value !== 1 && value !== 2) fail('ALARM_LEVEL_INVALID');
  return value;
}
// '' is a snooze of the whole group; 'high' and 'low' cover one direction
// (lib/alarm-direction.js, C2(8)).
function direction (value) {
  if (value !== '' && value !== 'high' && value !== 'low') fail('ALARM_DIRECTION_INVALID');
  return value;
}
// The socket ack: level, group, then the optional duration and direction as a
// single site's alarm socket takes them (lib/api3/alarmSocket.js). An omitted
// duration is chosen by the ACK decision (ackFromClient: min(30 min, maximum)).
function args (values) {
  if (!Array.isArray(values) || values.length < 2 || values.length > 4) fail('ALARM_ARGUMENTS_INVALID');
  const duration = values[2] === undefined ? undefined : values[2];
  if (duration !== undefined && (!Number.isSafeInteger(duration) || duration < 1 || duration >= LIMIT)) fail('ALARM_DURATION_INVALID');
  const eventName = values[3] === undefined ? undefined : values[3];
  if (eventName !== undefined && eventName !== 'high' && eventName !== 'low') fail('ALARM_DIRECTION_INVALID');
  return Object.freeze({ level: level(values[0]), group: group(values[1]), duration, eventName });
}
const TABLE = require('../migrations/postgres-check').SCHEMA + '.tenant_alarm_suppression';
function storedInstant (value) {
  if (!['string', 'number'].includes(typeof value) || (typeof value === 'string' && !/^(0|[1-9][0-9]*)$/.test(value))) fail('ALARM_STORED_STATE_INVALID');
  return instant(Number(value));
}
function row (value, expectedTenant) {
  if (!value || value.tenant_id !== expectedTenant) fail('ALARM_STORED_STATE_INVALID');
  const result = { tenant: expectedTenant, group: group(value.alarm_group), level: level(value.alarm_level),
    direction: direction(value.alarm_direction), ackedAt: storedInstant(value.acked_at), expiresAt: storedInstant(value.expires_at) };
  if (result.expiresAt <= result.ackedAt) fail('ALARM_STORED_STATE_INVALID');
  return Object.freeze(result);
}
module.exports = { tenant, instant, group, level, direction, args, TABLE, row, fail, LIMIT, DEFAULT_DURATION, storedInstant };
