'use strict';

const should = require('should');

// The regular-expression guards, end to end on API v1 and v3: a pattern the
// validator refuses answers 400, and a pattern it allows that MongoDB stops at
// the time limit answers 503. Neither answer carries the driver's error text.
//
// The time-limit cases use a pattern the validator lets through (runs of
// sequential quantifiers) over a few short documents, with the limit lowered
// to 1 ms for this file, so mongod only has to spend a few milliseconds.
describe('regular-expression query limits', function () {
  this.timeout(20000);
  const self = this
    , instance = require('./fixtures/api3/instance')
    , authSubject = require('./fixtures/api3/authSubject')
    , utils = require('./fixtures/api3/utils')
    , safeRegex = require('../lib/server/safe-regex')
    , shapes = require('./lib/regex-shapes')
    ;

  const apiSecretHash = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
  const DOCS = 20;

  const refused = shapes.repeatedGroup('x');
  const timed = shapes.optionalRun('a', 6, 'b');
  const slowText = shapes.textRun('a', 24, 'cb');
  const tooLong = shapes.overLength(safeRegex.MAX_PATTERN_LENGTH);
  const LENGTH_MESSAGE = 'Regular expression exceeds ' + safeRegex.MAX_PATTERN_LENGTH + ' characters';
  const HEURISTIC_MESSAGE = 'Regular expression may cause excessive backtracking';

  function screenPatterns (enabled) {
    const name = safeRegex.REFUSE_UNSAFE_ENV;
    let saved;
    before(function () {
      saved = process.env[name];
      process.env[name] = String(enabled);
    });
    after(function () {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
  }

  function noDriverText (body) {
    const text = JSON.stringify(body);
    text.should.not.match(/MaxTimeMS|exceeded|operation|Mongo/i);
  }

  before(async function () {
    const saved = process.env.API3_REGEX_EXTRA_FIELDS;
    try {
      process.env.API3_REGEX_EXTRA_FIELDS = 'entries.vendor.model';
      self.instance = await instance.create({});
    } finally {
      if (saved === undefined) delete process.env.API3_REGEX_EXTRA_FIELDS;
      else process.env.API3_REGEX_EXTRA_FIELDS = saved;
    }
    self.env = self.instance.env;
    self.ctx = self.instance.ctx;
    self.instance.app.use('/api/v1', require('../lib/api/')(self.env, self.ctx));

    const auth = await authSubject(self.ctx.authorization.storage, ['read', 'all'], self.instance.app);
    self.jwt = auth.jwt;

    const now = Date.now();
    const docs = [];
    for (let i = 0; i < DOCS; i++) {
      docs.push({ type: 'sgv', sgv: 100 + i, date: now - i * 60000
        , dateString: new Date(now - i * 60000).toISOString(), notes: slowText
        , device: i === 0 ? 'Sensor-A' : 'Meter-C', vendor: { model: 'Extra' } });
    }
    await self.ctx.store.collection(self.env.entries_collection).insertMany(docs);
  });

  after(async function () {
    delete process.env.MONGO_USER_REGEX_MAX_TIME_MS;
    await utils.storageClear(self.ctx);
    self.ctx.bus.teardown();
  });

  function v1 (path) {
    return self.instance.get('/api/v1' + path).set('api-secret', apiSecretHash);
  }

  describe('a pattern over the length limit', function () {
    it('answers 400 on API v1 entries', async function () {
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': tooLong }).expect(400);
      res.body.message.should.equal(LENGTH_MESSAGE);
    });

    it('answers 400 on the API v1 treatments shorthand', async function () {
      const res = await v1('/treatments.json').query({ 'find[notes]': '/' + tooLong + '/i' }).expect(400);
      res.body.message.should.equal(LENGTH_MESSAGE);
    });

    ['/devicestatus.json', '/activity.json', '/profiles.json'].forEach(function (path) {
      it('answers 400 on API v1 ' + path, async function () {
        const res = await v1(path).query({ 'find[notes][$regex]': tooLong }).expect(400);
        res.body.message.should.equal(LENGTH_MESSAGE);
      });
    });

    it('answers 400 on API v1 count', async function () {
      const res = await v1('/count/entries/where.json').query({ 'find[notes][$regex]': tooLong }).expect(400);
      res.body.message.should.equal(LENGTH_MESSAGE);
    });

    it('answers 400 on API v1 /times instead of an error page', async function () {
      const res = await v1('/times/2014-07/' + tooLong + '.json').expect(400);
      res.body.message.should.equal(LENGTH_MESSAGE);
    });

    it('answers 400 on API v3 search', async function () {
      const res = await self.instance.get('/api/v3/entries', self.jwt.read)
        .query({ 'notes$re': tooLong }).expect(400);
      res.body.message.should.equal(LENGTH_MESSAGE);
    });
  });

  describe('caller patterns with the default configuration', function () {
    it('refuses complex patterns on v1, shorthand, count and both v3 search forms', async function () {
      await v1('/entries.json').query({ 'find[notes][$regex]': refused }).expect(400);
      await v1('/treatments.json').query({ 'find[notes]': '/' + refused + '/i' }).expect(400);
      await v1('/count/entries/where.json').query({ 'find[notes][$regex]': refused }).expect(400);
      for (const q of [{ 'notes$re': refused }, { filter_parameters: 'notes$re=' + refused }]) {
        const res = await self.instance.get('/api/v3/entries', self.jwt.read).query(q).expect(400);
        res.body.message.should.equal(HEURISTIC_MESSAGE);
      }
    });

    it('keeps equivalent letter filters working on v1 and v3', async function () {
      for (const pattern of ['^([A-Z]|[a-z])+[/-][AB]$', '^[A-Za-z]+[/-][AB]$']) {
        const v1res = await v1('/entries.json').query({ 'find[device][$regex]': pattern }).expect(200);
        const v3res = await self.instance.get('/api/v3/entries', self.jwt.read)
          .query({ 'device$re': pattern }).expect(200);
        v1res.body.map(doc => doc.device).should.eql(['Sensor-A']);
        v3res.body.result.map(doc => doc.device).should.eql(['Sensor-A']);
      }
    });

    it('supports the case-insensitive character class in the upgrade guide', async function checkClass () {
      const query = { 'find[device][$options]': 'i', count: DOCS };
      await v1('/entries.json').query({ ...query, 'find[device][$regex]': '^(s|m)+' }).expect(400);
      const res = await v1('/entries.json').query({ ...query, 'find[device][$regex]': '^[sm]+' }).expect(200);
      res.body.length.should.equal(DOCS);
    });

    it('checks the v3 collection, field and operand without changing equality searches', async function () {
      const entries = () => self.instance.get('/api/v3/entries', self.jwt.read);
      for (const query of [{ 'eventType$re': 'Temp.*' }, { 'sgv$re': '1' }, { 'device$re': ['a', 'b'] },
        { 'device$re': '[' }, { filter_parameters: 'vendor.other$re=Extra' }, { filter_parameters: 'device$re' }]) {
        await entries().query(query).expect(400);
      }
      await entries().query({ 'vendor.other$eq': 'Extra' }).expect(200);
      for (const q of [{ 'vendor.model$re': 'Extra' }, { filter_parameters: 'vendor.model$re=Extra' }]) {
        const res = await entries().query({ ...q, 'sort$desc': 'date' }).expect(200);
        res.body.result[0].device.should.equal('Sensor-A');
        await self.instance.get('/api/v3/treatments', self.jwt.read).query(q).expect(400);
      }
      await self.instance.get('/api/v3/treatments', self.jwt.read).query({ 'eventType$re': 'Temp.*' }).expect(200);
    });
  });

  describe('sequential unbounded quantifiers', function () {
    const LIMIT = safeRegex.MAX_UNBOUNDED_QUANTIFIERS;
    const accepted = [
      '^Correction'
      , '^2017-11.*T[0-9]*'
      , '^[sm]+'
      , 'Temp.*'
      , 'a.*b.*c'
      , '.*'.repeat(LIMIT) + '[!#]'
      , 'a{1,50}b{1,50}c{1,50}d{1,50}e{1,50}'
      , 'x{2,}y.*z'
      , '.{0,99}'.repeat(LIMIT + 1) + '[!#]'
      , 'a{1,50}b{1,99}'.repeat(5)
    ];
    const refusedPatterns = [
      '.*'.repeat(LIMIT + 1) + '[!#]'
      , '.*'.repeat(8) + '[!#]'
      , 'a+b+c+d+e'
      , '[a-z]*[0-9]*[a-z]*[0-9]*x'
      , '.{0,}'.repeat(LIMIT + 1) + '[!#]'
      , 'a{1000}'.repeat(1) + '.*.*.*'
      , '.{0,100}'.repeat(LIMIT + 1) + '[!#]'
    ];

    it('validate accepts and refuses by the table', function () {
      for (const p of accepted) safeRegex.validate(p).should.equal(p);
      for (const p of refusedPatterns) (() => safeRegex.validate(p)).should.throw(HEURISTIC_MESSAGE, { code: 'UNSAFE_REGEX' });
    });

    it('answers 400 over API v1 (entries, count) and API v3 for the refused class, 200 for the accepted', async function () {
      for (const p of refusedPatterns.slice(0, 3)) {
        await v1('/entries.json').query({ 'find[device][$regex]': p }).expect(400);
        await v1('/count/entries/where.json').query({ 'find[device][$regex]': p }).expect(400);
        await self.instance.get('/api/v3/entries', self.jwt.read).query({ 'device$re': p }).expect(400);
      }
      for (const p of accepted.slice(0, 6)) {
        await v1('/entries.json').query({ 'find[device][$regex]': p }).expect(200);
      }
    });
  });

  describe('with screening explicitly disabled', function () {
    screenPatterns(false);
    it('lets a caller-written pattern through to the time limit', async function () {
      await v1('/entries.json').query({ 'find[notes][$regex]': refused }).expect(200);
      await self.instance.get('/api/v3/entries', self.jwt.read)
        .query({ 'notes$re': refused }).expect(200);
    });
  });

  describe('with QUERY_REGEX_REFUSE_UNSAFE=true, a caller-written pattern the check refuses', function () {
    screenPatterns(true);

    it('answers 400 on API v1 entries', async function () {
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': refused }).expect(400);
      res.body.message.should.equal(HEURISTIC_MESSAGE);
    });

    it('answers 400 on the API v1 treatments shorthand', async function () {
      const res = await v1('/treatments.json').query({ 'find[notes]': '/' + refused + '/i' }).expect(400);
      res.body.message.should.equal(HEURISTIC_MESSAGE);
    });

    ['/devicestatus.json', '/activity.json', '/profiles.json'].forEach(function (path) {
      it('answers 400 on API v1 ' + path, async function () {
        const res = await v1(path).query({ 'find[notes][$regex]': refused }).expect(400);
        res.body.message.should.equal(HEURISTIC_MESSAGE);
      });
    });

    it('answers 400 on API v1 count', async function () {
      const res = await v1('/count/entries/where.json').query({ 'find[notes][$regex]': refused }).expect(400);
      res.body.message.should.equal(HEURISTIC_MESSAGE);
    });

    it('answers 400 on API v3 search', async function () {
      const res = await self.instance.get('/api/v3/entries', self.jwt.read)
        .query({ 'notes$re': refused }).expect(400);
      res.body.message.should.equal(HEURISTIC_MESSAGE);
    });

    it('does not apply to the patterns /times builds from its path', async function () {
      await v1('/times/2014-07/' + encodeURIComponent(refused) + '.json').expect(200);
    });
  });

  // The uses in "Get one day data out of Nightscout"
  // (https://gist.github.com/bewest/dbe590ab131edfdddd4d988d58c25930), and
  // the /times patterns the regex generator builds with groups, alternation
  // and `*`, keep working with the backtracking check off and on.
  [false, true].forEach(function (on) {
    describe('intended uses, with the backtracking check ' + (on ? 'on' : 'off'), function () {
      screenPatterns(on);

      function echoes (path, pattern) {
        it('/times/echo' + path + ' builds ' + pattern.length + ' pattern(s)', async function () {
          const res = await v1('/times/echo' + path + '?count=1000').expect(200);
          res.body.pattern.should.eql(pattern);
        });
      }

      echoes('/2017-/11-23.csv', ['.*11-23']);
      echoes('/2017-/11-{1-3}.csv', ['.*11-{1-3}']);
      echoes('/2017-/11-[1-3].csv', ['.*11-[1-3]']);
      echoes('/2017-/11-*T{20,22,23,24,00,01,02,03,04,05,06,07,08}.csv',
        ['20', '22', '23', '24', '00', '01', '02', '03', '04', '05', '06', '07', '08']
          .map(function (h) { return '.*11-*T' + h; }));
      echoes('/2017-11/T(20|22)*:.json', ['.*T(20|22)*:']);
      echoes('/2017-/(11|12)-*T(20|22)+.json', ['.*(11|12)-*T(20|22)+']);
      echoes('/2017-11-{01..03}/T(0[0-8]|2[0-3]).json',
        ['01', '02', '03'].map(function (d) { return '^2017-11-' + d + '.*T(0[0-8]|2[0-3])'; }));

      [
        '/times/2017-/11-23.json?count=1000'
        , '/times/2017-11-23.json?count=1000'
        , '/times/2017-11/T(20|22)*:.json?count=1000'
        , '/times/2017-/(11|12)-*T(20|22)+.json?count=1000'
        , '/slice/entries/dateString/sgv/2017-11/T(20|22)*.json?count=1000'
        , '/treatments.json?count=1000&find[created_at][$gt]=2017-11-22Z&find[created_at][$lt]=2017-11-24'
        , '/devicestatus.json?count=1000&find[created_at][$gt]=2017-11-22Z&find[created_at][$lt]=2017-11-24'
      ].forEach(function (path) {
        it(path + ' answers 200 with JSON', async function () {
          const res = await v1(path).expect(200);
          res.body.should.be.an.Array();
        });
      });

      ['/times/2017-/11-23.csv?count=1000', '/times/2017-11-23.csv?count=1000'].forEach(function (path) {
        it(path + ' answers 200 with CSV', async function () {
          await v1(path).expect(200).expect('Content-Type', /text\/csv/);
        });
      });

      it('/echo/entries.json shows the date bounds as the query', async function () {
        const res = await v1('/echo/entries.json?count=1000&find[dateString][$lt]=2017-11-24Z&find[dateString][$gte]=2017-11-23Z').expect(200);
        res.body.query.dateString.should.eql({ $lt: '2017-11-24Z', $gte: '2017-11-23Z' });
      });

      it('/echo/treatments.json shows the date bounds as the query', async function () {
        const res = await v1('/echo/treatments.json?count=1000&find[created_at][$gt]=2017-11-22Z&find[created_at][$lt]=2017-11-24').expect(200);
        res.body.query.created_at.should.eql({ $gt: '2017-11-22T00:00:00.000Z', $lt: '2017-11-24T00:00:00.000Z' });
      });
    });
  });

  describe('caller regular-expression flags', function () {
    const FLAG_MESSAGE = 'Regular expression flag not supported';

    it('validate allows i and m and refuses any other flag', function () {
      for (const f of ['', 'i', 'm', 'im', 'mi']) safeRegex.validate('^Temp', f).should.equal('^Temp');
      for (const f of ['x', 'ix', 's', 'u', 'g', 'imx']) {
        (() => safeRegex.validate('^Temp', f)).should.throw(FLAG_MESSAGE, { code: 'UNSAFE_REGEX' });
      }
    });

    it('answers 400 for $options x on API v1 and 200 for i', async function () {
      const q = { 'find[device][$regex]': '^Sensor', count: DOCS };
      const res = await v1('/entries.json').query(Object.assign({ 'find[device][$options]': 'x' }, q)).expect(400);
      res.body.message.should.equal(FLAG_MESSAGE);
      await v1('/entries.json').query(Object.assign({ 'find[device][$options]': 'i' }, q)).expect(200);
    });

    it('answers 400 for the slash form with flag x on API v1 treatments', async function () {
      const res = await v1('/treatments.json').query({ 'find[notes]': '/^a/x' }).expect(400);
      res.body.message.should.equal(FLAG_MESSAGE);
      await v1('/treatments.json').query({ 'find[notes]': '/^a/i' }).expect(200);
    });
  });

  // The time limit is the control; the screen is defence. These cases opt out
  // of the screen so the time limit is what stops the query.
  describe('a pattern stopped at the time limit', function () {
    screenPatterns(false);
    before(function () { process.env.MONGO_USER_REGEX_MAX_TIME_MS = '1'; });
    after(function () { delete process.env.MONGO_USER_REGEX_MAX_TIME_MS; });

    it('is one the length limit allows and the unbounded-quantifier limit refuses', function () {
      const name = safeRegex.REFUSE_UNSAFE_ENV, saved = process.env[name];
      process.env[name] = 'true';
      try {
        (() => safeRegex.validate(timed)).should.throw(HEURISTIC_MESSAGE);
      } finally {
        process.env[name] = saved;
      }
    });

    it('answers 503 on API v1 entries', async function () {
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': timed, count: DOCS }).expect(503);
      res.body.should.eql({ status: 503, message: 'Query took too long' });
      noDriverText(res.body);
    });

    it('answers 503 on API v1 count', async function () {
      const res = await v1('/count/entries/where.json').query({ 'find[notes][$regex]': timed }).expect(503);
      res.body.should.eql({ status: 503, message: 'Query took too long' });
      noDriverText(res.body);
    });

    it('answers 503 on API v3 search', async function () {
      const res = await self.instance.get('/api/v3/entries', self.jwt.read)
        .query({ 'notes$re': timed }).expect(503);
      res.body.status.should.equal(503);
      res.body.message.should.equal('Query took too long');
      noDriverText(res.body);
    });
  });

  // At most MONGO_USER_REGEX_MAX_CONCURRENT caller-regex queries run at once;
  // the next is answered 503 with Retry-After at once. A slot is held by a
  // read still running, so the test holds slots with reads stopped by a slow
  // stub of the slot's work rather than by timing the database.
  describe('the concurrency limit on caller-regex queries', function () {
    screenPatterns(false);
    before(function () { process.env.MONGO_USER_REGEX_MAX_CONCURRENT = '2'; });
    after(function () { delete process.env.MONGO_USER_REGEX_MAX_CONCURRENT; });

    function hold (query) {
      let release;
      const held = safeRegex.withRegexSlot(query, () => new Promise(resolve => { release = resolve; }));
      return { held, release: () => release() };
    }
    const query = { notes: { $regex: '^a' } };

    it('refuses the query past the limit at once and frees the slot when one finishes', async function () {
      const a = hold(query), b = hold(query);
      const start = Date.now();
      await safeRegex.withRegexSlot(query, async () => 'ran').should.be.rejectedWith({ code: 'REGEX_BUSY' });
      (Date.now() - start).should.be.below(100);
      a.release(); await a.held;
      (await safeRegex.withRegexSlot(query, async () => 'ran')).should.equal('ran');
      b.release(); await b.held;
    });

    it('never limits a plain query', async function () {
      const a = hold(query), b = hold(query);
      (await safeRegex.withRegexSlot({ device: 'x' }, async () => 'ran')).should.equal('ran');
      a.release(); b.release(); await Promise.all([a.held, b.held]);
    });

    it('answers 503 with Retry-After on API v1 and API v3 while the slots are held', async function () {
      const a = hold(query), b = hold(query);
      try {
        let res = await v1('/entries.json').query({ 'find[device][$regex]': '^Sensor', count: DOCS }).expect(503);
        res.headers['retry-after'].should.equal('1');
        res.body.status.should.equal(503);
        res = await v1('/count/entries/where.json').query({ 'find[device][$regex]': '^Sensor' }).expect(503);
        res.headers['retry-after'].should.equal('1');
        res = await self.instance.get('/api/v3/entries', self.jwt.read).query({ 'device$re': '^Sensor' }).expect(503);
        res.headers['retry-after'].should.equal('1');
        await v1('/entries.json').query({ count: 1 }).expect(200);
      } finally {
        a.release(); b.release(); await Promise.all([a.held, b.held]);
      }
      await v1('/entries.json').query({ 'find[device][$regex]': '^Sensor', count: DOCS }).expect(200);
    });
  });

  // A DELETE by query resolves the records it will remove with a read of its
  // own, so a caller regex there has the same screen, time limit and
  // concurrency limit as a read. Each case checks that nothing was deleted.
  describe('a caller regex on a DELETE', function () {
    screenPatterns(false);
    const RESOLVE_CAP = require('../lib/storage/write-limits').RESOLVE_CAP;
    const COLLECTIONS = { entries: 'entries_collection', treatments: 'treatments_collection'
      , devicestatus: 'devicestatus_collection' };

    function v1del (path) {
      return self.instance.delete('/api/v1' + path).set('api-secret', apiSecretHash);
    }
    function field (name) { return { 'find[notes][$regex]': name }; }
    function stored (name) { return self.ctx.store.collection(self.env[COLLECTIONS[name]]); }

    before(async function () {
      const now = Date.now();
      const rows = [];
      for (let i = 0; i < DOCS; i++) {
        rows.push({ created_at: new Date(now - i * 60000).toISOString(), notes: slowText, eventType: 'Note'
          , device: 'Meter-C' });
      }
      await stored('treatments').insertMany(rows.map(r => Object.assign({ }, r)));
      await stored('devicestatus').insertMany(rows.map(r => Object.assign({ }, r)));
    });

    Object.keys(COLLECTIONS).forEach(function (name) {
      describe('on /api/v1/' + name, function () {
        before(function () { process.env.MONGO_USER_REGEX_MAX_TIME_MS = '1'; });
        after(function () { delete process.env.MONGO_USER_REGEX_MAX_TIME_MS; });

        it('is stopped at the time limit with 503 and deletes nothing', async function () {
          const before = await stored(name).countDocuments({ notes: slowText });
          before.should.be.above(0);
          const res = await v1del('/' + name + '/').query(field(timed)).expect(503);
          res.body.should.eql({ status: 503, message: 'Query took too long' });
          noDriverText(res.body);
          (await stored(name).countDocuments({ notes: slowText })).should.equal(before);
        });
      });

      it('on /api/v1/' + name + ' is refused with 503 and Retry-After while the slots are held', async function () {
        const query = { notes: { $regex: '^a' } };
        process.env.MONGO_USER_REGEX_MAX_CONCURRENT = '1';
        let release;
        const held = safeRegex.withRegexSlot(query, () => new Promise(resolve => { release = resolve; }));
        try {
          const before = await stored(name).countDocuments({ notes: slowText });
          const res = await v1del('/' + name + '/').query(field('^' + slowText.slice(0, 4))).expect(503);
          res.headers['retry-after'].should.equal('1');
          (await stored(name).countDocuments({ notes: slowText })).should.equal(before);
        } finally {
          release(); await held;
          delete process.env.MONGO_USER_REGEX_MAX_CONCURRENT;
        }
      });

      it('on /api/v1/' + name + ' answers 400 for a pattern the screen refuses', async function () {
        const name2 = safeRegex.REFUSE_UNSAFE_ENV, saved = process.env[name2];
        process.env[name2] = 'true';
        try {
          await v1del('/' + name + '/').query(field(refused)).expect(400);
        } finally {
          process.env[name2] = saved;
        }
      });
    });

    describe('naming more than RESOLVE_CAP records', function () {
      const MANY = RESOLVE_CAP + 100;
      before(async function () {
        const now = Date.now();
        const rows = [];
        for (let i = 0; i < MANY; i++) {
          rows.push({ created_at: new Date(now - i * 1000).toISOString(), notes: 'bulk-' + slowText, eventType: 'Note' });
        }
        await stored('treatments').insertMany(rows);
      });

      it('is stopped at the time limit with 503 and deletes nothing', async function () {
        process.env.MONGO_USER_REGEX_MAX_TIME_MS = '1';
        try {
          await v1del('/treatments/').query(field('^bulk-' + timed)).expect(503);
        } finally {
          delete process.env.MONGO_USER_REGEX_MAX_TIME_MS;
        }
        (await stored('treatments').countDocuments({ notes: 'bulk-' + slowText })).should.equal(MANY);
      });

      it('deletes them all in batches of resolved _ids and reports the count', async function () {
        const proto = require('mongodb').Collection.prototype, original = proto.deleteMany, filters = [];
        proto.deleteMany = function (filter, ...rest) { filters.push(filter); return original.call(this, filter, ...rest); };
        let res;
        try {
          res = await v1del('/treatments/').query(field('^bulk-')).expect(200);
        } finally {
          proto.deleteMany = original;
        }
        res.body.deletedCount.should.equal(MANY);
        filters.length.should.equal(2);
        // no write carries the caller's pattern without the _ids it is limited to
        filters.forEach(f => JSON.stringify(f).should.match(/"_id":\{"\$in"/));
        (await stored('treatments').countDocuments({ notes: 'bulk-' + slowText })).should.equal(0);
      });
    });

    describe('with a pattern that names few records', function () {
      it('still deletes the records a plain pattern names', async function () {
        const res = await v1del('/treatments/').query(field('^a{24}cb$')).expect(200);
        res.body.deletedCount.should.equal(DOCS);
        (await stored('treatments').countDocuments({ notes: slowText })).should.equal(0);
      });
    });
  });

  describe('the reads a write makes for a caller regex', function () {
    const reads = require('../lib/server/storage-reads');
    function recorder () {
      const seen = [];
      return { seen, findFiltered: async (ast, opts) => { seen.push(opts); return [ ]; } };
    }

    it('carry the caller time limit and the slot (findOne and findAll)', async function () {
      process.env.MONGO_USER_REGEX_MAX_TIME_MS = '1234';
      try {
        const store = recorder();
        await reads.findOne(store, { notes: { $regex: '^a' } });
        await reads.findAll(store, { notes: { $regex: '^a' } });
        store.seen.map(o => o.maxTimeMS).should.eql([1234, 1234]);
        const plain = recorder();
        await reads.findOne(plain, { notes: 'a' });
        await reads.findAll(plain, { notes: 'a' });
        plain.seen.forEach(o => should.not.exist(o.maxTimeMS));
      } finally {
        delete process.env.MONGO_USER_REGEX_MAX_TIME_MS;
      }
      process.env.MONGO_USER_REGEX_MAX_CONCURRENT = '1';
      let release;
      const held = safeRegex.withRegexSlot({ a: { $regex: 'x' } }, () => new Promise(resolve => { release = resolve; }));
      try {
        await reads.findOne(recorder(), { notes: { $regex: '^a' } }).should.be.rejectedWith({ code: 'REGEX_BUSY' });
        await reads.findAll(recorder(), { notes: { $regex: '^a' } }).should.be.rejectedWith({ code: 'REGEX_BUSY' });
        await reads.findAll(recorder(), { notes: 'a' });
      } finally {
        release(); await held;
        delete process.env.MONGO_USER_REGEX_MAX_CONCURRENT;
      }
    });
  });

  describe('with the default time limit', function () {
    screenPatterns(false);
    it('answers the same query with its results', async function () {
      should.not.exist(process.env.MONGO_USER_REGEX_MAX_TIME_MS);
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': timed, count: DOCS }).expect(200);
      res.body.length.should.equal(DOCS);
    });
  });
});
