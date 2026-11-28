'use strict';

// covers: lib/legacy-move/comparator/index.js, lib/legacy-move/comparator/site.js, lib/legacy-move/comparator/loader.js, lib/legacy-move/comparator/http.js, lib/cli/commands/compare.js

// The legacy-move comparator's pure parts (lane LM-D): the canonical form, the
// per-day difference, paging, the repair windows, the site client's
// credential handling, argument refusals and the loader command runner. The
// two-site gate is tests/legacy-move-comparator.integration.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const comparator = require('../lib/legacy-move/comparator');
const site = require('../lib/legacy-move/comparator/site');
const loader = require('../lib/legacy-move/comparator/loader');

const DAY = 86400000;
const T0 = Date.parse('2026-11-01T00:00:00.000Z');
const TENANT = '11111111-1111-4111-8111-111111111111';
const doc = (id, ms, extra = {}) => ({ _id: id, type: 'sgv', sgv: 120, date: ms, dateString: new Date(ms).toISOString(), ...extra });
const spec = comparator.COLLECTIONS.entries;

describe('legacy-move comparator: canonical comparison (C1 of the 2026-09-15 plan)', function () {
  it('ignores key order at every depth and keeps types, null and absence apart', function () {
    const { canonical } = comparator;
    assert.equal(canonical({ a: 1, b: { c: [1, { d: 2, e: 3 }] } }), canonical({ b: { c: [1, { e: 3, d: 2 }] }, a: 1 }));
    assert.notEqual(canonical({ sgv: 120 }), canonical({ sgv: '120' }));
    assert.notEqual(canonical({ notes: null }), canonical({}));
    assert.notEqual(canonical({ date: 1 }), canonical({ date: 2 }));
  });

  it('control: an unsorted serialisation reports a reordered copy as changed', function () {
    const a = [doc('x', T0)], b = [Object.fromEntries(Object.entries(doc('x', T0)).reverse())];
    assert.equal(comparator.diffRecords(a, b, spec).ok, true);
    assert.notEqual(JSON.stringify(a[0]), JSON.stringify(b[0]), 'the reordered copy serialises differently unsorted');
  });

  it('reports each difference by collection day, id and field name, never by value', function () {
    const a = [doc('k', T0 + 3600000), doc('gone', T0 + DAY + 1), doc('edit', T0 + 2 * DAY + 5, { noise: 1 })];
    const b = [doc('k', T0 + 3600000, { srvModified: 9, srvCreated: 9 }), doc('edit', T0 + 2 * DAY + 5, { noise: 2 }), doc('planted', T0 + 2 * DAY + 9)];
    const result = comparator.diffRecords(a, b, spec);
    assert.equal(result.ok, false);
    assert.deepEqual(result.differing, ['2026-11-02', '2026-11-03']);
    assert.deepEqual(result.full['2026-11-02'].missing_on_b, ['gone']);
    assert.deepEqual(result.full['2026-11-03'].extra_on_b, ['planted']);
    assert.deepEqual(result.full['2026-11-03'].changed, [{ _id: 'edit', fields: ['noise'] }]);
    assert.equal(JSON.stringify(result.full).includes('120'), false, 'no stored value in the difference');
  });

  it('server write clocks are the only fields not compared', function () {
    assert.deepEqual(comparator.SERVER_CLOCKS, ['srvCreated', 'srvModified']);
    const result = comparator.diffRecords([doc('k', T0, { utcOffset: 0 })], [doc('k', T0, { utcOffset: 60 })], spec);
    assert.deepEqual(result.full['2026-11-01'].changed, [{ _id: 'k', fields: ['utcOffset'] }]);
  });
});

