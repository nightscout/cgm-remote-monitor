'use strict';

// The evaluator's resident clinical window (decision
// stateful-evaluator-resident-window), the multitenant evaluator's only
// configuration.
//
// A resident is one tenant's window rows as last read, in the full read's
// order, with what the read saw of the tenant's work row. The next read
// brings it up to date from the writer's window marks
// (lib/writer-driven/window-mark.js) instead of reading every row again:
//
//   plan()    decides, from the work row read in the same snapshot as the
//             rows, between a full read and a tail read per marked domain;
//   apply()   replaces each marked domain's rows at or after its mark with
//             the rows just read, and drops what left the window by time;
//   build()   makes the resident from a full read;
//   compare() counts the differences between a resident and a full read (the
//             self-check);
//   read()    one read: plan, tail or full read through the caller's reader,
//             apply, and the self-check on its schedule.
//
// This module holds no SQL and no clock. A resident is exact or it is not
// used: every doubt is a full read.
const { isDeepStrictEqual } = require('node:util');
const { compareC, TIMED } = require('../writer-driven/window-mark');
const { selectRows } = require('./projection-memory-read');
const { ID_KINDS, ID_KIND_RANK } = require('./postgres-identity');
const { fromMongo } = require('./filter');

const INTEGER = /^(0|[1-9][0-9]*)$/;
const sum = values => values.reduce((total, value) => total + (value === null || value === undefined ? 0n : BigInt(value)), 0n);
const full = reason => Object.freeze({ full: true, reason });
const compareRows = (a, b) => compareC(a.domain, b.domain) ||
  ID_KIND_RANK[a.id_kind] - ID_KIND_RANK[b.id_kind] || compareC(a.id, b.id);
// A parsed binary64 entry date or the legacy bigint text is compared to
// integral policy bounds. Other window times preserve the SQL text order.
const below = (row, bound) => TIMED[row.domain].numeric ? (typeof row.wt === 'number' ? row.wt : BigInt(row.wt)) < bound : compareC(row.wt, bound) < 0;
const SIGNED_INTEGER = /^-?(0|[1-9][0-9]*)$/;
const NUMBER_CHARS = /^[0-9.e+-]+$/i;
const boundOf = (domain, value) => TIMED[domain].numeric ? BigInt(value) : String(value);

// mark: the tenant's work row as read in this snapshot: observed and completed
// (the six source versions, text or null), version (window_mark_version, text
// or null) and the window marks. membership: clinical-working-set-policy
// membership(policy), null when the policy is not bounded.
function plan ({ resident, tenant, generation, policy, mark, membership }) {
  if (!membership) return full('policy-not-bounded');
  if (!resident) return full('no-resident');
  // A resident belongs to the tenant it was read for, whoever hands it back.
  if (typeof tenant !== 'string' || resident.tenant !== tenant) return full('tenant');
  if (resident.generation !== generation) return full('generation');
  if (resident.policy.devicestatusMs !== policy.devicestatusMs || policy.at < resident.policy.at) return full('policy');
  if (!mark || !Array.isArray(mark.observed) || !Array.isArray(mark.completed) || mark.observed.length !== resident.seen.length ||
      mark.completed.length !== resident.seen.length) return full('no-work-row');
  // A writer without window marks still advances work_observed. Its change
  // requires a full read until the resident and the completion both cover
  // every observed source. From then on, time alone can expire resident rows.
  const observed = sum(mark.observed);
  const currentMarks = typeof mark.version === 'string' && INTEGER.test(mark.version) && BigInt(mark.version) === observed;
  if (!currentMarks && !mark.observed.every((value, i) => value === resident.seen[i] && value === mark.completed[i])) return full('marks-not-current');
  for (let i = 0; i < resident.seen.length; i++) {
    const seen = resident.seen[i] ?? null, now = mark.observed[i] ?? null, done = mark.completed[i] ?? null;
    if (seen !== null && (now === null || BigInt(now) < BigInt(seen))) return full('work-row-replaced');
    // The marks start afresh once everything observed is completed. They cover
    // this resident only while nothing was completed that it has not read.
    if (done !== null && (seen === null || BigInt(done) > BigInt(seen))) return full('completed-beyond-resident');
  }
  // Everything observed is completed, and this resident read all of it: the
  // marks on the row are already in the resident.
  if (sum(mark.completed) === observed) return Object.freeze({ full: false, from: Object.freeze({}), profile: false, consumed: true });
  if (mark.full !== false) return full('unbounded-change');
  const from = {};
  for (const domain of Object.keys(TIMED)) {
    const value = mark[domain];
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string' || (TIMED[domain].numeric && !/^-?(0|[1-9][0-9]*)$/.test(value))) return full('mark-invalid');
    from[domain] = value;
  }
  return Object.freeze({ full: false, from: Object.freeze(from), profile: mark.profile === true, consumed: false });
}

