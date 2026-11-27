'use strict';

// The legacy move controller (roadmap sections 4, 4.6 and 4.7, as decided
// 2026-11-27): applies one verb to one tenant's migration record, or to a
// cohort one tenant at a time. It is the record's only writer and a thin
// state machine over ports it does not implement:
//   credentials  enroll's carry: provision with the legacy root, import roles and subjects
//   activity     carry(tenant, state) at enroll only: the legacy site's activity
//                state (active, paused, suspended) carried over; read for status.
//                Migration never pauses, unpauses or suspends (section 4.7)
//   settings     applyClinical at enroll; applyDelivery at the flip;
//                removeDelivery at a rollback (lane LM-S builds the import)
//   connector    set / clear the tenant's vcpool connector (source = legacy)
//   tools        loader, comparator and rollback's one-shot catch-up, as commands
//   legacy       the legacy adapter: scale(tenant, replicas), remove(tenant)
//   health       optional: a component health reading; unhealthy restarts the clean period
// Every verb is idempotent and returns a receipt; a crash between steps
// leaves a named state that re-running the verb continues from.
//
// States:
//   enrolled  credentials, activity state and clinical settings carried
//   loaded    the loader's bulk copy is in
//   shadow    legacy active; the tenant's connector follows legacy. Silent by
//             data: no notification delivery settings until the flip
//   verified  clean comparisons over the clean period
//   flipped   route to multitenant; legacy scaled to 0; delivery settings
//             applied; connector cleared after the drain
//   retired   legacy Deployment, ConfigMap and database removed
//   suspended connector cleared; active side unchanged; `follow` resumes
// Sequencing:
//   - one copy direction at a time: forward is the connector, and the
//     reverse catch-up runs only inside `rollback`, after the connector is clear;
//   - flip runs one final comparison and needs it clean, with the clean
//     period (default 24 h, 0 allowed) held since the streak began;
//   - rollback: clear the connector, remove delivery settings, scale legacy
//     to 1, catch up, compare (a failure scales legacy back to 0, re-applies
//     delivery and refuses), route back, catch up once more for writes that
//     landed meanwhile, set the connector. A re-run after a crash past the
//     route change repeats that second catch-up (rolled_back_at).
const { receipt } = require('./receipt');
const { STATES } = require('./record');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const COHORT = /^[A-Za-z0-9_.-]{1,64}$/;
const VERBS = Object.freeze(['enroll', 'load', 'follow', 'compare', 'flip', 'suspend', 'rollback', 'retire', 'status']);
const refusal = (code, detail) => Object.assign(new Error(code), { code, refusal: true, detail });

