'use strict';

// The start of a profile schedule entry is held twice, as `time` ("HH:MM") and as
// `timeAsSeconds`. This server reads the text; several apps read the seconds. Every
// v1, v3 and socket write stores the two equal (maintainer, 2026-12-25): readable
// text decides, then the seconds, and an entry with neither refuses the record.
// Archive and restore keep what the site stored. Synthetic values only.

require('should');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const moment = require('moment-timezone');
const { ObjectId } = require('mongodb');
const { normalize } = require('../lib/server/clinical-fields');
const profilefunctions = require('../lib/profilefunctions')(null, { moment });

const NAMES = ['basal', 'carbratio', 'sens', 'target_low', 'target_high'];
const row = (time, timeAsSeconds, value = 1) => ({ time, timeAsSeconds, value });
const starts = list => list.map(entry => [entry.time, entry.timeAsSeconds]);
const plain = doc => JSON.parse(JSON.stringify(doc));

// The record a real editor saves for `record` after `edit` changes its page.
function editorSave (record, edit) {
  const globals = require('./fixtures/dom-globals');
  const env = require('./fixtures/secure-jsdom').createSecureDOM('<html><body><form id="pe_form"><button type="submit">Save</button>'
    + '<select id="pe_profiles"></select><select id="pe_timezone"></select><select id="pe_databaserecords"></select>'
    + ['pe_time', 'pe_date', 'pe_profile_name', 'pe_dia', 'pe_hr'].map(id => `<input id="${id}">`).join('')
    + ['pe_basal', 'pe_ic', 'pe_isf', 'pe_targetbg'].map(id => `<div id="${id}_placeholder"></div>`).join('')
    + '</form></body></html>');
  const windowBefore = global.window, documentBefore = global.document;
  delete global.window;
  delete global.document;
  const state = globals.installDomGlobals(env);
  const $ = env.window.$;
  const writes = [];
  try {
    $.fx.off = true;
    env.window.alert = message => { throw new Error(message); };
    env.window.Nightscout = { client: {
      ctx: { moment, timezones: ['UTC'] }, headers: () => ({}), init: callback => callback(),
      hashauth: { isAuthenticated: () => true }, profilefunctions, translate: value => value,
      settings: { units: 'mg/dl', timeFormat: 24, extendedSettings: { profile: { history: true, multiple: true } } },
      utils: { cloneDeep: plain, mergeInputTime: (time, date) => date + 'T' + time + ':00Z' }
    } };
    $.ajax = function (url, options) {
      const reply = $.Deferred();
      if (typeof url === 'object') writes.push(JSON.parse(url.data));
      else reply.done(options.success).resolve([plain(record)]);
      return reply.promise();
    };
    require('../lib/profile/profileeditor')();
    edit($);
    $('#pe_form button').trigger('click');
  } finally {
    delete require.cache[require.resolve('../lib/profile/profileeditor')];
    globals.restoreDomGlobals(state);
    if (windowBefore !== undefined) global.window = windowBefore;
    if (documentBefore !== undefined) global.document = documentBefore;
  }
  assert.equal(writes.length, 1, 'the editor saved once');
  return writes[0];
}