// rows: stored rows as read ({ domain, id_kind, doc, wt, bytes }),
// wt the stored window time as text (null where the domain has none). A resident keeps one small record per row beside the
// document: where the time is the document's own value it is that value, not
// a second copy.
function prepared (row) {
  if (!row || typeof row.domain !== 'string' || !ID_KINDS.includes(row.id_kind) ||
      typeof row.doc?._id !== 'string' || !Number.isSafeInteger(row.bytes) || row.bytes < 0) throw new Error('RESIDENT_WINDOW_ROW');
  const timed = TIMED[row.domain];
  let wt = timed ? row.wt : null;
  if (wt !== null) {
    if (typeof wt !== 'string') throw new Error('RESIDENT_WINDOW_ROW');
    if (timed.numeric) {
      const own = row.doc.date, parsed = Number(wt);
      if (!NUMBER_CHARS.test(wt) || !Number.isFinite(parsed)) throw new Error('RESIDENT_WINDOW_ROW');
      if (!SIGNED_INTEGER.test(wt)) wt = parsed;
      else if (Number.isSafeInteger(own) && String(own) === wt) wt = own;
    }
  }
  return { domain: row.domain, id_kind: row.id_kind, id: row.doc._id, doc: row.doc,
    wt, bytes: row.bytes, jsonb: row.jsonb === true, ms: undefined, exp: null, text: null, shared: false };
}
const ordered = rows => rows.every((row, i) => i === 0 || compareRows(rows[i - 1], row) < 0);

// The rows of `rows` that are in the window at policy.at. Rows only leave by
// time: every bound rises with the instant. null when a row cannot be placed.
function members (rows, membership) {
  const undecided = [];
  const bounds = Object.fromEntries(Object.keys(membership).map(domain => [domain,
    { recent: boundOf(domain, membership[domain].recent), lowest: boundOf(domain, membership[domain].lowest), ast: membership[domain].ast }]));
  const state = rows.map(row => {
    const rule = bounds[row.domain];
    if (!rule) return true;
    if (row.wt === null) return null;
    if (!below(row, rule.recent)) return true;
    if (!rule.ast || below(row, rule.lowest)) return false;
    undecided.push(row);
    return undefined;
  });
  if (state.includes(null)) return null;
  if (!undecided.length) return rows.filter((row, i) => state[i]);
  // Between the lowest event bound and the recent bound the whole filter
  // decides, as it does in PostgreSQL (the policy's event arms).
  const byDomain = new Map();
  for (const row of undecided) { if (!byDomain.has(row.domain)) byDomain.set(row.domain, []); byDomain.get(row.domain).push(row); }
  const selected = new Set();
  for (const [domain, list] of byDomain) for (const row of selectRows(list, membership[domain].ast)) selected.add(row);
  return rows.filter((row, i) => state[i] === true || (state[i] === undefined && selected.has(row)));
}

function finish (rows, { tenant, generation, policy, mark, checkAt }) {
  return Object.freeze({ tenant, rows, generation, policy: Object.freeze({ at: policy.at, devicestatusMs: policy.devicestatusMs }),
    seen: Object.freeze(mark.observed.map(value => value ?? null)), checkAt,
    bytes: rows.reduce((total, row) => total + row.bytes, 0) });
}

