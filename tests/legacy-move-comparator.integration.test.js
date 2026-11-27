'use strict';

// covers: lib/legacy-move/comparator/index.js, lib/legacy-move/comparator/evaluator.js, lib/legacy-move/comparator/http.js, lib/cli/commands/compare.js

// The LMOVE-COMPARATOR gate (lane LM-D): one synthetic tenant on two sites, a
// single-site server on MongoDB (side A) and tenant A of the multitenant
// preview api (side B), each written through its own v1 route with the same
// documents and _ids. A faithful copy is green; each deliberate break of the
// 2026-09-15 plan's section 6 and of roadmap 4.2 and 5 is red, at the
// collection, day, id and field where it was made. Repair through a fake
// loader (the loader is lane LM-L's) turns a red window green.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const express = require('express');
const createLab = require('./fixtures/legacy-move-compare-lab');
const comparator = require('../lib/legacy-move/comparator');
const site = require('../lib/legacy-move/comparator/site');
const { optInSuite } = require('./support/opt-in');

const DAY = createLab.DAY;
const ROOT = path.resolve(__dirname, '..');
const dayOf = ms => new Date(Math.floor(ms / DAY) * DAY).toISOString().slice(0, 10);

optInSuite(process.env.NS_LMOVE_COMPARE_TEST === '1', 'NS_LMOVE_COMPARE_TEST=1 with Docker (MongoDB, PostgreSQL, Vault)')(
  'legacy-move comparator gate: a single site against its multitenant copy', function () {
    this.timeout(300000);
    const lab = createLab();
    const table = [];
    let now, data;

    before(() => lab.open());
    after(async function () {
      await lab.close();
      if (table.length) console.log('LMOVE_COMPARE_GATE ' + JSON.stringify(table));
    });
    beforeEach(async function () {
      await lab.reset();
      now = Date.now();
      data = await lab.fill(createLab.history(now));
      await lab.matchSettings();
    });

    const sides = () => {
      const c = lab.credentials();
      return { a: { url: lab.singleURL(), credential: c.a, kind: 'api-secret-sha1' },
        b: { url: lab.multitenantURL(), host: lab.multitenantHost(), credential: c.b, kind: 'api-secret-sha1' } };
    };
    const args = extra => ({ tenant: lab.tenant(), ...sides(), from: new Date(now - 31 * DAY).toISOString(),
      to: new Date(now + 60000).toISOString(), pageSize: 8, ...extra });
    const run = extra => comparator.compare(args(extra));
    const check = (receipt, name) => receipt.checked.find(item => item.name === name);
    const red = (receipt, expected) => {
      const failed = receipt.checked.filter(item => !item.ok).map(item => item.name).sort();
      assert.deepEqual(failed, [...expected].sort(), JSON.stringify(receipt).slice(0, 3000));
      assert.equal(receipt.ok, false);
    };
    const record = (row, receipt) => table.push({ row, result: receipt.ok ? 'green' : 'red',
      red: receipt.checked.filter(item => !item.ok).map(item => item.name) });
    const dayDetail = (receipt, name, ms) => check(receipt, name).detail.days[dayOf(ms)];

    it('control: a faithful copy is green in every collection, the settings and the evaluator', async function () {
      const receipt = await run();
      record('faithful copy', receipt);
      assert.equal(receipt.ok, true, JSON.stringify(receipt).slice(0, 3000));
      assert.equal(receipt.next, null);
      for (const [name, count] of Object.entries({ entries: data.entries.length, treatments: data.treatments.length,
        devicestatus: data.devicestatus.length, activity: data.activity.length, profile: 1, food: 2 })) {
        assert.deepEqual([check(receipt, name).detail.a, check(receipt, name).detail.b], [count, count], name + ' read whole on both sides');
      }
      // Paging is exercised: one UTC day holds more readings than a page of 8.
      // (The busy run starts at now - 5 days + 3 h, so its UTC day depends on the hour of the run.)
      const perDay = {};
      for (const e of data.entries) perDay[dayOf(e.date)] = (perDay[dayOf(e.date)] || 0) + 1;
      assert.ok(Math.max(...Object.values(perDay)) > 8, JSON.stringify(perDay));
      // The evaluator saw data: the current reading is a property on both sides.
      assert.deepEqual(check(receipt, 'evaluator').detail.properties_differing, []);
      // Key sorting is load-bearing on these two sites: the same document
      // serialises differently unsorted.
      const [a, b] = await Promise.all(['a', 'b'].map(s => lab.send(s, 'GET', '/api/v1/treatments.json?count=1')));
      assert.equal(a.body[0]._id, b.body[0]._id);
      assert.notEqual(JSON.stringify(a.body[0]), JSON.stringify(b.body[0]));
      // Measured: neither v1 write path keeps the explicit null this treatment
      // was sent with; both serve it without the field, and agree.
      const tenth = data.treatments.find(t => t.notes === null);
      for (const s of ['a', 'b']) {
        const served = (await lab.send(s, 'GET', '/api/v1/treatments.json?find[_id]=' + tenth._id)).body;
        assert.equal(served.length, 1);
        assert.equal(Object.hasOwn(served[0], 'notes'), false, s + ' serves the treatment without notes');
      }
    });

    it('red: a dropped value (side A treatment loses insulin)', async function () {
      const target = data.treatments[data.treatments.length - 3];
      await lab.editA('treatments', target._id, { $unset: { insulin: '' } });
      const receipt = await run();
      record('dropped value', receipt);
      red(receipt, ['treatments']);
      assert.deepEqual(dayDetail(receipt, 'treatments', Date.parse(target.created_at)).ids.changed, [{ _id: target._id, fields: ['insulin'] }]);
      assert.equal(receipt.next, 'repair');
    });

    it('red: a date shifted by 1 ms (side A entry)', async function () {
      const target = data.entries[5];
      await lab.editA('entries', target._id, { $inc: { date: 1 } });
      const receipt = await run();
      record('date shifted 1 ms', receipt);
      red(receipt, ['entries']);
      assert.deepEqual(dayDetail(receipt, 'entries', target.date).ids.changed, [{ _id: target._id, fields: ['date'] }]);
    });

    it('red: a number turned into a string (side A sgv)', async function () {
      const target = data.entries[7];
      await lab.editA('entries', target._id, { $set: { sgv: String(target.sgv) } });
      const receipt = await run();
      record('number to string', receipt);
      red(receipt, ['entries']);
      assert.deepEqual(dayDetail(receipt, 'entries', target.date).ids.changed, [{ _id: target._id, fields: ['sgv'] }]);
    });

    it('red: null against absent (side A holds notes: null, side B no notes)', async function () {
      // A legacy database can hold an explicit null that the v1 write path
      // would not store (other writers, older versions); set it directly.
      const target = data.treatments.find(t => t.notes === null);
      await lab.editA('treatments', target._id, { $set: { notes: null } });
      const receipt = await run();
      record('null to absent', receipt);
      red(receipt, ['treatments']);
      assert.deepEqual(dayDetail(receipt, 'treatments', Date.parse(target.created_at)).ids.changed, [{ _id: target._id, fields: ['notes'] }]);
    });

    it('red: a record deleted on side B (v1 DELETE)', async function () {
      const target = data.treatments[8];
      assert.equal((await lab.send('b', 'DELETE', '/api/v1/treatments/' + target._id)).status, 200);
      const receipt = await run();
      record('deleted on side B', receipt);
      red(receipt, ['treatments']);
      assert.deepEqual(dayDetail(receipt, 'treatments', Date.parse(target.created_at)).ids.missing_on_b, [target._id]);
    });

    it('red: an old record deleted on side A after the copy (follower blind spot)', async function () {
      const target = data.devicestatus[2];
      await lab.deleteA('devicestatus', target._id);
      const receipt = await run();
      record('old record deleted on side A', receipt);
      red(receipt, ['devicestatus']);
      assert.deepEqual(dayDetail(receipt, 'devicestatus', Date.parse(target.created_at)).ids.extra_on_b, [target._id]);
    });

    it('red: an edit to a 25-day-old record on side A (follower blind spot)', async function () {
      const target = data.devicestatus.find(d => Date.parse(d.created_at) < now - 25 * DAY);
      await lab.editA('devicestatus', target._id, { $set: { 'pump.reservoir': 1 } });
      const receipt = await run();
      record('old record edited on side A', receipt);
      red(receipt, ['devicestatus']);
      assert.deepEqual(dayDetail(receipt, 'devicestatus', Date.parse(target.created_at)).ids.changed, [{ _id: target._id, fields: ['pump'] }]);
    });

    it('red: a record planted on side B only', async function () {
      const planted = { _id: 'c0ffee000000000000000001', eventType: 'Note', notes: 'planted', created_at: new Date(now - 2 * DAY).toISOString(), enteredBy: 'synthetic' };
      assert.equal((await lab.send('b', 'POST', '/api/v1/treatments', [planted])).status, 200);
      const receipt = await run();
      record('planted on side B', receipt);
      red(receipt, ['treatments']);
      assert.deepEqual(dayDetail(receipt, 'treatments', now - 2 * DAY).ids.extra_on_b, [planted._id]);
    });

    it('red: a tenant setting that differs (side B high threshold)', async function () {
      await lab.matchSettings(values => ({ ...values, bgHigh: values.bgHigh - 10 }));
      const receipt = await run({ collections: ['settings', 'evaluator'] });
      record('settings differ', receipt);
      assert.equal(check(receipt, 'settings').ok, false);
      assert.deepEqual(check(receipt, 'settings').detail.differing, ['thresholds']);
      assert.equal(receipt.next, 'inspect');
    });

    it('red: a feature disabled on side B changes the properties the main page reads', async function () {
      await lab.matchSettings(values => ({ ...values, enable: values.enable.filter(name => name !== 'ar2') }));
      const receipt = await run({ collections: ['settings', 'evaluator'] });
      record('feature disabled on side B', receipt);
      red(receipt, ['settings', 'evaluator']);
      assert.deepEqual(check(receipt, 'settings').detail.differing, ['enable']);
      assert.deepEqual(check(receipt, 'evaluator').detail.properties_differing, ['ar2']);
    });

    it('red: thresholds below the current reading on side B raise an alarm only there', async function () {
      await lab.matchSettings(values => ({ ...values, bgHigh: 100, bgTargetTop: 90, bgTargetBottom: 70, bgLow: 55 }));
      const receipt = await run({ collections: ['settings', 'evaluator'] });
      record('alarm only on side B', receipt);
      red(receipt, ['settings', 'evaluator']);
      const detail = check(receipt, 'evaluator').detail;
      assert.equal(detail.alarms_equal, false, JSON.stringify(detail));
      assert.deepEqual(detail.alarms.a, []);
      assert.ok(detail.alarms.b.length > 0, JSON.stringify(detail));
    });

    it('red: the evaluator outputs differ when the newest reading is missing on side A', async function () {
      const newest = data.entries.filter(e => e.type === 'sgv').reduce((x, y) => (y.date > x.date ? y : x));
      await lab.deleteA('entries', newest._id);
      const receipt = await run();
      record('newest reading missing on side A', receipt);
      red(receipt, ['entries', 'evaluator']);
      assert.ok(check(receipt, 'evaluator').detail.properties_differing.includes('bgnow'), JSON.stringify(check(receipt, 'evaluator').detail));
    });

    it('repair: a loader re-export of the differing windows turns red to green', async function () {
      const edited = data.treatments[data.treatments.length - 3], deleted = data.treatments[8];
      await lab.editA('treatments', edited._id, { $set: { insulin: 9 } });
      assert.equal((await lab.send('b', 'DELETE', '/api/v1/treatments/' + deleted._id)).status, 200);
      const planted = { _id: 'c0ffee000000000000000002', eventType: 'Note', notes: 'planted', created_at: new Date(now - 15 * DAY).toISOString() };
      assert.equal((await lab.send('b', 'POST', '/api/v1/treatments', [planted])).status, 200);
      const calls = [];
      // A fake loader with the ruled semantics (--tenant --source --window --out):
      // within the window the target's records are replaced by the source's;
      // here, the two compared collections over v1.
      async function loader ({ tenant, source, window: span, out }) {
        calls.push({ tenant, source: source.url, window: span, out: !!out });
        const [from, to] = span.split('/').map(Date.parse);
        const window = { from, to };
        for (const collection of ['treatments', 'entries']) {
          const spec = comparator.COLLECTIONS[collection];
          const [aRows, bRows] = await Promise.all([source, sides().b].map(side => comparator.readWindow(site.create(side), spec, window, 1000)));
          for (const row of bRows) assert.equal((await lab.send('b', 'DELETE', '/api/v1/' + collection + '/' + row._id)).status, 200);
          const copies = aRows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !comparator.SERVER_CLOCKS.includes(key))));
          if (copies.length) assert.equal((await lab.send('b', 'POST', '/api/v1/' + collection, copies)).status, 200);
        }
        return { verb: 'load', tenant, ok: true, before: null, after: null, checked: [], next: null, at: new Date().toISOString() };
      }
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-repair-'));
      try {
        const receipt = await comparator.repair({ ...args({ collections: ['treatments', 'entries'] }), loader, out });
        record('repair', receipt);
        assert.equal(receipt.verb, 'repair');
        assert.deepEqual([receipt.before, receipt.after, receipt.ok], ['differing', 'clean', true], JSON.stringify(receipt).slice(0, 3000));
        assert.equal(check(receipt, 'load').detail.windows.treatments.length, 3, 'three separate differing days are reported');
        assert.deepEqual(calls, check(receipt, 'load').detail.windows.treatments.map(span => ({ tenant: lab.tenant(), source: lab.singleURL(), window: span, out: true })),
          'one windowed re-export from the legacy site per differing window');
        for (const file of ['before/compare-receipt.json', 'after/compare-receipt.json', 'repair-receipt.json']) assert.ok(fs.existsSync(path.join(out, file)), file);
        const secret = lab.credentials();
        assert.equal(fs.readFileSync(path.join(out, 'repair-receipt.json'), 'utf8').includes(secret.a), false);
      } finally { fs.rmSync(out, { recursive: true, force: true }); }
    });

    it('the command and the internal HTTP operation give the same receipt', async function () {
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-cli-'));
      const c = lab.credentials();
      const env = { NS_COMPARE_LEGACY_CREDENTIAL: c.a, NS_COMPARE_LEGACY_CREDENTIAL_KIND: 'api-secret-sha1',
        NS_COMPARE_MULTITENANT_CREDENTIAL: c.b, NS_COMPARE_MULTITENANT_CREDENTIAL_KIND: 'api-secret-sha1' };
      const flags = { tenant: lab.tenant(), legacy: lab.singleURL(), multitenant: lab.multitenantURL(), host: lab.multitenantHost(),
        window: new Date(0).toISOString() + '/' + new Date(now + 60000).toISOString() };
      // The controller's invocation (LM-K lib/legacy-move/tools.js), flag for flag.
      const cli = extra => new Promise(resolve => execFile(process.execPath, [path.join(ROOT, 'bin/nightscout.js'), 'compare',
        ...Object.entries(flags).flatMap(([name, value]) => ['--' + name, value]), '--out', out, '--collections', 'entries,treatments,settings', ...extra],
      { env: { PATH: process.env.PATH, TZ: 'UTC', ...env } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, receipt: stdout ? JSON.parse(stdout) : null, stderr })));
      const app = express();
      app.use('/v1/migration/tools', require('../lib/legacy-move/comparator/http').createRouter({ env }));
      const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        const green = await cli([]);
        assert.equal(green.code, 0, green.stderr);
        assert.equal(green.receipt.ok, true);
        assert.equal(JSON.stringify(green.receipt).includes(c.a), false, 'no credential in the receipt');
        assert.ok(fs.existsSync(path.join(out, 'compare-differences.json')));
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/migration/tools/compare', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...flags, collections: ['entries', 'treatments', 'settings'] }) });
        const http = await response.json();
        assert.equal(response.status, 200);
        assert.deepEqual({ ...http, at: null }, { ...green.receipt, at: null });
        const bad = await fetch('http://127.0.0.1:' + server.address().port + '/v1/migration/tools/compare', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: 'x' }) });
        assert.equal(bad.status, 400);
        assert.equal((await bad.json()).checked[0].detail.code, 'COMPARE_TENANT');
        await lab.editA('treatments', data.treatments[4]._id, { $set: { carbs: 99 } });
        const differing = await cli([]);
        assert.equal(differing.code, 1);
        assert.equal(differing.receipt.next, 'repair');
      } finally {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(out, { recursive: true, force: true });
      }
    });
  });
