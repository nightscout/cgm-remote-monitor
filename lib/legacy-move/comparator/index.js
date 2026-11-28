'use strict';

// The legacy-move comparator (lane LM-D, queue item LMOVE-COMPARATOR): a
// read-only comparison of one tenant across two Nightscout sites over a time
// window, and `repair`, which re-exports the differing windows through the
// loader's command (contract 3 of the legacy-move lanes brief).
//
// Side A is the source (the legacy single site, or the active side), side B
// the copy. The comparator reads both over API v1, as clients do, so it knows
// nothing about how either side stores data (roadmap section 4).
//
// Records are compared per collection by _id, as canonical JSON with every
// object's keys sorted recursively (the 2026-09-15 plan, check C1: jsonb does
// not keep key order and an unsorted comparison reports a faithful copy as
// changed). Types are kept: 120 and "120" differ, null and absent differ,
// a date 1 ms apart differs. Two top-level fields are not compared: srvCreated
// and srvModified, each site's own write clock (a copy written later carries
// later clocks by design). Reading the whole window on both sides, rather
// than following by date, is what finds the follower's blind spots
// (roadmap 4.2): an edit or a delete of an old record on either side.
//
// The receipt (brief, shared contract 1) lists differences per collection and
// UTC day: ids and field names only, never values, so it can be stored in the
// migration record. The full lists go to the output directory.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const createSite = require('./site');
const evaluator = require('./evaluator');
const environment = require('../../server/tenant-app/environment');
const names = require('../../tenant-environment/names');

const DAY = 86400000;
// ISO date text with an offset sorts apart from its instant; reads of those
// fields are widened by this much and then cut by the parsed instant.
const OFFSET_MARGIN = 14 * 3600000;
const SERVER_CLOCKS = Object.freeze(['srvCreated', 'srvModified']);
const RECEIPT_IDS = 50;
const COLLECTIONS = Object.freeze({
  entries: { resource: '/api/v1/entries.json', field: 'date', numeric: true },
  treatments: { resource: '/api/v1/treatments.json', field: 'created_at' },
  devicestatus: { resource: '/api/v1/devicestatus.json', field: 'created_at' },
  activity: { resource: '/api/v1/activity.json', field: 'created_at' },
  // Small, not time-windowed: read whole, grouped by their own date.
  profile: { resource: '/api/v1/profile.json', dayField: 'startDate', whole: true },
  food: { resource: '/api/v1/food.json', dayField: 'created_at', whole: true }
});
const RECORDS = Object.freeze(Object.keys(COLLECTIONS));
const CHECKS = Object.freeze([...RECORDS, 'settings', 'evaluator']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const failure = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

function canonical (value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}
// Decision empty-number-absent: "", false or null in a number field is absent.
// A v1 read renders a treatment's missing carbs and insulin as null, so those
// fields are compared as absent when empty.
const EMPTY_NUMBERS = Object.freeze(['carbs', 'insulin']);
const emptyNumber = (key, value) => EMPTY_NUMBERS.includes(key) && (value === null || value === '' || value === false);
const withoutClocks = doc => Object.fromEntries(Object.entries(doc).filter(([key, value]) => !SERVER_CLOCKS.includes(key) && !emptyNumber(key, value)));
const digest = text => crypto.createHash('sha256').update(text).digest('hex');

function instantOf (value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value) { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : null; }
  return null;
}
const dayOf = ms => ms === null ? 'undated' : new Date(Math.floor(ms / DAY) * DAY).toISOString().slice(0, 10);

function parseWindow (from, to) {
  const start = instantOf(from), end = instantOf(to);
  if (start === null || end === null || !(start < end)) throw failure('COMPARE_WINDOW');
  return { from: start, to: end };
}

