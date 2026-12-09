'use strict';

// The legacy move controller (roadmap section 4.10, maintainer 2026-11-27):
// independent steps, composed by the platform. Each verb is one idempotent
// call on one tenant's migration record (or on a cohort, one tenant at a
// time) and returns a receipt. The controller is the record's only writer and
// orders nothing: a script, a Job, a workflow or an SRE running curl chains
// the steps (docs/legacy-move-runbook.md). What the bundled sequences used to
// enforce is reported instead, as signals in `status` and in every receipt:
// the active side, whether each side delivers, the follower, follower lag and
// the last comparison with its age.
//
// Ports (the controller implements none of them):
//   credentials  enroll's carry: provision with the legacy root, import roles and subjects
//   activity     carry(tenant, state) at enroll only; read(tenant) for status.
//                Migration never pauses, unpauses or suspends (section 4.7)
//   settings     applyClinical at enroll; applyDelivery / removeDelivery
//                (notification and vendor-source settings, lane LM-S)
//   connector    set / clear the tenant's Nightscout-source connector (follow)
//   tools        loader, comparator and the one-shot catch-up, as commands
//   legacy       the provider's legacy adapter: scale(tenant, 0|1), remove(tenant)
//   generation   advance(tenant, { artifactDigest }): after a load, the restore
//                maintenance window advances the tenant's generation so serving
//                roles rebuild from the loaded rows (lib/legacy-move/generation.js)
//   lag          optional: lag(record) -> the newest record on each side (follower lag)
//
// Verbs (section 4.10's table):
//   enroll                            provision, import credentials, carry activity, clinical settings
//   load                              the loader (`window` replaces within it), then the generation advance
//   follow-on, follow-off             set or clear the tenant's Nightscout-source connector
//   compare                           the comparator's receipt: clean, or the differences
//   route-multitenant, route-legacy   the hostname's route (a new generation when it changes)
//   legacy-active, legacy-inactive    the provider's legacy worker
//   delivery-on, delivery-off         apply or remove notification and vendor-source settings
//   catch-up                          copy multitenant writes to legacy once
//   retire                            remove legacy configuration and data
//   status                            the signals, read only
const { receipt } = require('./receipt');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const COHORT = /^[A-Za-z0-9_.-]{1,64}$/;
const WINDOW = /^[0-9TZ:.+-]+\/[0-9TZ:.+-]+$/;
const VERBS = Object.freeze(['enroll', 'load', 'follow-on', 'follow-off', 'compare', 'route-multitenant', 'route-legacy',
  'legacy-active', 'legacy-inactive', 'delivery-on', 'delivery-off', 'catch-up', 'retire', 'status']);
// Verbs that reach the legacy site or its data; a retired tenant has neither.
const LEGACY_VERBS = new Set(['load', 'follow-on', 'compare', 'route-legacy', 'legacy-active', 'legacy-inactive', 'catch-up']);
const ACTIVITY = Object.freeze(['active', 'paused', 'suspended']);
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
const iso = ms => ms === null || ms === undefined ? null : new Date(ms).toISOString();
const failedRows = result => result.checked.filter(row => !row.ok);
const onOff = value => value ? 'on' : 'off';
// A loader receipt that wrote rows: the loader's `import` row ok, or, for a
// loader without one, the receipt ok. An invocation failure wrote nothing.
const imported = result => !result.checked.some(row => row.name === 'invocation') &&
  (result.checked.some(row => row.name === 'import') ? result.checked.some(row => row.name === 'import' && row.ok) : result.ok);
// The archive's manifest digest (lib/tenant-archive), else the receipt's own.
function digestOf (result) {
  const loaded = result.checked.find(row => row.name === 'import')?.detail;
  const manifest = loaded?.contentSha256 || loaded?.manifestSha256;
  return typeof manifest === 'string' && /^[a-f0-9]{64}$/.test(manifest) ? manifest
    : require('node:crypto').createHash('sha256').update(JSON.stringify(result)).digest('hex');
}
// What status serves of the stored load receipt: its outcome and the refused values.
function loadSummary (stored) {
  const transform = stored.checked.find(row => row.name === 'transform');
  const detail = transform?.detail;
  return { at: stored.at, ...(detail && typeof detail === 'object'
    ? { refused: detail.refused, first: detail.first, ...(detail.refusals ? { refusals: detail.refusals } : {}),
        ...(detail.coverage ? { coverage: detail.coverage, window: detail.window, perDomain: detail.perDomain,
          contentSha256: detail.contentSha256 } : {}) } : {}),
    ...(stored.outstandingRefusals ? { outstandingRefusals: stored.outstandingRefusals } : {}),
    failed: stored.checked.filter(row => !row.ok).map(row => row.name) };
}
// A label for lists and tables, read from the facts; nothing is refused by it.
function stateOf (record) {
  if (record.retiredAt !== null) return 'retired';
  if (record.active === 'multitenant') return 'flipped';
  if (record.connectorSince !== null) return 'shadow';
  return record.loadReceipt ? 'loaded' : 'enrolled';
}