// A resident from a full read. null when the rows are not in the order this
// module merges by, or the work row was not read: then every read is full.
function build ({ rows, tenant, generation, policy, mark, membership, checkAt }) {
  if (!membership || !mark || !Array.isArray(mark.observed) || typeof tenant !== 'string') return null;
  const list = rows.map(prepared);
  if (!ordered(list) || list.some(row => membership[row.domain] && row.wt === null)) return null;
  return finish(list, { tenant, generation, policy, mark, checkAt });
}

// The resident brought up to date. delta: the rows read at or after each
// marked domain's mark (and the profile row when marked). null when anything
// does not fit: the caller reads in full.
function apply ({ resident, plan: selected, delta, generation, policy, mark, membership }) {
  if (!resident || !selected || selected.full !== false || !membership) return null;
  const incoming = delta.map(prepared).sort(compareRows);
  const from = Object.fromEntries(Object.keys(selected.from).map(domain => [domain, boundOf(domain, selected.from[domain])]));
  for (const row of incoming) {
    if (row.domain === 'profile') { if (!selected.profile) return null; continue; }
    const bound = from[row.domain];
    if (bound === undefined || row.wt === null || below(row, bound)) return null;
  }
  const kept = [];
  for (const row of resident.rows) {
    if (row.domain === 'profile') { if (!selected.profile) kept.push(row); continue; }
    const bound = from[row.domain];
    if (bound === undefined) { kept.push(row); continue; }
    if (row.wt === null) return null;
    if (below(row, bound)) kept.push(row);
  }
  const merged = [];
  let i = 0, j = 0;
  while (i < kept.length || j < incoming.length) {
    const order = i >= kept.length ? 1 : j >= incoming.length ? -1 : compareRows(kept[i], incoming[j]);
    if (order === 0) return null; // one identity on both sides of its domain's mark
    merged.push(order < 0 ? kept[i++] : incoming[j++]);
  }
  if (!ordered(merged)) return null;
  const rows = members(merged, membership);
  if (!rows) return null;
  return finish(rows, { tenant: resident.tenant, generation, policy, mark, checkAt: resident.checkAt });
}

// The self-check: a resident's rows against a full read's, identity by
// identity in order. A difference is a missing, extra or unequal row.
function compare (residentRows, fullRows) {
  const expected = fullRows.map(prepared);
  let differences = 0, i = 0, j = 0;
  while (i < residentRows.length || j < expected.length) {
    const order = i >= residentRows.length ? 1 : j >= expected.length ? -1 : compareRows(residentRows[i], expected[j]);
    if (order < 0) { differences++; i++; continue; }
    if (order > 0) { differences++; j++; continue; }
    const a = residentRows[i++], b = expected[j++];
    if (a.wt !== b.wt || a.bytes !== b.bytes || !isDeepStrictEqual(a.doc, b.doc)) differences++;
  }
  if (!ordered(expected)) differences++;
  return differences;
}

