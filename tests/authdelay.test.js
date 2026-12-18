'use strict';

const withPorts = require('./fixtures/storage-ports');

const request = require('supertest');
const should = require('should');
const language = require('../lib/language')();

const PASSPHRASE = 'this is my long pass phrase';
// What a client actually sends: the server compares the SHA1 of the passphrase.
const API_SECRET = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';

const FAIL_DELAY = 150;
// A throttled request waits FAIL_DELAY; an unthrottled one returns immediately.
// The band between them is wide enough that neither assertion depends on how
// fast the machine is.
const THROTTLED = 120;

describe('Authentication failure throttling', function () {
  const self = this;

  this.timeout(30000);

  before(function (done) {
    const api = require('../lib/api/');
    delete process.env.API_SECRET;
    process.env.API_SECRET = PASSPHRASE;
    process.env.HOSTNAME = 'localhost';
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'denied';
    self.env.settings.authFailDelay = FAIL_DELAY;
    self.app = require('express')();
    self.app.enable('api');
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      self.app.use('/api/v1', api(self.env, ctx));
      done();
    });
  });

  // A successful authentication clears the keys it was counted under, which
  // gives each test a known starting point without reaching into the delay list.
  async function resetThrottle () {
    await request(self.app)
      .get('/api/v1/entries.json')
      .set('api-secret', API_SECRET)
      .expect(200);
  }

  async function timeRequest (build) {
    const started = Date.now();
    await build(request(self.app).get('/api/v1/entries.json'));
    return Date.now() - started;
  }

  function wrongSecret (secret, forwardedFor) {
    return function build (req) {
      req = req.set('api-secret', secret);
      return forwardedFor ? req.set('X-Forwarded-For', forwardedFor) : req;
    };
  }

  it('throttles one wrong secret however the forwarded address is varied', async function () {
    await resetThrottle();

    // The address key is defeated here -- each request reports a different one --
    // so it is the CREDENTIAL key that carries this, and that is the point of
    // having two.
    const first = await timeRequest(wrongSecret('wrong-secret', '198.51.100.1'));
    const second = await timeRequest(wrongSecret('wrong-secret', '198.51.100.2'));
    const third = await timeRequest(wrongSecret('wrong-secret', '198.51.100.3'));

    first.should.be.below(THROTTLED);
    second.should.be.aboveOrEqual(THROTTLED);
    third.should.be.aboveOrEqual(THROTTLED);
  });

  it('holds concurrent sign-ins briefly after failures across clients on one peer', async function () {
    await resetThrottle();

    const first = await timeRequest(wrongSecret('guess-1', '203.0.113.1'));
    const second = await timeRequest(wrongSecret('guess-2', '203.0.113.2'));
    const signed = self.env.enclave.signJWT({ accessToken: 'removed-subject' });
    const [failed, valid, mixed] = await Promise.all([
      timeRequest(function failedGuess (req) { return wrongSecret('guess-3', '203.0.113.3')(req).expect(401); })
      , timeRequest(function validGuess (req) { return req.set('api-secret', API_SECRET).set('X-Forwarded-For', '203.0.113.4').expect(200); })
      , timeRequest(function mixedGuess (req) { return bearer(signed, '203.0.113.5')(req).set('api-secret', API_SECRET).expect(200); })
    ]);

    first.should.be.below(THROTTLED);
    second.should.be.below(THROTTLED);
    failed.should.be.aboveOrEqual(THROTTLED);
    valid.should.be.aboveOrEqual(THROTTLED);
    mixed.should.be.aboveOrEqual(THROTTLED);
    // A signature alone cannot restore a removed subject's permissions.
    await bearer(signed, '203.0.113.6')(request(self.app).get('/api/v1/entries.json')).expect(401);
  });

  it('shares the compatibility peer window across authorization instances', async function () {
    const peer = 'shared-peer-' + Date.now();
    const other = require('../lib/authorization')(self.env, self.ctx);
    await self.ctx.authorization.resolve({api_secret: 'shared-guess-a', ip: 'forged-a', peer});
    await self.ctx.authorization.resolve({api_secret: 'shared-guess-b', ip: 'forged-b', peer});

    const started = Date.now();
    const valid = await other.resolve({api_secret: API_SECRET, ip: 'forged-c', peer});
    (Date.now() - started).should.be.aboveOrEqual(THROTTLED);
    other.checkMultiple('api:entries:read', valid.shiros).should.equal(true);

    const rows = await self.ctx.store.collection(self.env.authentication_collections_prefix + 'failed_peers')
      .find({}).toArray();
    JSON.stringify(rows).should.not.match(/shared-guess|forged-|shared-peer-/);
  });

  it('shares failures between separate Node processes and concurrent replicas', async function () {
    const {fork} = require('node:child_process');
    const {once} = require('node:events');
    const worker = require('node:path').join(__dirname, 'fixtures/shared-peer-worker.js');
    const children = [fork(worker, {stdio: ['ignore', 'ignore', 'ignore', 'ipc']})
      , fork(worker, {stdio: ['ignore', 'ignore', 'ignore', 'ipc']})];
    const ready = children.map(child => once(child, 'message'));
    async function send (child, action, peer, ip, secret) {
      const reply = once(child, 'message');
      child.send({action, peer, ip, secret});
      const [result] = await reply;
      if (result.error) throw new Error(result.error);
      return result;
    }
    try {
      for (const [message] of await Promise.all(ready)) {
        if (message.error) throw new Error(message.error);
      }
      const peer = 'replica-peer-' + Date.now();
      await send(children[0], 'fail', peer, 'forged-a', 'guess-a');
      await send(children[1], 'fail', peer, 'forged-b', 'guess-b');
      (await send(children[0], 'read', peer, 'forged-c', 'valid')).wait.should.be.above(0);

      const concurrentPeer = peer + '-concurrent';
      await Promise.all([send(children[0], 'fail', concurrentPeer, 'forged-d', 'guess-d')
        , send(children[1], 'fail', concurrentPeer, 'forged-e', 'guess-e')]);
      (await send(children[0], 'read', concurrentPeer, 'forged-f', 'valid')).wait.should.be.above(0);
    } finally {
      children.forEach(child => child.kill());
    }
  });

  it('enforces one database quota across replicas after mixed failures', async function () {
    const peer = '127.0.0.42';
    const data = {peer, ip: 'forged-c', api_secret: API_SECRET};
    await self.ctx.authorization.resolve({peer, ip: 'forged-a', api_secret: 'quota-guess-a'});
    await self.ctx.authorization.resolve({peer, ip: 'forged-b', api_secret: 'quota-guess-b'});
    const list = require('../lib/authorization/delaylist')(self.env, self.ctx);
    const {id} = await list.sharedPeerAttempt({...data, signedSession: true});
    const collection = self.ctx.store.collection(self.env.authentication_collections_prefix + 'failed_peers');
    await collection.updateOne({_id: id}, {$set: {quotaStart: Date.now(), quotaUsed: 299}});

    const other = require('../lib/authorization')(self.env, self.ctx);
    const results = await Promise.all([
      self.ctx.authorization.resolve(data), other.resolve(data), other.resolve(data)
    ]);
    results.some(result => result.throttled).should.equal(true);
    const saved = await collection.findOne({_id: id});
    saved.quotaUsed.should.equal(302);
    const unaffected = await other.resolve({...data, peer: '127.0.0.43'});
    other.checkMultiple('api:entries:read', unaffected.shiros).should.equal(true);

    const limitedApp = require('express')();
    limitedApp.use(function peerForTest (req, res, next) {
      Object.defineProperty(req.socket, 'remoteAddress', {value: peer});
      next();
    });
    limitedApp.use('/api/v1', require('../lib/api/')(self.env, self.ctx));
    const response = await request(limitedApp).get('/api/v1/entries.json')
      .set('api-secret', API_SECRET).expect(429);
    response.headers['retry-after'].should.equal('60');

    limitedApp.set('API3_SECURITY_ENABLE', true);
    limitedApp.get('/v3-limited', require('express-rate-limit').rateLimit({windowMs: 60000, limit: 1000})
      , async function api3Auth (req, res) {
      try {
        await require('../lib/api3/security').authenticate({app: limitedApp, ctx: self.ctx
          , env: self.env, req, res});
        res.sendStatus(200);
      } catch {
        // authenticate sends its own denial response.
      }
    });
    const api3Response = await request(limitedApp).get('/v3-limited')
      .set('Authorization', 'Bearer invalid-token').expect(429);
    api3Response.headers['retry-after'].should.equal('60');

    limitedApp.use('/api/v2/authorization', self.ctx.authorization.endpoints);
    const exchange = await request(limitedApp)
      .get('/api/v2/authorization/request/unknown-token').expect(429);
    exchange.headers['retry-after'].should.equal('60');

    await collection.updateOne({_id: id}, {$set: {quotaUsed: 298}});
    const peerWait = {};
    (await other.resolve({...data, peerWait})).shiros.should.be.an.Array();
    (await other.resolve({...data, peerWait})).shiros.should.be.an.Array();
    (await collection.findOne({_id: id})).quotaUsed.should.equal(299);
  });

  it('does not exempt a bare access token wrapped into a JWT during the request', async function () {
    await resetThrottle();
    const storage = self.ctx.authorization.storage;
    const name = 'shared-wait-access-token';
    await new Promise(function create (resolve, reject) {
      storage.createSubject({ name, roles: ['readable'], notes: '' }, function created (error) {
        if (error) reject(error); else resolve();
      });
    });
    const accessToken = storage.subjects.find(function matches (subject) {
      return subject.name === name;
    }).accessToken;

    await timeRequest(wrongSecret('bare-guess-1', '203.0.113.21'));
    await timeRequest(wrongSecret('bare-guess-2', '203.0.113.22'));

    const elapsed = await timeRequest(function bareToken (req) {
      return req.query({ token: accessToken }).set('X-Forwarded-For', '203.0.113.23').expect(200);
    });
    elapsed.should.be.aboveOrEqual(THROTTLED);

    await timeRequest(wrongSecret('signed-guess-1', '203.0.113.24'));
    await timeRequest(wrongSecret('signed-guess-2', '203.0.113.25'));
    const signed = self.env.enclave.signJWT({ accessToken });
    const sessionElapsed = await timeRequest(function signedSession (req) {
      return bearer(signed, '203.0.113.26')(req).expect(200);
    });
    sessionElapsed.should.be.below(THROTTLED);
  });

  // An expired JWT is a routine refresh, not a wrong credential (#8900).
  function bearer (jwtToken, forwardedFor) {
    return function build (req) {
      return req.set('Authorization', 'Bearer ' + jwtToken).set('X-Forwarded-For', forwardedFor);
    };
  }

  async function adminNotificationsDuring (run) {
    const notifications = [];
    const listener = function (notify) { notifications.push(notify); };
    self.ctx.bus.on('admin-notify', listener);
    try {
      await run();
    } finally {
      self.ctx.bus.removeListener('admin-notify', listener);
    }
    return notifications;
  }

  it('refuses an expired JWT without counting it as a failed attempt', async function () {
    await resetThrottle();
    const expired = self.env.enclave.signJWT({ accessToken: 'expired-token' }, -10);

    let second;
    const notifications = await adminNotificationsDuring(async function () {
      await bearer(expired, '198.51.100.20')(request(self.app).get('/api/v1/entries.json')).expect(401);
      second = await timeRequest(bearer(expired, '198.51.100.20'));
    });

    second.should.be.below(THROTTLED);
    notifications.length.should.equal(0);
  });

  it('refuses expired socket and callback credentials and still reports a wrong secret', async function () {
    const auth = self.ctx.authorization;
    const token = self.env.enclave.signJWT({ accessToken: 'expired-token' }, -10);
    const ip = '198.51.100.22';
    should(auth.recheck({ token })).equal(null);

    let callbacks = 0;
    const notifications = await adminNotificationsDuring(async function () {
      const result = await auth.resolve({ token, ip }, function refused (error, permissions) {
        callbacks++;
        should(error).be.ok();
        permissions.should.eql({});
      });
      result.should.eql({});
      callbacks.should.equal(1);
    });
    notifications.length.should.equal(0);

    const failures = await adminNotificationsDuring(async function () {
      const result = await auth.resolve({ token, ip, api_secret: 'wrong-alongside-expired' });
      result.should.eql({});
    });
    failures.length.should.equal(1);
    const valid = await auth.resolve({ token, ip, api_secret: API_SECRET });
    auth.checkMultiple('api:entries:read', valid.shiros).should.equal(true);
  });

  it('still throttles and reports a JWT signed with another key', async function () {
    await resetThrottle();
    const forged = require('jsonwebtoken').sign({ accessToken: 'forged-token' }, 'not the server key', { expiresIn: -10 });

    let second;
    const notifications = await adminNotificationsDuring(async function () {
      await bearer(forged, '198.51.100.21')(request(self.app).get('/api/v1/entries.json')).expect(401);
      second = await timeRequest(bearer(forged, '198.51.100.21'));
    });

    second.should.be.aboveOrEqual(THROTTLED);
    notifications.length.should.be.aboveOrEqual(1);
  });

  it('throttles one wrong secret arriving from many addresses', async function () {
    await resetThrottle();

    // The address is the only thing that changes, and the credential key has to
    // carry the throttle on its own for the second and third attempts.
    await timeRequest(wrongSecret('shared-wrong-secret', '192.0.2.1'));
    await resetThrottle();
    const second = await timeRequest(wrongSecret('shared-wrong-secret', '192.0.2.2'));

    second.should.be.aboveOrEqual(THROTTLED);
  });

  // WAIT BEFORE THE CHECK, AS DEV DOES. These three replace two tests that
  // asserted the opposite order (the credential checked first, only the failure
  // held). That order answers a correct guess at once, so the delay stops
  // costing a guesser any time. The earlier authenticated-request test also sent
  // its good request from a different address than the failures, so it passed
  // under either order; the tests below use the SAME address, which is what
  // tells the two orders apart.
  it('makes a request that authenticates from a throttled address wait, as dev does', async function () {
    await resetThrottle();

    await timeRequest(wrongSecret('wrong-again', '198.51.100.7'));
    await timeRequest(wrongSecret('wrong-again-2', '198.51.100.7'));

    const authenticated = await timeRequest(function build (req) {
      return req.set('api-secret', API_SECRET).set('X-Forwarded-For', '198.51.100.7').expect(200);
    });

    authenticated.should.be.aboveOrEqual(THROTTLED);
  });

  it('makes a request with no credential from a throttled address wait, as dev does', async function () {
    await resetThrottle();

    await timeRequest(wrongSecret('wrong-yet-again', '198.51.100.9'));
    await timeRequest(wrongSecret('wrong-yet-again-2', '198.51.100.9'));

    const anonymous = await timeRequest(function build (req) {
      return req.set('X-Forwarded-For', '198.51.100.9');
    });

    anonymous.should.be.aboveOrEqual(THROTTLED);
  });

  it('does not delay a request from a different address', async function () {
    await resetThrottle();

    await timeRequest(wrongSecret('wrong-elsewhere', '198.51.100.11'));
    await timeRequest(wrongSecret('wrong-elsewhere-2', '198.51.100.11'));

    const other = await timeRequest(function build (req) {
      return req.set('api-secret', API_SECRET).set('X-Forwarded-For', '198.51.100.12').expect(200);
    });

    other.should.be.below(THROTTLED);
  });
});