function create ({ store, tools, connector, activity, settingsPort, legacy, credentials, generation, lag = null, settings, now = Date.now }) {
  const multitenant = origin(settings && settings.multitenantUrl);
  if (!multitenant) throw new TypeError('legacy move controller settings are invalid');
  for (const [name, port, methods] of [['credentials', credentials, ['carry']], ['activity', activity, ['carry', 'read']],
    ['settings', settingsPort, ['applyClinical', 'applyDelivery', 'removeDelivery']],
    ['connector', connector, ['set', 'clear']], ['legacy', legacy, ['scale', 'remove']], ['tools', tools, ['load', 'compare', 'catchup']],
    ['generation', generation, ['advance']]]) {
    if (!port || methods.some(method => typeof port[method] !== 'function')) throw new TypeError('legacy move controller requires the ' + name + ' port');
  }
  if (lag !== null && typeof lag !== 'function') throw new TypeError('legacy move controller lag port must be a function');
  const locks = new Map(), running = new Map();
  // One changing verb at a time per tenant in this process; the record's
  // revision refuses a write from anywhere else (MIGRATION_CONCURRENT_CHANGE).
  // `status` writes nothing and does not queue here: it reads the committed
  // record, so it answers while a long load runs (`running` names that verb).
  async function serial (tenant, verb, body) {
    const previous = locks.get(tenant) || Promise.resolve();
    let release; const current = new Promise(resolve => { release = resolve; });
    const chained = previous.then(() => current);
    locks.set(tenant, chained);
    await previous;
    const mark = { verb, since: now() };
    running.set(tenant, mark);
    try { return await body(); } finally {
      if (running.get(tenant) === mark) running.delete(tenant);
      release(); if (locks.get(tenant) === chained) locks.delete(tenant);
    }
  }
  // A port call: its outcome is one checked row; a failure refuses the verb.
  async function step (checked, name, fn) {
    try { const detail = await fn(); checked.push({ name, ok: true, detail: detail ?? 'ok' }); }
    catch (error) {
      checked.push({ name, ok: false, detail: error.detail ?? error.code ?? 'failed' });
      throw refusal(error.code && error.code.startsWith('MIGRATION_') ? error.code : 'MIGRATION_STEP_FAILED', name);
    }
  }
  const save = (record, changes, options) => store.update(record.tenant, record.revision, { ...changes, updatedAt: now() }, options);
  const host = record => ({ hostname: record.hostname });
  const source = record => ({ legacy: record.legacyUpstream, hostname: record.hostname });
  const windowOf = (input, at) => typeof input.window === 'string' && WINDOW.test(input.window) ? input.window : new Date(0).toISOString() + '/' + new Date(at).toISOString();

  // The signals (section 4.10): what the bundled sequences enforced, reported.
  // A row is not ok when it names a problem a query should catch.
  async function signals (record, { measure = false } = {}) {
    const at = now(), retired = record.retiredAt !== null;
    const delivering = { legacy: record.legacyActive, multitenant: record.delivery };
    const problem = delivering.legacy && delivering.multitenant ? 'delivery on both sides'
      : !delivering.legacy && !delivering.multitenant ? 'delivery on neither side' : null;
    const rows = [
      { name: 'route', ok: true, detail: { to: record.active, since: iso(record.routedAt) } },
      // Clients routed to a legacy worker that is not running reach nothing.
      { name: 'legacy', ok: !(record.active === 'legacy' && !record.legacyActive),
        detail: retired ? 'removed' : record.legacyActive ? 'active' : 'inactive' },
      // A running legacy site delivers by its own settings (notifications and
      // its own vendor source); multitenant by its delivery settings. One side at a time.
      { name: 'delivery', ok: problem === null, detail: { ...delivering, ...(problem ? { problem } : {}) } },
      { name: 'follow', ok: true, detail: record.connectorSince === null ? 'off' : { on: true, since: iso(record.connectorSince) } },
      { name: 'comparison', ok: record.compareOk !== false, detail: record.comparedAt === null ? 'none'
        : { verdict: record.compareOk ? 'clean' : 'red', at: iso(record.comparedAt), ageMs: at - record.comparedAt } }
    ];
    // The stored load receipt (roadmap 4.10, loader rulings): a partial import is
    // ok false, and the refused values stay listed here, served over HTTP.
    if (record.loadReceipt) rows.push({ name: 'load', ok: record.loadReceipt.ok === true, detail: loadSummary(record.loadReceipt) });
    if (measure && lag && record.connectorSince !== null && !retired) {
      try { rows.push({ name: 'follower lag', ok: true, detail: await lag(record) }); }
      catch (error) { rows.push({ name: 'follower lag', ok: true, detail: 'unmeasured: ' + (error.code || 'error') }); }
    }
    if (retired) rows.push({ name: 'retired', ok: true, detail: iso(record.retiredAt) });
    return rows;
  }
  const signalRow = rows => ({ name: 'signals', ok: rows.every(row => row.ok),
    detail: Object.fromEntries(rows.map(row => [row.name, row.detail])) });

  async function route (record, to, checked) {
    if (record.active === to) {
      checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> ' + to + ' since ' + iso(record.routedAt) });
      return { record, before: to, after: to };
    }
    const updated = await save(record, { active: to, routedAt: now() }, { route: true });
    checked.push({ name: 'route', ok: true, detail: record.hostname + ' -> ' + (to === 'legacy' ? 'legacy ' + record.legacyUpstream : to) });
    return { record: updated, before: record.active, after: to };
  }
  async function scale (record, active, checked) {
    await step(checked, active ? 'legacy scaled to 1' : 'legacy scaled to 0', () => legacy.scale(record.tenant, active ? 1 : 0, host(record)));
    const updated = record.legacyActive === active ? record : await save(record, { legacyActive: active });
    return { record: updated, before: record.legacyActive ? 'active' : 'inactive', after: active ? 'active' : 'inactive' };
  }

  // Each step: (record, input, checked) -> { record, before, after, ok? }.
  const STEP = {
    async enroll (record, input, checked) {
      const hostname = typeof input.hostname === 'string' ? input.hostname.toLowerCase() : null;
      const legacyUpstream = origin(input.legacyUpstream);
      if (!hostname || !HOST.test(hostname)) throw refusal('MIGRATION_INPUT_INVALID', 'hostname');
      if (!legacyUpstream) throw refusal('MIGRATION_INPUT_INVALID', 'legacyUpstream must be an http(s) origin without credentials');
      if (input.cohort !== undefined && (typeof input.cohort !== 'string' || !COHORT.test(input.cohort))) throw refusal('MIGRATION_INPUT_INVALID', 'cohort');
      const src = input.source === undefined ? null : sourceOf(input.source);
      if (input.source !== undefined && !src) throw refusal('MIGRATION_INPUT_INVALID', 'source must be a reference without credentials');
      const carried = input.activity === undefined ? 'active' : input.activity;
      if (!ACTIVITY.includes(carried)) throw refusal('MIGRATION_INPUT_INVALID', 'activity must be active, paused or suspended');
      const wanted = { hostname, legacyUpstream, cohort: input.cohort ?? null, source: src };
      if (record) {
        if (!Object.entries(wanted).every(([key, value]) => record[key] === value)) throw refusal('MIGRATION_ENROLL_CONFLICT', 'enrolled with other values');
        checked.push({ name: 'enrolled', ok: true, detail: 'already enrolled ' + iso(record.enrolledAt) });
        return { record, before: 'enrolled', after: 'enrolled' };
      }
      if ((await store.list()).some(row => row.hostname === hostname)) throw refusal('MIGRATION_HOSTNAME_TAKEN', hostname);
      // Credentials, then activity, then clinical settings, then the record: a
      // crash before the record leaves nothing recorded; each part is safe to repeat.
      const credential = await credentials.carry({ tenant: input.tenant, hostname, legacy: legacyUpstream });
      checked.push(...credential.checked);
      if (!credential.ok) throw refusal('MIGRATION_CREDENTIALS_REFUSED', 'nothing recorded; fix and re-run enroll');
      // The legacy site's activity state, carried once; no verb changes it after.
      await step(checked, 'activity carried', () => activity.carry(input.tenant, carried));
      await step(checked, 'clinical settings', () => settingsPort.applyClinical(input.tenant, { legacy: legacyUpstream, hostname }));
      const at = now();
      const created = await store.insert({ tenant: input.tenant, ...wanted, active: 'legacy', legacyActive: true, delivery: false,
        connectorSince: null, routedAt: at, comparedAt: null, compareOk: null, compareReceipt: null, loadReceipt: null,
        catchupReceipt: null, retiredAt: null, lastStep: null, lastOk: null, enrolledAt: at, updatedAt: at });
      checked.push({ name: 'route', ok: true, detail: hostname + ' -> legacy ' + legacyUpstream });
      return { record: created, before: null, after: 'enrolled' };
    },

    async load (record, input, checked) {
      const src = input.source === undefined ? record.source : sourceOf(input.source);
      if (!src) throw refusal('MIGRATION_SOURCE_REQUIRED', 'enroll with a source or give one');
      if (input.window !== undefined && (typeof input.window !== 'string' || !WINDOW.test(input.window))) throw refusal('MIGRATION_INPUT_INVALID', 'window');
      const result = await tools.load({ tenant: record.tenant, source: src, ...(input.window ? { window: input.window } : {}) });
      // Status exposes the durable refused list; keep this operation's
      // immediate tool summary bounded like the CLI receipt.
      const failures = failedRows(result).map(row => {
        if (!row.detail?.refusals) return row;
        const detail = { ...row.detail };
        delete detail.refusals;
        return { ...row, detail };
      });
      checked.push({ name: 'loader', ok: result.ok, detail: result.ok ? 'receipt ok' : { failed: failures } });
      let advanced = true;
      // Rows were written (a partial import included): make them the tenant's
      // generation through the restore maintenance window. Not the business
      // activity state, which migration never touches.
      if (imported(result)) {
        try { checked.push({ name: 'generation', ok: true, detail: await generation.advance(record.tenant, { artifactDigest: digestOf(result) }) }); }
        catch (error) { advanced = false; checked.push({ name: 'generation', ok: false, detail: error.code || 'failed' }); }
      }
      const prior = record.loadReceipt;
      const priorTransform = prior?.checked.find(row => row.name === 'transform')?.detail;
      const outstandingRefusals = (input.window || !imported(result)) && (prior?.outstandingRefusals ||
        (priorTransform?.refused ? priorTransform : null));
      const stored = { ...result, ok: result.ok && advanced && !outstandingRefusals,
        ...(outstandingRefusals ? { outstandingRefusals } : {}), checked: [...result.checked, ...checked.filter(row => row.name === 'generation')] };
      return { record: await save(record, { loadReceipt: stored }), before: null, after: null, ok: stored.ok };
    },

    async 'follow-on' (record, input, checked) {
      await step(checked, 'connector', () => connector.set({ tenant: record.tenant, legacy: record.legacyUpstream }));
      const updated = record.connectorSince === null ? await save(record, { connectorSince: now() }) : record;
      return { record: updated, before: onOff(record.connectorSince !== null), after: 'on' };
    },
    async 'follow-off' (record, input, checked) {
      await step(checked, 'connector', () => connector.clear(record.tenant));
      const updated = record.connectorSince !== null ? await save(record, { connectorSince: null }) : record;
      return { record: updated, before: onOff(record.connectorSince !== null), after: 'off' };
    },

    async compare (record, input, checked) {
      const started = now(), window = windowOf(input, started);
      const result = await tools.compare({ tenant: record.tenant, legacy: record.legacyUpstream, multitenant, host: record.hostname, window });
      checked.push({ name: 'comparator', ok: result.ok, detail: result.ok ? { window } : { window, failed: failedRows(result) } });
      const before = record.compareOk === null ? null : record.compareOk ? 'clean' : 'red';
      const updated = await save(record, { compareReceipt: result, comparedAt: started, compareOk: result.ok });
      return { record: updated, before, after: result.ok ? 'clean' : 'red', ok: result.ok };
    },

    'route-multitenant': (record, input, checked) => route(record, 'multitenant', checked),
    'route-legacy': (record, input, checked) => route(record, 'legacy', checked),
    'legacy-active': (record, input, checked) => scale(record, true, checked),
    'legacy-inactive': (record, input, checked) => scale(record, false, checked),

    async 'delivery-on' (record, input, checked) {
      await step(checked, 'delivery settings', () => settingsPort.applyDelivery(record.tenant, source(record)));
      return { record: record.delivery ? record : await save(record, { delivery: true }), before: onOff(record.delivery), after: 'on' };
    },
    async 'delivery-off' (record, input, checked) {
      await step(checked, 'delivery settings removed', () => settingsPort.removeDelivery(record.tenant));
      return { record: record.delivery ? await save(record, { delivery: false }) : record, before: onOff(record.delivery), after: 'off' };
    },

    async 'catch-up' (record, input, checked) {
      const caught = await tools.catchup({ tenant: record.tenant, multitenant, host: record.hostname, legacy: record.legacyUpstream });
      checked.push({ name: 'catch-up', ok: caught.ok, detail: caught.checked.map(row => row.detail) });
      return { record: await save(record, { catchupReceipt: caught }), before: null, after: null, ok: caught.ok };
    },

    async retire (record, input, checked) {
      if (record.retiredAt !== null) {
        checked.push({ name: 'retired', ok: true, detail: iso(record.retiredAt) });
        return { record, before: 'retired', after: 'retired' };
      }
      await step(checked, 'legacy removed', () => legacy.remove(record.tenant, host(record)));
      return { record: await save(record, { retiredAt: now(), legacyActive: false }), before: 'present', after: 'retired' };
    }
  };

  async function status (record) {
    let state;
    try { state = (await activity.read(record.tenant))?.state ?? 'unknown'; } catch (error) { state = 'unreadable: ' + (error.code || 'error'); }
    // The operator's control (section 4.7): reported, never changed here.
    return [{ name: 'state', ok: true, detail: stateOf(record) }, ...await signals(record, { measure: true }),
      { name: 'multitenant activity', ok: !state.startsWith('unreadable'), detail: state },
      { name: 'last step', ok: true, detail: record.lastStep === null ? 'none' : { verb: record.lastStep, ok: record.lastOk } },
      ...(running.has(record.tenant) ? [{ name: 'running', ok: true, detail: { verb: running.get(record.tenant).verb, since: iso(running.get(record.tenant).since) } }] : [])];
  }

  // One verb on one tenant -> receipt. Refusals are receipts with ok false.
  async function apply (verb, tenant, input = {}) {
    if (!VERBS.includes(verb)) throw refusal('MIGRATION_VERB_UNKNOWN');
    if (typeof tenant !== 'string' || !UUID.test(tenant)) {
      return receipt({ verb, tenant: typeof tenant === 'string' ? tenant : null, ok: false, checked: [{ name: 'MIGRATION_INPUT_INVALID', ok: false, detail: 'tenant must be a lower-case UUID' }], next: verb, at: now() });
    }
    if (verb === 'status') {
      const record = await store.get(tenant);
      if (!record) return receipt({ verb, tenant, ok: false, checked: [{ name: 'MIGRATION_NOT_ENROLLED', ok: false }], next: 'enroll', at: now() });
      const rows = await status(record);
      return receipt({ verb, tenant, ok: rows.every(row => row.ok), checked: rows, at: now() });
    }
    return serial(tenant, verb, async () => {
      const record = await store.get(tenant);
      const checked = [];
      try {
        if (!record && verb !== 'enroll') throw refusal('MIGRATION_NOT_ENROLLED');
        if (record && record.retiredAt !== null && LEGACY_VERBS.has(verb)) throw refusal('MIGRATION_RETIRED');
        const done = await STEP[verb](record, { ...input, tenant }, checked);
        // The step's own outcome decides ok; the signals ride along for whoever runs the next step.
        const ok = done.ok !== false && checked.every(row => row.ok);
        const last = await save(done.record, { lastStep: verb, lastOk: ok });
        checked.push(signalRow(await signals(last)));
        return receipt({ verb, tenant, ok, before: done.before, after: done.after, checked, next: ok ? null : verb, at: now() });
      } catch (error) {
        if (!error.refusal && !error.code?.startsWith('MIGRATION_')) throw error;
        checked.push({ name: error.code, ok: false, detail: error.detail ?? '' });
        let current = await store.get(tenant);
        if (current) {
          current = await save(current, { lastStep: verb, lastOk: false }).catch(() => current);
          checked.push(signalRow(await signals(current)));
        }
        return receipt({ verb, tenant, ok: false, checked, next: verb, at: now() });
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
      rows.push({ name: tenant, ok: one.ok, detail: { before: one.before, after: one.after,
        ...(verb === 'status' ? { status: one.checked } : { failed: one.checked.filter(row => !row.ok) }) } });
    }
    const ok = rows.length > 0 && rows.every(row => row.ok);
    return receipt({ verb, ok, checked: rows.length ? rows : [{ name: 'cohort', ok: false, detail: 'no tenants' }], next: ok ? null : 're-run ' + verb + ' for the tenants marked not ok', at: now() });
  }

  return Object.freeze({ apply, cohort, routes: () => store.routes(), VERBS });
}

module.exports = { create, VERBS };
