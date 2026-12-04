'use strict';

const c = require('./contract');
const state = require('./producer-state');
const scope = require('../storage/tenant-scope');
const STALE_RESELECTS = 3;
const HEARTBEAT_DEFAULT_S = require('../settings')().heartbeat; // single-site default, lib/settings.js
// The alarm repeat interval is the tenant's single-site `heartbeat` setting
// (seconds), as the single-site bus ticks on it (lib/bus.js).
function repeatInterval (config) {
  const seconds = config?.env?.settings?.heartbeat;
  const value = Number.isFinite(seconds) && seconds > 0 ? seconds : HEARTBEAT_DEFAULT_S;
  return Math.max(1, Math.round(value * 1000));
}

// `version` answers the "unchanged?" checks: it returns the same version fields
// as `current` (identity, runtimeId, outputRevision, inputCheckpoint,
// contentDigest, eligible) or null, without loading the full output. It
// defaults to `current`.
// `preread` (the coordinator passes it wherever the ACK witness holds; its
// switch was deleted with C8(2)): the suppression (ACK) read and the authority and version checks run
// before the outbox transaction, so the transaction no longer waits on other
// pools. Only sound where every admitted ACK marks the locked producer state
// (`ackPending`, the discovery catalogue's tenant_notification_mark_ack); the
// caller passes it only there. See selectOnce.
module.exports = function producer ({store, reader, current, version = current, currentConfig, isCurrent, consumer, now, maxRows, maxBytes, maxPayloadBytes, minimumRepeatMs = 1, preread = false}) {
  if (typeof store?.consume !== 'function' || typeof reader?.read !== 'function' ||
      [current, version, currentConfig, isCurrent, now].some(fn => typeof fn !== 'function')) throw new TypeError('Explicit durable producer capabilities required');
  for (const [name,value] of Object.entries({maxRows,maxBytes,maxPayloadBytes,minimumRepeatMs})) c.integer(value,name);
  if (typeof preread !== 'boolean') throw new TypeError('Explicit producer preread choice required');
  let closed = false;
  // A returned selection -> its own currentness check (revalidate: one selection per consumer pass).
  const checks = new WeakMap();
  function check () { if (closed) throw new Error('NOTIFICATION_PRODUCER_CLOSED'); }
  // A newer evaluator output (or config) published while a selection ran makes
  // it stale. The transaction rolled back, or committed the older output that a
  // fresh pass supersedes, so select again against the newer output rather than
  // refusing; the evaluator's own timers publish without waking this consumer.
  // Bounded: sustained churn still refuses after STALE_RESELECTS more passes.
  async function select (tenant) {
    for (let pass = 0; ; pass++) {
      try { return await selectOnce(tenant); }
      catch (error) { if (error?.message !== 'NOTIFICATION_PRODUCER_STALE' || pass >= STALE_RESELECTS || closed) throw error; }
    }
  }
  async function selectOnce (tenant) {
    check();
    return scope.withTenant(tenant, async () => {
      const config = await currentConfig(tenant);
      if (!config || config.tenant !== tenant || typeof config.identity !== 'string' || !await isCurrent(tenant, config.identity)) throw new Error('NOTIFICATION_PRODUCER_CONFIG_UNAVAILABLE');
      check();
      const observed = await current(tenant);
      const source = observed?.identity === config.identity ? observed : {identity:config.identity,eligible:false};
      async function unchanged () {
        // isCurrent owns the fresh authority read, including configuration.
        if (!await isCurrent(tenant, config.identity)) return false;
        const live = await version(tenant);
        return (!live && !observed) || (!!live && !!observed && live.identity === observed.identity &&
          live.runtimeId === observed.runtimeId && live.outputRevision === observed.outputRevision && live.inputCheckpoint === observed.inputCheckpoint &&
          live.contentDigest === observed.contentDigest && live.eligible === observed.eligible);
      }
      // Preread: config and output writers never take the producer lock, so a
      // check before the transaction admits the same outcomes as the check
      // inside it followed by a change before COMMIT; the check after COMMIT
      // below still reselects. ACK admission does take the producer lock
      // (ack-admission.js), so the ACKs read before the lock are used only when
      // the locked state proves no ACK was admitted since: a state row exists
      // and carries no ackPending mark. Otherwise this pass reads and checks
      // under the lock exactly as without preread.
      let early = null;
      if (preread) {
        early = await reader.read({tenant, at: c.instant(now())}); check();
        if (!await unchanged()) throw new Error('NOTIFICATION_PRODUCER_STALE');
      }
      const result = await store.consume({tenant, consumer, at: c.instant(now()), async transform (previous, revision) {
        const at = c.instant(now());
        let acks;
        if (early && previous && previous.producer?.ackPending !== true) acks = early.filter(row => row.expiresAt >= at);
        else {
          acks = await reader.read({tenant, at}); check();
          if (!await unchanged()) throw new Error('NOTIFICATION_PRODUCER_STALE');
        }
        const prior = previous?.producer;
        const reduced = state.reduce({previous: prior, cycle: source, acks, at, revision, repeatMs: Math.max(minimumRepeatMs, repeatInterval(config)), reset: source.eligible === true && !!prior && prior.clinicalIdentity !== source.identity, maxRows, maxBytes, maxPayloadBytes});
        check();
        const effects = reduced.state.effects;
        // Failed clinical acquisition keeps private state but may only hand off
        // committed control clears, never previous normal/alarm effects.
        const eligible = effects.filter(effect => source.eligible || effect.payload.clear);
        return {configIdentity: source.identity, producer: reduced.state, retireObsolete: source.eligible || effects.some(effect => effect.payload.clear),
          intents: eligible.map(effect => ({normalPolicy: 'realtime-cycle', origin: effect.origin,
            key: 'realtime-cycle:' + c.digest(source.identity) + ':' + effect.origin,
            configIdentity: source.identity, payload: effect.payload, at}))};
      }});
      check();
      if (!await unchanged()) throw new Error('NOTIFICATION_PRODUCER_STALE');
      const effects = result.producer.effects.filter(effect => source.eligible || effect.payload.clear);
      const value = {tenant, identity: source.identity, runtimeId: 'durable-producer-' + consumer,
        outputRevision: result.revision, inputCheckpoint: source.inputCheckpoint || 0, eligible: true,
        consumedOutput: source.eligible ? {
          outputRevision:source.outputRevision, restoreGeneration:source.restoreGeneration, contentDigest:source.contentDigest
        } : null,
        preserved: result.preserved, intentOrigins: effects.map(effect => effect.origin), repeatAt: result.producer.repeatAt ?? null,
        result: {tenant, now: now(), requested: [], emitted: effects.map(effect => effect.payload)}};
      checks.set(value, unchanged);
      return value;
    });
  }
  // The authority and output-version check a selection passed after COMMIT,
  // run again later in the same consumer pass, without a transaction.
  async function revalidate (value) {
    check();
    const unchanged = value && typeof value === 'object' ? checks.get(value) : undefined;
    return !!unchanged && await unchanged() === true && !closed;
  }
  return Object.freeze({select, revalidate, close () { closed = true; }});
};