describe('Authentication failure delay list', function () {
  const delaylist = require('../lib/authorization/delaylist');

  function build (authFailDelay) {
    return delaylist({ settings: { authFailDelay: authFailDelay } });
  }

  it('keys on the client address as this deployment resolves it', function () {
    const list = build(1000);

    const forged = list.keysFor({ ip: '10.0.0.1', api_secret: 'guess-1' });
    const forgedAgain = list.keysFor({ ip: '10.0.0.1', api_secret: 'guess-2' });

    list.addFailedRequest(forged);
    list.shouldDelayRequest(forgedAgain).should.be.aboveOrEqual(1);
  });

  it('keys on the credential as well, so one secret is throttled across addresses', function () {
    const list = build(1000);

    list.addFailedRequest(list.keysFor({ ip: '10.0.0.1', api_secret: 'same-secret' }));
    const elsewhere = list.keysFor({ ip: '10.0.0.2', api_secret: 'same-secret' });

    list.shouldDelayRequest(elsewhere).should.be.aboveOrEqual(1);
  });

  it('does not hold the credential it was asked to throttle', function () {
    const list = build(1000);
    const secret = 'a-very-recognisable-secret';

    const keys = list.keysFor({ ip: '10.0.0.1', api_secret: secret });

    keys.length.should.equal(2);
    JSON.stringify(keys).should.not.containEql(secret);
    JSON.stringify(keys).should.not.containEql('10.0.0.1');
  });

  it('gives back no keys when there is nothing to key on', function () {
    const list = build(1000);

    list.keysFor(null).should.deepEqual([]);
    list.keysFor({}).should.deepEqual([]);
    should(list.shouldDelayRequest([])).equal(false);
    should(list.shouldDelayRequest(undefined)).equal(false);
  });

  it('clears the keys of a request that succeeded', function () {
    const list = build(1000);
    const keys = list.keysFor({ ip: '10.0.0.1', api_secret: 'secret' });

    list.addFailedRequest(keys);
    list.shouldDelayRequest(keys).should.be.aboveOrEqual(1);

    list.requestSucceeded(keys);
    should(list.shouldDelayRequest(keys)).equal(false);
  });

  function attempt (list, client, secret, peer = 'ingress') {
    const data = { ip: client, api_secret: secret, peer };
    return list.peerAttempt(data, list.keysFor(data));
  }

  it('tracks peer failures independently of success, other peers and other processes', function () {
    const list = build(5000);
    const first = attempt(list, 'client-a', 'retired-a');
    JSON.stringify(first).should.not.match(/client-a|retired-a|ingress/);
    list.recordPeerFailure(first);
    const second = attempt(list, 'client-b', 'retired-b');
    second.waitUntil.should.equal(0);
    const start = Date.now();
    list.recordPeerFailure(second);
    list.requestSucceeded(list.keysFor({ ip: 'client-c', api_secret: 'valid' }));
    const until = attempt(list, 'client-c', 'valid').waitUntil;
    until.should.be.within(start + 250, Date.now() + 250);
    attempt(list, 'client-c', 'valid', 'elsewhere').waitUntil.should.equal(0);
    attempt(build(5000), 'client-c', 'valid').waitUntil.should.equal(0);
    // More failures can renew the window, never add queued time.
    for (let i = 0; i < 20; i++) list.recordPeerFailure(second);
    attempt(list, 'client-c', 'valid').waitUntil.should.be.belowOrEqual(Date.now() + 250);
  });

  it('respects shorter delays, expiry and the existing counters for a single uploader', function () {
    const list = build(100);
    const realNow = Date.now;
    let now = 10000;
    try {
      Date.now = () => now;
      list.recordPeerFailure(attempt(list, 'a', 'old'));
      list.recordPeerFailure(attempt(list, 'b', 'old'));
      list.recordPeerFailure(attempt(list, 'b', 'changed'));
      attempt(list, 'c', 'new').waitUntil.should.equal(0);
      now += 101;
      list.recordPeerFailure(attempt(list, 'a', 'old'));
      attempt(list, 'c', 'new').waitUntil.should.equal(0);
      list.recordPeerFailure(attempt(list, 'b', 'changed'));
      attempt(list, 'c', 'new').waitUntil.should.equal(now + 100);
      now += 101;
      list.recordPeerFailure(attempt(list, 'c', 'new'));
      attempt(list, 'd', 'another').waitUntil.should.equal(0);
    } finally {
      Date.now = realNow;
    }
  });

  it('skips peer tracking without a credential, peer, enabled delay or compatibility policy', function () {
    const list = build(5000);
    should(attempt(list, 'a', null)).equal(null);
    should(attempt(list, 'a', 'old', null)).equal(null);
    should(attempt(build(0), 'a', 'old')).equal(null);
    for (const trustProxy of ['false', 'true', '1', '192.0.2.0/24']) {
      should(attempt(delaylist({ trustProxy }), 'a', 'old')).equal(null);
    }
  });

  it('keeps throttling an address that floods the list with distinct credentials', function () {
    const list = build(1000);
    const addressKeys = list.keysFor({ ip: '10.0.0.1', api_secret: 'first-guess' });

    list.addFailedRequest(addressKeys);

    // Credential keys are the ones an attacker can mint at will. Evicting them
    // must not evict the address entry that is throttling that same attacker.
    for (let i = 0; i < 20000; i++) {
      list.addFailedRequest(list.keysFor({ api_secret: 'flood-' + i }));
    }

    list.shouldDelayRequest(addressKeys).should.be.aboveOrEqual(1);
  });
});

