'use strict';

var request = require('supertest');
var bootevent = require('../lib/server/bootevent');
var language = require('../lib/language')();

require('should');

const shape = require('./support/shape');

const FIVE_MINUTES = 1000 * 60 * 5;
const DEFAULT_WINDOW = 4 * 24 * 60 * 60 * 1000;  // lib/server/query.js: TWO_DAYS * 2

// What a count asks of the stored shape: documents whose `field` is at or
// after the start of the default four-day window, as of any moment between the
// request's first and last millisecond (a window edge moves with the clock).
function inWindow (docs, field, from, to) {
  const at = d => typeof d[field] === 'number' ? d[field] : Date.parse(d[field]);
  return [to, from].map(t => docs.filter(d => at(d) >= t - DEFAULT_WINDOW).length);
}

// `GET /api/v1/count/:storage/where` must count the same documents that
// `GET /api/v1/:storage` would list.  The two paths build their filter from the
// same query string, so a difference between them is always a defect.
describe('Count REST api', function ( ) {
  var entries = require('../lib/api/entries/');
  var self = this;

  this.timeout(10000);

  before(function (done) {
    delete process.env.API_SECRET;
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')( );
    self.env.settings.authDefaultRoles = 'readable';
    self.wares = require('../lib/middleware/')(self.env);
    self.app = require('express')( );
    require('../lib/middleware/configure-request')(self.app);
    self.app.enable('api');
    bootevent(self.env, language).boot(function booted (ctx) {
      self.app.use('/', entries(self.app, self.wares, ctx, self.env));
      self.archive = require('../lib/server/entries')(self.env, ctx);
      self.treatments = ctx.treatments;
      self.ctx = ctx;
      done();
    });
  });

  // Files that run earlier can leave recent entries and treatments, which
  // these counts would include; start each test from empty collections.
  beforeEach(async function () {
    await self.archive( ).deleteMany({ });
    await self.treatments( ).deleteMany({ });
  });

  // Five days of an uninterrupted site, loaded as of now: the four-day window
  // the default count applies cuts through it.
  beforeEach(async function () {
    self.docs = await shape.load(self.ctx, 'days-of-history');
  });

  // The shape also writes device statuses and a profile; clear every collection
  // it wrote, or later files (shuffled after this one) read five days of statuses.
  async function clearShape () {
    await self.archive( ).deleteMany({ });
    await self.treatments( ).deleteMany({ });
    await self.ctx.devicestatus( ).deleteMany({ });
    await self.ctx.profile( ).deleteMany({ });
  }

  afterEach(clearShape);

  after(clearShape);

  function countOf (body) {
    return body && body.length ? body[0].count : 0;
  }

  it('counts the recent entries the list endpoint returns', function (done) {
    var from = Date.now();
    request(self.app)
      .get('/count/entries/where')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        var range = inWindow(self.docs.entries, 'date', from, Date.now());
        range[0].should.be.above(0);
        countOf(res.body).should.be.within(range[0], range[1]);
        countOf(res.body).should.be.below(shape.counts('days-of-history').entries);
        done();
      });
  });

  it('agrees with the list endpoint over the same query', function (done) {
    var since = Date.now() - FIVE_MINUTES * 10;  // the newest cycles of the shape
    request(self.app)
      .get('/entries.json?count=1000&find[date][$gte]=' + since)
      .expect(200)
      .end(function (err, listed) {
        if (err) return done(err);
        listed.body.length.should.be.above(0);
        request(self.app)
          .get('/count/entries/where?find[date][$gte]=' + since)
          .expect(200)
          .end(function (err2, counted) {
            if (err2) return done(err2);
            countOf(counted.body).should.equal(listed.body.length);
            done();
          });
      });
  });

  it('counts treatments against the date field treatments are stored with', function (done) {
    // treatments are bounded on `created_at`, not on `date`.
    var from = Date.now();
    request(self.app)
      .get('/count/treatments/where')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        var range = inWindow(self.docs.treatments, 'created_at', from, Date.now());
        range[0].should.be.above(0);
        countOf(res.body).should.be.within(range[0], range[1]);
        done();
      });
  });

  it('does not write the filter it built to stdout', function (done) {
    // A filter can carry values a deployment would rather not have in its logs.
    var logged = [];
    var realLog = console.log;
    console.log = function () { logged.push(Array.prototype.slice.call(arguments)); };

    request(self.app)
      .get('/count/entries/where?find[date][$gte]=0')
      .expect(200)
      .end(function (err) {
        console.log = realLog;
        if (err) return done(err);
        JSON.stringify(logged).should.not.match(/\$match query|AGGREGATE/);
        done();
      });
  });

  it('counts entries older than the default window when asked for them', function (done) {
    // An explicit lower bound replaces the implicit four-day window; the bound
    // has to be injected as the epoch number `entries.date` is stored as.
    request(self.app)
      .get('/count/entries/where?find[date][$gte]=0')
      .expect(200)
      .end(function (err, res) {
        if (err) return done(err);
        countOf(res.body).should.equal(shape.counts('days-of-history').entries);
        done();
      });
  });
});