function origin (text) {
  let url; try { url = new URL(text); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
  return url.origin;
}
// A loader source is a reference (an adapter name and a non-secret locator);
// a credential in it is refused.
function sourceOf (text) {
  if (typeof text !== 'string' || !text || text.length > 512 || /[\s]/.test(text)) return null;
  try { const url = new URL(text); if (url.password) return null; } catch { /* not a URL: a plain reference */ }
  return text;
}
const iso = ms => ms === null || ms === undefined ? '-' : new Date(ms).toISOString();
const failedRows = result => result.checked.filter(row => !row.ok);

const ACTIVITY = Object.freeze(['active', 'paused', 'suspended']);

function create ({ store, tools, connector, activity, settingsPort, legacy, credentials, health = null, settings, now = Date.now }) {
  const { cleanPeriodMs, drainMs, rollbackWindowMs, multitenantUrl } = settings;
  if (![cleanPeriodMs, drainMs, rollbackWindowMs].every(value => Number.isSafeInteger(value) && value >= 0) || !origin(multitenantUrl)) {
    throw new TypeError('legacy move controller settings are invalid');
  }
  for (const [name, port, methods] of [['credentials', credentials, ['carry']], ['activity', activity, ['carry', 'read']],
    ['settings', settingsPort, ['applyClinical', 'applyDelivery', 'removeDelivery']],
    ['connector', connector, ['set', 'clear']], ['legacy', legacy, ['scale', 'remove']], ['tools', tools, ['load', 'compare', 'catchup']]]) {
    if (!port || methods.some(method => typeof port[method] !== 'function')) throw new TypeError('legacy move controller requires the ' + name + ' port');
  }
  const multitenant = origin(multitenantUrl);
  const locks = new Map();
  // One verb at a time per tenant in this process; the record's revision
  // refuses a write from anywhere else (MIGRATION_CONCURRENT_CHANGE).
  async function serial (tenant, body) {
    const previous = locks.get(tenant) || Promise.resolve();
    let release; const current = new Promise(resolve => { release = resolve; });
    const chained = previous.then(() => current);
    locks.set(tenant, chained);
    await previous;
    try { return await body(); } finally { release(); if (locks.get(tenant) === chained) locks.delete(tenant); }
  }
  // A port step: its outcome is one checked row; a failure refuses the verb.
  async function step (checked, name, fn, code = 'MIGRATION_STEP_FAILED') {
    try { const detail = await fn(); checked.push({ name, ok: true, detail: detail ?? 'ok' }); }
    catch (error) {
      checked.push({ name, ok: false, detail: error.detail ?? error.code ?? 'failed' });
      throw refusal(error.code && error.code.startsWith('MIGRATION_') ? error.code : code, name);
    }
  }
  const periodRow = held => ({ name: 'clean period', ok: held >= cleanPeriodMs, detail: { heldMs: held, periodMs: cleanPeriodMs } });

  function next (record, at = now()) {
    if (!record) return 'enroll';
    switch (record.state) {
      case 'enrolled': return 'load';
      case 'loaded': return 'follow';
      case 'suspended': return 'follow';
      case 'retired': return 'none';
      case 'verified': return 'flip';
      case 'shadow': return record.rolledBackAt !== null ? 'rollback (finish)' : record.connectorSince === null ? 'follow' : 'compare';
    }
    // flipped
    if (record.connectorSince !== null) return at < record.drainUntil ? 'flip after ' + iso(record.drainUntil) + ' (clears the connector)' : 'flip (clears the connector)';
    const closes = record.flippedAt + rollbackWindowMs;
    return at >= closes ? 'retire' : 'retire after ' + iso(closes) + ' (rollback available until then)';
  }

  // One comparison: the comparator's verdict and, when a health port is
  // given, component health. Updates the streak; returns { clean, held, record }.
  async function comparison (record, input, checked) {
    const started = now();
    const window = typeof input.window === 'string' && /^[0-9TZ:.+-]+\/[0-9TZ:.+-]+$/.test(input.window) ? input.window : new Date(0).toISOString() + '/' + new Date(started).toISOString();
    const result = await tools.compare({ tenant: record.tenant, legacy: record.legacyUpstream, multitenant, host: record.hostname, window });
    checked.push({ name: 'comparator', ok: result.ok, detail: result.ok ? { window } : { window, failed: failedRows(result) } });
    let healthy = { ok: true, since: null };
    if (health) {
      healthy = await health(record.tenant);
      for (const row of healthy.rows || []) checked.push(row);
    }
    const fresh = await store.get(record.tenant);
    if (!fresh || fresh.revision !== record.revision) throw refusal('MIGRATION_CONCURRENT_CHANGE', 'the record changed during the comparison');
    const clean = result.ok && healthy.ok;
    let cleanSince = clean ? record.cleanSince ?? started : null;
    if (clean && healthy.since !== null && healthy.since > cleanSince) cleanSince = healthy.since;
    const held = clean ? started - cleanSince : 0;
    const changes = { compareReceipt: result, comparedAt: started, compareOk: clean, cleanSince, updatedAt: now() };
    if (record.state === 'shadow' && clean && held >= cleanPeriodMs) changes.state = 'verified';
    if (record.state === 'verified' && !clean) changes.state = 'shadow';
    if (record.active === 'legacy') checked.push(periodRow(held));
    return { clean, held, record: await store.update(record.tenant, record.revision, changes) };
  }

  // After the route change: catch up the writes that reached multitenant
  // between the first catch-up and the route change, then set the connector.
  // rolled_back_at stays until both are done, so re-running rollback repeats them.
  async function finishRollback (record, checked) {
    const late = await tools.catchup({ tenant: record.tenant, multitenant, host: record.hostname, legacy: record.legacyUpstream });
    checked.push({ name: 'catch-up after route', ok: late.ok, detail: late.checked.map(row => row.detail) });
    record = await store.update(record.tenant, record.revision, { catchupReceipt: late, updatedAt: now() });
    if (!late.ok) throw refusal('MIGRATION_CATCHUP_FAILED', 'legacy is active; re-run rollback to repeat the catch-up');
    await step(checked, 'connector', () => connector.set({ tenant: record.tenant, legacy: record.legacyUpstream }));
    return store.update(record.tenant, record.revision, { connectorSince: now(), rolledBackAt: null, updatedAt: now() });
  }

  const VERB = {
    async enroll (record, input, checked) {
      const hostname = typeof input.hostname === 'string' ? input.hostname.toLowerCase() : null;
      const legacyUpstream = origin(input.legacyUpstream);
      if (!hostname || !HOST.test(hostname)) throw refusal('MIGRATION_INPUT_INVALID', 'hostname');
      if (!legacyUpstream) throw refusal('MIGRATION_INPUT_INVALID', 'legacyUpstream must be an http(s) origin without credentials');
      if (input.cohort !== undefined && (typeof input.cohort !== 'string' || !COHORT.test(input.cohort))) throw refusal('MIGRATION_INPUT_INVALID', 'cohort');
      const source = input.source === undefined ? null : sourceOf(input.source);
      if (input.source !== undefined && !source) throw refusal('MIGRATION_INPUT_INVALID', 'source must be a reference without credentials');
      const carried = input.activity === undefined ? 'active' : input.activity;
      if (!ACTIVITY.includes(carried)) throw refusal('MIGRATION_INPUT_INVALID', 'activity must be active, paused or suspended');
      const wanted = { hostname, legacyUpstream, cohort: input.cohort ?? null, source };
      if (record) {
        if (!Object.entries(wanted).every(([key, value]) => record[key] === value)) throw refusal('MIGRATION_ENROLL_CONFLICT', 'enrolled with other values');
        checked.push({ name: 'enrolled', ok: true, detail: 'already enrolled ' + iso(record.enrolledAt) });
        return record;
      }
      if ((await store.list()).some(row => row.hostname === hostname)) throw refusal('MIGRATION_HOSTNAME_TAKEN', hostname);
      // Credentials, then the pause, then the record: a crash before the
      // record leaves nothing recorded, and every step is safe to repeat.
      const credential = await credentials.carry({ tenant: input.tenant, hostname, legacy: legacyUpstream });
      checked.push(...credential.checked);
      if (!credential.ok) throw refusal('MIGRATION_CREDENTIALS_REFUSED', 'nothing recorded; fix and re-run enroll');
      // The legacy site's activity state, carried once; no verb changes it after.
      await step(checked, 'activity carried', () => activity.carry(input.tenant, carried));
      await step(checked, 'clinical settings', () => settingsPort.applyClinical(input.tenant, { legacy: legacyUpstream, hostname }));
      const at = now();
      const created = await store.insert({ tenant: input.tenant, ...wanted, state: 'enrolled', resumeState: null, active: 'legacy',
        connectorSince: null, drainUntil: null, cleanSince: null, comparedAt: null, compareOk: null, compareReceipt: null, loadReceipt: null,
        catchupReceipt: null, flippedAt: null, rolledBackAt: null, retiredAt: null, enrolledAt: at, updatedAt: at });
      checked.push({ name: 'route', ok: true, detail: hostname + ' -> legacy ' + legacyUpstream });
      return created;
    },

    async load (record, input, checked) {
      if (record.state !== 'enrolled') { checked.push({ name: 'loaded', ok: true, detail: 'already loaded' }); return record; }
      const source = input.source === undefined ? record.source : sourceOf(input.source);
      if (!source) throw refusal('MIGRATION_SOURCE_REQUIRED', 'enroll with a source or give one');
      const result = await tools.load({ tenant: record.tenant, source });
      checked.push({ name: 'loader', ok: result.ok, detail: result.ok ? 'receipt ok' : { failed: failedRows(result) } });
      return store.update(record.tenant, record.revision, { loadReceipt: result, updatedAt: now(), ...(result.ok ? { state: 'loaded' } : {}) });
    },

    // Set the tenant's connector (shadow), or resume a suspended tenant.
    async follow (record, input, checked) {
      if (record.state === 'enrolled') throw refusal('MIGRATION_NOT_LOADED');
      if (record.state === 'suspended') {
        record = await store.update(record.tenant, record.revision, { state: record.resumeState, resumeState: null, updatedAt: now() });
        checked.push({ name: 'resumed', ok: true, detail: record.state });
      }
      // No follow while multitenant is active: there is no reverse follow.
      if (record.active !== 'legacy') { checked.push({ name: 'connector', ok: true, detail: 'none while multitenant is active' }); return record; }
      if (record.rolledBackAt !== null) throw refusal('MIGRATION_ROLLBACK_INCOMPLETE', 're-run rollback to finish its catch-up');
      await step(checked, 'connector', () => connector.set({ tenant: record.tenant, legacy: record.legacyUpstream }));
      if (record.connectorSince !== null && record.state !== 'loaded') return record;
      const at = now();
      return store.update(record.tenant, record.revision, { connectorSince: record.connectorSince ?? at, updatedAt: at,
        ...(record.state === 'loaded' ? { state: 'shadow' } : {}) });
    },

    async compare (record, input, checked) {
      if (record.state === 'enrolled') throw refusal('MIGRATION_NOT_LOADED');
      if (record.state === 'suspended') throw refusal('MIGRATION_SUSPENDED');
      if (record.state === 'retired') throw refusal('MIGRATION_RETIRED');
      const { clean, record: updated } = await comparison(record, input, checked);
      return Object.assign(updated, { verdict: clean });
    },

    async flip (record, input, checked) {
      if (record.state === 'flipped' || record.state === 'retired') {
        // Re-run: finish the flip's steps, and after the drain clear the connector.
        if (record.state === 'flipped') {
          await step(checked, 'legacy scaled to 0', () => legacy.scale(record.tenant, 0, { hostname: record.hostname }));
          await step(checked, 'delivery settings', () => settingsPort.applyDelivery(record.tenant, { legacy: record.legacyUpstream, hostname: record.hostname }));
          if (record.connectorSince !== null && now() >= record.drainUntil) {
            await step(checked, 'connector', () => connector.clear(record.tenant));
            record = await store.update(record.tenant, record.revision, { connectorSince: null, updatedAt: now() });
          } else if (record.connectorSince !== null) checked.push({ name: 'connector', ok: true, detail: 'kept until ' + iso(record.drainUntil) });
        }
        checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> multitenant since ' + iso(record.flippedAt) });
        return record;
      }
      if (!['shadow', 'verified'].includes(record.state)) throw refusal('MIGRATION_NOT_VERIFIED', 'state ' + record.state);
      if (record.connectorSince === null) throw refusal('MIGRATION_CONNECTOR_NOT_SET', 'run follow first');
      // The final comparison, inside the flip.
      const final = await comparison(record, input, checked);
      record = final.record;
      if (!final.clean) throw refusal('MIGRATION_FINAL_COMPARE_RED', 'flip refused; the clean period restarts');
      if (final.held < cleanPeriodMs) throw refusal('MIGRATION_NOT_VERIFIED', { heldMs: final.held, periodMs: cleanPeriodMs });
      const at = now();
      record = await store.update(record.tenant, record.revision, { state: 'flipped', active: 'multitenant', flippedAt: at,
        drainUntil: at + drainMs, cleanSince: null, updatedAt: at }, { route: true });
      checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> multitenant' });
      await step(checked, 'legacy scaled to 0', () => legacy.scale(record.tenant, 0, { hostname: record.hostname }));
      await step(checked, 'delivery settings', () => settingsPort.applyDelivery(record.tenant, { legacy: record.legacyUpstream, hostname: record.hostname }));
      if (drainMs === 0) {
        await step(checked, 'connector', () => connector.clear(record.tenant));
        record = await store.update(record.tenant, record.revision, { connectorSince: null, updatedAt: now() });
      } else checked.push({ name: 'connector', ok: true, detail: 'kept until ' + iso(record.drainUntil) });
      return record;
    },

    async suspend (record, input, checked) {
      if (record.state === 'retired') throw refusal('MIGRATION_RETIRED');
      if (record.state === 'suspended') { checked.push({ name: 'suspended', ok: true, detail: 'already suspended from ' + record.resumeState }); return record; }
      await step(checked, 'connector', () => connector.clear(record.tenant));
      checked.push({ name: 'active', ok: true, detail: record.active + ' (unchanged)' });
      return store.update(record.tenant, record.revision, { state: 'suspended', resumeState: record.state, connectorSince: null, cleanSince: null, updatedAt: now() });
    },

    async rollback (record, input, checked) {
      // Finishing a rollback whose route already moved back (a crash before,
      // or a failure of, the catch-up after the route change).
      if (record.state === 'shadow' && record.rolledBackAt !== null) return finishRollback(record, checked);
      if (record.state !== 'flipped') throw refusal('MIGRATION_NOT_FLIPPED', 'state ' + record.state);
      const closes = record.flippedAt + rollbackWindowMs;
      if (now() >= closes) throw refusal('MIGRATION_ROLLBACK_WINDOW_CLOSED', 'closed ' + iso(closes) + '; retire');
      const host = { hostname: record.hostname }, source = { legacy: record.legacyUpstream, hostname: record.hostname };
      // One copy direction at a time: the forward connector is cleared first.
      if (record.connectorSince !== null) {
        await step(checked, 'connector', () => connector.clear(record.tenant));
        record = await store.update(record.tenant, record.revision, { connectorSince: null, updatedAt: now() });
      }
      // Multitenant stops delivering before legacy, whose own settings deliver, starts.
      await step(checked, 'delivery settings removed', () => settingsPort.removeDelivery(record.tenant));
      await step(checked, 'legacy scaled to 1', () => legacy.scale(record.tenant, 1, host));
      // Back to multitenant serving, by scaling and data, when legacy cannot be shown current.
      const restore = async () => {
        await step(checked, 'legacy scaled to 0', () => legacy.scale(record.tenant, 0, host));
        await step(checked, 'delivery settings', () => settingsPort.applyDelivery(record.tenant, source));
      };
      const caught = await tools.catchup({ tenant: record.tenant, multitenant, host: record.hostname, legacy: record.legacyUpstream });
      checked.push({ name: 'catch-up', ok: caught.ok, detail: caught.checked.map(row => row.detail) });
      record = await store.update(record.tenant, record.revision, { catchupReceipt: caught, updatedAt: now() });
      if (!caught.ok) { await restore(); throw refusal('MIGRATION_CATCHUP_FAILED', 'multitenant stays active'); }
      const compared = await comparison(record, input, checked);
      record = compared.record;
      if (!compared.clean) { await restore(); throw refusal('MIGRATION_LEGACY_NOT_CURRENT', 'multitenant stays active'); }
      const at = now();
      record = await store.update(record.tenant, record.revision, { state: 'shadow', active: 'legacy', drainUntil: null, rolledBackAt: at,
        flippedAt: null, cleanSince: null, comparedAt: null, compareOk: null, updatedAt: at }, { route: true });
      checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> legacy ' + record.legacyUpstream });
      return finishRollback(record, checked);
    },

    async retire (record, input, checked) {
      if (record.state === 'retired') { checked.push({ name: 'retired', ok: true, detail: iso(record.retiredAt) }); return record; }
      if (record.state !== 'flipped') throw refusal('MIGRATION_NOT_FLIPPED', 'state ' + record.state);
      const closes = record.flippedAt + rollbackWindowMs;
      if (now() < closes) throw refusal('MIGRATION_ROLLBACK_WINDOW_OPEN', 'rollback is available until ' + iso(closes));
      if (record.connectorSince !== null) await step(checked, 'connector', () => connector.clear(record.tenant));
      await step(checked, 'legacy removed', () => legacy.remove(record.tenant, { hostname: record.hostname }));
      const at = now();
      return store.update(record.tenant, record.revision, { state: 'retired', connectorSince: null, retiredAt: at, updatedAt: at });
    }
  };

  async function status (record) {
    const at = now();
    let state;
    try { state = (await activity.read(record.tenant))?.state ?? 'unknown'; } catch (error) { state = 'unreadable: ' + (error.code || 'error'); }
    const held = record.compareOk && record.cleanSince !== null ? record.comparedAt - record.cleanSince : 0;

    const rows = [{ name: 'state', ok: true, detail: record.state + (record.resumeState ? ' (from ' + record.resumeState + ')' : '') },
      { name: 'active', ok: true, detail: record.active + ' (' + record.hostname + ')' },
      // The operator's control (section 4.7): reported, never changed here.
      { name: 'multitenant activity', ok: !state.startsWith('unreadable'), detail: state },
      { name: 'connector', ok: true, detail: record.connectorSince === null ? 'clear' : 'set since ' + iso(record.connectorSince) },
      { name: 'comparison', ok: record.compareOk !== false, detail: record.comparedAt === null ? 'none'
        : { verdict: record.compareOk ? 'clean' : 'red', ageMs: at - record.comparedAt, heldMs: held, periodMs: cleanPeriodMs } }];
    if (record.drainUntil !== null && record.state === 'flipped') rows.push({ name: 'drain', ok: true, detail: 'until ' + iso(record.drainUntil) });
    if (record.state === 'flipped') rows.push({ name: 'rollback window', ok: true, detail: 'until ' + iso(record.flippedAt + rollbackWindowMs) });
    return { ok: rows.every(row => row.ok), rows };
  }

  // One verb on one tenant -> receipt. Refusals are receipts with ok false.
  async function apply (verb, tenant, input = {}) {
    if (!VERBS.includes(verb)) throw refusal('MIGRATION_VERB_UNKNOWN');
    if (typeof tenant !== 'string' || !UUID.test(tenant)) {
      return receipt({ verb, tenant: typeof tenant === 'string' ? tenant : null, ok: false, checked: [{ name: 'MIGRATION_INPUT_INVALID', ok: false, detail: 'tenant must be a lower-case UUID' }], next: verb, at: now() });
    }
    return serial(tenant, async () => {
      const record = await store.get(tenant);
      if (verb === 'status') {
        if (!record) return receipt({ verb, tenant, ok: false, checked: [{ name: 'MIGRATION_NOT_ENROLLED', ok: false }], next: 'enroll', at: now() });
        const { ok, rows } = await status(record);
        return receipt({ verb, tenant, ok, checked: rows, next: next(record), at: now() });
      }
      const before = record ? record.state : null;
      const checked = [];
      try {
        if (!record && verb !== 'enroll') throw refusal('MIGRATION_NOT_ENROLLED');
        if (record && record.state === 'retired' && !['retire', 'flip', 'enroll'].includes(verb)) throw refusal('MIGRATION_RETIRED');
        const after = await VERB[verb](record, { ...input, tenant }, checked);
        const ok = after.verdict !== false && checked.every(row => row.ok || row.name === 'clean period');
        return receipt({ verb, tenant, ok, before, after: after.state, checked, next: next(after), at: now() });
      } catch (error) {
        if (!error.refusal && !error.code?.startsWith('MIGRATION_')) throw error;
        const current = await store.get(tenant);
        checked.push({ name: error.code, ok: false, detail: error.detail ?? '' });
        return receipt({ verb, tenant, ok: false, before, after: current ? current.state : null, checked, next: next(current), at: now() });
      }
    });
  }

  // A cohort: the listed tenants, or every tenant enrolled with the cohort
  // label, one at a time in tenant order; a refusal does not stop the others.
  async function cohort (verb, { tenants, cohort: label, all, ...input } = {}) {
    if (!VERBS.includes(verb) || verb === 'enroll') throw refusal('MIGRATION_VERB_UNKNOWN');
    // Status may cover every enrolled tenant; a changing verb names its tenants.
    if (all === true && verb === 'status' && tenants === undefined && label === undefined) tenants = (await store.list()).map(row => row.tenant);
    if ((tenants === undefined) === (label === undefined) || (tenants !== undefined && (!Array.isArray(tenants) || (!tenants.length && all !== true) || tenants.length > 100000)) ||
        (label !== undefined && !COHORT.test(label))) {
      return receipt({ verb, ok: false, checked: [{ name: 'MIGRATION_INPUT_INVALID', ok: false, detail: 'give tenants or cohort' }], next: verb, at: now() });
    }
    const ids = tenants || (await store.list({ cohort: label })).map(row => row.tenant);
    const rows = [];
    for (const tenant of ids) {
      const one = await apply(verb, tenant, input);
      rows.push({ name: tenant, ok: one.ok, detail: { before: one.before, after: one.after, next: one.next,
        ...(verb === 'status' ? { status: one.checked } : { failed: one.checked.filter(row => !row.ok) }) } });
    }
    const ok = rows.length > 0 && rows.every(row => row.ok);
    return receipt({ verb, ok, checked: rows.length ? rows : [{ name: 'cohort', ok: false, detail: 'no tenants' }], next: ok ? 'see each tenant' : 're-run ' + verb + ' for the tenants marked not ok', at: now() });
  }

  return Object.freeze({ apply, cohort, routes: () => store.routes(), VERBS });
}

module.exports = { create, VERBS, STATES };
