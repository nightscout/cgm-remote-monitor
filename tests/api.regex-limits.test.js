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

  // From tests/lib/regex-shapes.js: a repeated group, which the validator
  // refuses, and a run of optional terms, which it allows.
  const refused = shapes.repeatedGroup('x');
  const allowedButSlow = shapes.optionalRun('a', 6, 'b');
  const slowText = shapes.textRun('a', 24, 'cb');

  function noDriverText (body) {
    const text = JSON.stringify(body);
    text.should.not.match(/MaxTimeMS|exceeded|operation|Mongo/i);
  }

  before(async function () {
    self.instance = await instance.create({});
    self.env = self.instance.env;
    self.ctx = self.instance.ctx;
    self.instance.app.use('/api/v1', require('../lib/api/')(self.env, self.ctx));

    const auth = await authSubject(self.ctx.authorization.storage, ['read', 'all'], self.instance.app);
    self.jwt = auth.jwt;

    const now = Date.now();
    const docs = [];
    for (let i = 0; i < DOCS; i++) {
      docs.push({ type: 'sgv', sgv: 100 + i, date: now - i * 60000
        , dateString: new Date(now - i * 60000).toISOString(), notes: slowText });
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

  describe('a pattern the validator refuses', function () {
    it('answers 400 on API v1 entries', async function () {
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': refused }).expect(400);
      res.body.message.should.equal('Regular expression may cause excessive backtracking');
    });

    it('answers 400 on the API v1 treatments shorthand', async function () {
      const res = await v1('/treatments.json').query({ 'find[notes]': '/' + refused + '/i' }).expect(400);
      res.body.message.should.equal('Regular expression may cause excessive backtracking');
    });

    ['/devicestatus.json', '/activity.json', '/profiles.json'].forEach(function (path) {
      it('answers 400 on API v1 ' + path, async function () {
        const res = await v1(path).query({ 'find[notes][$regex]': refused }).expect(400);
        res.body.message.should.equal('Regular expression may cause excessive backtracking');
      });
    });

    it('answers 400 on API v1 count', async function () {
      const res = await v1('/count/entries/where.json').query({ 'find[notes][$regex]': refused }).expect(400);
      res.body.message.should.equal('Regular expression may cause excessive backtracking');
    });

    it('answers 400 on API v1 /times instead of an error page', async function () {
      const res = await v1('/times/2014-07/' + encodeURIComponent(refused) + '.json').expect(400);
      res.body.message.should.equal('Regular expression may cause excessive backtracking');
    });

    it('answers 400 on API v3 search', async function () {
      const res = await self.instance.get('/api/v3/entries', self.jwt.read)
        .query({ 'notes$re': refused }).expect(400);
      res.body.message.should.equal('Regular expression may cause excessive backtracking');
    });
  });

  describe('a pattern stopped at the time limit', function () {
    before(function () { process.env.MONGO_USER_REGEX_MAX_TIME_MS = '1'; });
    after(function () { delete process.env.MONGO_USER_REGEX_MAX_TIME_MS; });

    it('is one the validator allows', function () {
      safeRegex.validate(allowedButSlow).should.equal(allowedButSlow);
    });

    it('answers 503 on API v1 entries', async function () {
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': allowedButSlow, count: DOCS }).expect(503);
      res.body.should.eql({ status: 503, message: 'Query took too long' });
      noDriverText(res.body);
    });

    it('answers 503 on API v1 count', async function () {
      const res = await v1('/count/entries/where.json').query({ 'find[notes][$regex]': allowedButSlow }).expect(503);
      res.body.should.eql({ status: 503, message: 'Query took too long' });
      noDriverText(res.body);
    });

    it('answers 503 on API v3 search', async function () {
      const res = await self.instance.get('/api/v3/entries', self.jwt.read)
        .query({ 'notes$re': allowedButSlow }).expect(503);
      res.body.status.should.equal(503);
      res.body.message.should.equal('Query took too long');
      noDriverText(res.body);
    });
  });

  describe('with the default time limit', function () {
    it('answers the same query with its results', async function () {
      should.not.exist(process.env.MONGO_USER_REGEX_MAX_TIME_MS);
      const res = await v1('/entries.json').query({ 'find[notes][$regex]': allowedButSlow, count: DOCS }).expect(200);
      res.body.length.should.equal(DOCS);
    });
  });
});
