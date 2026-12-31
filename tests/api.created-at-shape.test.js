'use strict';

// Synthetic transport regressions for clinical writes, including BF-249.
require('should');
const assert = require('node:assert/strict');
const clinicalFields = require('../lib/server/clinical-fields');

describe('clinical field write contract', function ( ) {
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , io = require('socket.io-client')
    , HASH = 'b723e97aa97846eb92d5264f084b2823f57c4aa1'
    , TAG = 'cashape-' + Date.now()
    , COLLECTIONS = ['entries', 'treatments', 'devicestatus', 'profile', 'food']
    ;

  self.timeout(30000);

  let n = 0;
  const T0 = Date.now() - 6 * 3600000;
  const col = (name) => self.instance.ctx.store.collection(self.instance.env[name + '_collection'] || name);
  const iso = (ms) => new Date(ms).toISOString();
  const SHAPES = {
    array: (t) => [iso(t)]
    , object: (t) => ({ at: iso(t) })
    , number: (t) => t
  };

  // A v1 record of `name` marked `wc`, at its own minute.
  function record (name, extra) {
    const t = T0 + (++n) * 60000;
    const wc = TAG + '-' + n;
    const docs = {
      entries: { type: 'sgv', sgv: 120, date: t, dateString: iso(t), device: 'cashape' }
      , treatments: { eventType: 'Note', notes: 'synthetic', created_at: iso(t), enteredBy: 'cashape' }
      , activity: { type: 'steps', steps: 10, created_at: iso(t) }
      , devicestatus: { device: 'cashape', created_at: iso(t), uploaderBattery: 50 }
      , profile: { defaultProfile: 'Default', startDate: iso(t), created_at: iso(t), store: { Default: { dia: 5 } } }
      , food: { type: 'food', name: 'synthetic', carbs: 10 }
    };
    return Object.assign({ }, docs[name], { wc }, extra);
  }

  const stored = (name, wc) => col(name).find({ wc }).toArray();
  const v1 = (method, name, body) => self.instance[method]('/api/v1/' + name + '/').set('api-secret', HASH).send(body);
  const setMode = (mode) => { self.instance.env.writeValidation = mode; };

  function emit (event, data) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function ( ) { reject(new Error('no reply to ' + event)); }, 5000);
      self.socket.emit(event, data, function (reply) { clearTimeout(timer); resolve(reply); });
    });
  }

  before(async ( ) => {
    delete process.env.WRITE_VALIDATION;
    self.instance = await instance.create({ useHttps: false });
    self.instance.app.use('/api/v1', require('../lib/api/')(self.instance.env, self.instance.ctx));
    const auth = await authSubject(self.instance.ctx.authorization.storage
      , ['create', 'update', 'read', 'delete', 'all'], self.instance.app);
    self.jwt = auth.jwt;
    self.bootMode = self.instance.env.writeValidation;
    self.bootLocalizedDigits = self.instance.env.v1LocalizedTimestampDigits;
    self.socket = io(self.instance.baseUrl, { transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => {
      self.socket.on('connect', function ( ) {
        self.socket.emit('authorize', { client: 'test', secret: HASH }, function (granted) {
          if (!granted || !granted.write || !granted.write_treatment) return reject(new Error('socket not authorized to write'));
          resolve();
        });
      });
      self.socket.on('connect_error', reject);
    });
  });

  after(async ( ) => {
    setMode(self.bootMode);
    if (self.socket) self.socket.close();
    await Promise.all([...COLLECTIONS, 'activity'].map(name => col(name).deleteMany({ wc: { $regex: '^' + TAG } })));
    self.instance.ctx.bus.teardown();
  });

  afterEach(( ) => {
    setMode(self.bootMode);
    self.instance.env.v1LocalizedTimestampDigits = self.bootLocalizedDigits;
  });

  for (const mode of ['off', 'log', 'reject']) {
    it('refuses malformed clinical fields with WRITE_VALIDATION=' + mode, async function () {
      setMode(mode);
      const doc = record('entries', { sgv: [120] });
      const reply = await v1('post', 'entries', doc);
      assert.equal(reply.status, 400);
      assert.match(reply.body.message, /sgv must be a finite decimal number/);
      assert.equal((await stored('entries', doc.wc)).length, 0);
    });
  }

  const persianUtc = '۲۰۲۴-۱۲-۱۸T۰۹:۵۹:۰۵Z';
  const arabicOffset = '٢٠٢٤-١٢-١٨T١٣:٢٩:٠٥+٠٣٣٠';
  const canonical = '2024-12-18T09:59:05.000Z';

  it('BF-275 stores a Persian-digit v1 treatment PUT timestamp', async function () {
    const treatment = record('treatments', { created_at: persianUtc, sysTime: canonical });
    const put = await v1('put', 'treatments', treatment);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.created_at, canonical);
    assert.equal(put.headers.deprecation, 'true');
    assert.equal((await stored('treatments', treatment.wc))[0].created_at, canonical);
  });

  it('BF-275 stores an Arabic-Indic v1 activity POST timestamp and its offset', async function () {
    const activity = record('activity', { created_at: arabicOffset });
    const post = await v1('post', 'activity', activity);
    assert.equal(post.status, 200, JSON.stringify(post.body));
    assert.equal(post.body[0].created_at, canonical);
    assert.equal(post.headers.deprecation, 'true');
    const [row] = await stored('activity', activity.wc);
    assert.equal(row.created_at, canonical);
    assert.equal(row.utcOffset, 210);
  });

  // Every numbering system the runtime's Unicode data writes with ten decimal
  // digits, so the expected digits do not come from the code under test.
  const digitSets = Intl.supportedValuesOf('numberingSystem').map(system => {
    const format = new Intl.NumberFormat('en-u-nu-' + system, { useGrouping: false });
    return { system, used: format.resolvedOptions().numberingSystem, digits: Array.from({ length: 10 }, (_, n) => format.format(n)) };
  }).filter(({ system, used, digits }) => used === system && system !== 'latn' && digits.every(digit => /^\p{Nd}$/u.test(digit)));
  const written = (digits, text) => text.replace(/[0-9]/g, digit => digits[digit]);
  const digitsOf = system => digitSets.find(set => set.system === system).digits;

  it('BF-275 reads every decimal digit script as the same instant', function () {
    for (const system of ['arab', 'arabext', 'beng', 'deva', 'mymr', 'thai', 'cakm', 'mathsans', 'fullwide']) assert.ok(digitsOf(system), system);
    // Two texts that together hold every digit, one with an offset.
    for (const { system, digits } of digitSets) {
      for (const [text, instant, offset] of [['2024-12-18T09:57:36.450Z', '2024-12-18T09:57:36.450Z', 0], ['2024-12-18T13:29:05+0330', canonical, 210]]) {
        for (const sent of [written(digits, text), written(digits, text.slice(0, 19)) + text.slice(19)]) {
          const doc = { created_at: sent };
          assert.deepEqual(clinicalFields.normalize(doc, 'treatments', { api1: true }), [], system);
          assert.deepEqual(doc, { created_at: instant, utcOffset: offset }, system);
        }
      }
    }
  });

  for (const system of ['beng', 'deva', 'mymr']) {
    it('BF-275 stores a ' + system + '-digit v1 treatment and activity at the right instant, and honors the opt-out', async function () {
      const created_at = written(digitsOf(system), '2024-12-18T13:29:05+0330');
      for (const [method, name] of [['put', 'treatments'], ['post', 'treatments'], ['post', 'activity']]) {
        const doc = record(name, { created_at });
        const reply = await v1(method, name, doc);
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        assert.equal(reply.headers.deprecation, 'true');
        const [row] = await stored(name, doc.wc);
        assert.equal(row.created_at, canonical);
        assert.equal(row.utcOffset, 210);
      }
      self.instance.env.v1LocalizedTimestampDigits = false;
      const refused = record('treatments', { created_at });
      assert.equal((await v1('put', 'treatments', refused)).status, 400);
      assert.deepEqual(await stored('treatments', refused.wc), []);
    });
  }

  it('BF-275 refuses digits of two scripts and numerals that are not decimal digits', async function () {
    const beng = written(digitsOf('beng'), canonical), deva = written(digitsOf('deva'), canonical);
    for (const created_at of [beng.slice(0, 10) + deva.slice(10), persianUtc.slice(0, 10) + arabicOffset.slice(10),
      canonical.replace('1', '\u00b9'), canonical.replace('2', '\u2461'), canonical.replace('2024', '\u4e8c\u3007\u4e8c\u56db'), beng.replace('T', 'x')]) {
      const doc = record('treatments', { created_at });
      const reply = await v1('put', 'treatments', doc);
      assert.equal(reply.status, 400, created_at);
      assert.match(reply.body.message, /created_at must be/);
      assert.deepEqual(await stored('treatments', doc.wc), []);
    }
  });

  it('BF-275 rejects missing or invalid offsets and keeps other fields and transports strict', async function () {
    for (const [method, name, fields, badField] of [
      ['put', 'treatments', { created_at: persianUtc.slice(0, -1) }, 'created_at'],
      ['post', 'activity', { created_at: arabicOffset.replace('٠٣٣٠', '٢٥٣٠') }, 'created_at'],
      ['put', 'treatments', { sysTime: persianUtc }, 'sysTime'],
      ['put', 'treatments', { insulin: '۱.۵' }, 'insulin'],
      ['post', 'devicestatus', { created_at: persianUtc }, 'created_at']
    ]) {
      const doc = record(name, fields);
      const reply = await v1(method, name, doc);
      assert.equal(reply.status, 400, JSON.stringify(reply.body));
      assert.match(reply.body.message, new RegExp(badField + ' must be'));
      assert.deepEqual(await stored(name, doc.wc), []);
    }

    const doc = record('treatments', { created_at: persianUtc, date: Date.parse(canonical) });
    const v3 = await self.instance.post('/api/v3/treatments', self.jwt.all).send(doc);
    assert.equal(v3.status, 400, JSON.stringify(v3.body));
    assert.match(v3.body.message, /created_at must be/);
    const socket = await emit('dbAdd', { collection: 'treatments', data: doc });
    assert.deepEqual(socket, { result: 'Invalid data' });
    assert.deepEqual(await stored('treatments', doc.wc), []);
  });

  it('BF-275 honors the opt-out on both v1 write paths and still accepts ASCII ISO timestamps', async function () {
    self.instance.env.v1LocalizedTimestampDigits = false;
    for (const [method, name] of [['put', 'treatments'], ['post', 'activity']]) {
      const doc = record(name, { created_at: persianUtc });
      const refused = await v1(method, name, doc);
      assert.equal(refused.status, 400);
      assert.equal(refused.headers.deprecation, undefined);
      assert.deepEqual(await stored(name, doc.wc), []);
      const ascii = await v1(method, name, { ...doc, created_at: canonical }).expect(200);
      assert.equal(ascii.headers.deprecation, undefined);
      assert.equal((await stored(name, doc.wc))[0].created_at, canonical);
    }
  });

  it('refuses treatment syncIdentifier arrays before v1, v3 and socket writes', async function () {
    setMode('off');
    const bad = record('treatments', { syncIdentifier: ['loop', 'second'] });
    const good = record('treatments', { syncIdentifier: TAG + '-scalar' });
    const message = 'record: syncIdentifier must be a scalar value';
    const refusal = { status: 400, message, rules: [{ rule: 'clinical-field', field: 'syncIdentifier' }] };
    const batch = await v1('post', 'treatments', [bad, good]);
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.body[0].refused, refusal);
    const id = batch.body[1]._id;
    assert.equal((await v1('post', 'treatments', good)).body[0]._id, id);
    const before = await stored('treatments', good.wc);
    assert.equal(before.length, 1);
    const auth = 'Bearer ' + self.jwt.all;
    for (const reply of [
      await v1('post', 'treatments', bad), await v1('put', 'treatments', { ...bad, _id: id }),
      await self.instance.post('/api/v3/treatments').set('Authorization', auth).send(bad),
      await self.instance.put('/api/v3/treatments/' + id).set('Authorization', auth).send(bad),
      await self.instance.patch('/api/v3/treatments/' + id).set('Authorization', auth).send({ syncIdentifier: bad.syncIdentifier })
    ]) {
      assert.equal(reply.status, 400);
      assert.equal(reply.body.message, message);
    }
    const added = await emit('dbAdd', { collection: 'treatments', data: bad });
    assert.deepEqual(added[0].refused, refusal);
    const updated = await emit('dbUpdate', { collection: 'treatments', _id: id, data: { syncIdentifier: bad.syncIdentifier } });
    assert.deepEqual(updated, { result: 'Refused', refused: refusal });
    assert.deepEqual(await stored('treatments', good.wc), before);
    assert.deepEqual(await stored('treatments', bad.wc), []);
  });

  it('refuses containers in every declared single-value field, including transfers', function () {
    const normalize = require('../lib/server/clinical-fields').normalize;
    for (const value of [undefined, null, false, 0, '', 'loop']) {
      assert.deepEqual(normalize({ syncIdentifier: value }, 'treatments'), []);
    }
    const refused = (field, value, collection = 'treatments', opts) =>
      assert.deepEqual(normalize({ [field]: value }, collection, opts).map(p => p.message), [field + ' must be a scalar value']);
    for (const field of ['syncIdentifier', 'id', 'NSCLIENT_ID', 'uuid', 'isValid']) {
      refused(field, ['loop']);
      refused(field, { legacy: true });
      refused(field, ['loop'], 'treatments', { transfer: true });
    }
    refused('syncIdentifier', ['loop'], 'entries');
    assert.deepEqual(normalize({ extension: { syncIdentifier: ['loop'] } }, 'treatments'), []);
    for (const value of [0, false, 12]) {
      assert.deepEqual(normalize({ identifier: value }, 'entries', { transfer: true }).map(p => p.message), ['identifier must be a string']);
    }
    for (const value of [null, '', '0', 'false']) assert.deepEqual(normalize({ identifier: value }, 'entries', { transfer: true }), []);
    assert.deepEqual(normalize({ syncIdentifier: null }, 'treatments', { patch: true }), []);
  });

  it('checks v3 POST, PUT and PATCH before parsing or resolving the record', async function () {
    for (const [method, path, body, message] of [
      ['post', 'treatments', { date: T0, created_at: '2026-02-30T00:00:00Z' }, 'record: created_at must be an ISO 8601 date string'],
      ['put', 'treatments/synthetic', { date: [T0] }, 'Bad or missing date field'],
      ['patch', 'treatments/synthetic', { identifier: ['synthetic'] }, 'Bad or missing identifier field']
    ]) {
      const res = await self.instance[method]('/api/v3/' + path)
        .set('Authorization', 'Bearer ' + self.jwt.all).send(body);
      assert.equal(res.status, 400);
      assert.equal(res.body.message, message);
    }
  });

  it('stores Careportal decimal strings and returns numbers through v1 and v3', async function () {
    const doc = require('../lib/client-core/careportal/normalize-treatment')({
      eventType: 'BG Check', glucose: ' 110.50 ', insulin: '1.50', carbs: '12.0', enteredBy: 'cashape'
    }, { now: new Date(T0), units: 'mg/dl' });
    doc.identifier = TAG + '-careportal';
    doc.wc = TAG + '-careportal';
    assert.equal(typeof doc.glucose, 'string');
    assert.equal((await v1('post', 'treatments', doc)).status, 200);
    const list = await self.instance.get('/api/v1/treatments.json?find[wc]=' + doc.wc).set('api-secret', HASH);
    const read = await self.instance.get('/api/v3/treatments/' + doc.identifier).set('Authorization', 'Bearer ' + self.jwt.all);
    assert.equal(list.status, 200);
    assert.equal(read.status, 200);
    for (const row of [list.body[0], read.body.result, (await stored('treatments', doc.wc))[0]]) {
      assert.deepEqual([row.glucose, row.insulin, row.carbs], [110.5, 1.5, 12]);
    }
  });

  it('preserves a valid ISO offset and converts numeric fields on v3 and socket edits', async function () {
    const offsetDate = '2026-02-28T15:18:27.045+05:30';
    const doc = record('treatments', {
      created_at: offsetDate, date: Date.parse(offsetDate), utcOffset: 330, app: 'cashape', insulin: ' 1.250 ',
      extension: { readings: ['12.50', { value: 7 }] }
    });
    const auth = 'Bearer ' + self.jwt.all;
    const reply = await self.instance.post('/api/v3/treatments').set('Authorization', auth).send(doc);
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    const [created] = await stored('treatments', doc.wc);
    assert.equal(Date.parse(created.created_at), Date.parse(offsetDate));
    assert.equal(created.insulin, 1.25);
    assert.deepEqual(created.extension, doc.extension);

    const route = '/api/v3/treatments/' + created.identifier;
    const rejected = await self.instance.patch(route).set('Authorization', auth).send({ insulin: '1e2' });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.message, /insulin must be a finite decimal number/);
    assert.equal((await stored('treatments', doc.wc))[0].insulin, 1.25);

    const patch = await self.instance.patch(route).set('Authorization', auth).send({ insulin: '2.50' });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    assert.equal((await stored('treatments', doc.wc))[0].insulin, 2.5);

    const socketDoc = record('food', { carbs: '12.50' });
    await emit('dbAdd', { collection: 'food', data: socketDoc });
    const [added] = await stored('food', socketDoc.wc);
    assert.equal(added.carbs, 12.5);
    await emit('dbUpdate', { collection: 'food', _id: String(added._id), data: { carbs: '13.75' } });
    assert.equal((await stored('food', socketDoc.wc))[0].carbs, 13.75);
  });

  it('normalizes v3 POST and PUT wire dates and keeps date and offset immutable', async function () {
    const date = Date.UTC(2026, 1, 28, 9, 48, 27);
    const offsetDate = '2026-02-28T15:18:27+05:30';
    const auth = 'Bearer ' + self.jwt.all;
    for (const [wireDate, offset] of [[date, 0], [date / 1000, 0], [offsetDate, 330]]) {
      const doc = record('entries', { date: wireDate, dateString: iso(date), app: 'cashape', identifier: TAG + '-date-' + n,
        ...(typeof wireDate === 'number' ? { utcOffset: 0 } : {}) });
      const create = await self.instance.post('/api/v3/entries').set('Authorization', auth).send(doc);
      assert.equal(create.status, 201, JSON.stringify(create.body));
      const route = '/api/v3/entries/' + create.body.identifier;
      const created = (await stored('entries', doc.wc))[0];
      assert.deepEqual([created.date, created.utcOffset], [date, offset]);

      const put = await self.instance.put(route).set('Authorization', auth).send({ ...doc, sgv: 125 });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      const replaced = (await stored('entries', doc.wc))[0];
      assert.deepEqual([replaced.date, replaced.utcOffset, replaced.sgv], [date, offset, 125]);

      const changed = await self.instance.put(route).set('Authorization', auth).send({
        ...doc, date: date + 1000, dateString: iso(date + 1000), utcOffset: offset
      });
      assert.equal(changed.status, 400);
      assert.match(changed.body.message, /Field date cannot be modified/);
      const changedOffset = await self.instance.patch(route).set('Authorization', auth).send({ utcOffset: offset + 1 });
      assert.equal(changedOffset.status, 400);
      assert.match(changedOffset.body.message, /Field utcOffset cannot be modified/);

      for (const invalid of [[date], { date }, 'unparseable', '2026-02-30T15:18:27+05:30']) {
        const refused = await self.instance.put(route).set('Authorization', auth).send({ ...doc, date: invalid });
        assert.equal(refused.status, 400);
        assert.equal(refused.body.message, 'Bad or missing date field');
      }
      assert.deepEqual((await stored('entries', doc.wc))[0], replaced);

      for (const invalid of [[date], { date }, 'unparseable']) {
        const refused = await self.instance.post('/api/v3/entries').set('Authorization', auth)
          .send({ ...doc, date: invalid });
        assert.equal(refused.status, 400);
        assert.equal(refused.body.message, 'Bad or missing date field');
      }
    }
  });

  it('canonicalizes entry time text and allows a difference of at most one second', async function () {
    const instant = '2026-02-28T15:18:27.045+05:30';
    const time = Date.parse(instant);
    const doc = record('entries', { date: time - 999, dateString: instant });
    const accepted = await v1('post', 'entries', doc);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const [row] = await stored('entries', doc.wc);
    assert.deepEqual([row.date, row.dateString, row.sysTime, row.utcOffset],
      [time - 999, iso(time), iso(time), 330]);

    const mismatch = record('entries', { date: time + 1001, dateString: instant });
    const refused = await v1('post', 'entries', mismatch);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /dateString and date must not differ by more than one second/);
    assert.deepEqual(await stored('entries', mismatch.wc), []);

    const noZone = record('entries', { date: time, dateString: instant.slice(0, -6) });
    assert.equal((await v1('post', 'entries', noZone)).status, 400);
    assert.deepEqual(await stored('entries', noZone.wc), []);

    const textOnly = record('entries', { date: '', dateString: instant, device: 'socket-contract' });
    await emit('dbAdd', { collection: 'entries', data: textOnly });
    const [socketRow] = await stored('entries', textOnly.wc);
    assert.deepEqual([socketRow.date, socketRow.dateString, socketRow.utcOffset],
      [time, iso(time), 330]);
  });

  // BF-276: DiaBLE sends date rounded to the millisecond and dateString cut to
  // the whole second, so a reading at .9995 s or later differs by exactly 1000 ms.
  it('BF-276 stores a reading whose date and whole-second dateString differ by exactly one second', async function () {
    for (const transport of ['v1', 'v3', 'socket']) {
      const doc = record('entries', { });
      const second = Math.floor(doc.date / 1000) * 1000;
      Object.assign(doc, { date: second + 1000, dateString: iso(second).replace('.000Z', 'Z') });
      if (transport === 'v1') {
        const reply = await v1('post', 'entries', doc);
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
      } else if (transport === 'v3') {
        const reply = await self.instance.post('/api/v3/entries', self.jwt.all).send(Object.assign({ app: 'cashape' }, doc));
        assert.equal(reply.status, 201, JSON.stringify(reply.body));
      } else {
        await emit('dbAdd', { collection: 'entries', data: doc });
      }
      const rows = await stored('entries', doc.wc);
      assert.equal(rows.length, 1, transport);
      // date is stored as sent; dateString keeps its own instant.
      assert.deepEqual([rows[0].date, rows[0].dateString], [second + 1000, iso(second)], transport);
    }
    for (const difference of [1001, -1001]) {
      const doc = record('entries', { });
      doc.date += difference;
      assert.equal((await v1('post', 'entries', doc)).status, 400, String(difference));
      assert.deepEqual(await stored('entries', doc.wc), []);
    }
  });

  it('BF-265 does not blame WRITE_VALIDATION for a clinical field refusal', async function () {
    const generic = '299 - "1 of 2 treatments refused; see the refused member of each"';
    for (const mode of ['off', 'log', 'reject']) {
      setMode(mode);
      const good = record('treatments'), bad = record('treatments', { created_at: '2026-02-28T15:18:27' });
      const reply = await v1('post', 'treatments', [good, bad]);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      assert.equal(reply.headers.warning, generic, mode);
      const alone = await v1('post', 'treatments', record('treatments', { insulin: 'x' }));
      assert.equal(alone.status, 400);
      assert.equal(alone.headers.warning, '299 - "1 of 1 treatments refused; see the refused member of each"', mode);
    }
    // Beside a refusal that is WRITE_VALIDATION's, the count covers both.
    setMode('reject');
    const target = record('treatments', { eventType: 'Temporary Target', duration: -1, targetTop: 100, targetBottom: 100 });
    const mixed = await v1('post', 'treatments', [target, record('treatments', { insulin: 'x' }), record('treatments')]);
    assert.equal(mixed.status, 200, JSON.stringify(mixed.body));
    assert.equal(mixed.headers.warning, '299 - "2 of 3 treatments refused; see the refused member of each"');
  });

  it('omits empty, false and null numbers on creates and keeps stored amounts when an update sends an empty text or false', async function () {
    const treatment = record('treatments', { carbs: '', duration: null, absolute: false, insulin: '1.25' });
    assert.equal((await v1('post', 'treatments', treatment)).status, 200);
    const [v1Row] = await stored('treatments', treatment.wc);
    for (const field of ['carbs', 'duration', 'absolute']) assert.equal(Object.hasOwn(v1Row, field), false);
    assert.equal(v1Row.insulin, 1.25);

    const food = record('food', { carbs: 10, portion: '', date: T0, utcOffset: 0, app: 'cashape' });
    const auth = 'Bearer ' + self.jwt.all;
    const create = await self.instance.post('/api/v3/food').set('Authorization', auth).send(food);
    assert.equal(create.status, 201, JSON.stringify(create.body));
    const [v3Row] = await stored('food', food.wc);
    assert.equal(Object.hasOwn(v3Row, 'portion'), false);
    // A null removes the number: tests/api.null-removes.test.js.
    for (const value of ['', false]) {
      const patch = await self.instance.patch('/api/v3/food/' + create.body.identifier)
        .set('Authorization', auth).send({ carbs: value, name: 'updated' });
      assert.equal(patch.status, 200, JSON.stringify(patch.body));
      assert.equal((await stored('food', food.wc))[0].carbs, 10);

      await emit('dbUpdate', { collection: 'food', _id: String(v3Row._id), data: { carbs: value, name: 'socket' } });
      const [socketRow] = await stored('food', food.wc);
      assert.equal(socketRow.carbs, 10);
      assert.equal(socketRow.name, 'socket');
    }
  });

  it('refuses declared scalar containers and accepts the corpus decimal witnesses', async function () {
    const auth = 'Bearer ' + self.jwt.all;
    const entry = record('entries', { date: T0, dateString: iso(T0), app: 'cashape' });
    for (const [field, value] of [['isValid', [true]], ['direction', { value: 'Flat' }]]) {
      const response = await self.instance.post('/api/v3/entries').set('Authorization', auth)
        .send({ ...entry, [field]: value });
      assert.equal(response.status, 400);
      assert.match(response.body.message, new RegExp(field + ' must be a scalar value'));
    }
    assert.deepEqual(await stored('entries', entry.wc), []);

    const activity = await v1('post', 'activity', { activityType: ['Walking'], created_at: iso(T0) });
    assert.equal(activity.status, 400);
    assert.match(activity.body.message, /activityType must be a scalar value/);

    // trio-treatments-write: NightscoutTreatment.swift:22 declares glucose as String.
    const treatment = record('treatments', { eventType: 'BG Check', glucose: '110.50', units: 'mg/dL' });
    for (const field of ['syncIdentifier', 'id', 'uuid', 'NSCLIENT_ID']) {
      const refused = await v1('post', 'treatments', { ...treatment, [field]: ['client-id'] });
      assert.equal(refused.status, 400);
      assert.match(refused.body.message, new RegExp(field + ' must be a scalar value'));
    }
    const socketRefusal = await emit('dbAdd', { collection: 'treatments',
      data: { ...treatment, syncIdentifier: { value: 'client-id' } } });
    assert.equal(socketRefusal[0].refused.status, 400);
    assert.deepEqual(await stored('treatments', treatment.wc), []);
    assert.equal((await v1('post', 'treatments', treatment)).status, 200);
    assert.equal((await stored('treatments', treatment.wc))[0].glucose, 110.5);

    // nightscoutkit-profile-write: ProfileSet.swift:153 serializes mills as text.
    const profile = record('profile', { mills: String(T0) });
    assert.equal((await v1('post', 'profile', profile)).status, 200);
    const [profileRow] = await stored('profile', profile.wc);
    assert.equal(profileRow.mills, T0);
    assert.deepEqual(profileRow.store, profile.store);
  });

  describe('reject', function ( ) {
    COLLECTIONS.forEach((name) => {
      Object.keys(SHAPES).forEach((shape) => {
        it('API v1 POST ' + name + ' refuses a ' + shape + ' created_at with 400 and stores nothing', async ( ) => {
          setMode('reject');
          const doc = record(name);
          doc.created_at = SHAPES[shape](T0);
          const res = await v1('post', name, doc);
          res.status.should.equal(400);
          JSON.stringify(res.body).should.containEql('created_at must be an ISO 8601 date string');
          JSON.stringify(res.body).should.not.match(/Bad or missing utcOffset|cannot be modified/i);
          (await stored(name, doc.wc)).length.should.equal(0);
        });
      });

      it('API v1 POST ' + name + ' stores a string created_at', async ( ) => {
        setMode('reject');
        const doc = record(name);
        doc.created_at = iso(T0 + n * 1000);
        const res = await v1('post', name, doc);
        res.status.should.equal(200);
        const docs = await stored(name, doc.wc);
        docs.length.should.equal(1);
        docs[0].created_at.should.be.a.String();
      });
    });

    it('an API v1 batch stores the other items; the refused one keeps its slot without _id', async ( ) => {
      setMode('reject');
      const good1 = record('devicestatus'), bad = record('devicestatus'), good2 = record('devicestatus');
      bad.created_at = SHAPES.array(T0);
      const res = await v1('post', 'devicestatus', [good1, bad, good2]);
      res.status.should.equal(200);
      res.body.length.should.equal(3);
      res.body[0].should.have.property('_id');
      res.body[2].should.have.property('_id');
      res.body[1].should.not.have.property('_id');
      res.body[1].refused.status.should.equal(400);
      res.body[1].refused.message.should.equal('record: created_at must be an ISO 8601 date string');
      res.body[1].refused.rules.should.eql([{ rule: 'clinical-field', field: 'created_at' }]);
      (await stored('devicestatus', bad.wc)).length.should.equal(0);
      (await stored('devicestatus', good1.wc)).length.should.equal(1);
      (await stored('devicestatus', good2.wc)).length.should.equal(1);
    });

    ['treatments', 'profile', 'food'].forEach((name) => {
      it('API v1 PUT ' + name + ' refuses an array created_at and leaves the record as it was', async ( ) => {
        setMode('reject');
        const doc = record(name);
        (await v1('post', name, doc)).status.should.equal(200);
        const before = (await stored(name, doc.wc))[0];
        const edit = Object.assign({ }, doc, { _id: String(before._id), created_at: SHAPES.array(T0) });
        const res = await v1('put', name, edit);
        res.status.should.equal(400);
        res.body.message.should.equal('record: created_at must be an ISO 8601 date string');
        const after = await stored(name, doc.wc);
        after.length.should.equal(1);
        after[0].created_at.should.equal(before.created_at);
      });
    });

    COLLECTIONS.forEach((name) => {
      it('API v3 PATCH ' + name + ' refuses an object created_at and leaves the record as it was', async ( ) => {
        setMode('reject');
        const t = T0 + (++n) * 60000;
        const wc = TAG + '-' + n;
        const doc = Object.assign(record(name), { wc, date: t, utcOffset: 0, app: 'cashape' });
        if (name === 'entries') doc.dateString = iso(t);
        const created = await self.instance.post('/api/v3/' + name).set('Authorization', 'Bearer ' + self.jwt.all).send(doc);
        created.status.should.equal(201);
        const before = (await stored(name, wc))[0];
        const res = await self.instance.patch('/api/v3/' + name + '/' + before.identifier)
          .set('Authorization', 'Bearer ' + self.jwt.all).send({ created_at: SHAPES.object(t) });
        res.status.should.equal(400);
        res.body.message.should.equal('record: created_at must be an ISO 8601 date string');
        (await stored(name, wc))[0].created_at.should.equal(before.created_at);
        // A string is still accepted.
        const ok = await self.instance.patch('/api/v3/' + name + '/' + before.identifier)
          .set('Authorization', 'Bearer ' + self.jwt.all).send({ created_at: iso(t) });
        ok.status.should.equal(200);
      });
    });

    it('socket dbAdd refuses a number created_at in its slot and stores nothing', async ( ) => {
      setMode('reject');
      const doc = record('entries');
      doc.created_at = SHAPES.number(T0);
      const reply = await emit('dbAdd', { collection: 'entries', data: doc });
      assert(Array.isArray(reply) && reply.length === 1, JSON.stringify(reply));
      reply[0].should.not.have.property('_id');
      reply[0].refused.status.should.equal(400);
      reply[0].refused.message.should.equal('record: created_at must be an ISO 8601 date string');
      (await stored('entries', doc.wc)).length.should.equal(0);
    });

    it('socket dbUpdate refuses a number created_at and leaves the record as it was', async ( ) => {
      setMode('reject');
      const doc = record('food');
      const added = await emit('dbAdd', { collection: 'food', data: doc });
      const before = (await stored('food', doc.wc))[0];
      String(added[0]._id).should.equal(String(before._id));
      const reply = await emit('dbUpdate', { collection: 'food', _id: String(before._id), data: { created_at: SHAPES.number(T0) } });
      reply.result.should.equal('Refused');
      reply.refused.message.should.equal('record: created_at must be an ISO 8601 date string');
      (await stored('food', doc.wc))[0].created_at.should.equal(before.created_at);
    });
  });

  describe('a value already stored', function ( ) {
    it('is read by API v1 and API v3 and can still be edited and deleted under reject', async ( ) => {
      setMode('reject');
      const t = T0 + (++n) * 60000;
      const wc = TAG + '-' + n;
      await col('treatments').insertOne({ eventType: 'Note', notes: 'legacy', created_at: [iso(t)], date: t, utcOffset: 0
        , app: 'cashape', identifier: wc, srvCreated: t, srvModified: t, wc });
      const list = await self.instance.get('/api/v1/treatments.json?count=100&find[wc]=' + wc).set('api-secret', HASH);
      list.status.should.equal(200);
      list.body.length.should.equal(1);
      const read = await self.instance.get('/api/v3/treatments/' + wc).set('Authorization', 'Bearer ' + self.jwt.all);
      read.status.should.equal(200);
      const search = await self.instance.get('/api/v3/treatments?wc$eq=' + wc).set('Authorization', 'Bearer ' + self.jwt.all);
      search.status.should.equal(200);
      // An edit that does not send created_at is not judged by the stored one.
      const patch = await self.instance.patch('/api/v3/treatments/' + wc)
        .set('Authorization', 'Bearer ' + self.jwt.all).send({ notes: 'edited' });
      patch.status.should.equal(200);
      (await stored('treatments', wc))[0].notes.should.equal('edited');
      const del = await self.instance.delete('/api/v3/treatments/' + wc).set('Authorization', 'Bearer ' + self.jwt.all);
      del.status.should.equal(200);
    });
  });
});