// Every record of one collection in [from, to). The window is read as one
// span; a read that fills its page is split in two until none does, so a
// sparse history over a long window (the controller's default window starts
// at 1970) costs a few reads, and paging never depends on a site's sort order.
async function readWindow (site, spec, window, pageSize) {
  if (spec.whole) {
    const rows = await site.list(spec.resource, {}, pageSize);
    if (rows.length >= pageSize) throw failure('COMPARE_PAGE_FULL', { resource: spec.resource });
    return rows;
  }
  const margin = spec.numeric ? 0 : OFFSET_MARGIN;
  const stamp = ms => spec.numeric ? ms : new Date(ms).toISOString();
  const found = new Map();
  async function span (start, end) {
    const rows = await site.list(spec.resource, { [spec.field]: { $gte: stamp(start), $lt: stamp(end) } }, pageSize);
    if (rows.length >= pageSize) {
      if (end - start <= 1) throw failure('COMPARE_PAGE_FULL', { resource: spec.resource });
      const middle = start + Math.floor((end - start) / 2);
      await span(start, middle);
      await span(middle, end);
      return;
    }
    for (const row of rows) {
      const key = row && row._id !== undefined ? 'id:' + String(row._id) : 'doc:' + digest(canonical(row));
      // A record read twice (the widened edges overlap) counts once; two
      // different documents under one _id on one side are kept apart.
      const text = canonical(row);
      const seen = found.get(key);
      if (!seen) found.set(key, [row]);
      else if (!seen.some(other => canonical(other) === text)) seen.push(row);
    }
  }
  await span(window.from - margin, window.to + margin);
  const rows = [];
  for (const group of found.values()) {
    for (const row of group) {
      const ms = instantOf(row[spec.field]);
      if (margin === 0 || (ms !== null && ms >= window.from && ms < window.to)) rows.push(row);
    }
  }
  return rows;
}

function index (rows, spec) {
  const byId = new Map(), duplicates = [];
  for (const row of rows) {
    const id = row && row._id !== undefined ? String(row._id) : 'sha256:' + digest(canonical(row));
    const entry = { text: canonical(withoutClocks(row)), doc: row, day: dayOf(instantOf(row[spec.field || spec.dayField])) };
    if (byId.has(id)) { duplicates.push(id); continue; }
    byId.set(id, entry);
  }
  return { byId, duplicates };
}

function changedFields (a, b) {
  a = withoutClocks(a); b = withoutClocks(b);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter(key => Object.hasOwn(a, key) !== Object.hasOwn(b, key) || canonical(a[key]) !== canonical(b[key])).sort();
}

function diffRecords (aRows, bRows, spec) {
  const a = index(aRows, spec), b = index(bRows, spec);
  const days = {};
  const day = name => days[name] || (days[name] = { a: 0, b: 0, missing_on_b: [], extra_on_b: [], changed: [] });
  for (const entry of a.byId.values()) day(entry.day).a += 1;
  for (const entry of b.byId.values()) day(entry.day).b += 1;
  for (const [id, entry] of a.byId) {
    const other = b.byId.get(id);
    if (!other) day(entry.day).missing_on_b.push(id);
    else if (other.text !== entry.text) day(entry.day).changed.push({ _id: id, fields: changedFields(entry.doc, other.doc) });
  }
  for (const [id, entry] of b.byId) if (!a.byId.has(id)) day(entry.day).extra_on_b.push(id);
  const differing = Object.keys(days).filter(name => {
    const d = days[name];
    return d.missing_on_b.length || d.extra_on_b.length || d.changed.length;
  }).sort();
  const full = Object.fromEntries(differing.map(name => [name, days[name]]));
  const sameDuplicates = canonical([...a.duplicates].sort()) === canonical([...b.duplicates].sort());
  return { ok: differing.length === 0 && sameDuplicates, a: a.byId.size, b: b.byId.size,
    duplicates: { a: a.duplicates.length, b: b.duplicates.length }, differing, full };
}

// The receipt's bounded view of a day: counts, and at most RECEIPT_IDS ids per list.
function bounded (days) {
  const cut = list => list.slice(0, RECEIPT_IDS);
  return Object.fromEntries(Object.entries(days).map(([name, d]) => [name, {
    a: d.a, b: d.b, missing_on_b: d.missing_on_b.length, extra_on_b: d.extra_on_b.length, changed: d.changed.length,
    ids: { missing_on_b: cut(d.missing_on_b), extra_on_b: cut(d.extra_on_b), changed: cut(d.changed) }
  }]));
}

