'use strict';

// The vcpool cycle (MT-CONNECTOR-REVERSE). Before each cycle the member reads
// its pool slice (decisions pool-primitive-shared, evaluator-static-partition:
// kind vcpool, tenants hashed by tenant id) and the durable activity state
// (decision activity-is-pause-suspend: paused tenants keep polling, suspended
// tenants get nothing). A tenant outside the slice or not eligible has its
// connector discarded: no source request, no write, no decrypted credential
// kept in memory. The next eligible cycle rebuilds it, and the rebuilt
// connector re-reads its gap from the tenant, so a resumed pull continues from
// what the tenant holds.
//
// Refusals (source or tenant API answering 401/403/429/5xx, or not answering)
// are counted per tenant and per member, logged once per change of
// (phase, status) per tenant, and returned by inspect().
const REFUSAL_LOG_LIMIT = 300;
// Poll timing: the first poll of a tenant after this member starts, the tenant is assigned to it or
// it resumes from a suspension lands at a stable offset (a hash of the tenant id) inside the poll
// interval, so a restart or a reassignment does not reach the vendors as one burst, or earlier at
// the tenant's own resume point when that comes first: its newest stored reading + 5 min + 18-36 s,
// nightscout-connect's alignment (maintainer ruling 2026-12-02, item 5). Resume points follow each
// tenant's readings, so they are spread, and the member still polls one tenant at a time. Every later
// interval carries up to 10% random extra. After a 429, 5xx or timeout the retry doubles per
// consecutive failure up to four poll intervals, with up to 25% extra, and resets on success.
const INTERVAL_JITTER = 0.1, BACKOFF_JITTER = 0.25, BACKOFF_CAP_INTERVALS = 4;
const RESUME_AFTER_MS = 300000 + 18000, RESUME_JITTER_MS = 18000;
const KEEPS_CONNECTOR = new Set(['CONNECTOR_GAP_FAILED', 'CONNECTOR_SOURCE_FETCH_FAILED', 'CONNECTOR_WRITE_FAILED']);
const THROTTLED = new Set(['429', '5xx', 'timeout']);
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);
// The outcome class of a refused poll; only the source side is classified, so a refusing tenant API is 'other'.
// The frame's refusal code comes before the HTTP status (maintainer ruling, 2026-11-27): a login the
// driver reports as CONNECTOR_SOURCE_AUTH_FAILED is 'auth' and takes the plain retry even when the
// vendor answered 5xx (Dexcom Share answers a wrong password with HTTP 500). A 429 or a timeout is a
// throttle or an unreachable vendor whatever the phase, so those keep their class and back-off.
function outcomeOf (error) {
  const source = error && (error.code === 'CONNECTOR_SOURCE_AUTH_FAILED' || error.code === 'CONNECTOR_SOURCE_FETCH_FAILED');
  if (!source) return 'other';
  if (error.status === 429) return '429';
  if (TIMEOUT_CODES.has(error.cause)) return 'timeout';
  if (error.code === 'CONNECTOR_SOURCE_AUTH_FAILED') return 'auth';
  if (Number.isSafeInteger(error.status) && error.status >= 500 && error.status <= 599) return '5xx';
  return 'other';
}
function phaseOf (tenant, span) {
  return require('node:crypto').createHash('sha256').update(String(tenant)).digest().readUInt32BE(0) % Math.max(1, span);
}