// Each explicit policy gets a separate server because trust is read at startup.
function bootThrottledServer (self, trustProxy) {
  return function boot (done) {
    const api = require('../lib/api/');
    process.env.API_SECRET = PASSPHRASE;
    process.env.HOSTNAME = 'localhost';
    self.env = require('../lib/server/env')();
    self.env.trustProxy = trustProxy;
    self.env.settings.authDefaultRoles = 'denied';
    self.env.settings.authFailDelay = FAIL_DELAY;
    self.app = require('express')();
    self.app.enable('api');
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      self.app.use('/api/v1', api(self.env, ctx));
      done();
    });
  };
}

function throttleHelpers (self) {
  return {
    reset: async function reset (forwardedFor) {
      let req = request(self.app).get('/api/v1/entries.json').set('api-secret', API_SECRET);
      if (forwardedFor) { req = req.set('X-Forwarded-For', forwardedFor); }
      await req.expect(200);
    }
    , guess: async function guess (secret, forwardedFor) {
      const started = Date.now();
      await request(self.app).get('/api/v1/entries.json')
        .set('api-secret', secret).set('X-Forwarded-For', forwardedFor);
      return Date.now() - started;
    }
  };
}

describe('Authentication failure throttling with TRUST_PROXY configured', function () {
  this.timeout(30000);

  describe('TRUST_PROXY names the proxy in front of Nightscout', function () {
    // The test client connects over loopback, so loopback plays the proxy. A
    // real proxy APPENDS the address it saw to X-Forwarded-For; everything to
    // the left of that is whatever the caller sent.
    const self = {};
    before(bootThrottledServer(self, '127.0.0.1,::1'));
    const t = throttleHelpers(self);
    const REAL = '203.0.113.50';

    it('throttles a guess that varies both the secret and the forwarded address', async function () {
      await t.reset(REAL);

      const first = await t.guess('guess-1', '198.51.100.1, ' + REAL);
      const second = await t.guess('guess-2', '198.51.100.2, ' + REAL);
      const third = await t.guess('guess-3', '198.51.100.3, ' + REAL);

      first.should.be.below(THROTTLED);
      second.should.be.aboveOrEqual(THROTTLED);
      third.should.be.aboveOrEqual(THROTTLED);
    });

    it('keeps a different real client on its own counter', async function () {
      await t.reset(REAL);
      await t.reset('203.0.113.51');

      await t.guess('guess-a', '198.51.100.1, ' + REAL);
      // Different secret, different real client: nothing it has done has failed.
      const other = await t.guess('guess-b', '198.51.100.1, 203.0.113.51');

      other.should.be.below(THROTTLED);
    });
  });

  describe('TRUST_PROXY=1 (one proxy in front of Nightscout)', function () {
    // The test client connects over loopback, which plays the one proxy; it
    // appends the address it saw as the right-most entry.
    const self = {};
    before(bootThrottledServer(self, '1'));
    const t = throttleHelpers(self);
    const REAL = '203.0.113.60';

    it('throttles a guess that varies both the secret and the forwarded address', async function () {
      await t.reset(REAL);

      const first = await t.guess('guess-1', '198.51.100.1, ' + REAL);
      const second = await t.guess('guess-2', '198.51.100.2, ' + REAL);

      first.should.be.below(THROTTLED);
      second.should.be.aboveOrEqual(THROTTLED);
    });
  });

  describe('TRUST_PROXY=false (clients connect directly)', function () {
    const self = {};
    before(bootThrottledServer(self, 'false'));
    const t = throttleHelpers(self);

    it('throttles a guess that varies both the secret and the forwarded address', async function () {
      await t.reset();

      const first = await t.guess('guess-1', '203.0.113.1');
      const second = await t.guess('guess-2', '203.0.113.2');
      const third = await t.guess('guess-3', '203.0.113.3');

      first.should.be.below(THROTTLED);
      second.should.be.aboveOrEqual(THROTTLED);
      third.should.be.aboveOrEqual(THROTTLED);
    });
  });
});

