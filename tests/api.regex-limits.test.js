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

  describe('a pattern stopped at the time limit', function () {
    before(function () { process.env.MONGO_USER_REGEX_MAX_TIME_MS = '1'; });
    after(function () { delete process.env.MONGO_USER_REGEX_MAX_TIME_MS; });

    it('is one the length limit and the check both allow', function () {
      process.env[safeRegex.REFUSE_UNSAFE_ENV] = 'true';
      try {
        safeRegex.validate(timed).should.equal(timed);
      } finally {
        delete process.env[safeRegex.REFUSE_UNSAFE_ENV];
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

  describe('with the default time limit', function () {
    it('answers the same query with its results', async function () {
      should.not.exist(process.env.MONGO_USER_REGEX_MAX_TIME_MS);
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': timed, count: DOCS }).expect(200);
      res.body.length.should.equal(DOCS);
    });
  });
});
