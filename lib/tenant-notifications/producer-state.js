'use strict';

const {EventEmitter} = require('node:events');
const makeNotifications = require('../notifications').privateState;
const levels = require('../levels');
const c = require('./contract');
const DIGEST = /^[0-9a-f]{64}$/;

// One cross-process lock namespace, shared by producer consumption, attempts and
// selected ACK admission. Hash collisions only serialize unrelated tenants.
async function lock (connection, tenant, consumer) {
  c.tenant(tenant);
  if (typeof consumer !== 'string' || !c.NAME.test(consumer)) throw new TypeError('Explicit producer consumer required');
  await connection.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0)) /* notification-producer-lock */',
    [JSON.stringify(['notification-producer-v1', tenant, consumer])]);
}
// `emitted` collects payloads; `onEmit`, when given, is called at each
// emission (the reducer records which processing step emitted it).
// `env` is the tenant's effective environment: the ACK decision bounds a
// duration by its snooze choices (env.settings.snoozeMinsForAlarmEvent).
function service (state, at, limits, emitted, onEmit = () => {}, env = {}) {
  const bus = new EventEmitter(); bus.on('notification', row => { emitted.push(c.notification(row, limits.maxPayloadBytes)); onEmit(); });
  const value = makeNotifications(env, {bus, levels, ddata: {lastUpdated: at}}, {
    clock: () => at, state: current(state), maxRows: limits.maxRows, maxBytes: limits.maxBytes
  });
  return { ...value, close: () => bus.emit('teardown') };
}
// Alarm state written before the single-site alarm model (C2(8) as amended
// 2026-12-16) is a list of rows keyed by level and group. It is reset: the
// state starts empty, as on a new tenant.
let reportedOldShape = false;
function current (alarms) {
  if (!Array.isArray(alarms)) return alarms;
  if (alarms.length && !reportedOldShape) {
    reportedOldShape = true;
    console.warn('Notification producer state in the earlier alarm shape is reset (C2(8))');
  }
  return undefined;
}
function bounded (value, limits) {
  // The ACK writer's scheduler bit is consumed with the domain state. Its
  // bytes are outside the producer payload bound.
  if (value?.ackPending === true) {
    value = { ...value };
    delete value.ackPending;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !value.alarms || typeof value.alarms !== 'object' || !Array.isArray(value.effects) || !Array.isArray(value.acks) ||
      value.effects.length > limits.maxRows || value.acks.length > limits.maxRows ||
      Buffer.byteLength(JSON.stringify(value)) > limits.maxBytes) throw new Error('NOTIFICATION_PRODUCER_BOUND');
  return value;
}
// Executes shipping notification rules. Caller owns the STATE lock and atomically
// commits returned private state with every returned immutable request intent.
// The current output requests a notification: legacy processing of it emits
// the highest unsnoozed alarm and the unsnoozeable notices (lib/notifications.js).
function armed (cycle) {
  return cycle?.eligible === true && Array.isArray(cycle.result?.requested) && cycle.result.requested.some(row => row?.kind === 'notify');
}
function reduce ({previous, cycle, acks, at, revision, reset = false, repeatMs = null, env = {}, ...limits}) {
  c.instant(at); c.integer(revision, 'producer revision');
  if (repeatMs !== null && (!Number.isSafeInteger(repeatMs) || repeatMs < 1)) throw new TypeError('Explicit alarm repeat interval required');
  if (!Array.isArray(acks) || acks.length > limits.maxRows) throw new Error('NOTIFICATION_PRODUCER_ACK_BOUND');
  const prior = bounded(previous || {alarms: [], effects: [], acks: [], output: null}, limits);
  const emitted = [];
  // The evaluator output is identified by its content, never by the process
  // that computed it: two evaluators with the same output are one output here
  // (decision evaluator-static-partition, option b of the 2026-11-10 lane EP
  // record). The content digest is evaluator-runtime contentDigest.
  if (cycle?.eligible === true && (typeof cycle.contentDigest !== 'string' || !DIGEST.test(cycle.contentDigest))) {
    throw new Error('NOTIFICATION_PRODUCER_CONTENT_REQUIRED');
  }
  const next = cycle?.eligible === true ? [cycle.identity, cycle.contentDigest, cycle.inputCheckpoint] : null;
  const fresh = !!next && JSON.stringify(next) !== JSON.stringify(prior.output);
  // Single-site repeat: processing of the current output again on the heartbeat
  // clock (lib/server/bootevent.js 'tick'), independent of the evaluator
  // revision, which changes only with content. Ack/snooze silence is decided by
  // the same legacy processing, at the current time.
  const repeat = !fresh && !reset && repeatMs !== null && armed(cycle) && !!prior.output && at >= (prior.repeatAt ?? 0);
  // Every emission is attributed to the step that caused it. The cause is
  // derived only from shared durable state and the output content, so any
  // evaluator replaying the same step derives the same effect origin (and so
  // the same notification dedup key); distinct steps never share one.
  let cause = null; const causes = [];
  const record = () => causes.push(cause);
  let instance = service(prior.alarms, repeat ? at : cycle?.eligible === true ? c.instant(cycle.result.now) : at, limits, emitted, record, env);
  try {
    if (reset) {
      if (cycle?.eligible !== true) throw new Error('NOTIFICATION_PRODUCER_RESET_UNAVAILABLE');
      // Retire the old service through its actual normal-state processing, then
      // create fresh per-config/plugin state. No fabricated group-wide clear.
      cause = ['reset', prior.clinicalIdentity || null, prior.output || null, next];
      instance.notifications.initRequests(); instance.notifications.process(); instance.close();
      instance = service(undefined, c.instant(cycle.result.now), limits, emitted, record, env);
    }
    // State reset from the earlier shape forgets the ACKs it had seen with its
    // timers, so a running suppression row is applied again.
    const seen = new Set(reset || Array.isArray(prior.alarms) ? [] : prior.acks);
    // Urgent ACK covers the same direction's WARN; apply it first when DB times tie.
    const ordered = [...acks].sort((a, b) => a.ackedAt - b.ackedAt || b.level - a.level);
    for (const ack of ordered) {
      const key = ackKey(ack);
      if (!seen.has(key)) {
        cause = ['ack', key, reset ? next : null];
        instance.ackAt(ack.level, ack.group, ack.expiresAt - ack.ackedAt, ack.direction, ack.ackedAt);
        seen.add(key);
      }
    }
    let output = prior.output;
    const processed = fresh || repeat;
    if (processed) {
      if (!Array.isArray(cycle.result?.requested) || cycle.result.requested.length > limits.maxRows) throw new Error('NOTIFICATION_PRODUCER_REQUEST_BOUND');
      cause = fresh ? ['output', prior.output || null, next] : ['repeat', next, prior.repeatAt ?? null];
      instance.notifications.initRequests();
      for (const row of cycle.result.requested) {
        if (row.kind === 'notify') instance.notifications.requestNotify({...row});
        else if (row.kind === 'snooze') instance.notifications.requestSnooze({...row});
        else throw new Error('NOTIFICATION_PRODUCER_REQUEST_INVALID');
      }
      instance.notifications.process(); output = next;
    }
    // Model unavailability is not clinical normality. Keep the known repeat
    // deadline while the current model is absent, so identical fresh-owner
    // recovery cannot turn a missing deadline into an immediate repeat. A valid
    // unarmed output still retires its clock; due repeats and config reset keep
    // their existing processing path and never admit unavailable normal effects.
    const repeatAt = repeatMs === null ? undefined : cycle?.eligible !== true ? prior.repeatAt
      : !armed(cycle) ? undefined : processed ? at + repeatMs : prior.repeatAt ?? at + repeatMs;
    // Current successful output replaces earlier normal effects. A control-only
    // ACK never evaluates plugins or invents clinical normality.
    let effects = prior.effects.filter(effect => effect.payload.clear || !processed);
    // An emission supersedes the group's effects of earlier passes: a clear
    // all of them, an alarm their clears. Effects of this pass are kept in
    // the order the single site emits them (an "alarm replaced" or "was ack'd"
    // clear before the new alarm, lib/notifications.js emitNotification).
    const earlier = new Set(effects);
    const steps = new Map();
    for (let i = 0; i < emitted.length; i++) {
      const payload = emitted[i], group = payload.group || 'default';
      const step = JSON.stringify(causes[i]), index = steps.get(step) || 0; steps.set(step, index + 1);
      effects = effects.filter(effect => !earlier.has(effect) || (effect.payload.group || 'default') !== group || (!payload.clear && !effect.payload.clear));
      effects.push({origin: c.digest(JSON.stringify(['producer-transition-v2', causes[i], index])), payload});
    }
    // An applied ACK also removes a previous normal pending effect when legacy
    // ack emitted a clear. Clear provenance survives subsequent empty polls.
    const activeAckKeys = new Set(ordered.map(ackKey));
    const state = bounded({alarms: instance.snapshot(), effects, output,
      acks: [...seen].filter(key => activeAckKeys.has(key)), clinicalIdentity: cycle?.eligible === true ? cycle.identity : prior.clinicalIdentity || null,
      ...(repeatAt === undefined ? {} : {repeatAt})}, limits);
    return {state, changed: JSON.stringify(state) !== JSON.stringify(prior)};
  } finally { instance.close(); }
}
// A group-wide ('') ACK keeps the key it had before directions.
function ackKey (ack) {
  return JSON.stringify(ack.direction ? [ack.group, ack.level, ack.ackedAt, ack.expiresAt, ack.direction] : [ack.group, ack.level, ack.ackedAt, ack.expiresAt]);
}
module.exports = {lock, reduce, service, bounded, armed, ackKey};
