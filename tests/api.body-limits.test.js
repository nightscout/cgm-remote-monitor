'use strict';

// Request-body size policy. Entries, treatments, device status, profile and
// food share one JSON limit, UPLOAD_BODY_LIMIT (default 50mb). Synthetic data only.

const request = require('supertest');
require('should');
const device = 'synthetic://body-limit-' + process.pid;
const language = require('../lib/language')();
// Loaded lazily so the behavioural cases also run against a tree without it.
const bodyLimits = (env) => require('../lib/middleware/body-limits')(env);

const known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
const KB = 1024;

// An array of synthetic device-status-shaped documents whose JSON is about
// `bytes` long.
function payload (bytes, base) {
  const docs = [];
  const each = 16 * KB;
  const count = Math.max(1, Math.round(bytes / each));
  for (let i = 0; i < count; i++) {
    docs.push(Object.assign({
      device
      , created_at: new Date(Date.UTC(2019, 0, 1, 0, 0, i)).toISOString()
      , padding: 'x'.repeat(each - 200)
    }, base));
  }
  return docs;
}

const DATA_ROUTES = [
  ['/api/v1/devicestatus/', {}]
  , ['/api/v1/entries/', { type: 'sgv', sgv: 100, date: Date.UTC(2019, 0, 1, 1) }]
  , ['/api/v1/treatments/', { eventType: 'Note' }]
  , ['/api/v1/profile/', { defaultProfile: 'Default', startDate: '2019-01-01T01:00:00.000Z' }]
  , ['/api/v1/food/', { type: 'food', name: 'test' }]
];

function post (app, path, body) {
  return request(app).post(path).set('api-secret', known).send(body);
}

describe('Request body limits', function () {
  this.timeout(60000);
  const self = {};
  const api = require('../lib/api/');

  function buildApp (limit, secureCsp = false) {
    const env = Object.assign(Object.create(Object.getPrototypeOf(self.env)), self.env, { uploadBodyLimit: limit, secureCsp, insecureUseHttp: true });
    const app = require('../lib/server/app').front(env);
    app.enable('api');
    const ctx = Object.create(self.ctx);
    ctx.wares = require('../lib/middleware/')(env);
    app.use('/api/v1', api(env, ctx));
    app.use(require('../lib/server/error-handler')());
    return app;
  }

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'readable';
    self.env.settings.enable = ['careportal', 'api'];
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      self.ctx.ddata = require('../lib/data/ddata')();
      done();
    });
  });

  describe('the setting', function () {
    it('defaults to 50mb', function () {
      bodyLimits({}).upload.should.equal(50 * 1024 * 1024);
    });
    it('reads env.uploadBodyLimit in the body-parser byte format', function () {
      bodyLimits({ uploadBodyLimit: '256kb' }).upload.should.equal(256 * KB);
      bodyLimits({ uploadBodyLimit: '2MB' }).upload.should.equal(2 * 1024 * 1024);
      bodyLimits({ uploadBodyLimit: ' 1.5 mb ' }).upload.should.equal(1536 * KB);
      bodyLimits({ uploadBodyLimit: '1048576' }).upload.should.equal(1048576);
    });
    it('falls back to the default for a value it cannot read, never to no limit', function () {
      for (const bad of ['', 'lots', '-1mb', '0', 'Infinity', '10tb', '1.1gb', '1.3.0mb']) {
        bodyLimits({ uploadBodyLimit: bad }).upload.should.equal(50 * 1024 * 1024, bad);
      }
    });
    it('falls back to the process environment for an env built without it (multitenant)', function () {
      const saved = process.env.UPLOAD_BODY_LIMIT;
      process.env.UPLOAD_BODY_LIMIT = '3mb';
      try {
        bodyLimits({}).upload.should.equal(3 * 1024 * 1024);
        bodyLimits({ uploadBodyLimit: '1mb' }).upload.should.equal(1024 * 1024);
      } finally {
        if (saved === undefined) delete process.env.UPLOAD_BODY_LIMIT; else process.env.UPLOAD_BODY_LIMIT = saved;
      }
    });
  });

  it('stores a device-status batch above 1 MB at the default limit', async function largeStatus () {
    const docs = payload(2048 * KB, {});
    const result = await post(buildApp(), '/api/v1/devicestatus/', docs).expect(200);
    result.body.length.should.equal(docs.length);
    const statuses = self.ctx.store.collection(self.env.devicestatus_collection);
    (await statuses.countDocuments({device})).should.equal(docs.length);
  });

  it('stores a profile batch above 1 MB at the default limit (BF-245)', async function largeProfile () {
    const docs = payload(2048 * KB, { defaultProfile: 'Default', startDate: '2019-01-01T01:00:00.000Z' });
    await post(buildApp(), '/api/v1/profile/', docs).expect(200);
    const profiles = self.ctx.store.collection(self.env.profile_collection);
    (await profiles.countDocuments({device})).should.equal(docs.length);
  });

  function padded (size, extra) {
    const record = Object.assign({device, created_at: '2019-01-01T01:00:00.000Z', padding: ''}, extra);
    record.padding = 'x'.repeat(size - Buffer.byteLength(JSON.stringify(record)));
    return record;
  }

  for (const csp of [false, true]) {
    describe('with SECURE_CSP=' + csp, function withCsp () {
      let app;
      before(function setup () { app = buildApp('256kb', csp); });

      for (const [path, extra] of DATA_ROUTES) {
        it('enforces the exact JSON byte limit on ' + path, async function boundary () {
          for (const offset of [-1, 0, 1]) {
            const body = padded(256 * KB + offset, extra);
            await post(app, path, body).expect(offset > 0 ? 413 : 200);
          }
        });
      }

      it('keeps the activity limit independent of earlier parsers', async function otherRoutes () {
        await post(app, '/api/v1/activity/', padded(300 * KB, {activity: 'Walk'})).expect(200);
      });

      it('keeps the small callback limit and accepts valid form callbacks', async function callback () {
        const url = '/api/v1/notifications/pushovercallback';
        await post(app, url, padded(101 * KB)).expect(413);
        await request(app).post(url).type('form').send({receipt: 'unknown'}).expect(200);
      });
    });
  }

  after(async function clean () {
    for (const name of ['entries', 'treatments', 'devicestatus', 'food', 'profile', 'activity']) {
      await self.ctx.store.collection(self.env[name + '_collection']).deleteMany({device});
    }
  });
});
