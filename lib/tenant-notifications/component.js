'use strict';

// Explicit composition only: no default serving role, provider, timer or network.
const scope = require('../storage/tenant-scope');
const c = require('./contract');
const metrics = require('../metrics');

module.exports = function durableNotifications ({ store, adapter, selectCycle, isCurrent, allows,
  now, normalPolicy, mayAttempt, currentAuthority, beforeSend, requireIntentOrigin = false, maxRows, maxPayloadBytes, maxInflight, attemptTimeoutMs, retryDelayMs, revalidate } = {}) {
  if (!store || ['enqueue', 'due', 'begin', 'dispatch', 'finish', 'receipts'].some(name => typeof store[name] !== 'function') ||
      !adapter || typeof adapter.id !== 'string' || !c.NAME.test(adapter.id) || typeof adapter.send !== 'function' ||
      [selectCycle, isCurrent, allows, now].some(fn => typeof fn !== 'function')) throw new TypeError('Explicit notification store/adapter/current eligibility capabilities required');
  if (mayAttempt !== undefined && typeof mayAttempt !== 'function') throw new TypeError('Explicit attempt availability hook required');
  if (beforeSend !== undefined && typeof beforeSend !== 'function') throw new TypeError('Explicit pre-send admission required');
  c.policy(normalPolicy);
  if (typeof requireIntentOrigin !== 'boolean') throw new TypeError('Explicit intent origin guard required');
  if (revalidate !== undefined && typeof revalidate !== 'function') throw new TypeError('Explicit pass selection revalidation required');
  for (const [name, value] of Object.entries({ maxRows, maxPayloadBytes, maxInflight, attemptTimeoutMs, retryDelayMs })) c.integer(value, name);
  let closed = false, inflight = 0;
  const tasks = new Set(), tenants = new Set(), aborts = new Map();
  function check () { if (closed) throw new Error('NOTIFICATIONS_CLOSED'); }
  function selected (value, tenant) {
    if (!value || value.eligible !== true || !value.result || !Array.isArray(value.result.emitted) ||
        value.result.emitted.length > maxRows || typeof value.identity !== 'string' ||
        typeof value.runtimeId !== 'string' || !Number.isSafeInteger(value.outputRevision) || value.outputRevision < 1 ||
        !Number.isSafeInteger(value.inputCheckpoint) || value.inputCheckpoint < 0 ||
        (value.tenant !== undefined && value.tenant !== tenant)) throw new Error('NOTIFICATION_CYCLE_UNAVAILABLE');
    return value;
  }
  // `pass` (one selection per consumer pass, the coordinator's only path): the selection this consumer pass already
  // committed. It stands in for both selections below; it must still be the
  // current output (revalidate: authority and output version, no transaction),
  // and the suppression read stays the last read before dispatch, as the
  // second selection's locked ACK read is without a pass selection. An ACK admitted
  // after the pass's selection is seen there, and stays marked pending
  // (ackPending) for the next pass's selection to apply.
  async function eligible (tenant, identity, payload, origin, pass) {
    check();
    if (await isCurrent(tenant, identity) !== true) return false;
    check();
    const cycle = selected(pass || await selectCycle(tenant), tenant);
    check();
    if (requireIntentOrigin && payload.clear && (!Array.isArray(cycle.intentOrigins) || cycle.intentOrigins.length > maxRows || !cycle.intentOrigins.includes(origin))) return false;
    if (cycle.identity !== identity || !cycle.result.emitted.some(row => c.sameEffect(c.notification(row, maxPayloadBytes), payload))) return false;
    if (pass) {
      if (await revalidate(tenant, cycle) !== true) return false;
      check();
      return await allows({ tenant, notification: payload, at: c.instant(now()) }) === true && !closed;
    }
    if (await allows({ tenant, notification: payload, at: c.instant(now()) }) !== true) return false;
    check();
    // A config/allowlist change while the suppression read was pending cannot admit old work.
    const current = selected(await selectCycle(tenant), tenant);
    return !closed && current.identity === identity && current.runtimeId === cycle.runtimeId &&
      current.outputRevision === cycle.outputRevision && current.inputCheckpoint === cycle.inputCheckpoint &&
      (!requireIntentOrigin || !payload.clear || Array.isArray(current.intentOrigins) && current.intentOrigins.includes(origin)) &&
      current.result.emitted.some(row => c.sameEffect(c.notification(row, maxPayloadBytes), payload)) &&
      await isCurrent(tenant, identity) === true;
  }
  function callAdapter (row, receipts) {
    return new Promise(resolve => {
      const controller = new AbortController();
      let done = false, timer;
      const finish = outcome => {
        if (done) return;
        done = true; clearTimeout(timer); aborts.delete(abort); resolve(outcome);
      };
      const abort = () => { controller.abort(); finish({ accepted: false, reason: 'closed' }); };
      aborts.set(abort,row.tenant_id);
      timer = setTimeout(() => { controller.abort(); finish({ accepted: false, reason: 'timeout' }); }, attemptTimeoutMs);
      try {
        // request/attempt state has COMMITTED before this line; no adapter call inside SQL.
        adapter.send(Object.freeze({ tenant: row.tenant_id, id: row.request_id, attempt: row.attempt,
          notification: structuredClone(row.payload), receipts: structuredClone(receipts), signal: controller.signal }),
        (error, result) => {
          if (done || closed) return;
          if (error || !result || result.accepted !== true) finish({ accepted: false, reason: 'uncertain' });
          else finish({ accepted: true, receipt: result.receipt ?? null, cleared: result.clearedRequestIds || [] });
        });
      } catch { finish({ accepted: false, reason: 'uncertain' }); }
    });
  }
  async function attempt (tenant, row, pass) {
    check();
    if (row.tenant_id !== tenant || row.consumer !== adapter.id) throw new Error('NOTIFICATION_TENANT_MISMATCH');
    if (!row.dedup_key.startsWith(normalPolicy + ':')) throw new Error('NOTIFICATION_POLICY_MISMATCH');
    if (row.state === 'accepted' || row.state === 'cancelled') return { id: row.request_id, state: row.state };
    const carried = store.queuedBeforeRestore?.(tenant, row) === true;
    if (!carried && mayAttempt && await mayAttempt({tenant, notification: row.payload}) !== true) return {id: row.request_id, state: 'deferred'};
    check();
    if (inflight >= maxInflight) return { id: row.request_id, state: 'deferred' };
    const at = c.instant(now());
    inflight++;
    try {
      const pending = await store.begin({ tenant, id: row.request_id, normalPolicy, at, until: at + attemptTimeoutMs });
      check();
      if (!pending) return { id: row.request_id, state: 'deferred' };
      const identity = pending.config_identity;
      if (carried) {
        // A restored clinical view cannot reconstruct an alarm already queued.
        // Check the restored tenant's suppression and authority instead.
        if (!await allows({ tenant, notification: pending.payload, at: c.instant(now()) }) ||
            !currentAuthority || await currentAuthority(tenant) !== true) {
          return { id: pending.request_id, state: 'deferred' };
        }
      } else if (!await eligible(tenant, identity, pending.payload, pending.origin, pass)) {
        check();
        await store.finish({ tenant, id: pending.request_id, token: pending.attempt_token,
          state: 'cancelled', normalPolicy, at: c.instant(now()), nextAt: c.instant(now()), receipt: null, cleared: [] });
        return { id: pending.request_id, state: 'cancelled' };
      }
      let receipts = [];
      if (pending.payload.clear && normalPolicy === 'pushnotify') {
        receipts = await store.receipts({ tenant, consumer: adapter.id, normalPolicy, at: c.instant(now()) });
        check();
        // Receipt acquisition crosses an asynchronous boundary; ordinary alarms
        // reach dispatch directly from the eligibility check above.
        if (!await eligible(tenant, identity, pending.payload, pending.origin, pass)) return { id: pending.request_id, state: 'deferred' };
      }
      check();
      const dispatchedAt = c.instant(now());
      if (!await store.dispatch({ tenant, id: pending.request_id, token: pending.attempt_token, normalPolicy,
        at: dispatchedAt, until: dispatchedAt + attemptTimeoutMs })) return { id: pending.request_id, state: 'deferred' };
      check();
      // Dispatch COMMIT is confirmed. A fresh selected owner/lease/operation
      // check ends before network I/O; it cannot recall buffered socket bytes.
      if (beforeSend && await beforeSend(tenant) !== true) return { id: pending.request_id, state: 'deferred' };
      check();
      if (carried && await currentAuthority(tenant) !== true) return { id: pending.request_id, state: 'deferred' };
      const outcome = await callAdapter(pending, receipts);
      if (closed) return { id: pending.request_id, state: 'attempting' }; // restart recovers after persisted deadline.
      const finishedAt = c.instant(now());
      const state = outcome.accepted ? 'accepted' : 'uncertain';
      // Notification-delivery lag (always on with NS_METRICS; no tenant label).
      if (outcome.accepted && Number.isFinite(Number(pending.created_at))) metrics.lag('notification', finishedAt - Number(pending.created_at));
      const updated = await store.finish({ tenant, id: pending.request_id, token: pending.attempt_token, state, normalPolicy,
        at: finishedAt, nextAt: finishedAt + retryDelayMs,
        receipt: outcome.receipt ?? null, cleared: outcome.cleared || [] });
      check();
      return { id: pending.request_id, state: updated ? state : 'superseded' };
    } finally { inflight--; }
  }
  function job (tenant, fn) {
    c.tenant(tenant); check();
    if (tenants.has(tenant)) return Promise.resolve({ state: 'busy' });
    tenants.add(tenant);
    const task = scope.withTenant(tenant, fn).finally(() => { tenants.delete(tenant); tasks.delete(task); });
    tasks.add(task); return task;
  }
  return Object.freeze({
    run (tenant) {
      return job(tenant, async () => {
        const cycle = selected(await selectCycle(tenant), tenant); check();
        const results = [], occurrences = new Map();
        for (const input of cycle.result.emitted) {
          const payload = c.notification(input, maxPayloadBytes);
          const effect = c.effectIdentity(payload), occurrence = occurrences.get(effect) || 0;
          occurrences.set(effect, occurrence + 1);
          const origin = c.digest(JSON.stringify([cycle.identity, cycle.runtimeId, cycle.outputRevision, effect, occurrence]));
          if (!await eligible(tenant, cycle.identity, payload)) { results.push({ state: 'ineligible' }); continue; }
          check();
          const row = await store.enqueue({ tenant, consumer: adapter.id, key: normalPolicy + ':' + c.digest(cycle.identity) + ':' + (normalPolicy === 'realtime-cycle' ? origin : c.key(payload)),
            origin, normalPolicy,
            configIdentity: cycle.identity, payload, at: c.instant(now()) });
          check(); results.push(await attempt(tenant, row));
        }
        return { state: 'complete', results };
      });
    },
    // `pass`: see eligible(); only with an explicit revalidate capability.
    retry (tenant, pass) {
      if (pass !== undefined && !revalidate) return Promise.reject(new TypeError('Explicit pass selection revalidation required'));
      return job(tenant, async () => {
        const rows = await store.due({ tenant, consumer: adapter.id, normalPolicy, at: c.instant(now()) }); check();
        if (!Array.isArray(rows) || rows.length > maxRows) throw new Error('NOTIFICATION_READ_BOUND');
        const results = [];
        for (const row of rows) {
          if (row.tenant_id !== tenant || row.consumer !== adapter.id) throw new Error('NOTIFICATION_TENANT_MISMATCH');
          results.push(await attempt(tenant, row, pass));
        }
        return { state: 'complete', results };
      });
    },
    cancelTenant (tenant) { for (const [abort,owner] of [...aborts]) if(owner===tenant)abort(); },
    async close () {
      if (closed) return;
      closed = true;
      for (const abort of [...aborts.keys()]) abort();
      await Promise.allSettled([...tasks]);
    }
  });
};
