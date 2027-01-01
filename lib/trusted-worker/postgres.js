'use strict';

// Trusted background workers read scheduling metadata across their assigned
// roster. Ordinary role grants/policies provide that visibility; no tenant
// discriminator switching, definer function or per-call catalogue inspection.
const { resolveEffectiveSettings } = require('../tenant-settings/component');
const { SCHEMA } = require('../migrations/postgres-check');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const failure = () => Object.assign(new Error('TRUSTED_WORKER_UNAVAILABLE'), { code: 'TRUSTED_WORKER_UNAVAILABLE' });
// Closed reasons for withdrawing the reader. They describe why a generation
// ended; they never grant a retry or replace the fixed public error.
const INVALIDATIONS = Object.freeze(['restore', 'query-refusal', 'close', 'unspecified']);
// Read by the group roles nightscout_evaluator and nightscout_realtime under the policies
// trusted_worker_evaluator and trusted_worker_realtime (migrations/postgres/0008_grants.sql).
const RELATIONS = Object.freeze(['tenant_activity', 'tenant_write_clock', 'tenant_settings', 'tenant_operator_policy'].map(name => SCHEMA + '.' + name));
function create ({ connection, now = Date.now, stream = false }) {
  if (typeof connection?.readOnly !== 'function' || typeof now !== 'function') throw new TypeError('Trusted worker read-only connection required');
  if(typeof stream!=='boolean')throw new TypeError('Explicit trusted stream metadata mode required');
  const [activity, clock, settings, policy] = RELATIONS;
  const clockJoin=stream?'':`LEFT JOIN ${clock} c USING(tenant_id)`;
  // The scan and settings reads below are fixed SELECTs: one statement each
  // where the connection offers it (postgres-connection readStatement).
  const read1 = (text, values) => typeof connection.readStatement === 'function' ? connection.readStatement(text, values) : connection.readOnly(text, values);
  const metadata = new Map(), settingsCache = new Map(), loading = new Map(), pendingReads = new Set(), revisions = new Map();
  let available = false, closed = false, generation = 0, invalidation = null;
  const counters = { scans: 0, settingsReads: 0, settingsHits: 0, operationalChecks: 0, refusals: 0 };
  const invalidations = Object.fromEntries(INVALIDATIONS.map(reason => [reason, 0]));
  const ids = tenants => {
    const list = [...tenants];
    if (list.length > 20000 || new Set(list).size !== list.length || list.some(id => !UUID.test(id))) throw new TypeError('Distinct canonical worker tenants required');
    return list;
  };
  function invalidate (reason = 'unspecified') {
    if (!INVALIDATIONS.includes(reason)) throw new TypeError('Closed trusted worker invalidation reason required');
    generation++; available = false; invalidation = reason; invalidations[reason]++; metadata.clear(); settingsCache.clear();
  }
  async function query (text, values) {
    if (closed || !available) throw failure();
    const expected = generation;
    try {
      const result = await read1(text, values);
      if (closed || generation !== expected || !available) throw failure();
      return result;
    }
    catch { counters.refusals++; if (generation === expected) invalidate('query-refusal'); throw failure(); }
  }
  // Re-arms the reader after start or a query refusal.
  async function verify () {
    if (closed) throw failure();
    counters.operationalChecks++;
    available = true;
  }
  async function scan (tenants, { recovery = false } = {}) {
    const list = ids(tenants); counters.scans++;
    if (recovery) for (const tenant of list) { settingsCache.delete(tenant); revisions.set(tenant, (revisions.get(tenant) || 0) + 1); }
    const expectedRevisions = new Map(list.map(tenant => [tenant, revisions.get(tenant)]));
    if (!list.length) return new Map();
    const rows = (await query(`SELECT a.tenant_id::text AS tenant,a.version::text AS activity_version,a.paused,a.suspended,
      s.version AS settings,p.generation AS policy,${stream?'NULL::text AS stamp,NULL::text AS deleted':'c.last_stamp::text AS stamp,c.last_delete_stamp::text AS deleted'}
      FROM ${activity} a ${clockJoin} LEFT JOIN ${settings} s USING(tenant_id)
      LEFT JOIN ${policy} p USING(tenant_id) WHERE a.tenant_id=ANY($1::uuid[])`, [list])).rows;
    if (list.some(tenant => revisions.get(tenant) !== expectedRevisions.get(tenant))) throw failure();
    const found = new Map(list.map(tenant => [tenant, null]));
    for (const row of rows) {
      if (!found.has(row.tenant) || found.get(row.tenant) !== null || typeof row.paused !== 'boolean' || typeof row.suspended !== 'boolean' ||
          typeof row.activity_version !== 'string' || !/^[1-9][0-9]{0,18}$/.test(row.activity_version) || BigInt(row.activity_version) > 9223372036854775807n) { invalidate('query-refusal'); throw failure(); }
      const state = require('../tenant-activity/policy').stateOf(row);
      const value = Object.freeze({ ...row, activity: Object.freeze({ tenant: row.tenant, version: row.activity_version, paused: row.paused, suspended: row.suspended, state }),
        signature: row.stamp === null ? null : Object.freeze({ stamp: row.stamp, deleted: row.deleted }) });
      const previous = metadata.get(row.tenant);
      if (previous && (previous.settings !== value.settings || previous.policy !== value.policy)) { revisions.set(row.tenant, (revisions.get(row.tenant) || 0) + 1); settingsCache.delete(row.tenant); }
      found.set(row.tenant, value); metadata.set(row.tenant, value);
    }
    for (const [tenant, row] of found) if (!row) { metadata.delete(tenant); settingsCache.delete(tenant); }
    return found;
  }
  async function read (tenant, { force = false } = {}) {
    ids([tenant]);
    if (closed || !available) throw failure();
    const row = metadata.get(tenant), hit = settingsCache.get(tenant);
    if (!force && row && hit && hit.settings === row.settings && hit.policy === row.policy) { counters.settingsHits++; return hit.value; }
    if (force) { revisions.set(tenant, (revisions.get(tenant) || 0) + 1); settingsCache.delete(tenant); }
    const inFlight = loading.get(tenant);
    if (inFlight && inFlight.generation === generation && inFlight.revision === revisions.get(tenant)) return inFlight.promise;
    const readingGeneration = generation, readingRevision = revisions.get(tenant);
    const pending = (async () => {
      counters.settingsReads++;
      const result = (await query(`SELECT s.version,s.values,s.environment,p.generation,p.policy FROM ${settings} s
        JOIN ${policy} p USING(tenant_id) WHERE s.tenant_id=$1`, [tenant])).rows[0];
      if (!result || closed || readingGeneration !== generation || readingRevision !== revisions.get(tenant) || !available) throw failure();
      const value = resolveEffectiveSettings({ version: result.version, values: result.values, environment: result.environment }, { ...result.policy, generation: result.generation });
      const snapshot = Object.freeze({ ...value, policyGeneration: result.generation, readAt: now() });
      settingsCache.set(tenant, { settings: result.version, policy: result.generation, value: snapshot });
      return snapshot;
    })().finally(() => { pendingReads.delete(pending); if (loading.get(tenant)?.promise === pending) loading.delete(tenant); });
    pendingReads.add(pending);
    loading.set(tenant, { promise: pending, generation: readingGeneration, revision: readingRevision }); return pending;
  }
  // invalidation names the reason the current generation began withdrawn; a
  // later successful verify keeps it as history for the same generation.
  const state = () => Object.freeze({ available: available && !closed, generation, invalidation });
  Object.defineProperty(scan, 'state', { value: state });
  return Object.freeze({ scan, read, verify, invalidate, state, current: tenant => metadata.get(tenant) || null,
    remove (tenant) { revisions.set(tenant, (revisions.get(tenant) || 0) + 1); metadata.delete(tenant); settingsCache.delete(tenant); },
    health: () => ({ available: available && !closed, ...counters, invalidations: { ...invalidations } }),
    async close () { closed = true; invalidate('close'); await Promise.allSettled([...pendingReads]); } });
}
module.exports = { create, INVALIDATIONS };