// A fake site answering v1 list reads over an in-memory collection, honouring
// find[date][$gte/$lt] and count, and counting its reads.
function fakeSite (rows, { cap } = {}) {
  const reads = [];
  return {
    reads,
    async list (resource, find, count) {
      reads.push({ resource, find, count });
      const range = (find && find.date) || {};
      const hits = rows.filter(r => (range.$gte === undefined || r.date >= range.$gte) && (range.$lt === undefined || r.date < range.$lt))
        .sort((x, y) => y.date - x.date);
      return hits.slice(0, Math.min(count, cap || Infinity));
    }
  };
}

describe('legacy-move comparator: window reads', function () {
  it('splits a full page until every record of a busy day is read', async function () {
    const rows = Array.from({ length: 50 }, (_, i) => doc('b' + i, T0 + 3600000 + i * 1000));
    const fake = fakeSite(rows);
    const read = await comparator.readWindow(fake, spec, { from: T0, to: T0 + DAY }, 8);
    assert.equal(read.length, 50);
    assert.ok(fake.reads.length > 1, 'the page was split');
  });

  it('control: without the split a full page would lose records', async function () {
    const rows = Array.from({ length: 50 }, (_, i) => doc('b' + i, T0 + i * 1000));
    const fake = fakeSite(rows);
    assert.equal((await fake.list(spec.resource, { date: { $gte: T0, $lt: T0 + DAY } }, 8)).length, 8);
  });

  it('refuses a window it cannot page rather than reporting a partial read', async function () {
    const rows = Array.from({ length: 5 }, (_, i) => doc('same' + i, T0));
    await assert.rejects(comparator.readWindow(fakeSite(rows), spec, { from: T0, to: T0 + DAY }, 2), { code: 'COMPARE_PAGE_FULL' });
  });

  it('cuts ISO-dated records by instant, so an offset never moves a record out of the window', async function () {
    const tspec = comparator.COLLECTIONS.treatments;
    const rows = [{ _id: 'in', created_at: '2026-10-31T23:30:00-05:00' }, { _id: 'out', created_at: '2026-11-02T01:00:00.000Z' }];
    const fake = { async list (resource, find) {
      const r = find.created_at;
      return rows.filter(x => x.created_at >= r.$gte && x.created_at < r.$lt);
    } };
    const read = await comparator.readWindow(fake, tspec, { from: T0, to: T0 + DAY + 3600000 }, 100);
    assert.deepEqual(read.map(x => x._id).sort(), ['in']);
  });
});

describe('legacy-move comparator: settings', function () {
  it('a feature only delivery turns on (pushover from PUSHOVER_API_TOKEN) does not make shadow differ; a clinical feature does', function () {
    const status = enable => ({ settings: { units: 'mg/dl', enable, thresholds: { bgHigh: 260, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 } }, extendedSettings: {} });
    const legacy = status(['careportal', 'iob', 'pushover', 'treatmentnotify']), shadow = status(['careportal', 'iob', 'treatmentnotify']);
    assert.deepEqual(comparator.tenantSettings(legacy).enable, comparator.tenantSettings(shadow).enable);
    assert.notDeepEqual(comparator.tenantSettings(legacy).enable, comparator.tenantSettings(status(['careportal', 'pushover', 'treatmentnotify'])).enable);
  });

  it('LMK2_NO_DELIVERY_COMPARED: delivery settings never make shadow red; a changed clinical setting does (RED CONTROL)', function () {
    const thresholds = { bgHigh: 260, bgTargetTop: 180, bgTargetBottom: 80, bgLow: 55 };
    const status = (enable, extendedSettings) => ({ settings: { units: 'mg/dl', enable, thresholds }, extendedSettings });
    // A single site with Connect, Bridge, MMConnect, Maker and Loop APNs; shadow holds only the clinical part.
    const legacy = status(['careportal', 'iob', 'loop', 'connect', 'bridge', 'mmconnect', 'maker', 'pushover'],
      { loop: { apnsKeyId: 'synthetic', developerTeamId: 'synthetic', pushServerEnvironment: 'production', enableAlerts: true },
        connect: { source: 'dexcomshare', shareRegion: 'us' }, bridge: { interval: 150000 }, maker: { key: 'synthetic' } });
    const shadow = status(['careportal', 'iob', 'loop'], { loop: { enableAlerts: true } });
    assert.deepEqual(comparator.compareSettings(legacy, shadow), { ok: true, detail: { differing: [] } });
    const changed = status(['careportal', 'iob', 'loop'], { loop: { enableAlerts: false } });
    assert.deepEqual(comparator.compareSettings(legacy, changed), { ok: false, detail: { differing: ['extendedSettings'] } });
    assert.equal(comparator.compareSettings(legacy, status(['careportal', 'loop'], { loop: { enableAlerts: true } })).ok, false, 'a clinical feature still counts');
  });
});