// One read of a tenant's window with a resident. readRows(selected): the
// window rows of the plan's marked domains at or after their marks, or with
// null every row of the window; both in the caller's one snapshot, which also
// read `mark`. checkMs: how often the result is compared with a full read (0:
// every time). Returns the window rows, the resident for the next read (null
// when none can be kept) and what was done.
// Every later self-check falls in the last fifth of the interval (never later
// than checkMs), so checks that once coincided drift apart instead of landing
// together on +checkMs each time (B1, F05).
const laterCheck = (checkMs, random) => Math.ceil(checkMs * (0.8 + random() / 5));
async function read ({ resident, tenant, generation, policy, mark, membership, readRows, checkMs, counters, random = Math.random, warn = () => {} }) {
  const count = (key, n = 1) => { if (counters) counters[key] = (counters[key] || 0) + n; };
  const because = reason => { if (counters) counters.reasons[reason] = (counters.reasons[reason] || 0) + 1; };
  const selected = plan({ resident, tenant, generation, policy, mark, membership });
  let next = null, fullRows = null, mode = 'full';
  if (!selected.full) {
    const reads = Object.keys(selected.from).length > 0 || selected.profile;
    const delta = reads ? await readRows(selected) : [];
    next = apply({ resident, plan: selected, delta, generation, policy, mark, membership });
    mode = reads ? 'tail' : 'unchanged';
    if (!next) { mode = 'full'; because('tail-refused'); }
    else if (checkMs === 0 || policy.at >= resident.checkAt) {
      // The self-check: the guard against a missed invalidation. A difference
      // is counted and the tenant is repaired from the full read.
      fullRows = await readRows(null);
      count('checks');
      const differences = compare(next.rows, fullRows);
      if (differences) { count('differences', differences); warn(differences); next = null; mode = 'full'; because('self-check'); }
      else next = Object.freeze({ ...next, checkAt: policy.at + laterCheck(checkMs, random) });
    }
  } else because(selected.reason);
  let rows;
  if (next) rows = next.rows;
  else {
    if (!fullRows) fullRows = await readRows(null);
    // The first check of a resident falls anywhere in the second half of the
    // interval, so the checks of a slice's tenants do not arrive together.
    next = build({ rows: fullRows, tenant, generation, policy, mark, membership, checkAt: policy.at + Math.ceil(checkMs * (0.5 + random() / 2)) });
    rows = next ? next.rows : fullRows.map(prepared);
  }
  count(mode);
  return { rows, resident: next, mode };
}