// bf2/auth-hardening. What the throttle is keyed on, through the real request
// path (resolveWithRequest -> resolve), with and without TRUST_PROXY.
describe('Throttle key as the request path resolves it', function () {
  const delaylist = require('../lib/authorization/delaylist');

  function resolvedData (trustProxy, peer, forwardedFor) {
    const saved = { TRUST_PROXY: process.env.TRUST_PROXY, CUSTOMCONNSTR_TRUST_PROXY: process.env.CUSTOMCONNSTR_TRUST_PROXY };
    let env;
    try {
      delete process.env.CUSTOMCONNSTR_TRUST_PROXY;
      if (trustProxy === undefined) { delete process.env.TRUST_PROXY; } else { process.env.TRUST_PROXY = trustProxy; }
      env = require('../lib/server/env')();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) { delete process.env[name]; } else { process.env[name] = value; }
      }
    }
    const authorization = require('../lib/authorization')(env, withPorts({
      store: { collection () { return {}; } }, language: { translate: text => text }
    }));
    let observed;
    authorization.resolve = data => { observed = data; };
    const req = { socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': forwardedFor }, query: {}, header: () => undefined };
    authorization.resolveWithRequest(req, () => {});
    return observed;
  }

  function addressKey (data) {
    return delaylist({ settings: {} }).keysFor({ ip: data.ip })[0];
  }

  it('with TRUST_PROXY unset, keys on the forwarded header as dev does today', function () {
    const one = resolvedData(undefined, '10.1.0.2', '198.51.100.4');
    const two = resolvedData(undefined, '10.1.0.2', '198.51.100.5');

    one.ip.should.equal('198.51.100.4');
    two.ip.should.equal('198.51.100.5');
    addressKey(one).should.not.equal(addressKey(two));
  });

  it('with TRUST_PROXY naming the peer, keys on the address the proxy saw', function () {
    const one = resolvedData('10.1.0.2', '10.1.0.2', '198.51.100.4, 203.0.113.50');
    const two = resolvedData('10.1.0.2', '10.1.0.2', '198.51.100.5, 203.0.113.50');

    one.ip.should.equal('203.0.113.50');
    addressKey(one).should.equal(addressKey(two));
  });
  it('with a hop count, keys on the entry the n-th closest proxy added', function () {
    const one = resolvedData('1', '10.1.0.2', '198.51.100.4, 203.0.113.50');
    const two = resolvedData('1', '10.1.0.2', '198.51.100.5, 203.0.113.50');
    one.ip.should.equal('203.0.113.50');
    addressKey(one).should.equal(addressKey(two));

    resolvedData('2', '10.1.0.2', '198.51.100.4, 203.0.113.50, 10.1.0.3').ip.should.equal('203.0.113.50');
  });

  it('with TRUST_PROXY=true, keys on the left-most entry', function () {
    const one = resolvedData('true', '10.1.0.2', '198.51.100.4, 203.0.113.50');
    const two = resolvedData('true', '10.1.0.2', '198.51.100.5, 203.0.113.50');
    one.ip.should.equal('198.51.100.4');
    two.ip.should.equal('198.51.100.5');
    addressKey(one).should.not.equal(addressKey(two));
  });
});