function create ({ config, member, activity, decrypt, frame = require('./frame'), log = defaultLog, now = Date.now,
  schedule = { setInterval, clearInterval }, random = Math.random, observe = (source, outcome) => require('../metrics').connectorPoll(source, outcome) }) {
  if (!config || !member || !activity || typeof activity.connectorWorkList !== 'function' || typeof decrypt !== 'function') {
    throw new TypeError('vcpool runtime requires configuration, pool member, activity eligibility and decryption');
  }
  let tenants = [...config.tenants.keys()], configured = new Map(config.tenants);
  const freshState = () => ({
    connector: null, nextDue: 0, fresh: true, failures: 0, status: 'idle', code: null, cycles: 0, lastSuccessAt: null,
    pulled: { entries: 0, treatments: 0, devicestatus: 0, profiles: 0 }, refusals: new Map(), lastRefusal: null, logged: null
  });
  const state = new Map(tenants.map(id => [id, freshState()]));
  const memberRefusals = new Map(), memberOutcomes = new Map();
  const kindOf = id => (configured.get(id).connector.sourceKind || 'nightscout');
  function outcome (id, cls) {
    const key = kindOf(id) + '|' + cls;
    memberOutcomes.set(key, (memberOutcomes.get(key) || 0) + 1);
    try { observe(kindOf(id), cls); } catch { /* telemetry never changes the outcome */ }
  }
  let memberState = { eligible: null, reason: null };
  // Set once a cycle has reached the eligible tenants: from then on a
  // definition the operator adds is polled on the next cycle (round 3, O3)
  // instead of at its spread offset, up to one poll interval later. A cold
  // start, an assignment to this member and an activation (skip to eligible)
  // keep the spread offset.
  let started = false;
  let running = null, timers = [], closed = false, cycles = 0;

  function refusal (tenant, { phase, status, code }) {
    const row = state.get(tenant);
    const key = phase + ':' + (status === null ? (code || 'NO_RESPONSE') : status);
    row.refusals.set(key, (row.refusals.get(key) || 0) + 1);
    memberRefusals.set(key, (memberRefusals.get(key) || 0) + 1);
    row.lastRefusal = { phase, status, code: code || null, at: new Date(now()).toISOString() };
    if (row.logged !== key) {
      row.logged = key;
      log('warn', tenant, 'upstream refusal ' + key + ' (member ordinal ' + member.configured.ordinal + ')');
    }
  }
  function discard (row) { row.connector = null; row.signature = null; }

  async function connectorFor (id) {
    const row = state.get(id);
    if (row.connector && !config.currentTenants) return row.connector;
    const tenant = configured.get(id);
    const read = async ref => (await decrypt(tenant, ref)).toString('utf8');
    // Decrypted values live in this closure only, until the connector is discarded.
    // A vendor source from the tenant's environment (environment-source.js) has
    // the driver's own options in place of an endpoint and a login.
    const fromEnvironment = !!tenant.connector.environment;
    // A Nightscout source from the environment has its endpoint and API secret
    // there instead (nightscout-connect makes the reader token from the secret).
    const environment = fromEnvironment ? await require('./environment-source').optionsOf(tenant.connector, read) : undefined;
    const nightscoutEnvironment = !!environment && environment.source === 'nightscout';
    const options = nightscoutEnvironment ? undefined : environment;
    const endpoint = fromEnvironment && !nightscoutEnvironment ? null
      : require('./config').sourceEndpoint(nightscoutEnvironment ? environment.sourceEndpoint.trim() : (await read(tenant.connector.sourceEndpoint)).trim(), config.sources);
    const credential = nightscoutEnvironment ? environment.sourceApiSecret : fromEnvironment ? null : (await read(tenant.connector.sourceCredential)).trim();
    const writeCredential = (await read(tenant.connector.writeCredential)).trim();
    // Recheck references each poll, but preserve an unchanged driver's source
    // session and destination bookmark. Rebuilding every poll would turn the
    // accepted 'start while paused' gap into a gap for already-running pulls.
    const signature = require('node:crypto').createHash('sha256').update(JSON.stringify([endpoint ? endpoint.href : options, credential, writeCredential])).digest('hex');
    if (row.connector && row.signature === signature) return row.connector;
    row.signature = signature;
    row.connector = frame.create({ tenant: tenant.id, api: config.api, host: tenant.host, endpoint, sourceKind: tenant.connector.sourceKind || 'nightscout', allowHosts: config.sources.allowHosts,
      credential, credentialKind: tenant.connector.sourceCredentialKind, ...(options ? { options } : {}),
      writeCredential, collections: tenant.connector.collections,
      proxy: config.egress.proxy, onRefusal: event => refusal(id, event), log,
      ...(config.currentTenants ? { beforeRequest: async () => {
        if (config.currentTenants().get(id) !== tenant) throw Object.assign(new Error('CONNECTOR_CONFIGURATION_CHANGED'), { code: 'CONNECTOR_CONFIGURATION_CHANGED' });
        const work = await activity.connectorWorkList([tenant.id]);
        if (!work.eligible.includes(tenant.id)) throw Object.assign(new Error('CONNECTOR_TENANT_INELIGIBLE'), { code: 'CONNECTOR_TENANT_INELIGIBLE' });
      } } : {}) });
    return row.connector;
  }

  // The tenant's resume point (null keeps the hash offset: no stored reading, or a frame without
  // the read) and the connector built to read it, which a poll in the same cycle reuses.
  async function resumeOf (id) {
    let connector;
    try { connector = await connectorFor(id); } catch { return { resume: null, connector: null }; }
    const newest = typeof connector.newestReading === 'function' ? await connector.newestReading() : null;
    return { resume: Number.isFinite(newest) ? newest + RESUME_AFTER_MS + Math.floor(RESUME_JITTER_MS * random()) : null, connector };
  }

  async function poll (id, built = null) {
    const row = state.get(id);
    try {
      const connector = built || await connectorFor(id);
      const result = await connector.run();
      for (const [kind, count] of Object.entries(result.counts)) row.pulled[kind] += count;
      row.status = 'polling'; row.code = null; row.lastSuccessAt = new Date(now()).toISOString(); row.logged = null;
      row.failures = 0; outcome(id, 'ok');
      const due = now() + Math.round(config.pollIntervalMs * (1 + INTERVAL_JITTER * random()));
      row.nextDue = result.alignTo && result.alignTo > now() && result.alignTo < due ? result.alignTo : due;
    } catch (error) {
      row.status = 'refused';
      row.code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'CONNECTOR_FAILED';
      if (row.code.startsWith('SECRETS_') || row.code === 'CONNECTOR_SOURCE_REFUSED') {
        refusal(id, { phase: 'setup', status: null, code: row.code });
      }
      // A refusal that concerns credentials, secrets or the source setup rebuilds the connector next
      // time: credentials are decrypted again and the gap is read again from the tenant. A failure of
      // the source fetch, the tenant write or the gap read itself keeps the built connector and the gap
      // it loaded (the checkpoint load is a read over the tenant's device-status history); only the
      // back-off below applies.
      if (!KEEPS_CONNECTOR.has(error.code)) discard(row);
      const cls = outcomeOf(error);
      outcome(id, cls);
      if (THROTTLED.has(cls)) {
        row.failures += 1;
        const wait = Math.min(config.retryMs * 2 ** (row.failures - 1), config.pollIntervalMs * BACKOFF_CAP_INTERVALS);
        row.nextDue = now() + Math.round(wait * (1 + BACKOFF_JITTER * random()));
      } else {
        row.nextDue = now() + Math.round(config.retryMs * (1 + BACKOFF_JITTER * random()));
      }
    } finally { row.cycles += 1; }
  }

  async function cycle () {
    if (closed) return;
    if (running) return running;
    running = (async () => {
      cycles += 1;
      if (config.currentTenants) {
        let next;
        try { next = config.currentTenants(); }
        catch {
          for (const row of state.values()) { discard(row); row.status = 'configuration-refused'; row.code = 'CONNECTOR_CONFIGURATION_UNAVAILABLE'; }
          return;
        }
        for (const [id, row] of state) if (!next.has(id)) { discard(row); state.delete(id); }
        for (const [id, value] of next) {
          if (!state.has(id)) state.set(id, started ? { ...freshState(), fresh: false } : freshState());
          else if (configured.get(id) !== value) { discard(state.get(id)); state.get(id).nextDue = 0; }
        }
        configured = new Map(next); tenants = [...configured.keys()];
      }
      const slice = await member.slice();
      if (!slice.eligible) {
        // Fail closed: this member works no tenant until membership agrees again.
        memberState = { eligible: false, reason: slice.reason };
        for (const row of state.values()) { discard(row); row.status = 'member-refused'; row.code = slice.reason; }
        return;
      }
      memberState = { eligible: true, reason: null };
      const mine = [...new Set(tenants.map(id => configured.get(id).id))].filter(id => slice.includes(id));
      for (const id of tenants) {
        if (!mine.includes(configured.get(id).id)) { const row = state.get(id); discard(row); row.status = 'not-in-slice'; row.code = null; row.fresh = true; }
      }
      const { eligible, skipped } = await activity.connectorWorkList(mine);
      for (const skip of skipped) {
        for (const id of tenants.filter(id => configured.get(id).id === skip.tenant)) {
          const row = state.get(id);
          if (row.status !== 'skipped' || row.code !== skip.code) log('info', skip.tenant, 'connector skipped: ' + skip.code);
          discard(row); row.status = 'skipped'; row.code = skip.code; row.nextDue = 0; row.fresh = true;
        }
      }
      started = true;
      // Tenants run one after another: one member's egress is one sequence of requests.
      for (const id of tenants.filter(id => eligible.includes(configured.get(id).id))) {
        if (closed) break;
        const row = state.get(id);
        let built = null;
        if (row.fresh) {
          row.fresh = false;
          const offset = now() + phaseOf(id, config.pollIntervalMs), { resume, connector } = await resumeOf(id);
          built = connector;
          row.nextDue = Math.max(row.nextDue, resume !== null && resume < offset ? resume : offset);
        }
        if (row.nextDue <= now()) await poll(id, built);
      }
    })().finally(() => { running = null; });
    return running;
  }

  function start () {
    if (timers.length || closed) return;
    const tick = () => cycle().catch(() => { log('error', null, 'connector cycle failed'); });
    timers.push(schedule.setInterval(tick, config.cycleMs));
    if (member.configured.mode === 'partitioned') {
      const every = Math.max(50, Math.floor(member.configured.leaseMs / 3));
      timers.push(schedule.setInterval(() => member.heartbeat().catch(() => {}), every));
    }
    for (const timer of timers) if (timer && typeof timer.unref === 'function') timer.unref();
    tick();
  }

  async function inspect () {
    const pool = await member.inspect();
    const observed = pool.observed;
    const counts = map => [...map].sort().map(([key, count]) => ({ key, count }));
    return {
      kind: 'vcpool',
      member: { mode: pool.configured.mode, members: pool.configured.mode === 'standalone' ? 1 : observed && Number.isSafeInteger(observed.members) ? observed.members : null, ordinal: pool.configured.ordinal,
        eligible: memberState.eligible, reason: memberState.reason, cycles,
        liveOrdinals: observed && Array.isArray(observed.liveOrdinals) ? [...observed.liveOrdinals] : null,
        conflicts: observed && Array.isArray(observed.conflicts) ? observed.conflicts.length : 0,
        observedReason: observed && observed.reason ? observed.reason : null,
        refusals: counts(memberRefusals),
        outcomes: [...memberOutcomes].sort().map(([key, count]) => { const [source, cls] = key.split('|'); return { source, class: cls, count }; }) },
      egress: { proxy: !!config.egress.proxy },
      tenants: tenants.map(id => {
        const row = state.get(id);
        return { tenant: configured.get(id).id, ...(configured.get(id).sourceId ? { sourceId: configured.get(id).sourceId, definitionGeneration: configured.get(id).definitionGeneration } : {}), status: row.status, code: row.code, cycles: row.cycles, lastSuccessAt: row.lastSuccessAt,
          pulled: { ...row.pulled }, refusals: counts(row.refusals), lastRefusal: row.lastRefusal ? { ...row.lastRefusal } : null };
      })
    };
  }

  async function close () {
    if (closed) return;
    closed = true;
    for (const timer of timers) schedule.clearInterval(timer);
    timers = [];
    if (running) await running.catch(() => {});
    for (const row of state.values()) discard(row);
  }
  return Object.freeze({ start, cycle, inspect, close });
}

function defaultLog (level, tenant, message) {
  const line = 'vcpool' + (tenant ? ' tenant ' + tenant : '') + ': ' + String(message).slice(0, REFUSAL_LOG_LIMIT);
  if (level === 'error' || level === 'warn') console.error(line); else console.log(line);
}

module.exports = { create };