// ---- Realtime's stamped resident (C2(5) as amended 2026-11-30, A4) ----
//
// Realtime writes nothing (C2(4)) and may run as several replicas, so it
// cannot consume the writers' window marks. It keeps a watched tenant's
// window resident and brings it up to date from the write clock instead:
// every insert or update takes its srvModified from the tenant's clock inside
// the clock transaction, and the clock row is locked to COMMIT, so a snapshot
// that sees last_stamp S sees every row stamped at or below S and none above
// (C4(6)'s v3 history guarantee). A physical removal moves last_delete_stamp
// (C4(6) as amended), which no tail can show: it reads in full.
//
//   planStamped()  decides, from the clock pair and generation read in the
//                  same snapshot, between a full read (with its counted
//                  reason), nothing to read, and the tail (after, through];
//   applyStamped() removes every resident row whose identity arrived in the
//                  tail, adds back the arrivals the window's filter keeps,
//                  replaces the profile winner and re-applies membership at
//                  the new instant;
//   readStamped()  one read, with the self-check on its schedule.
const VALID = fromMongo({ isValid: { $ne: false } });
const identityKey = row => row.domain + '\u0000' + row.id_kind + '\u0000' + row.id;
function planStamped ({ resident, tenant, generation, policy, signature, membership }) {
  if (!membership) return full('policy-not-bounded');
  if (!resident || resident.stamped !== true) return full('no-resident');
  if (typeof tenant !== 'string' || resident.tenant !== tenant) return full('tenant');
  if (resident.generation !== generation) return full('generation');
  if (resident.policy.devicestatusMs !== policy.devicestatusMs || policy.at < resident.policy.at) return full('policy');
  if (!signature || !Number.isSafeInteger(signature.stamp) || !Number.isSafeInteger(signature.deleted)) return full('no-clock');
  if (signature.stamp < resident.stamp) return full('clock-rewound');
  if (signature.deleted !== resident.deleted) return full('delete');
  return Object.freeze({ full: false, after: resident.stamp, through: signature.stamp, reads: signature.stamp !== resident.stamp });
}
function finishStamped (rows, { tenant, generation, policy, signature, checkAt }) {
  return Object.freeze({ stamped: true, tenant, rows, generation, policy: Object.freeze({ at: policy.at, devicestatusMs: policy.devicestatusMs }),
    stamp: signature.stamp, deleted: signature.deleted, checkAt, bytes: rows.reduce((total, row) => total + row.bytes, 0) });
}
// A stamped resident from a full read; null when the rows cannot be merged by.
function buildStamped ({ rows, tenant, generation, policy, signature, membership, checkAt }) {
  if (!membership || typeof tenant !== 'string' || !signature) return null;
  const list = rows.map(prepared);
  if (!ordered(list) || list.some(row => membership[row.domain] && row.wt === null)) return null;
  return finishStamped(list, { tenant, generation, policy, signature, checkAt });
}
// changed: every row of a timed domain stamped in (after, through], in any
// order, whether or not the window keeps it; profile: the profile winner (the
// whole profile domain of the window, re-read with the tail). null when
// anything does not fit: the caller reads in full.
function applyStamped ({ resident, changed, profile, generation, policy, signature, membership }) {
  if (!resident || resident.stamped !== true || !membership || !Array.isArray(changed) || !Array.isArray(profile)) return null;
  const arrived = changed.map(prepared);
  if (arrived.some(row => row.domain === 'profile' || !TIMED[row.domain])) return null;
  const gone = new Set(arrived.map(identityKey));
  if (gone.size !== arrived.length) return null; // one identity twice in one snapshot
  const kept = resident.rows.filter(row => row.domain !== 'profile' && !gone.has(identityKey(row)));
  // A row with no stored window time matches no bound: never a member. The
  // time bounds and the treatment arms are decided by members() below; at or
  // above a domain's recent bound only the visibility condition remains.
  const byDomain = new Map();
  for (const row of arrived) {
    if (row.wt === null) continue;
    if (!byDomain.has(row.domain)) byDomain.set(row.domain, []);
    byDomain.get(row.domain).push(row);
  }
  const incoming = [];
  for (const list of byDomain.values()) incoming.push(...selectRows(list, VALID));
  const merged = [...kept, ...incoming, ...profile.map(prepared)].sort(compareRows);
  for (let i = 1; i < merged.length; i++) if (compareRows(merged[i - 1], merged[i]) === 0) return null;
  const rows = members(merged, membership);
  if (!rows) return null;
  return finishStamped(rows, { tenant: resident.tenant, generation, policy, signature, checkAt: resident.checkAt });
}
// readTail(plan): { changed, profile } in the caller's snapshot, or
// { reason } when the tail itself refuses (unfenced, over its bound).
// readFull(): every row of the window in the same snapshot.
async function readStamped ({ resident, tenant, generation, policy, signature, membership, readTail, readFull, checkMs, counters, random = Math.random, warn = () => {} }) {
  const count = (key, n = 1) => { if (counters) counters[key] = (counters[key] || 0) + n; };
  const because = reason => { if (counters) counters.reasons[reason] = (counters.reasons[reason] || 0) + 1; };
  const selected = planStamped({ resident, tenant, generation, policy, signature, membership });
  let next = null, fullRows = null, mode = 'full';
  if (!selected.full) {
    if (!selected.reads) {
      const rows = members(resident.rows, membership);
      next = rows && finishStamped(rows, { tenant, generation, policy, signature, checkAt: resident.checkAt });
      mode = 'unchanged';
      if (!next) because('tail-refused');
    } else {
      const tail = await readTail(selected);
      if (tail.reason) because(tail.reason);
      else {
        next = applyStamped({ resident, changed: tail.changed, profile: tail.profile, generation, policy, signature, membership });
        mode = 'tail';
        if (!next) because('tail-refused');
      }
    }
    if (next && (checkMs === 0 || policy.at >= resident.checkAt)) {
      fullRows = await readFull();
      count('checks');
      const differences = compare(next.rows, fullRows);
      if (differences) { count('differences', differences); warn(differences); next = null; because('self-check'); }
      else next = Object.freeze({ ...next, checkAt: policy.at + laterCheck(checkMs, random) });
    }
    if (!next) mode = 'full';
  } else because(selected.reason);
  let rows;
  if (next) rows = next.rows;
  else {
    if (!fullRows) fullRows = await readFull();
    next = buildStamped({ rows: fullRows, tenant, generation, policy, signature, membership, checkAt: policy.at + Math.ceil(checkMs * (0.5 + random() / 2)) });
    rows = next ? next.rows : fullRows.map(prepared);
  }
  count(mode);
  return { rows, resident: next, mode };
}