// bf2/auth-hardening. The boot message is the notification half of the
// compatibility decision, so what it says is tested.
describe('Throttle boot message', function () {
  const delaylist = require('../lib/authorization/delaylist');
  const fs = require('node:fs');
  const path = require('node:path');
  const envSource = fs.readFileSync(path.join(__dirname, '../lib/server/env.js'), 'utf8');

  it('warns that the shared delay cannot enforce per-client limits with TRUST_PROXY unset', function () {
    for (const unset of [undefined, '', '  ']) {
      const message = delaylist.bootMessage({ trustProxy: unset });
      should(message).be.a.String();
      message.should.containEql('TRUST_PROXY');
      message.should.containEql('short shared delay');
      message.should.containEql('cannot enforce a per-client limit');
    }
  });

  it('names only settings this branch reads', function () {
    const message = delaylist.bootMessage({});
    const named = message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) || [];
    named.length.should.be.above(0);
    for (const name of named) {
      envSource.should.containEql("readENV('" + name + "'");
    }
  });

  it('logs the warning with TRUST_PROXY unset and not once a boundary is named', function () {
    const original = { warn: console.warn, info: console.info };
    const seen = { warn: [], info: [] };
    console.warn = text => seen.warn.push(String(text));
    console.info = text => seen.info.push(String(text));
    try {
      delaylist({ settings: {} });
      delaylist({ settings: {}, trustProxy: '10.1.0.2' });
      delaylist({ settings: {}, trustProxy: 'false' });
    } finally {
      console.warn = original.warn;
      console.info = original.info;
    }
    seen.warn.length.should.equal(1);
    seen.warn[0].should.containEql('TRUST_PROXY is not set');
    seen.info.length.should.equal(2);
    should(delaylist.bootMessage({ trustProxy: '10.1.0.2' })).equal(null);
  });

  it('with TRUST_PROXY=true, warns that the address is only as good as the outermost proxy', function () {
    for (const value of ['true', ' TRUE ']) {
      const message = delaylist.bootMessage({ trustProxy: value });
      should(message).be.a.String();
      message.should.containEql('TRUST_PROXY=true');
      message.should.containEql('left-most X-Forwarded-For entry');
      message.should.containEql('outermost proxy');
      message.should.containEql('does NOT protect against guessing');
      message.should.not.equal(delaylist.bootMessage({}));
      const named = message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) || [];
      for (const name of named) { envSource.should.containEql("readENV('" + name + "'"); }
    }
  });

  it('with a hop count, logs one line naming the hop count the key comes from', function () {
    const original = { warn: console.warn, info: console.info };
    const seen = { warn: [], info: [] };
    console.warn = text => seen.warn.push(String(text));
    console.info = text => seen.info.push(String(text));
    try {
      delaylist({ settings: {}, trustProxy: '1' });
      delaylist({ settings: {}, trustProxy: ' 2 ' });
      delaylist({ settings: {}, trustProxy: 'true' });
    } finally {
      console.warn = original.warn;
      console.info = original.info;
    }
    seen.info.should.eql([
      'Failed-authentication throttling is keyed on the client address as resolved through TRUST_PROXY=1: the X-Forwarded-For entry added by the proxy 1 hop from Nightscout.',
      'Failed-authentication throttling is keyed on the client address as resolved through TRUST_PROXY=2: the X-Forwarded-For entry added by the proxy 2 hops from Nightscout.'
    ]);
    seen.warn.length.should.equal(1);
    seen.warn[0].should.containEql('TRUST_PROXY=true');
    should(delaylist.bootMessage({ trustProxy: '2' })).equal(null);
  });
});