describe('Profile schedule start times are stored in sync', function () {
  const self = this
    , TAG = 'pst-' + Date.now()
    , HASH = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
  self.timeout(30000);

  let n = 0;
  const col = () => self.instance.ctx.store.collection(self.instance.env.profile_collection);
  const v1 = method => self.instance[method]('/api/v1/profile/', self.jwt.all);
  const v3 = (method, path = '') => self.instance[method]('/api/v3/profile' + path, self.jwt.all);

  function named (basal) {
    const one = { dia: 4, timezone: 'UTC', units: 'mg/dl' };
    NAMES.forEach(name => { one[name] = [row('00:00', 0, 5)]; });
    if (basal) one.basal = basal;
    return one;
  }

  function profile (basal, fields) {
    n += 1;
    const at = Date.now() - 3600000 - n * 1000;
    return { defaultProfile: 'Default', startDate: new Date(at).toISOString(), date: at, app: 'test', units: 'mg/dl'
      , enteredBy: TAG, notes: TAG + '-' + n, store: { Default: named(basal) }, ...fields };
  }

  const stored = sent => col().find({ notes: sent.notes }).toArray();

  async function seed (basal, fields) {
    const doc = profile(basal, { identifier: crypto.randomUUID(), srvCreated: 1557000000000, srvModified: 1557000000000, ...fields });
    const { insertedId } = await col().insertOne({ ...plain(doc) });
    return { ...doc, _id: String(insertedId) };
  }

  function emit (event, data) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no reply to ' + event)), 5000);
      self.socket.emit(event, { collection: 'profile', ...data }, reply => { clearTimeout(timer); resolve(reply); });
    });
  }

  before(async () => {
    self.instance = await require('./fixtures/api3/instance').create({ useHttps: false });
    const auth = await require('./fixtures/api3/authSubject')(self.instance.ctx.authorization.storage, ['all'], self.instance.app);
    self.jwt = auth.jwt;
    self.instance.app.use('/api/v1', require('../lib/api')(self.instance.env, self.instance.ctx));
    self.socket = require('socket.io-client')(self.instance.baseUrl, { transports: ['websocket'], reconnection: false });
    await new Promise((resolve, reject) => {
      self.socket.on('connect', () => self.socket.emit('authorize', { client: 'test', secret: HASH }
        , reply => reply && reply.write ? resolve() : reject(new Error('socket not authorized'))));
      self.socket.on('connect_error', reject);
    });
  });

  after(async () => {
    if (self.socket) self.socket.close();
    await col().deleteMany({ enteredBy: TAG });
    self.instance.ctx.bus.teardown();
  });

  // What each transport does with one whole record: the stored record, or the refusal's text.
  const answer = (res, ok = [200, 201]) => ok.includes(res.status) ? null : (res.status.should.equal(400), res.body.message);
  const slot = reply => reply[0].refused ? (reply[0].refused.status.should.equal(400), reply[0].refused.message) : null;
  const transports = {
    'v1 POST': async doc => answer(await v1('post').send(doc)),
    'v1 PUT': async doc => {
      const kept = await seed(undefined, { notes: doc.notes });
      return answer(await v1('put').send({ ...doc, _id: kept._id }));
    },
    'v1 POST of a stored _id': async doc => {
      const kept = await seed(undefined, { notes: doc.notes });
      return answer(await v1('post').send({ ...doc, _id: kept._id }));
    },
    'v3 POST': async doc => answer(await v3('post').send(doc)),
    'v3 PUT': async doc => {
      const kept = profile(undefined, { notes: doc.notes, date: doc.date, identifier: crypto.randomUUID() });
      await v3('post').send(kept).expect(201);
      return answer(await v3('put', '/' + kept.identifier).send(doc));
    },
    'v3 PATCH': async doc => {
      const kept = await seed(undefined, { notes: doc.notes });
      return answer(await v3('patch', '/' + kept.identifier).send({ store: doc.store }));
    },
    'socket dbAdd': async doc => slot(await emit('dbAdd', { data: doc })),
    'socket dbUpdate': async doc => {
      const kept = await seed(undefined, { notes: doc.notes });
      const reply = await emit('dbUpdate', { _id: kept._id, data: { store: doc.store } });
      return Array.isArray(reply) ? slot(reply) : null;
    }
  };

  for (const [name, write] of Object.entries(transports)) {
    it(name + ': text decides, seconds fill in, and both are stored equal', async () => {
      const doc = profile([row('00:00', 0, 0.5), row('6:00', 32400, 0.6), { value: 0.7, timeAsSeconds: '32400' }
        , { time: '10:30', value: 0.8 }, { time: 11, timeAsSeconds: 39600, value: 0.9, extra: 'kept' }]);
      assert.equal(await write(doc), null);
      const [now, ...others] = await stored(doc);
      assert.equal(others.length, 0);
      now.store.Default.basal.should.eql([row('00:00', 0, 0.5), row('06:00', 21600, 0.6), row('09:00', 32400, 0.7)
        , row('10:30', 37800, 0.8), { ...row('11:00', 39600, 0.9), extra: 'kept' }]);
    });

    it(name + ': an entry without a readable start refuses the record, naming it', async () => {
      const doc = profile([row('00:00', 0), row('6:00', 0), row(7, undefined)]);
      (await write(doc)).should.match(/store\.Default\.basal\[2\] needs a start/);
      const now = await stored(doc);
      if (now.length) now[0].store.should.eql({ Default: named() });
    });

    it(name + ': a well-formed profile is stored as sent, field order included', async () => {
      const doc = profile([{ value: 0.5, time: '00:00', timeAsSeconds: 0 }, { timeAsSeconds: 21600, time: '06:00', value: 0.6 }]);
      assert.equal(await write(doc), null);
      assert.equal(JSON.stringify((await stored(doc))[0].store), JSON.stringify(doc.store));
    });
  }

  it('batches: only the unreadable record is refused, on v1 POST and dbAdd', async () => {
    for (const send of [async docs => (await v1('post').send(docs).expect(200)).body, docs => emit('dbAdd', { data: docs })]) {
      const good = profile([row('6:00', 0)]), bad = profile([row('6:00 PM', undefined)]);
      const reply = (await send([bad, good])).flat();
      reply[0].refused.rules.should.eql([{ rule: 'clinical-field', field: 'store.Default.basal[0]' }]);
      reply[0].store.Default.basal[0].time.should.equal('6:00 PM');
      starts((await stored(good))[0].store.Default.basal).should.eql([['06:00', 21600]]);
      (await stored(bad)).should.eql([]);
    }
  });

  it('an unchanged re-send writes nothing, also when the text form was corrected', async () => {
    const doc = profile([row('00:00', 0), row('6:00', 0)], { _id: String(new ObjectId()) });
    await v1('post').send(doc).expect(200);
    const before = plain(await stored(doc));
    starts(before[0].store.Default.basal).should.eql([['00:00', 0], ['06:00', 21600]]);
    await v1('post').send(doc).expect(200);
    plain(await stored(doc)).should.eql(before);
  });

  it('the editor: moving a row stores its new start in both fields, and the profile reads back', async () => {
    const kept = await seed([row('00:00', 0, 0.6), row('09:00', 32400, 1.1)]);
    const saved = editorSave(kept, $ => {
      $('#pe_date').val('2026-12-01');
      $('#pe_time').val('00:00');
      $('#pe_basal_from_1').val('06:00').trigger('change');
    });
    saved.store.Default.basal[1].should.eql(row('06:00', 32400, 1.1)); // what the editor sends
    await v1('put').send(saved).expect(200);

    const { body } = await v1('get').query({ count: 100 }).expect(200);
    const back = body.find(doc => doc._id === kept._id);
    starts(back.store.Default.basal).should.eql([['00:00', 0], ['06:00', 21600]]);
    const reader = require('../lib/profilefunctions')([back], { moment });
    reader.getBasal(Date.parse('2026-12-02T07:00:00Z')).should.equal(1.1);
  });

  it('dotted updates that carry a schedule, an entry or both time fields are kept in sync', async () => {
    const wrong = () => row('6:00', 0, 2), right = row('06:00', 21600, 2);
    for (const [data, read] of [
      [{ 'store.Default': named([wrong()]) }, doc => doc.store.Default.basal[0]]
      , [{ 'store.Default.sens': [wrong()] }, doc => doc.store.Default.sens[0]]
      , [{ 'store.Default.basal.1': wrong() }, doc => doc.store.Default.basal[1]]
      , [{ 'store.Default.basal.0.time': '6:00', 'store.Default.basal.0.timeAsSeconds': 0
        , 'store.Default.basal.0.value': 2 }, doc => doc.store.Default.basal[0]]
    ]) {
      const kept = await seed();
      (await emit('dbUpdate', { _id: kept._id, data })).should.eql({ result: 'success' });
      read((await stored(kept))[0]).should.eql(right);
    }
    const kept = await seed();
    (await emit('dbUpdate', { _id: kept._id, data: { 'store.Default.basal.0.value': 3 } })).should.eql({ result: 'success' });
    (await stored(kept))[0].store.Default.basal.should.eql([row('00:00', 0, 3)]);
  });

  it('a dotted update of one time field, or of an unreadable entry, is refused', async () => {
    for (const data of [{ 'store.Default.basal.0.time': '06:00' }, { 'store.Default.basal.0.timeAsSeconds': 21600 }
      , { 'basal.0.time': '06:00' }, { 'store.Default.basal.0': { value: 2 } }, { 'store.Default.basal': [row(6)] }]) {
      const kept = await seed();
      slot(await emit('dbUpdate', { _id: kept._id, data })).should.match(/needs a start/);
      const res = await v3('patch', '/' + kept.identifier).send(data);
      res.status.should.equal(400);
      plain((await stored(kept))[0]).should.eql(plain(kept));
    }
  });

  it('the older layout without store: same rule at the top level', async () => {
    const old = fields => { const doc = profile(undefined, fields); delete doc.store; return doc; };
    const doc = old({ basal: [row('6:00', 0)], target_low: 100 });
    await v1('post').send(doc).expect(200);
    const [now] = await stored(doc);
    now.basal.should.eql([row('06:00', 21600)]);
    now.target_low.should.equal(100);
    answer(await v1('post').send(old({ sens: [row(6)] }))).should.match(/ sens\[0\] needs a start/);
  });

  it('the rule: which texts and seconds are a start, and agreement with timeStringToSeconds', () => {
    const start = (time, timeAsSeconds) => {
      const doc = { store: { A: { basal: [row(time, timeAsSeconds)] } } };
      const before = plain(doc);
      if (normalize(doc, 'profile').length) { plain(doc).should.eql(before); return 'refused'; }
      return starts(doc.store.A.basal)[0];
    };
    for (const text of ['9:00', '09:00', '09:00:00', '09:00:30', '0:05', '9:5', '23:59']) {
      start(text, 60)[1].should.equal(profilefunctions.timeStringToSeconds(text), text);
    }
    for (const text of [' 09:00 ', '\u0660\u0669:\u0660\u0660', '\u06f0\u06f9:\u06f0\u06f0']) start(text, 60).should.eql(['09:00', 32400]);
    for (const text of [undefined, null, '', 9, 32400, '9', '6:00 PM', '24:00', '09:60', '-1:00', 'noon', {}]) {
      start(text, 21600).should.eql(['06:00', 21600]);
      start(text).should.equal('refused');
    }
    start(null, 0).should.eql(['00:00', 0]);
    start(null, 86340).should.eql(['23:59', 86340]);
    for (const seconds of [86400, -60, 21601, 21600.5, '', 'x', true, null, {}]) start(null, seconds).should.equal('refused');
    normalize({ store: { A: { basal: [null] } } }, 'profile').length.should.equal(1);
    normalize({ store: { A: { basal: 1, sens: null }, B: null } }, 'profile').should.eql([]);
  });

  it('an entry already in sync is stored as sent, seconds in decimal text included', () => {
    // oref0-upload-profile sends the seconds as text and compares what it reads
    // back strictly: a rewritten entry would make it upload again on every run.
    const doc = { store: { Default: { basal: [row('00:00', '0'), row('06:30', '23400'), row('6:30', '23400')] } } };
    normalize(doc, 'profile', { api1: true }).should.eql([]);
    assert.deepStrictEqual(starts(doc.store.Default.basal), [['00:00', '0'], ['06:30', '23400'], ['06:30', 23400]]);
  });

  it('archive and restore keep the stored times, and other collections are not read', () => {
    for (const [collection, options] of [['profile', { transfer: true }], ['treatments', {}]]) {
      const doc = { store: { A: { basal: [row(7), row('6:00', 0)] } } }, before = structuredClone(doc);
      normalize(doc, collection, options).should.eql([]);
      doc.should.eql(before);
    }
  });
});