describe('legacy-move comparator: evaluator properties', function () {
  it('drops each site\'s write clocks inside properties (cob.lastCarbs embeds a treatment)', function () {
    const { withoutServerClocks } = require('../lib/legacy-move/comparator/evaluator');
    const side = srv => ({ cob: { cob: 0, lastCarbs: { _id: 'x', carbs: 20, srvCreated: srv, srvModified: srv } }, list: [{ srvModified: srv, v: 1 }] });
    assert.deepEqual(withoutServerClocks(side(1)), withoutServerClocks(side(2)));
    assert.deepEqual(withoutServerClocks(side(1)), { cob: { cob: 0, lastCarbs: { _id: 'x', carbs: 20 } }, list: [{ v: 1 }] });
    assert.notDeepEqual(withoutServerClocks({ cob: { lastCarbs: { carbs: 20 } } }), withoutServerClocks({ cob: { lastCarbs: { carbs: 21 } } }));
  });
});

describe('legacy-move comparator: repair windows', function () {
  it('joins consecutive differing days and keeps them inside the compared window', function () {
    const check = { name: 'treatments', detail: { days: { '2026-11-01': {}, '2026-11-02': {}, '2026-11-05': {} } } };
    const windows = comparator.repairWindows(check, { from: T0 + 3600000, to: T0 + 5 * DAY - 1000 });
    assert.deepEqual(windows.map(w => [new Date(w.from).toISOString(), new Date(w.to).toISOString()]), [
      ['2026-11-01T01:00:00.000Z', '2026-11-03T00:00:00.000Z'],
      ['2026-11-05T00:00:00.000Z', '2026-11-05T23:59:59.000Z']
    ]);
  });
  it('reloads a whole collection as one window', function () {
    const windows = comparator.repairWindows({ name: 'food', detail: { days: { '2026-11-02': {} } } }, { from: T0, to: T0 + DAY });
    assert.deepEqual(windows, [{ from: T0, to: T0 + DAY }]);
  });
});

describe('legacy-move comparator: site client', function () {
  const answer = (status, body) => async (url, init) => { answer.last = { url: String(url), init }; return { status, text: JSON.stringify(body) }; };
  it('sends the hashed secret or the token as clients do, and never echoes it', async function () {
    const plain = site.create({ url: 'http://a.test/ns', credential: 'synthetic-secret-1', kind: 'api-secret', host: 'family.example.test', transport: answer(200, []) });
    await plain.list('/api/v1/entries.json', { date: { $gte: 1 } }, 5);
    assert.equal(answer.last.init.headers['api-secret'], require('node:crypto').createHash('sha1').update('synthetic-secret-1').digest('hex'));
    assert.equal(answer.last.url, 'http://a.test/ns/api/v1/entries.json?find%5Bdate%5D%5B%24gte%5D=1&count=5');
    assert.equal(answer.last.init.headers.host, 'family.example.test', 'the public hostname is sent as Host');
    const token = site.create({ url: 'http://a.test', credential: 'reader-0123456789abcdef', kind: 'token', transport: answer(401, {}) });
    const error = await token.list('/api/v1/entries.json', {}, 5).catch(e => e);
    assert.equal(error.code, 'COMPARE_SITE_REFUSED');
    assert.equal(JSON.stringify({ ...error, message: error.message }).includes('reader-'), false);
  });
  it('refuses a body that is not a list', async function () {
    const s = site.create({ url: 'http://a.test', credential: 'x'.repeat(12), transport: answer(200, { status: 'error' }) });
    await assert.rejects(s.list('/api/v1/entries.json', {}, 5), { code: 'COMPARE_SITE_NOT_LIST' });
  });
  it('refuses credentials in the URL and a Host that is not a hostname', function () {
    assert.throws(() => site.create({ url: 'http://user:pw@a.test', credential: 'x' }), { code: 'COMPARE_SITE_URL' });
    assert.throws(() => site.create({ url: 'http://a.test', credential: 'x', host: 'a.test\r\nx: y' }), { code: 'COMPARE_HOST' });
  });
});