describe('Shared sign-in wait across permission checks in one HTTP request', function () {
  it('observes one deadline when another client fails between read and create checks', async function () {
    const express = require('express');
    const { EventEmitter } = require('node:events');
    const env = require('../lib/server/env')();
    env.settings.authDefaultRoles = 'denied';
    env.settings.authFailDelay = 150;
    env.enclave.setApiKey(PASSPHRASE);
    const auth = require('../lib/authorization')(env, withPorts({
      store: { collection () { return {}; } }
      , bus: new EventEmitter()
      , language: { translate: text => text }
    }));
    const app = express();
    const key = API_SECRET;
    app.get('/upload', auth.isPermitted('api:entries:read'),
      async function failuresBetweenChecks (req, res, next) {
        const peer = req.socket.remoteAddress;
        await auth.resolve({ api_secret: 'old-one', ip: 'client-one', peer });
        await auth.resolve({ api_secret: 'old-two', ip: 'client-two', peer });
        next();
      }, auth.isPermitted('api:entries:create'),
      function completed (req, res) { res.json({ ok: true }); });
    app.get('/new-request', auth.isPermitted('api:entries:read'),
      function completed (req, res) { res.json({ ok: true }); });

    const start = Date.now();
    await request(app).get('/upload').set('api-secret', key).expect(200);
    (Date.now() - start).should.be.below(120);
    const later = Date.now();
    await request(app).get('/new-request').set('api-secret', key).expect(200);
    (Date.now() - later).should.be.aboveOrEqual(120);
  });
});
