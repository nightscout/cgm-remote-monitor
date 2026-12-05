'use strict';

const { createHash } = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const SHORT = 30 * 1000, SUCCESS = 15 * 60 * 1000, RECEIPT = 60 * 60 * 1000;
// Retention of finished realtime requests (option B, 2026-12-04): an accepted
// or cancelled request that no current producer effect names has no product
// reader at any age; 24 h is the operator's diagnostic window, a constant.
// Each consumer pass deletes at most RETAIN_ROWS of them.
const RETAIN = 24 * 60 * 60 * 1000, RETAIN_ROWS = 64;
function integer (value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Explicit positive ' + name + ' required');
  return value;
}
function instant (value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Explicit nonnegative notification instant required');
  return value;
}
function tenant (value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new TypeError('Notification tenant UUID required');
  return value;
}
function text (value, name, max = 1024) {
  if (typeof value !== 'string' || !value.length || value.length > max) throw new TypeError('Notification ' + name + ' required');
  return value;
}
function digest (value) { return createHash('sha256').update(value).digest('hex'); }
function notification (input, maxBytes) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Notification object required');
  // The plugin implementation graph is not a delivery payload. Preserve its name.
  const data = { ...input, ...(input.plugin ? { plugin: { name: text(input.plugin.name, 'plugin', 256) } } : {}) };
  text(data.title, 'title');
  if (typeof data.message !== 'string') throw new TypeError('Notification message required');
  if (data.clear !== true && (!Number.isInteger(data.level) || !data.plugin)) throw new TypeError('Notification level/plugin required');
  data.group = data.group || 'default'; text(data.group, 'group', 512);
  if (Buffer.byteLength(data.group) > 512) throw new TypeError('Notification group bound required');
  if (data.notifyhash) text(data.notifyhash, 'notifyhash', 512);
  if (data.eventName) text(data.eventName, 'eventName', 256);
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) > integer(maxBytes, 'maxPayloadBytes')) throw new Error('NOTIFICATION_PAYLOAD_BOUND');
  return JSON.parse(serialized);
}
// Restore generation belongs to the durable transport envelope, not the plugin.
function generation (value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new TypeError('Invalid notification origin generation');
  }
  return value;
}
function key (data) {
  // Match pushnotify: clear is handled before normal dedup, and may omit level/plugin.
  if (data.clear === true) return 'clear:' + data.group;
  if (data.notifyhash) return String(data.notifyhash);
  if (!data.isAnnouncement && [1, 2].includes(data.level)) return data.plugin.name + '_' + data.level;
  return createHash('sha1').update(JSON.stringify({ title: data.title, message: data.message })).digest('hex');
}
function condition (value) {
  // All serialized delivery fields are meaningful. Only the plugin graph,
  // pushnotify's derived key, diagnostics and transport generation are omitted.
  const data = { ...value, ...(value.plugin ? { plugin: { name: value.plugin.name } } : {}) };
  delete data.key; delete data.debug; delete data.originGeneration;
  const canonical = item => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])])) : item;
  return JSON.stringify(canonical(data));
}
function policy (value) {
  if (!['pushnotify', 'realtime-cycle'].includes(value)) throw new TypeError('Explicit notification normalPolicy required');
  return value;
}
function effectIdentity (value) { return digest(condition(value)); }
function sameEffect (a, b) {
  return key(a) === key(b) && a.group === b.group && a.level === b.level && !!a.clear === !!b.clear &&
    !!a.isAnnouncement === !!b.isAnnouncement && condition(a) === condition(b);
}

// The three tenant-keyed outbox tables (erased and rebuilt, never replayed).
const TABLES = Object.freeze(['tenant_notification_heads', 'tenant_notification_requests', 'tenant_notification_state']);
module.exports = { TABLES, UUID, NAME, SHORT, SUCCESS, RECEIPT, RETAIN, RETAIN_ROWS, integer, instant, tenant, text, digest, notification, key, sameEffect, policy, effectIdentity, generation };