describe('legacy-move comparator: receipts for refused arguments', function () {
  const sides = { a: { url: 'http://a.test', credential: 'x' }, b: { url: 'http://b.test', credential: 'y' } };
  for (const [label, args, code] of [
    ['a tenant that is not a UUID', { tenant: 'site-a', from: T0, to: T0 + DAY }, 'COMPARE_TENANT'],
    ['an empty window', { tenant: TENANT, from: T0, to: T0 }, 'COMPARE_WINDOW'],
    ['an unknown collection', { tenant: TENANT, from: T0, to: T0 + DAY, collections: ['auth_subjects'] }, 'COMPARE_COLLECTIONS'],
    ['a relative output directory', { tenant: TENANT, from: T0, to: T0 + DAY, out: 'out' }, 'COMPARE_OUT']
  ]) {
    it('answers ' + label + ' with the receipt shape', async function () {
      const receipt = await comparator.compare({ ...sides, ...args });
      assert.deepEqual(Object.keys(receipt), ['verb', 'tenant', 'ok', 'before', 'after', 'checked', 'next', 'at']);
      assert.equal(receipt.ok, false);
      assert.deepEqual(receipt.checked, [{ name: 'arguments', ok: false, detail: { code } }]);
    });
  }
  it('a repair without a loader is refused', async function () {
    const receipt = await comparator.repair({ ...sides, tenant: TENANT, from: T0, to: T0 + DAY });
    assert.equal(receipt.verb, 'repair');
    assert.equal(receipt.checked[0].detail.code, 'COMPARE_LOADER');
  });
});