// The settings a tenant carries (lib/server/tenant-app/environment.js): the
// display and alarm keys, the enabled features as a set, the thresholds and
// the typed plugin settings. A single site's deployment values (security
// headers, base URL, frames, auth defaults) are not tenant settings.
// Delivery settings are never compared (roadmap 4.10): shadow deliberately has
// none, and they reach multitenant only with the delivery-on step. A feature is
// delivery when its settings are (lib/tenant-environment/names.js, the split the
// settings port uses): pushover, maker, webhook, connect, bridge and mmconnect.
// A single site enables pushover from PUSHOVER_API_TOKEN alone, and connect,
// bridge and mmconnect from ENABLE, so each is left out of the enabled set on
// both sides. Extended settings are already the clinical plugins' keys only
// (tenant-app/environment.js), which hold no delivery setting.
const deliveryFeature = feature => names.classOf(String(feature).toUpperCase() + '_X') === 'delivery';
function tenantSettings (status) {
  const env = evaluator.environmentOf(status);
  const out = {};
  for (const key of environment.CLIENT_KEYS) out[key] = env.settings[key];
  out.enable = [...env.settings.enable].filter(feature => !deliveryFeature(feature)).sort();
  out.thresholds = env.settings.thresholds;
  out.extendedSettings = env.extendedSettings;
  return out;
}

function compareSettings (a, b) {
  const sa = tenantSettings(a), sb = tenantSettings(b);
  const differing = [...new Set([...Object.keys(sa), ...Object.keys(sb)])].filter(key => canonical(sa[key]) !== canonical(sb[key])).sort();
  return { ok: differing.length === 0, detail: { differing } };
}

function compareEvaluator (a, b, at) {
  const alarms = canonical(a.alarms) === canonical(b.alarms);
  const names = [...new Set([...Object.keys(a.properties), ...Object.keys(b.properties)])].sort();
  const properties = names.filter(name => canonical(a.properties[name]) !== canonical(b.properties[name]));
  const summary = side => side.alarms.emitted.map(n => ({ plugin: n.plugin, level: n.level, clear: n.clear }));
  return { ok: alarms && properties.length === 0, detail: { at: new Date(at).toISOString(), alarms_equal: alarms,
    alarms: { a: summary(a), b: summary(b) }, properties_differing: properties, not_compared: evaluator.NOT_COMPARED } };
}

function receipt (verb, tenant, fields) {
  return { verb, tenant, ok: !!fields.ok, before: fields.before === undefined ? null : fields.before,
    after: fields.after === undefined ? null : fields.after, checked: fields.checked || [],
    next: fields.next === undefined ? null : fields.next, at: new Date(fields.now ? fields.now() : Date.now()).toISOString() };
}

function validate (args) {
  if (!args || typeof args !== 'object') throw failure('COMPARE_ARGUMENTS');
  if (typeof args.tenant !== 'string' || !UUID.test(args.tenant)) throw failure('COMPARE_TENANT');
  const window = parseWindow(args.from, args.to);
  const collections = args.collections === undefined ? CHECKS : args.collections;
  if (!Array.isArray(collections) || !collections.length || collections.some(name => !CHECKS.includes(name))) throw failure('COMPARE_COLLECTIONS');
  const pageSize = args.pageSize === undefined ? 1000 : args.pageSize;
  if (!Number.isSafeInteger(pageSize) || pageSize < 2 || pageSize > 100000) throw failure('COMPARE_PAGE_SIZE');
  if (args.out !== undefined && (typeof args.out !== 'string' || !path.isAbsolute(args.out))) throw failure('COMPARE_OUT');
  return { window, collections: [...new Set(collections)], pageSize };
}

