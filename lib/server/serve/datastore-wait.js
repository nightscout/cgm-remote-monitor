'use strict';

// A role's boot waits for PostgreSQL (maintainer ruling 2026-12-02 (2), decision
// datastore-loss-recover-in-place as amended). While the datastore does not
// answer, the process stays up and not ready (its private listener answers
// /healthz/live 200 and /healthz/ready 503) and retries with bounded, jittered
// back-off; once it answers, the ordinary start continues. The platform never
// sees an exit, so a datastore outage cannot put a Pod in crash-loop back-off.
//
// Only an outage is waited on: no answer (a refused or reset connection, a
// name that does not resolve, a connect timeout or a terminated connection,
// which node-postgres reports without a code) or a server that cannot take the
// connection now (57P03 starting up, 53300 too many connections; the set in
// lib/storage/failures.js). An answer that refuses (a password, a missing
// database, a privilege) or a role's own typed refusal still ends the start.
//
// A slice owner held by another layout is waited on the same way (owner()
// below): a K change is one apply that creates the new slice set and prunes
// the old (ruling 2026-12-02, declarative K change). A process of the new set
// opens its owner while one of the old set still holds its session; the open
// refuses (EVALUATOR_MIXED_LAYOUT_REFUSED, REALTIME_MIXED_LAYOUT_REFUSED, or
// POSTGRES_OPERATIONAL_OWNER_CONFLICT for a key another session holds), and
// the process stays up and not ready, re-running the same open, until the old
// set is gone. Each attempt locks and then runs the layout check; the wait
// never admits beside another layout and never takes over.
const { setTimeout: sleep } = require('node:timers/promises');
const { outageCause } = require('../../storage/failures');

const DEFAULTS = Object.freeze({ baseDelayMs: 250, maxDelayMs: 5000, logEveryMs: 30000 });
const typed = error => typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(error.code) ? error.code : 'DATASTORE_UNREACHABLE';
const waitable = error => !!outageCause(error) || typeof error?.code !== 'string';
const cancelled = () => Object.assign(new Error('STARTUP_CANCELLED'), { code: 'STARTUP_CANCELLED' });
const OWNER_HELD = Object.freeze(['EVALUATOR_MIXED_LAYOUT_REFUSED', 'REALTIME_MIXED_LAYOUT_REFUSED', 'POSTGRES_OPERATIONAL_OWNER_CONFLICT']);
const ownerHeld = error => OWNER_HELD.includes(error?.code);
const DATASTORE = Object.freeze({ waitable, typed,
  waiting: code => 'Datastore unreachable at start (' + code + '); not ready, retrying',
  answered: 'Datastore answered after', next: 'starting roles' });
const OWNER = Object.freeze({ waitable: ownerHeld, typed: error => error.code,
  waiting: code => 'Slice owner held by another process at start (' + code + '); not ready, retrying',
  answered: 'Slice owner opened after', next: 'starting the role' });

// until(attempt, {signal}) resolves once attempt() resolves; rejects with the
// attempt's error when it is not an outage, or STARTUP_CANCELLED on abort.
async function until (attempt, options = {}) { return retry(attempt, DATASTORE, options); }
// owner(attempt, {signal}): the same, waiting only on a slice owner held by
// another process. Every other error, an outage included, ends the start.
async function owner (attempt, options = {}) { return retry(attempt, OWNER, options); }
async function retry (attempt, kind, { signal, baseDelayMs = DEFAULTS.baseDelayMs, maxDelayMs = DEFAULTS.maxDelayMs,
  logEveryMs = DEFAULTS.logEveryMs, random = Math.random, now = Date.now, log = (...args) => console.warn(...args) } = {}) {
  const started = now();
  let failures = 0, logged = -Infinity, last;
  for (;;) {
    if (signal?.aborted) throw cancelled();
    try {
      await attempt();
      if (failures) log(kind.answered, now() - started, 'ms,', failures, 'failed attempt(s); ' + kind.next);
      return;
    } catch (error) {
      if (!kind.waitable(error)) throw error;
      failures++;
      const code = kind.typed(error);
      if (code !== last || now() - logged >= logEveryMs) {
        log(kind.waiting(code) + ' (attempt', failures + ')');
        logged = now(); last = code;
      }
    }
    const step = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(failures, 20));
    try { await sleep(Math.max(1, Math.floor(step / 2 + random() * step / 2)), undefined, signal ? { signal } : {}); } catch { throw cancelled(); }
  }
}

// The login each role connects with first, for the roles the serving probe
// (datastore-probe.forRoles) does not cover.
function logins (names, { vcpoolPreview, adminPreview } = {}) {
  const found = [];
  if (names.includes('vcpool')) found.push(vcpoolPreview?.secretsConnectionString);
  if (names.includes('admin')) {
    const c = adminPreview || {};
    found.push(...[c.ownership, c.provisioning, c.connectorSources, c.migration, c.managementSessions].map(row => row?.connectionString));
  }
  return [...new Set(found.filter(value => typeof value === 'string' && value))];
}

module.exports = { until, owner, logins, waitable, ownerHeld, DEFAULTS };