// When the window next changes with time alone: clinical-working-set-policy
// nextExpiry over the visible rows, from each row's instants computed once.
// A row with one time (a number, or a canonical timestamp) keeps that time
// (row.ms); any other shape keeps its instants as the policy lists them.
const TREATMENT_SPANS = [60 * 3600000, 62 * 86400000, 372 * 86400000];
function nextExpiry (rows, policy) {
  let next = Infinity;
  const spans = { entries: [172800000], devicestatus: [policy.devicestatusMs], treatments: TREATMENT_SPANS };
  for (const row of rows) {
    const list = spans[row.domain];
    if (!list || row.doc.isValid === false) continue;
    if (row.ms === undefined) {
      const value = row.doc[row.domain === 'entries' ? 'date' : 'created_at'];
      if (row.domain === 'entries' && typeof value === 'number') row.ms = value;
      else if (typeof value === 'string') row.ms = Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value ? Date.parse(value) : NaN;
      else row.ms = NaN;
    }
    const t = row.ms;
    if (!Number.isFinite(t)) continue;
    for (const span of list) { const instant = Math.floor(t) + span + 1; if (instant > policy.at) { if (instant < next) next = instant; break; } }
  }
  return Number.isFinite(next) ? next : null;
}

// The byte length of the visible rows as the evaluator's input holds them
// (JSON text of [{ domain, id_kind, doc }, ...]), from each row's
// length taken once. The evaluator bounds its whole input's text; with this
// it need not serialize every row again on every cycle. A row read from jsonb
// text (row.jsonb) counts that text's length (row.bytes) as its document's:
// PostgreSQL's text adds a space after each ':' and ',' and never writes a
// number shorter than JavaScript, so this is never less than the document's
// JSON text and the bound can refuse earlier, never later.
function textBytes (rows) {
  let total = 2, count = 0;
  for (const row of rows) {
    if (row.doc.isValid === false) continue;
    if (row.text === null) {
      row.text = row.jsonb ? Buffer.byteLength(JSON.stringify({ domain: row.domain, id_kind: row.id_kind, doc: 0 })) - 1 + row.bytes
        : Buffer.byteLength(JSON.stringify({ domain: row.domain, id_kind: row.id_kind, doc: row.doc }));
    }
    total += row.text; count++;
  }
  return total + (count > 1 ? count - 1 : 0);
}

// The evaluator keeps one frozen copy of each window document for its reads
// (postgres-projection-read prepareEncoded). A resident row takes that copy
// in place of the one it was read with, so a tenant holds each document once.
// sources: per domain, the prepared rows ({ id_kind, doc }), equal in value.
function share (resident, sources) {
  if (!resident) return;
  const pending = resident.rows.filter(row => !row.shared);
  if (!pending.length) return;
  const index = new Map();
  const indexOf = domain => {
    if (!index.has(domain)) index.set(domain, pending.length > 8 ? new Map((sources[domain] || []).map(source => [source.id_kind + ':' + source.doc._id, source])) : null);
    return index.get(domain);
  };
  for (const row of pending) {
    const map = indexOf(row.domain);
    const source = map ? map.get(row.id_kind + ':' + row.id) : (sources[row.domain] || []).find(candidate => candidate.doc._id === row.id && candidate.id_kind === row.id_kind);
    if (source && Object.isFrozen(source.doc)) { row.doc = source.doc; row.id = source.doc._id; row.shared = true; }
  }
}

module.exports = { plan, build, apply, compare, members, compareRows, read, planStamped, buildStamped, applyStamped, readStamped, nextExpiry, textBytes, share };
