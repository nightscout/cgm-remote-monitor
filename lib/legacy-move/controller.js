'use strict';

// The legacy move controller (roadmap section 4): applies one verb to one
// tenant's migration record, or to a cohort one tenant at a time. It is the
// record's only writer and a thin state machine; the loader and comparator are
// commands (tools.js), the follower is the tenant connector in either direction
// (follower.js). Every verb is idempotent and returns a receipt (receipt.js); a
// crash between verbs leaves a named state that re-running the verb continues.
//
// enroll carries the site's credentials (credentials.js: provision with the
// legacy root secret, then lane LM-C's credential import) before the record
// exists.
//
// States: enrolled -> loaded -> shadow -> verified -> flipped -> retired,
// suspended from any state but retired. Sequencing (lane brief LM-K; roadmap
// invariant 1):
//   - the follower always copies into the inactive side: forward (legacy ->
//     multitenant) while legacy is active, reverse after the flip;
//   - after a route change the old direction keeps running for the drain
//     period; `follow` then stops it, and starts the new direction only after a
//     clean comparison made after that stop. Never both directions at once;
//   - flip needs a clean comparison streak of the clean period (24 h) of
//     healthy state; a red comparison or an unhealthy follower restarts it;
//   - multitenant notifications are on only while multitenant is active;
//   - rollback is offered within the rollback window while the reverse
//     follower runs and a clean comparison since its start shows legacy
//     current; after the window, retire.
const { receipt } = require('./receipt');
const { STATES } = require('./record');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const COHORT = /^[A-Za-z0-9_.-]{1,64}$/;
const VERBS = Object.freeze(['enroll', 'load', 'follow', 'compare', 'flip', 'suspend', 'rollback', 'retire', 'status']);
const HOUR = 3600000;
// Starting or stopping a follower makes the last comparison stale: what
// "a clean comparison since the stop" (or "since reverse follow started")
// means is "a clean comparison recorded after that change".
const FOLLOWER_CHANGED = Object.freeze({ comparedAt: null, compareOk: null });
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
const hours = ms => (ms / HOUR).toFixed(2) + ' h';
const other = direction => direction === 'forward' ? 'reverse' : 'forward';
const desired = record => record.active === 'legacy' ? 'forward' : 'reverse';