function writeOut (out, name, value) {
  if (!out) return;
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

// compare({ tenant, a: {url, credential, kind, host?}, b: {...}, from, to,
//   collections?, pageSize?, out?, at?, transport?, now? }) -> receipt
async function compare (args) {
  const now = args && args.now ? args.now : Date.now;
  let plan;
  try { plan = validate(args); } catch (error) {
    return receipt('compare', args && typeof args.tenant === 'string' ? args.tenant : null,
      { ok: false, checked: [{ name: 'arguments', ok: false, detail: { code: error.code || 'COMPARE_ARGUMENTS' } }], next: 'fix-arguments', now });
  }
  let sides;
  try {
    sides = { a: createSite.create({ ...args.a, transport: args.transport }), b: createSite.create({ ...args.b, transport: args.transport }) };
  } catch (error) {
    return receipt('compare', args.tenant, { ok: false, checked: [{ name: 'arguments', ok: false, detail: { code: error.code } }], next: 'fix-arguments', now });
  }
  const checked = [], full = {};
  const status = {};
  const statusOf = async side => status[side] || (status[side] = await sides[side].get('/api/v1/status.json'));
  for (const name of plan.collections) {
    try {
      if (RECORDS.includes(name)) {
        const spec = COLLECTIONS[name];
        const [aRows, bRows] = await Promise.all([readWindow(sides.a, spec, plan.window, plan.pageSize), readWindow(sides.b, spec, plan.window, plan.pageSize)]);
        const result = diffRecords(aRows, bRows, spec);
        full[name] = result.full;
        checked.push({ name, ok: result.ok, detail: { a: result.a, b: result.b, duplicates: result.duplicates,
          ...(spec.whole ? { whole: true } : {}), days: bounded(result.full) } });
      } else if (name === 'settings') {
        const [a, b] = await Promise.all([statusOf('a'), statusOf('b')]);
        checked.push({ name, ...compareSettings(a, b) });
      } else {
        const at = args.at === undefined ? now() : instantOf(args.at);
        if (at === null) throw failure('COMPARE_AT');
        const [sa, sb] = await Promise.all([statusOf('a'), statusOf('b')]);
        const [a, b] = await Promise.all([evaluator.evaluate(sides.a, sa, at), evaluator.evaluate(sides.b, sb, at)]);
        checked.push({ name, ...compareEvaluator(a, b, at) });
      }
    } catch (error) {
      checked.push({ name, ok: false, detail: { code: error.code || 'COMPARE_FAILED', ...(error.status ? { status: error.status } : {}),
        ...(error.resource ? { resource: error.resource } : {}) } });
    }
  }
  const ok = checked.every(check => check.ok);
  const unread = checked.some(check => check.detail && check.detail.code);
  const recordsDiffer = checked.some(check => RECORDS.includes(check.name) && !check.ok && !(check.detail && check.detail.code));
  const result = receipt('compare', args.tenant, { ok, checked, now,
    next: ok ? null : unread ? 'retry' : recordsDiffer ? 'repair' : 'inspect' });
  writeOut(args.out, 'compare-receipt.json', result);
  writeOut(args.out, 'compare-differences.json', { tenant: args.tenant, from: new Date(plan.window.from).toISOString(),
    to: new Date(plan.window.to).toISOString(), collections: full });
  return result;
}

// Consecutive differing days of one collection, as [from, to) windows cut to
// the compared window. A whole collection's differences are one window.
function repairWindows (check, window) {
  const days = Object.keys((check.detail && check.detail.days) || {}).filter(name => name !== 'undated').sort();
  if (COLLECTIONS[check.name].whole || Object.hasOwn(check.detail.days || {}, 'undated')) return [{ from: window.from, to: window.to }];
  const windows = [];
  for (const name of days) {
    const start = Math.max(Date.parse(name + 'T00:00:00.000Z'), window.from), end = Math.min(start - (start % DAY) + DAY, window.to);
    const last = windows[windows.length - 1];
    if (last && last.to >= start) last.to = Math.max(last.to, end);
    else windows.push({ from: start, to: end });
  }
  return windows;
}

// repair(args + { loader }) -> receipt. The loader is called once per
// differing window, `--tenant --source --window <from>/<to> --out` (coordinator
// ruling, 2026-11-27): within the window the target's records for the tenant
// are replaced by the source's, so a record deleted on the source goes too.
// The windows are the union over the differing collections. `loader` resolves
// to the loader's receipt (./loader.js runs the command; a test passes its own).
async function repair (args) {
  const now = args && args.now ? args.now : Date.now;
  if (!args || typeof args.loader !== 'function') {
    return receipt('repair', args && args.tenant || null, { ok: false, checked: [{ name: 'arguments', ok: false, detail: { code: 'COMPARE_LOADER' } }], next: 'fix-arguments', now });
  }
  const out = args.out;
  const first = await compare({ ...args, out: out && path.join(out, 'before') });
  if (first.checked.some(check => check.name === 'arguments')) return { ...first, verb: 'repair' };
  const window = parseWindow(args.from, args.to);
  const differing = first.checked.filter(check => RECORDS.includes(check.name) && !check.ok && !check.detail.code);
  if (!differing.length) {
    return receipt('repair', args.tenant, { ok: first.ok, before: first.ok ? 'clean' : 'differing', after: first.ok ? 'clean' : 'differing',
      checked: first.checked, next: first.ok ? null : first.next, now });
  }
  const windows = Object.fromEntries(differing.map(check => [check.name, repairWindows(check, window)
    .map(span => new Date(span.from).toISOString() + '/' + new Date(span.to).toISOString())]));
  const checked = [];
  const spans = differing.flatMap(check => repairWindows(check, window)).sort((x, y) => x.from - y.from)
    .reduce((merged, span) => { const last = merged[merged.length - 1]; if (last && last.to >= span.from) last.to = Math.max(last.to, span.to); else merged.push({ ...span }); return merged; }, []);
  const loads = [];
  for (const [index, span] of spans.entries()) {
    const spanText = new Date(span.from).toISOString() + '/' + new Date(span.to).toISOString();
    try {
      const loaded = await args.loader({ tenant: args.tenant, source: args.a, window: spanText, out: out && path.join(out, 'load', String(index)) });
      loads.push({ window: spanText, ok: !!(loaded && loaded.ok === true), verb: loaded && loaded.verb || null, next: loaded && loaded.next || null });
    } catch (error) {
      loads.push({ window: spanText, ok: false, code: error.code || 'COMPARE_LOADER_FAILED' });
    }
  }
  checked.push({ name: 'load', ok: loads.length > 0 && loads.every(load => load.ok), detail: { windows, loads } });
  const second = await compare({ ...args, out: out && path.join(out, 'after') });
  checked.push(...second.checked);
  const result = receipt('repair', args.tenant, { ok: second.ok && checked.every(check => check.ok), before: 'differing',
    after: second.ok ? 'clean' : 'differing', checked, next: second.ok ? null : second.next, now });
  writeOut(out, 'repair-receipt.json', result);
  return result;
}

// The comparator's arguments from the flags the controller passes (LM-K,
// lib/legacy-move/tools.js): --tenant --legacy --multitenant --host --window
// <from>/<to> --out, plus optional --collections and --page-size. Side A is
// the legacy site, side B the multitenant api reached at its service address
// with the tenant's public hostname as Host. Credentials come from the
// environment, never from flags: NS_COMPARE_LEGACY_CREDENTIAL and
// NS_COMPARE_MULTITENANT_CREDENTIAL (each with _KIND), or
// NS_COMPARE_CREDENTIAL(_KIND) for both: a legacy move carries the root
// secret unchanged (legacy-move-credentials), so one secret reads both sides.
function fromFlags (flags, env = process.env) {
  const credential = name => env['NS_COMPARE_' + name + '_CREDENTIAL'] || env.NS_COMPARE_CREDENTIAL;
  const kind = name => env['NS_COMPARE_' + name + '_CREDENTIAL_KIND'] || env.NS_COMPARE_CREDENTIAL_KIND || 'api-secret';
  const [from, to, extra] = typeof flags.window === 'string' ? flags.window.split('/') : [];
  return { tenant: flags.tenant, from: extra === undefined ? from : undefined, to: extra === undefined ? to : undefined,
    a: { url: flags.legacy, credential: credential('LEGACY'), kind: kind('LEGACY') },
    b: { url: flags.multitenant, credential: credential('MULTITENANT'), kind: kind('MULTITENANT'), ...(flags.host === undefined ? {} : { host: flags.host }) },
    collections: flags.collections, pageSize: flags.pageSize, out: flags.out };
}

module.exports = { compare, repair, fromFlags, canonical, diffRecords, readWindow, repairWindows, tenantSettings, compareSettings, COLLECTIONS, CHECKS, RECORDS, SERVER_CLOCKS };
