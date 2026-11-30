'use strict';

// Actual runtime/alarm/outbox components with SQL protocol doubles and a fake
// adapter. This is not PostgreSQL, Socket.IO or native role acceptance.
// Delivery runs in the role's only mode, discovery (R3, 2026-11-30): the
// durable notification mark and the outbox schedule are modelled by
// `discoveryProtocol`; discovery timers are recorded, never fired by a clock.
const createRuntime = require('../../lib/server/serve/evaluator-runtime');
const coordinate = require('../../lib/server/serve/evaluator-consumers').coordinate;
const notifications = require('./tenant-notifications');
const alarms = require('./tenant-alarm-protocol');
const A = alarms.A, B = alarms.B;
// The durable notification mark (typed-checkpoint notification_work_pending:
// set by a completion whose output requests, or previously had, a
// notification; cleared only for the exact output consumed) and the outbox
// schedule (tenant_notification_schedule: retry next_at, attempt_until and the
// producer repeatAt / ackPending), read from the protocol files.
function discoveryProtocol ({ files, current, route, operationWindow }) {
  const consumed = new Map(), had = new Map();
  // The durable row is readable outside a delivery job: read the output inside
  // the tenant's own window when the composition has one.
  const read = tenant => operationWindow ? operationWindow.run(tenant, async () => current(tenant)) : current(tenant);
  const marked = async tenant => {
    const output = await read(tenant);
    if (!output || consumed.get(tenant) === output.outputRevision) return false;
    return (output.result?.requested?.length ?? 0) > 0 || had.get(tenant) === true;
  };
  return {
    admit: async () => true,
    async pending (exclude) {
      const rows = [];
      for (const tenant of files.keys()) if (!exclude.includes(tenant) && await marked(tenant)) rows.push({ tenant });
      return rows;
    },
    async deadlines (exclude, horizon) {
      const rows = [];
      for (const [tenant, file] of files) {
        if (exclude.includes(tenant)) continue;
        for (const row of file.snapshot().requests) {
          if (row.consumer !== route || !row.dedup_key.startsWith('realtime-cycle:')) continue;
          if (['pending','uncertain'].includes(row.state) && Number(row.next_at) <= horizon) rows.push({ tenant, at: Number(row.next_at) });
          if (row.state === 'attempting' && row.attempt_until !== null && Number(row.attempt_until) <= horizon) rows.push({ tenant, at: Number(row.attempt_until) });
        }
        for (const row of file.producerStates()) {
          if (row.consumer !== route) continue;
          const at = row.producer.ackPending === true ? 0 : row.producer.repeatAt;
          if (Number.isSafeInteger(at) && at <= horizon) rows.push({ tenant, at });
        }
      }
      return rows.sort((a, b) => a.at - b.at || (a.tenant < b.tenant ? -1 : 1));
    },
    async acknowledge (tenant, output) {
      const now = await read(tenant);
      if (!now || now.outputRevision !== output.outputRevision) return;
      consumed.set(tenant, output.outputRevision);
      had.set(tenant, (now.result?.requested?.length ?? 0) > 0);
    },
    marked
  };
}
module.exports = async function protocol (send, {operationWindow, pool, activity, retryIntervalMs = 200} = {}) {
  const alarm = alarms(), files = new Map([[A, notifications()], [B, notifications()]]);
  const clinicalTimers = [], consumerTimers = [], cancelled = [], effects = [], refusal = new Set();
  const configs = new Map([A, B].map(tenant => [tenant, { tenant, identity: '1'.repeat(64) }]));
  const notice = tenant => notifications.notification({ message: 'Synthetic ' + tenant.slice(0, 1) });
  const evaluated = [];
  const jobs = require('../../lib/server/serve/evaluator-job-context');
  const runtime = await createRuntime({ jobContext: operationWindow ? jobs.create('clinical') : undefined, operationWindow, pool, tenants: [A, B], readCurrent: async tenant => configs.get(tenant),
    create: async current => ({ async evaluate ({ at }) {
      evaluated.push(current.tenant);
      if (refusal.has(current.tenant)) throw new Error('Synthetic clinical acquisition refused');
      return { tenant: current.tenant, checkpoint: 0, now: at, emitted: [notice(current.tenant)], requested: [{...notice(current.tenant), kind:'notify'}], properties: { synthetic: true } };
    }, async evaluateTime ({ at }) { return { tenant: current.tenant, checkpoint: 0, now: at,
      emitted: [notice(current.tenant)], requested: [{...notice(current.tenant), kind:'notify'}], properties: { synthetic: true } }; }, close () {} }),
    recoveryIntervalMs: 100, timeIntervalMs: 200, now: () => files.get(A).now(),
    schedule (fn, interval) { const timer = { fn, interval }; clinicalTimers.push(timer); return timer; }, cancel: timer => cancelled.push(timer) });
  const store = Object.fromEntries(['ready', 'consume', 'enqueue', 'due', 'begin', 'dispatch', 'finish', 'receipts'].map(method => [method,
    input => files.get(typeof input === 'string' ? input : input.tenant).store[method](input)]));
  const adapter = { id: 'realtime-test', send (request, callback) {
    effects.push(request);
    if (send) send(request, callback);
    else callback(null, { accepted: true, receipt: null, clearedRequestIds: [] });
  } };
  const discovery = discoveryProtocol({ files, current: runtime.last, route: 'realtime-test', operationWindow });
  const consumers = coordinate({ discovery, jobContext: operationWindow ? jobs.create('delivery') : undefined, operationWindow, pool, activity, tenants: [A, B], route: adapter.id, current: runtime.last, currentConfig:async tenant=>configs.get(tenant), isCurrent: runtime.isCurrent,
    store, reader: alarm.reader, adapter, now: () => files.get(A).now(), maxRows: 10, maxBytes: 100000, maxPayloadBytes: 10000,
    maxInflight: 2, attemptTimeoutMs: 60000, retryDelayMs: 1, pollIntervalMs: 100, retryIntervalMs,
    delay (fn, ms) { const timer = { fn, ms }; consumerTimers.push(timer); return timer; }, undelay: timer => cancelled.push(timer) });
  // One discovery pass (what the recorded discovery timer would run), drained.
  async function discover () { await consumers.recover(); await Promise.all([consumers.flush(A), consumers.flush(B)]); }
  return { A, B, alarm, runtime, consumers, discovery, discover, files, effects, evaluated, configs, refusal, consumerTimers, clinicalTimers, cancelled,
    advance (ms) { for (const f of files.values()) f.advance(ms); alarm.now = files.get(A).now(); },
    async start () { consumers.start(); await discover(); },
    async close () { await Promise.all([consumers.close(), runtime.close()]); }
  };
};
module.exports.discoveryProtocol = discoveryProtocol;