describe('legacy-move comparator: the loader command (contract 3)', function () {
  let dir;
  before(function () { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-loader-')); });
  after(function () { fs.rmSync(dir, { recursive: true, force: true }); });

  it('passes explicit arguments, keeps credentials off the command line, and reads the receipt', async function () {
    const script = path.join(dir, 'fake-loader.js'), seen = path.join(dir, 'seen.json');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2),
      source: process.env.NS_LOAD_SOURCE_CREDENTIAL, kind: process.env.NS_LOAD_SOURCE_CREDENTIAL_KIND }));
      console.log('progress line'); console.log(JSON.stringify({ verb: 'load', ok: true, next: null }));`);
    const run = loader.create({ env: { PATH: process.env.PATH, NS_LOADER_COMMAND: JSON.stringify([process.execPath, script]) } });
    const result = await run({ tenant: TENANT, source: { url: 'http://a.test', credential: 'synthetic-a', kind: 'token' }, window: '2026-01-01T00:00:00.000Z/2026-01-02T00:00:00.000Z', out: '/tmp/lmd-out' });
    assert.deepEqual(result, { verb: 'load', ok: true, next: null });
    const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
    assert.deepEqual(got.argv, ['--tenant', TENANT, '--source', 'http://a.test', '--window', '2026-01-01T00:00:00.000Z/2026-01-02T00:00:00.000Z', '--out', '/tmp/lmd-out']);
    assert.equal(got.source, 'synthetic-a');
    assert.equal(got.kind, 'token');
    assert.equal(got.argv.join(' ').includes('synthetic'), false);
  });

  it('a loader that prints no receipt fails the repair step', async function () {
    const script = path.join(dir, 'silent.js');
    fs.writeFileSync(script, 'process.exit(3)');
    const run = loader.create({ env: { NS_LOADER_COMMAND: JSON.stringify([process.execPath, script]) } });
    await assert.rejects(run({ tenant: TENANT, source: { url: 'http://a.test', credential: 'a' } }), { code: 'COMPARE_LOADER_FAILED' });
  });

  it('refuses a malformed loader command', function () {
    assert.throws(() => loader.create({ env: { NS_LOADER_COMMAND: '"nightscout load"' } }), { code: 'COMPARE_LOADER_COMMAND' });
  });
});

describe('legacy-move comparator: command line', function () {
  const io = () => { const out = { stdout: '', stderr: '' }; return { out, io: { stdout: { write: s => { out.stdout += s; } }, stderr: { write: s => { out.stderr += s; } }, env: {} } }; };
  it('exits 64 for a missing argument, still with a receipt for the controller', async function () {
    const { out, io: streams } = io();
    assert.equal(await require('../lib/cli/commands/compare').run(['--tenant', TENANT], streams), 64);
    assert.match(out.stderr, /--legacy is required/);
    const receipt = JSON.parse(out.stdout);
    assert.deepEqual([receipt.tenant, receipt.ok, receipt.checked[0].detail.code], [TENANT, false, 'COMPARE_USAGE']);
  });
  it('takes the controller\'s flags: --legacy, --multitenant, --host, --window', function () {
    const flags = require('../lib/cli/commands/compare').parseArgs(['--tenant', TENANT, '--legacy', 'http://legacy.test', '--multitenant', 'http://api.test:8080',
      '--host', 'family.example.test', '--window', '1970-01-01T00:00:00.000Z/2026-11-27T00:00:00.000Z', '--out', '/tmp/x']);
    const args = comparator.fromFlags(flags, { NS_COMPARE_CREDENTIAL: 'root-synthetic' });
    assert.deepEqual([args.a.url, args.b.url, args.b.host, args.from, args.to, args.a.credential, args.b.credential],
      ['http://legacy.test', 'http://api.test:8080', 'family.example.test', '1970-01-01T00:00:00.000Z', '2026-11-27T00:00:00.000Z', 'root-synthetic', 'root-synthetic']);
  });
  it('exits 64 with a receipt when the credential is missing from the environment', async function () {
    const { out, io: streams } = io();
    const code = await require('../lib/cli/commands/compare').run(['--tenant', TENANT, '--legacy', 'http://a.test', '--multitenant', 'http://b.test',
      '--window', '2026-11-01T00:00:00Z/2026-11-02T00:00:00Z'], streams);
    assert.equal(code, 64);
    assert.equal(JSON.parse(out.stdout).checked[0].detail.code, 'COMPARE_CREDENTIAL');
  });
});

describe('legacy-move comparator: empty numbers (decision empty-number-absent)', function () {
  it('LMK2_EMPTY_NUMBER_ABSENT: null, "" or false carbs and insulin from a v1 read equal an absent field; a real amount still differs (RED CONTROL)', function () {
    const spec = comparator.COLLECTIONS.treatments;
    const base = { _id: 't1', eventType: 'Note', created_at: '2026-11-01T00:00:00.000Z' };
    for (const empty of [null, '', false]) {
      assert.equal(comparator.diffRecords([{ ...base, carbs: empty, insulin: empty }], [base], spec).ok, true, JSON.stringify(empty));
    }
    const red = comparator.diffRecords([{ ...base, carbs: 20 }], [base], spec);
    assert.equal(red.ok, false);
    assert.deepEqual(red.full['2026-11-01'].changed, [{ _id: 't1', fields: ['carbs'] }]);
  });
});
