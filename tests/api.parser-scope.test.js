'use strict';

// Body parsers that serve one route are registered on that route, not on the
// app or router that every other route shares: a 100 KB parser in front of
// /api refuses uploads the routes behind it accept. Synthetic data only.

const request = require('supertest');
const should = require('should');
const language = require('../lib/language')();

const known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
const KB = 1024;

// Documents whose JSON is about `bytes` long.
function payload (bytes, base) {
  const docs = [];
  const each = 16 * KB;
  const count = Math.max(1, Math.round(bytes / each));
  for (let i = 0; i < count; i++) {
    docs.push(Object.assign({
      device: 'synthetic://parser-scope'
      , created_at: new Date(Date.UTC(2019, 0, 1, 0, 0, i)).toISOString()
      , padding: 'x'.repeat(each - 200)
    }, base));
  }
  return docs;
}

function cspReport (bytes) {
  return { 'csp-report': {
    'document-uri': 'https://synthetic.example/'
    , 'blocked-uri': 'https://blocked.example/x.js'
    , 'violated-directive': 'script-src'
    , 'script-sample': 'x'.repeat(bytes)
  } };
}

describe('Body parsers are scoped to their routes', function () {
  this.timeout(60000);
  const self = {};

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    const env = require('../lib/server/env')();
    env.settings.authDefaultRoles = 'denied';
    env.settings.enable = ['careportal', 'api'];
    env.insecureUseHttp = true;
    env.secureCsp = true;
    require('../lib/server/bootevent')(env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      self.app = require('../lib/server/app')(env, ctx);
      done();
    });
  });

  describe('on the shared v1 app (BF-242)', function () {
    [
      ['/api/v1/activity/', { eventType: 'Note' }]
      , ['/api/v1/food/', { type: 'food', name: 'synthetic' }]
    ].forEach(function ([path, base]) {
      it('admits a 160 KB upload on ' + path, async function () {
        const res = await request(self.app).post(path).set('api-secret', known).send(payload(160 * KB, base));
        res.status.should.not.equal(413, path + ' refused 160 KB for size');
      });
    });

    it('still parses a form body on the Pushover callback', async function () {
      const acks = [];
      const saved = self.ctx.pushnotify.pushoverAck;
      self.ctx.pushnotify.pushoverAck = function (body) { acks.push(body); };
      try {
        await request(self.app).post('/api/v1/notifications/pushovercallback')
          .type('form').send({ receipt: 'synthetic', acknowledged: '1' }).expect(200);
        await request(self.app).post('/api/v1/notifications/pushovercallback')
          .send({ receipt: 'synthetic-json', acknowledged: '1' }).expect(200);
      } finally {
        self.ctx.pushnotify.pushoverAck = saved;
      }
      acks.should.have.length(2);
      acks[0].receipt.should.equal('synthetic');
      acks[1].receipt.should.equal('synthetic-json');
    });
  });

  describe('with SECURE_CSP=true (BF-243)', function () {
    [
      ['/api/v1/entries/', { type: 'sgv', sgv: 100 }]
      , ['/api/v1/treatments/', { eventType: 'Note' }]
      , ['/api/v1/devicestatus/', {}]
    ].forEach(function ([path, base]) {
      it('admits a 160 KB upload on ' + path, async function () {
        const res = await request(self.app).post(path).set('api-secret', known).send(payload(160 * KB, base));
        res.status.should.not.equal(413, path + ' refused 160 KB for size');
      });
    });

    it('still parses a CSP report on /report-violation and answers 204', async function () {
      const logged = [];
      const log = console.log;
      console.log = function () { logged.push(Array.from(arguments)); };
      let res;
      try {
        res = await request(self.app).post('/report-violation')
          .set('Content-Type', 'application/csp-report').send(JSON.stringify(cspReport(10)));
      } finally {
        console.log = log;
      }
      res.status.should.equal(204);
      const line = logged.find(function (args) { return args[0] === 'CSP Violation: '; });
      should.exist(line);
      line[1]['violated-directive'].should.equal('script-src');
    });
  });
});
