'use strict';

// Commit-safe public history dates. Only writes that issue srvModified, and
// physical removals from the display window (C4(6)), need this tenant lock.
// Native complete-transaction intake and raw delivery observe canonical WAL
// commits independently; they do not require a clock seal event.
const { AsyncLocalStorage } = require('node:async_hooks');
const scope = require('./tenant-scope');
const dates = require('../server/srv-dates');
const LIMIT = 8640000000000000;

function stamp (value) {
  const number = Number(value);
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      (typeof value === 'string' && !/^(0|[1-9][0-9]*)$/.test(value)) ||
      !Number.isSafeInteger(number) || number < 0 || number >= LIMIT) {
    throw new RangeError('Invalid tenant write clock floor');
  }
  return number;
}

// Writer-driven transport (lib/writer-driven): an optional pending binding.
// pending.table/consumer name the evaluator's completed-work row; every write
// transaction through this clock (history or not) marks that tenant pending in
// the same transaction, and after COMMIT a disposable hint goes to
// pending.hint(tenant, stamp). The hint is never awaited and never the
// guarantee: the durable mark and the evaluator's sweep are.
const writerDriven = require('../writer-driven');
const windowMark = require('../writer-driven/window-mark');
function pendingBinding (pending) {
  if (pending === undefined) return null;
  if (!pending || !/^"[a-z][a-z0-9_]{0,62}"\.tenant_consumer_checkpoint$/.test(pending.table) ||
      !/^evaluator-[A-Za-z0-9_-]{1,112}$/.test(pending.consumer) ||
      (pending.hint !== undefined && typeof pending.hint !== 'function')) throw new TypeError('Explicit evaluator pending binding required');
  return pending;
}