function create ({ store, tools, follower, credentials, notifications = null, settings, now = Date.now }) {
  if (!credentials || typeof credentials.carry !== 'function') throw new TypeError('legacy move controller requires the credential carry');
  const { cleanPeriodMs, drainMs, rollbackWindowMs, multitenantUrl } = settings;
  if (![cleanPeriodMs, drainMs, rollbackWindowMs].every(value => Number.isSafeInteger(value) && value >= 0) || !origin(multitenantUrl)) {
    throw new TypeError('legacy move controller settings are invalid');
  }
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

  function endpoints (record) {
    return { tenant: record.tenant, hostname: record.hostname, legacy: record.legacyUpstream, multitenant: origin(multitenantUrl) };
  }
  // The running follower's health. The streak may not start before the
  // follower has been continuously healthy.
  async function health (record) {
    const status = await follower.status(record.tenant);
    const rows = [];
    for (const direction of ['forward', 'reverse']) {
      const actual = status[direction] || { running: false };
      const expected = record.follow === direction;
      if (actual.running !== expected) rows.push({ name: 'follower ' + direction, ok: false, detail: 'record says ' + (expected ? 'running' : 'stopped') + ', follower says ' + (actual.running ? 'running' : 'stopped') });
      else if (expected) rows.push({ name: 'follower ' + direction, ok: !actual.error, detail: actual.error ? 'failing: ' + actual.error : 'healthy since ' + iso(actual.healthySince) + ', last frame ' + iso(actual.lastSuccessAt) });
    }
    const running = record.follow ? status[record.follow] || {} : null;
    const ok = rows.every(row => row.ok);
    return { ok, rows, healthySince: ok && running ? running.healthySince ?? null : null, status };
  }
  function streak (record) { return record.compareOk && record.cleanSince !== null ? record.comparedAt - record.cleanSince : 0; }

  function next (record, at = now()) {
    if (!record) return 'enroll';
    switch (record.state) {
      case 'enrolled': return 'load';
      case 'loaded': return 'follow';
      case 'suspended': return 'follow';
      case 'retired': return 'none: stop the legacy site';
      case 'verified': return 'flip';
    }
    const wanted = desired(record);
    if (record.follow === other(wanted)) return record.drainUntil !== null && at < record.drainUntil ? 'follow after ' + iso(record.drainUntil) : 'follow';
    if (record.follow === null) return record.stopped === other(wanted) && record.compareOk !== true ? 'compare' : 'follow';
    if (record.state === 'flipped') {
      const closes = record.flippedAt + rollbackWindowMs;
      return at >= closes ? 'retire' : 'compare (rollback available until ' + iso(closes) + ', then retire)';
    }
    return 'compare';
  }

  async function notify (record, enabled, checked) {
    if (!notifications) { checked.push({ name: 'notifications', ok: true, detail: (enabled ? 'on' : 'off') + ' (recorded)' }); return true; }
    try { await notifications.set(record.tenant, enabled); checked.push({ name: 'notifications', ok: true, detail: enabled ? 'on' : 'off' }); return true; }
    catch (error) { checked.push({ name: 'notifications', ok: false, detail: 'could not set ' + (enabled ? 'on' : 'off') + ': ' + (error.code || 'error') }); return false; }
  }

  // Stop one direction: the follower first, then the record (a crash in
  // between leaves the record saying running; status reports the mismatch and
  // the next `follow` or `suspend` stops it again).
  async function stopDirection (record, direction, changes = {}) {
    await follower.stop(record.tenant, direction);
    return store.update(record.tenant, record.revision, { follow: null, followSince: null, stopped: direction, stoppedAt: now(),
      cleanSince: null, ...FOLLOWER_CHANGED, updatedAt: now(), ...changes });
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
      const wanted = { hostname, legacyUpstream, cohort: input.cohort ?? null, source };
      if (record) {
        const same = Object.entries(wanted).every(([key, value]) => record[key] === value);
        if (!same) throw refusal('MIGRATION_ENROLL_CONFLICT', 'enrolled with other values');
        checked.push({ name: 'enrolled', ok: true, detail: 'already enrolled ' + iso(record.enrolledAt) });
        return record;
      }
      if ((await store.list()).some(row => row.hostname === hostname)) throw refusal('MIGRATION_HOSTNAME_TAKEN', hostname);
      // Credentials first (credentials.js, idempotent); the record is written
      // last, so a crash before it leaves no record and enroll is re-run whole.
      const carried = await credentials.carry({ tenant: input.tenant, hostname, legacy: legacyUpstream });
      checked.push(...carried.checked);
      if (!carried.ok) throw refusal('MIGRATION_CREDENTIALS_REFUSED', 'nothing recorded; fix and re-run enroll');
      const at = now();
      const created = await store.insert({ tenant: input.tenant, ...wanted, state: 'enrolled', resumeState: null, active: 'legacy',
        follow: null, followSince: null, stopped: null, stoppedAt: null, drainUntil: null, notifications: false, cleanSince: null,
        comparedAt: null, compareOk: null, compareReceipt: null, loadReceipt: null, flippedAt: null, retiredAt: null, enrolledAt: at, updatedAt: at });
      checked.push({ name: 'route', ok: true, detail: hostname + ' -> legacy ' + legacyUpstream });
      await notify(created, false, checked);
      return created;
    },

    async load (record, input, checked) {
      if (record.state !== 'enrolled') { checked.push({ name: 'loaded', ok: true, detail: 'already loaded' }); return record; }
      const source = input.source === undefined ? record.source : sourceOf(input.source);
      if (!source) throw refusal('MIGRATION_SOURCE_REQUIRED', 'enroll with a source or give one');
      const result = await tools.load({ tenant: record.tenant, source });
      checked.push({ name: 'loader', ok: result.ok, detail: result.checked.filter(row => !row.ok).map(row => row.name + ': ' + row.detail).join('; ') || 'receipt ok' });
      return store.update(record.tenant, record.revision, { loadReceipt: result, updatedAt: now(), ...(result.ok ? { state: 'loaded' } : {}) });
    },

    async follow (record, input, checked) {
      if (record.state === 'enrolled') throw refusal('MIGRATION_NOT_LOADED');
      if (record.state === 'suspended') {
        record = await store.update(record.tenant, record.revision, { state: record.resumeState, resumeState: null, updatedAt: now() });
        checked.push({ name: 'resumed', ok: true, detail: record.state });
      }
      const wanted = desired(record), old = other(wanted);
      const { status } = await health(record);
      if (record.follow === old || status[old]?.running) {
        const at = now();
        if (record.drainUntil !== null && at < record.drainUntil) throw refusal('MIGRATION_DRAINING', old + ' follow drains until ' + iso(record.drainUntil));
        await follower.stop(record.tenant, old);
        if ((await follower.status(record.tenant))[old]?.running) throw refusal('MIGRATION_FOLLOWERS_EXCLUSIVE', old + ' follow did not stop');
        record = await stopDirection(record, old);
        checked.push({ name: 'follower ' + old, ok: true, detail: 'stopped after drain; compare before ' + wanted + ' follow starts' });
        return record;
      }
      if (record.follow === wanted && status[wanted]?.running) { checked.push({ name: 'follower ' + wanted, ok: true, detail: 'running since ' + iso(record.followSince) }); return record; }
      // Never both: the other direction must be stopped, and if it ever ran,
      // a clean comparison since it stopped shows the inactive side current.
      if ((await follower.status(record.tenant))[old]?.running) throw refusal('MIGRATION_FOLLOWERS_EXCLUSIVE', old + ' follow is running');
      if (record.stopped === old && record.compareOk !== true) {
        throw refusal('MIGRATION_COMPARE_REQUIRED', 'no clean comparison since ' + old + ' follow stopped ' + iso(record.stoppedAt));
      }
      await follower.start(record.tenant, wanted, endpoints(record));
      const at = now();
      record = await store.update(record.tenant, record.revision, { follow: wanted, followSince: at, ...FOLLOWER_CHANGED, updatedAt: at,
        ...(record.state === 'loaded' ? { state: 'shadow' } : {}) });
      checked.push({ name: 'follower ' + wanted, ok: true, detail: 'started ' + (wanted === 'forward' ? 'legacy -> multitenant' : 'multitenant -> legacy') });
      return record;
    },

    async compare (record, input, checked) {
      if (record.state === 'enrolled') throw refusal('MIGRATION_NOT_LOADED');
      if (record.state === 'suspended') throw refusal('MIGRATION_SUSPENDED');
      if (record.state === 'retired') throw refusal('MIGRATION_RETIRED');
      const started = now();
      const window = typeof input.window === 'string' && /^[0-9TZ:.+-]+\/[0-9TZ:.+-]+$/.test(input.window) ? input.window : new Date(0).toISOString() + '/' + new Date(started).toISOString();
      const result = await tools.compare({ tenant: record.tenant, legacy: record.legacyUpstream, multitenant: origin(multitenantUrl), host: record.hostname, window });
      checked.push({ name: 'comparator', ok: result.ok, detail: result.checked.filter(row => !row.ok).map(row => row.name + ': ' + row.detail).join('; ') || 'clean over ' + window });
      const fresh = await store.get(record.tenant);
      if (!fresh || fresh.revision !== record.revision) throw refusal('MIGRATION_CONCURRENT_CHANGE', 'the record changed during the comparison');
      const healthy = await health(record);
      checked.push(...healthy.rows);
      const clean = result.ok && healthy.ok;
      let cleanSince = clean ? record.cleanSince ?? started : null;
      if (clean && healthy.healthySince !== null && healthy.healthySince > cleanSince) cleanSince = healthy.healthySince;
      const changes = { compareReceipt: result, comparedAt: started, compareOk: clean, cleanSince, updatedAt: now() };
      const held = clean ? started - cleanSince : 0;
      if (record.state === 'shadow' && clean && record.follow === 'forward' && held >= cleanPeriodMs) changes.state = 'verified';
      if (record.state === 'verified' && !clean) changes.state = 'shadow';
      if (record.active === 'legacy') checked.push({ name: 'clean period', ok: held >= cleanPeriodMs, detail: hours(held) + ' of ' + hours(cleanPeriodMs) + (clean ? '' : ' (restarted)') });
      record = await store.update(record.tenant, record.revision, changes);
      return Object.assign(record, { verdict: clean });
    },

    async flip (record, input, checked) {
      if (record.state === 'flipped' || record.state === 'retired') {
        checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> multitenant since ' + iso(record.flippedAt) });
        if (record.state === 'flipped' && !await notify(record, true, checked)) return Object.assign(record, { verdict: false });
        return record;
      }
      if (record.state !== 'verified') throw refusal('MIGRATION_NOT_VERIFIED', 'state ' + record.state + '; clean ' + hours(streak(record)) + ' of ' + hours(cleanPeriodMs));
      if (!record.compareOk || streak(record) < cleanPeriodMs) throw refusal('MIGRATION_NOT_VERIFIED', 'clean ' + hours(streak(record)) + ' of ' + hours(cleanPeriodMs));
      if (record.follow !== 'forward') throw refusal('MIGRATION_FOLLOWER_NOT_RUNNING', 'forward follow must run through the drain');
      const healthy = await health(record);
      checked.push(...healthy.rows);
      if (!healthy.ok || (healthy.healthySince !== null && healthy.healthySince > record.cleanSince)) {
        await store.update(record.tenant, record.revision, { state: 'shadow', cleanSince: null, updatedAt: now() });
        throw refusal('MIGRATION_UNHEALTHY', 'the clean period restarts');
      }
      const at = now();
      record = await store.update(record.tenant, record.revision, { state: 'flipped', active: 'multitenant', flippedAt: at,
        drainUntil: at + drainMs, notifications: true, cleanSince: null, updatedAt: at }, { route: true });
      checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> multitenant' }, { name: 'drain', ok: true, detail: 'forward follow runs until ' + iso(record.drainUntil) });
      if (!await notify(record, true, checked)) return Object.assign(record, { verdict: false });
      return record;
    },

    async suspend (record, input, checked) {
      if (record.state === 'retired') throw refusal('MIGRATION_RETIRED');
      if (record.state === 'suspended') { checked.push({ name: 'suspended', ok: true, detail: 'already suspended from ' + record.resumeState }); return record; }
      for (const direction of ['forward', 'reverse']) await follower.stop(record.tenant, direction);
      const at = now();
      record = await store.update(record.tenant, record.revision, { state: 'suspended', resumeState: record.state, follow: null, followSince: null,
        ...(record.follow ? { stopped: record.follow, stoppedAt: at } : {}), cleanSince: null, ...FOLLOWER_CHANGED, updatedAt: at });
      checked.push({ name: 'followers', ok: true, detail: 'stopped; active side unchanged (' + record.active + ')' });
      return record;
    },

    async rollback (record, input, checked) {
      if (record.state !== 'flipped') throw refusal('MIGRATION_NOT_FLIPPED', 'state ' + record.state);
      const at = now(), closes = record.flippedAt + rollbackWindowMs;
      if (at >= closes) throw refusal('MIGRATION_ROLLBACK_WINDOW_CLOSED', 'closed ' + iso(closes) + '; retire');
      if (record.follow !== 'reverse') throw refusal('MIGRATION_LEGACY_NOT_CURRENT', 'reverse follow is not running');
      if (record.compareOk !== true) throw refusal('MIGRATION_LEGACY_NOT_CURRENT', 'no clean comparison since reverse follow started ' + iso(record.followSince));
      const healthy = await health(record);
      checked.push(...healthy.rows);
      if (!healthy.ok) throw refusal('MIGRATION_UNHEALTHY', 'reverse follow is not healthy');
      record = await store.update(record.tenant, record.revision, { state: 'shadow', active: 'legacy', drainUntil: at + drainMs,
        notifications: false, cleanSince: null, flippedAt: null, updatedAt: at }, { route: true });
      checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> legacy ' + record.legacyUpstream }, { name: 'drain', ok: true, detail: 'reverse follow runs until ' + iso(record.drainUntil) });
      if (!await notify(record, false, checked)) return Object.assign(record, { verdict: false });
      return record;
    },

    async retire (record, input, checked) {
      if (record.state === 'retired') { checked.push({ name: 'retired', ok: true, detail: iso(record.retiredAt) }); return record; }
      if (record.state !== 'flipped') throw refusal('MIGRATION_NOT_FLIPPED', 'state ' + record.state);
      const closes = record.flippedAt + rollbackWindowMs;
      if (now() < closes) throw refusal('MIGRATION_ROLLBACK_WINDOW_OPEN', 'rollback is available until ' + iso(closes));
      for (const direction of ['forward', 'reverse']) await follower.stop(record.tenant, direction);
      const at = now();
      record = await store.update(record.tenant, record.revision, { state: 'retired', follow: null, followSince: null,
        ...(record.follow ? { stopped: record.follow, stoppedAt: at } : {}), retiredAt: at, updatedAt: at });
      checked.push({ name: 'followers', ok: true, detail: 'stopped' }, { name: 'legacy site', ok: true, detail: 'may be stopped; route stays multitenant' });
      return record;
    }
  };

  async function status (record) {
    const at = now();
    const healthy = await health(record);
    const rows = [{ name: 'state', ok: true, detail: record.state + (record.resumeState ? ' (from ' + record.resumeState + ')' : '') },
      { name: 'active', ok: true, detail: record.active + ' (' + record.hostname + ')' },
      { name: 'follower', ok: true, detail: record.follow ? record.follow + ' since ' + iso(record.followSince) +
        (healthy.status[record.follow]?.lastSuccessAt ? ', lag ' + Math.round((at - healthy.status[record.follow].lastSuccessAt) / 1000) + ' s' : ', no frame yet') : 'none' },
      ...healthy.rows,
      { name: 'comparison', ok: record.compareOk !== false, detail: record.comparedAt === null ? 'none' : (record.compareOk ? 'clean' : 'red') + ', age ' + hours(at - record.comparedAt) +
        (record.active === 'legacy' ? ', clean ' + hours(streak(record)) + ' of ' + hours(cleanPeriodMs) : '') },
      { name: 'notifications', ok: true, detail: record.notifications ? 'on' : 'off' }];
    if (record.drainUntil !== null && at < record.drainUntil) rows.push({ name: 'drain', ok: true, detail: 'until ' + iso(record.drainUntil) });
    if (record.state === 'flipped') rows.push({ name: 'rollback window', ok: true, detail: 'until ' + iso(record.flippedAt + rollbackWindowMs) });
    return { ok: healthy.ok, rows };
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
        checked.push({ name: error.code, ok: false, detail: error.detail || '' });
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
      return receipt({ verb, ok: false, checked: [{ name: 'MIGRATION_INPUT_INVALID', ok: false, detail: 'give tenants (1..1000) or cohort' }], next: verb, at: now() });
    }
    const ids = tenants || (await store.list({ cohort: label })).map(row => row.tenant);
    const rows = [];
    for (const tenant of ids) {
      const one = await apply(verb, tenant, input);
      const failedRows = one.checked.filter(row => !row.ok).map(row => row.name + (row.detail ? ' ' + row.detail : ''));
      rows.push({ name: tenant, ok: one.ok, detail: (verb === 'status' ? one.checked.slice(0, 3).map(row => row.detail).join(' | ') : (one.before || '-') + ' -> ' + (one.after || '-')) +
        (failedRows.length ? '; ' + failedRows.join('; ') : '') + '; next ' + one.next });
    }
    const ok = rows.length > 0 && rows.every(row => row.ok);
    return receipt({ verb, ok, checked: rows.length ? rows : [{ name: 'cohort', ok: false, detail: 'no tenants' }], next: ok ? 'see each tenant' : 're-run ' + verb + ' for the tenants marked not ok', at: now() });
  }

  // After an admin process restart: restart each follower the record says runs.
  async function resume () {
    const rows = await store.list();
    for (const record of rows) if (record.follow && record.state !== 'suspended') await follower.start(record.tenant, record.follow, endpoints(record));
    return rows.filter(record => record.follow).length;
  }

  return Object.freeze({ apply, cohort, routes: () => store.routes(), resume, VERBS });
}

module.exports = { create, VERBS, STATES };