module.exports = function writeClock (connection, namespace, { pending: pendingOption } = {}) {
  const pending = pendingBinding(pendingOption);
  const mark = (tenant, floor, window) => writerDriven.mark((text, values) => connection.query(text, values), pending, tenant, { source: 'clock', floor: Number(floor), window });
  // Resident window (lib/writer-driven/window-mark.js): the storage writer
  // notes what this transaction changes in the clinical window, and the mark
  // carries it. The notes also say whether the transaction physically removed
  // a display-window row, which stamps the clock (below).
  function hint (tenant, stamp) {
    if (!pending?.hint) return;
    try { Promise.resolve(pending.hint(tenant, stamp)).catch(() => {}); } catch { /* the sweep recovers a lost hint */ }
  }
  if (typeof namespace !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(namespace) ||
      namespace === 'public' || namespace.startsWith('pg_') || namespace === 'information_schema') {
    throw new TypeError('Explicit non-system write clock namespace required');
  }
  const table = '"' + namespace + '".tenant_write_clock';
  // C4(6) as amended 2026-11-30: a transaction that physically removes a row
  // of a display-window domain (v1 DELETE, v3 permanent DELETE, socket
  // dbRemove, prune) stamps the clock once at its end, so a reader of the
  // stamped tail (realtime, C2(5)) sees the delete. Both stamps move to the
  // same value (CHECK last_delete_stamp <= last_stamp); no row carries it, so
  // a v3 history cursor sees only a gap. The tenant's clock row is locked from
  // here to COMMIT, the minimum this step needs; appends and edits are unchanged.
  const DELETE_STAMP = 'UPDATE /* clock-delete-stamp */ ' + table +
    ' SET last_stamp = GREATEST(last_stamp + 1, $2::bigint), last_delete_stamp = GREATEST(last_stamp + 1, $2::bigint) WHERE tenant_id = $1';
  async function deleteStamp (tenant) {
    const updated = await connection.query(DELETE_STAMP, [tenant, stamp(Date.now())]);
    if (updated.rowCount !== 1) throw new Error('Tenant write clock is not provisioned');
  }
  const uuid = tenant => {
    if (typeof tenant !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenant)) {
      throw new TypeError('Tenant write clock requires a UUID binding');
    }
    return tenant;
  };
  const transactions = new AsyncLocalStorage();
  // Functions queued inside a savepoint that rolls back belong to work that
  // did not happen; they are dropped and never run after COMMIT (review B1:
  // a label interned in a refused batch entry's savepoint).
  const savepoints = new AsyncLocalStorage();

  function current () {
    const active = transactions.getStore();
    if (active && (!active.active || active.tenant !== scope.requireTenant('tenant write clock'))) {
      throw new Error('Tenant write clock transaction is closed or belongs to another tenant');
    }
    return active;
  }
  const savepoint = typeof connection.withSavepoint !== 'function' ? {} : {
    async withSavepoint (fn) {
      const queued = [];
      try { return await connection.withSavepoint(() => savepoints.run(queued, fn)); } catch (error) {
        const active = transactions.getStore();
        if (active) active.events = active.events.filter(event => !queued.includes(event));
        throw error;
      }
    }
  };
  return Object.assign({}, connection, savepoint, {
    afterCommit (fn) {
      const active = current();
      if (active) { active.events.push(fn); savepoints.getStore()?.push(fn); } else fn();
    },
    // The floor the active transaction has allocated so far, or null when
    // nothing has been allocated or no clock transaction is active. The final
    // floor is what the queued afterCommit functions receive; this is the
    // in-transaction view. A closed or foreign-tenant context throws as
    // afterCommit does.
    currentStamp () {
      const active = current();
      return active && active.stamp !== undefined ? active.stamp : null;
    },
    async transaction (fn, { history = true, reserveFirst = false, settleBeforeLock } = {}) {
      const outer = current();
      if (outer) return fn();
      if (!history) {
        // Activity, prune and hard delete allocate no history stamp; they
        // still mark. A physical removal from the display window stamps the
        // delete once at the end (C4(6)).
        const value = await connection.transaction(async () => {
          const result = await windowMark.collect(fn);
          if (result.window.removed) await deleteStamp(uuid(scope.requireTenant('tenant write clock')));
          if (pending) await mark(scope.requireTenant('tenant write clock'), 0, result.window);
          return result.value;
        });
        if (pending) hint(scope.requireTenant('tenant write clock'), null);
        return value;
      }
      const tenant = uuid(scope.requireTenant('tenant write clock'));
      const state = { tenant, active: true, events: [] };
      let result;
      try {
        result = await connection.transaction(async () => {
          // A read-only resend is decided by one ordinary snapshot. It still
          // requires a provisioned clock, but cannot acquire a canonical lock.
          if (settleBeforeLock && await settleBeforeLock()) {
            const row = await connection.query('SELECT last_stamp FROM ' + table + ' WHERE tenant_id = $1', [tenant]);
            if (!row.rows.length) throw new Error('Tenant write clock is not provisioned');
            return fn();
          }
          // Known timestamp-producing writes consume this first value in the
          // same transaction as their data. Nested and bulk writes can still
          // allocate more and persist their final floor below.
          const locked = reserveFirst
            ? await connection.query('UPDATE ' + table +
              ' SET last_stamp = GREATEST(last_stamp + 1, $2::bigint) WHERE tenant_id = $1 RETURNING last_stamp',
            [tenant, stamp(Date.now())])
            : await connection.query('SELECT last_stamp FROM ' + table + ' WHERE tenant_id = $1 FOR UPDATE', [tenant]);
          if (locked.rows.length !== 1) throw new Error('Tenant write clock is not provisioned');
          const initial = stamp(locked.rows[0].last_stamp);
          let floor = initial;
          state.next = requested => {
            if (!state.active) throw new Error('Tenant write clock transaction is closed');
            floor = reserveFirst && state.stamp === undefined ? initial : stamp(Math.max(stamp(requested), floor + 1));
            state.stamp = floor;
            return floor;
          };
          return transactions.run(state, () => dates.withAllocator(state, async () => {
            let written, window;
            try {
              ({ value: written, window } = await windowMark.collect(fn));
            } finally { state.active = false; }
            if (reserveFirst && state.stamp === undefined) throw new Error('Reserved history stamp was not consumed');
            if (floor !== initial) {
              const updated = await connection.query('UPDATE ' + table +
                ' SET last_stamp = $1' +
                ' WHERE tenant_id = $2 AND last_stamp = $3', [floor, tenant, initial]);
              if (updated.rowCount !== 1) throw new Error('Tenant write clock floor was not updated');
            }
            // A history transaction can also remove rows (a bulk write's remove step).
            if (window.removed) await deleteStamp(tenant);
            if (pending) await mark(tenant, floor, window);
            return written;
          }));
        });
      } finally { state.active = false; }
      // The underlying transaction has acknowledged COMMIT before publication.
      // Each queued function receives the transaction's final floor (its
      // commit stamp), or null when it allocated nothing.
      const committed = state.stamp === undefined ? null : state.stamp;
      state.events.forEach(publish => publish(committed));
      if (pending) hint(tenant, committed);
      return result;
    }
  });
};
