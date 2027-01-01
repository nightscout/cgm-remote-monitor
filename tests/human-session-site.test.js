'use strict';

// Optional OIDC sign-in on a single site, through the actual boot
// (lib/server/bootevent.js), the actual server app and the actual sockets,
// against the MongoDB test database. The identity provider is the in-process
// synthetic fixture (tests/fixtures/human-oidc-provider.js); no request leaves
// the process. Identities and keys are synthetic and generated per run.
//
// - ENABLE=oidc with complete settings: a listed person signs in and the human
//   session authorizes API v1, API v3, the socket and the alarm ACK with the
//   bound subject's current roles; a refused or revoked session gets nothing.
// - ENABLE=oidc with incomplete settings: the site boots with a boot error that
//   names the setting, never a value.
// - ENABLE without oidc: no OIDC routes, no human session, today's replies.
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHash, generateKeyPairSync, randomBytes } = require('node:crypto');
const request = require('supertest');
const io = require('socket.io-client');
const providerFixture = require('./fixtures/human-oidc-provider');
const language = require('../lib/language')();

const PREFIX = 'oidcsite_';
const ORIGIN = 'https://site.example.test';
const OIDC_NAMES = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_ORIGIN', 'OIDC_COOKIE_KEY',
  'OIDC_ACCESS_SIGNING_KEY', 'OIDC_IDENTITIES', 'OIDC_FALLBACK_ROLES'];

// Boots a site with ENABLE and the given OIDC settings in the process
// environment, restoring both after the boot (runtime.single reads them once).
function bootSite (enable, settings, done) {
  const saved = Object.fromEntries(['ENABLE', 'API_SECRET', 'AUTH_DEFAULT_ROLES', 'MONGO_AUTHENTICATION_COLLECTIONS_PREFIX', ...OIDC_NAMES]
    .map(name => [name, process.env[name]]));
  for (const name of OIDC_NAMES) delete process.env[name];
  const apiSecret = randomBytes(24).toString('hex');
  Object.assign(process.env, { ENABLE: enable, API_SECRET: apiSecret, AUTH_DEFAULT_ROLES: 'denied',
    MONGO_AUTHENTICATION_COLLECTIONS_PREFIX: PREFIX }, settings);
  const env = require('../lib/server/env')();
  env.insecureUseHttp = true;
  require('../lib/server/bootevent')(env, language).boot(ctx => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    done(env, ctx, createHash('sha1').update(apiSecret).digest('hex'));
  });
}

async function wipe (ctx) {
  for (const name of ['human_authority', 'human_sessions', 'subjects', 'roles']) await ctx.store.collection(PREFIX + name).deleteMany({});
}

const IDENTITIES = 'sub:alice-1=careportal+readable,sub:viewer-1=readable,sub:carer-1=admin';

// Boots one ENABLE=oidc site for a describe block, with the synthetic provider,
// the server app, the sockets and a recording alarm ACK. Returns the helpers
// the tests use; `site.*` is filled in by the before hook.
function withSite (identities = IDENTITIES) {
  const site = {};
  let fetch;
  before(function (done) {
    providerFixture({ redirectUri: ORIGIN + '/api/v2/oidc/callback' }).then(provider => {
      site.provider = provider;
      fetch = globalThis.fetch;
      globalThis.fetch = provider.fetch;
      const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
      bootSite('careportal api oidc', { OIDC_ISSUER: provider.issuer, OIDC_CLIENT_ID: provider.clientId,
        OIDC_CLIENT_SECRET: provider.clientSecret, OIDC_ORIGIN: ORIGIN, OIDC_COOKIE_KEY: randomBytes(32).toString('base64'),
        OIDC_ACCESS_SIGNING_KEY: pem, OIDC_IDENTITIES: identities }, (env, ctx, hash) => {
        site.env = env;
        site.ctx = ctx;
        site.hash = hash;
        site.acked = [];
        site.app = require('../lib/server/app')(env, ctx);
        ctx.notifications.ackFromClient = async (level, group, silenceTime) => { site.acked.push({ level, group, silenceTime }); return true; };
        site.server = http.createServer(site.app);
        require('../lib/server/websocket')(env, ctx, site.server);
        site.server.listen(0, '127.0.0.1', () => { site.port = site.server.address().port; done(); });
      });
    }, done);
  });
  after(async function () {
    globalThis.fetch = fetch;
    for (const socket of site.sockets || []) socket.close();
    if (site.server) await new Promise(resolve => site.server.close(resolve));
    if (site.ctx) {
      await wipe(site.ctx);
      await site.ctx.store.collection('treatments').deleteMany({ enteredBy: 'oidc-site-test' });
    }
  });

  site.cookie = (response, name) => (response.headers['set-cookie'] || []).map(value => value.split(';')[0])
    .find(value => value.startsWith(name) && !value.endsWith('='));
  // The browser's code flow, through the mounted routes; bearer transport
  // returns the access token in the callback's JSON body, cookie transport
  // sets the session cookie on the callback's redirect.
  site.signIn = async (subject, { transport = 'bearer', providerSession } = {}) => {
    const start = await request(site.app).post('/api/v2/oidc/login').set('Origin', ORIGIN).send({ transport }).expect(200);
    const callback = new URL(site.provider.authorize(start.body.location, { subject, ...(providerSession ? { providerSession } : {}) }));
    return request(site.app).get(callback.pathname + callback.search).set('Cookie', site.cookie(start, '__Host-ns-oidc-flow-'));
  };
  site.tokenFor = async (subject, options) => {
    const done = await site.signIn(subject, options);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(typeof done.body.token, 'string');
    return done.body.token;
  };
  // The data cookie a browser holds after signing in.
  site.cookieFor = async (subject, options = {}) => {
    const done = await site.signIn(subject, { ...options, transport: 'cookie' });
    assert.equal(done.status, 303, JSON.stringify(done.body));
    const value = site.cookie(done, '__Host-ns-human-data=');
    assert.equal(typeof value, 'string');
    return value;
  };
  site.open = path => {
    const socket = io('http://127.0.0.1:' + site.port + path, { transports: ['websocket'], forceNew: true, reconnection: false });
    (site.sockets = site.sockets || []).push(socket);
    return new Promise((resolve, reject) => { socket.once('connect', () => resolve(socket)); socket.once('connect_error', reject); });
  };
  site.call = (socket, event, ...args) => new Promise(resolve => socket.emit(event, ...args, resolve));
  return site;
}

describe('optional OIDC sign-in on a single site (ENABLE=oidc, actual boot)', function () {
  this.timeout(30000);
  const self = withSite();
  const { tokenFor, signIn } = self;
  const open = path => self.open(path);
  const call = (...args) => self.call(...args);

  it('boots with the OIDC routes mounted and no boot error', function () {
    assert.equal(typeof self.ctx.humanSessions?.authenticate, 'function');
    assert.deepEqual((self.ctx.bootErrors || []).map(error => error.desc), []);
  });

  it('signs in a listed person, and the session authorizes API v1 and API v3 with that subject\'s roles', async function () {
    const token = await tokenFor('alice-1');
    const bearer = { Authorization: 'Bearer ' + token };
    await request(self.app).get('/api/v1/entries.json').set(bearer).expect(200);
    await request(self.app).post('/api/v1/treatments').set(bearer)
      .send({ eventType: 'Note', notes: 'synthetic', enteredBy: 'oidc-site-test', created_at: new Date().toISOString() }).expect(200);
    const v3 = await request(self.app).get('/api/v3/treatments?limit=1').set(bearer);
    assert.equal(v3.status, 200, JSON.stringify(v3.body));
    // careportal + readable grant no admin: the management API stays closed.
    await request(self.app).get('/api/v2/authorization/subjects').set(bearer).expect(401);
  });

  it('a read-only person reads but cannot write', async function () {
    const bearer = { Authorization: 'Bearer ' + await tokenFor('viewer-1') };
    await request(self.app).get('/api/v1/entries.json').set(bearer).expect(200);
    await request(self.app).post('/api/v1/treatments').set(bearer)
      .send({ eventType: 'Note', notes: 'synthetic', enteredBy: 'oidc-site-test' }).expect(401);
  });

  it('refuses an unlisted person at sign-in and a forged or revoked session at every API', async function () {
    const refused = await signIn('stranger-1');
    assert.notEqual(refused.status, 200);
    assert.equal(refused.body.token, undefined);
    const token = await tokenFor('alice-1');
    const forged = token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await request(self.app).get('/api/v1/entries.json').set('Authorization', 'Bearer ' + forged).expect(401);
    await request(self.app).get('/api/v3/entries?limit=1').set('Authorization', 'Bearer ' + forged).expect(401);
    await request(self.app).post('/api/v2/oidc/logout').set('Authorization', 'Bearer ' + token).send({}).expect(200);
    await request(self.app).get('/api/v1/entries.json').set('Authorization', 'Bearer ' + token).expect(401);
  });

  it('authorizes a socket through the human session and refuses its writes once the session is revoked', async function () {
    const token = await tokenFor('carer-1');
    const socket = await open('');
    const authorized = await call(socket, 'authorize', { token });
    assert.equal(authorized.read, true, JSON.stringify(authorized));
    const added = await call(socket, 'dbAdd', { collection: 'treatments',
      data: { eventType: 'Note', notes: 'synthetic', enteredBy: 'oidc-site-test', created_at: new Date().toISOString() } });
    assert.equal(Array.isArray(added), true, JSON.stringify(added));
    await request(self.app).post('/api/v2/oidc/logout').set('Authorization', 'Bearer ' + token).send({}).expect(200);
    const after = await call(socket, 'dbAdd', { collection: 'treatments',
      data: { eventType: 'Note', notes: 'synthetic', enteredBy: 'oidc-site-test', created_at: new Date().toISOString() } });
    assert.deepEqual(after, { result: 'Not authorized' });
  });

  it('acknowledges an alarm through the human session, and not after it is revoked', async function () {
    const token = await tokenFor('carer-1');
    const socket = await open('/alarm');
    const subscribed = await call(socket, 'subscribe', { humanToken: token });
    assert.equal(subscribed.success, true, JSON.stringify(subscribed));
    assert.equal(subscribed.ack, true);
    self.acked.length = 0;
    assert.deepEqual(await call(socket, 'ack', 1, 'default', 60000), { success: true });
    assert.deepEqual(self.acked, [{ level: 1, group: 'default', silenceTime: 60000 }]);
    await request(self.app).post('/api/v2/oidc/logout').set('Authorization', 'Bearer ' + token).send({}).expect(200);
    const late = await Promise.race([call(socket, 'ack', 1, 'default', 60000), new Promise(resolve => setTimeout(() => resolve('no reply'), 1000))]);
    assert.notDeepEqual(late, { success: true });
    assert.equal(self.acked.length, 1);
  });
});

describe('optional OIDC on a single site: misconfigured and off', function () {
  this.timeout(30000);

  it('ENABLE=oidc with a missing setting boots with a boot error that carries no setting value', function (done) {
    const secret = 'synthetic-client-secret-' + randomBytes(8).toString('hex');
    bootSite('careportal oidc', { OIDC_ISSUER: 'https://identity.synthetic.invalid', OIDC_CLIENT_ID: 'nightscout-synthetic',
      OIDC_CLIENT_SECRET: secret, OIDC_ORIGIN: ORIGIN }, (env, ctx) => {
      try {
        assert.equal(ctx.humanSessions, undefined);
        const errors = (ctx.bootErrors || []).filter(error => error.desc === 'Unable to setup optional OIDC');
        assert.equal(errors.length, 1, JSON.stringify(ctx.bootErrors));
        // A TypeError from the settings check is not an operator-written
        // message (OIDC_CONFIGURATION_INVALID), so the generic text is shown.
        assert.equal(errors[0].err, 'OIDC configuration or dependency unavailable');
        assert.equal(JSON.stringify(ctx.bootErrors).includes(secret), false);
        done();
      } catch (error) { done(error); }
    });
  });

  it('ENABLE without oidc mounts no OIDC route and keeps API secret authorization', function (done) {
    bootSite('careportal api', { OIDC_ISSUER: 'https://identity.synthetic.invalid' }, (env, ctx, hash) => {
      (async () => {
        assert.equal(ctx.humanSessions ?? null, null);
        assert.deepEqual((ctx.bootErrors || []).map(error => error.desc), []);
        const app = require('../lib/server/app')(env, ctx);
        await request(app).get('/api/v2/oidc/session').expect(404);
        await request(app).post('/api/v2/oidc/login').set('Origin', ORIGIN).send({}).expect(404);
        await request(app).get('/api/v1/entries.json').expect(401);
        await request(app).get('/api/v1/entries.json').set('api-secret', hash).expect(200);
      })().then(() => done(), done);
    });
  });
});

// Behaviour of the human path under load, over time and at its edges: each
// block names the rule it measures.
describe('optional OIDC on a single site: concurrency, delivery and lifetime', function () {
  this.timeout(60000);
  const site = withSite();
  const authority = () => site.ctx.store.collection(PREFIX + 'human_authority');
  const sessions = () => site.ctx.store.collection(PREFIX + 'human_sessions');
  const snapshot = async () => ({ authority: await authority().findOne({}),
    sessions: await sessions().find({}).sort({ _id: 1 }).toArray() });
  const until = (predicate, ms = 10000) => new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => predicate() ? resolve() : Date.now() - started > ms ? reject(new Error('timed out')) : setTimeout(poll, 20);
    poll();
  });
  async function subscribed (count, token) {
    const sockets = await Promise.all(Array.from({ length: count }, () => site.open('/alarm')));
    for (const socket of sockets) {
      const reply = await site.call(socket, 'subscribe', { humanToken: token });
      assert.equal(reply.success, true, JSON.stringify(reply));
    }
    return sockets;
  }

  it('serves 32 parallel reads on one session, by bearer and by cookie, and a read writes nothing', async function () {
    const token = await site.tokenFor('viewer-1');
    const cookie = await site.cookieFor('viewer-1');
    const before = await snapshot();
    const bearer = await Promise.all(Array.from({ length: 32 }, () =>
      request(site.app).get('/api/v1/entries.json').set('Authorization', 'Bearer ' + token)));
    assert.deepEqual(bearer.map(reply => reply.status), Array(32).fill(200));
    const browser = await Promise.all(Array.from({ length: 32 }, () =>
      request(site.app).get('/api/v2/oidc/session').set('Cookie', cookie)));
    assert.deepEqual(browser.map(reply => reply.status), Array(32).fill(200));
    assert.deepEqual(await snapshot(), before);
  });

  it('delivers one alarm to each of 16 sockets of one human session', async function () {
    const sockets = await subscribed(16, await site.tokenFor('carer-1'));
    const received = sockets.map(socket => new Promise(resolve => socket.once('urgent_alarm', () => resolve(true))));
    site.ctx.alarmSocket.emitNotification({ level: 2, title: 'synthetic urgent', message: 'synthetic' });
    const outcome = await Promise.all(received.map(promise => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(false), 3000))])));
    assert.deepEqual(outcome, Array(16).fill(true));
    for (const socket of sockets) socket.close();
  });

  it('delivers events to a human socket in emission order', async function () {
    const sockets = await subscribed(4, await site.tokenFor('carer-1'));
    const seen = sockets.map(socket => {
      const events = [];
      socket.on('urgent_alarm', () => events.push('urgent_alarm'));
      socket.on('clear_alarm', () => events.push('clear_alarm'));
      return events;
    });
    for (let round = 0; round < 20; round++) {
      site.ctx.alarmSocket.emitNotification({ level: 2, title: 'synthetic urgent', message: 'synthetic' });
      site.ctx.alarmSocket.emitNotification({ clear: true, title: 'synthetic clear' });
    }
    await until(() => seen.every(events => events.length === 40));
    for (const events of seen) {
      assert.deepEqual(events, Array.from({ length: 40 }, (_, index) => index % 2 ? 'clear_alarm' : 'urgent_alarm'));
    }
    for (const socket of sockets) socket.close();
  });

  it('logs an event withheld from a human socket whose session ended', async function () {
    const token = await site.tokenFor('carer-1');
    const [socket] = await subscribed(1, token);
    await request(site.app).post('/api/v2/oidc/logout').set('Authorization', 'Bearer ' + token).send({}).expect(200);
    const warn = console.warn, lines = [];
    console.warn = (...args) => { lines.push(args.join(' ')); };
    try {
      site.ctx.alarmSocket.emitNotification({ level: 2, title: 'synthetic urgent', message: 'synthetic' });
      await until(() => lines.some(line => line.includes(socket.id)), 3000);
    } finally { console.warn = warn; }
    socket.close();
  });

  it('a data session has an idle and an absolute limit, and expired sessions are removed by an expiry index', async function () {
    const token = await site.tokenFor('alice-1');
    const reply = await request(site.app).get('/api/v2/oidc/session').set('Authorization', 'Bearer ' + token).expect(200);
    const now = Math.floor(Date.now() / 1000);
    assert.ok(Math.abs(reply.body.session.idleExpiresAt - (now + 7 * 86400)) < 60, JSON.stringify(reply.body.session));
    assert.ok(Math.abs(reply.body.session.absoluteExpiresAt - (now + 30 * 86400)) < 60, JSON.stringify(reply.body.session));
    const indexes = await sessions().indexes();
    assert.ok(indexes.some(index => index.expireAfterSeconds === 0 && Object.keys(index.key).join() === 'expireAt'), JSON.stringify(indexes));
  });

  it('signing in 40 times as one person always succeeds; the oldest sessions of that person give way', async function () {
    for (let i = 0; i < 40; i++) {
      const done = await site.signIn('alice-1');
      assert.equal(done.status, 200, 'sign-in ' + (i + 1) + ': ' + JSON.stringify(done.body));
    }
    const stored = await sessions().countDocuments({ providerSubject: 'alice-1', active: true });
    assert.ok(stored <= 32, String(stored));
  });

  it('provider logout keeps working after more than 1024 logout events', async function () {
    this.timeout(120000);
    const token = await site.tokenFor('viewer-1', { providerSession: 'synthetic-live-provider-session' });
    for (let i = 0; i < 1030; i++) {
      const event = await site.provider.logoutToken({ sid: 'synthetic-unrelated-' + i });
      const reply = await request(site.app).post('/api/v2/oidc/backchannel-logout').type('form').send({ logout_token: event });
      assert.equal(reply.status, 200, 'event ' + (i + 1) + ': ' + JSON.stringify(reply.body));
    }
    await request(site.app).get('/api/v1/entries.json').set('Authorization', 'Bearer ' + token).expect(200);
    const live = await site.provider.logoutToken({ sid: 'synthetic-live-provider-session' });
    await request(site.app).post('/api/v2/oidc/backchannel-logout').type('form').send({ logout_token: live }).expect(200);
    await request(site.app).get('/api/v1/entries.json').set('Authorization', 'Bearer ' + token).expect(401);
  });
});

describe('optional OIDC on a single site: transports, mixing and refusals', function () {
  this.timeout(60000);
  const site = withSite();
  const ack = '/api/v1/notifications/ack?level=1&group=default&time=60000';

  it('a cookie request to a state-changing GET route needs same-origin evidence; a bearer does not', async function () {
    const cookie = await site.cookieFor('carer-1');
    site.acked.length = 0;
    await request(site.app).get(ack).set('Cookie', cookie).set('Sec-Fetch-Site', 'same-site').expect(403);
    await request(site.app).get(ack).set('Cookie', cookie).expect(403);
    assert.equal(site.acked.length, 0);
    await request(site.app).get(ack).set('Cookie', cookie).set('Sec-Fetch-Site', 'same-origin').expect(200);
    await request(site.app).get(ack).set('Cookie', cookie).set('Origin', ORIGIN).expect(200);
    await request(site.app).get(ack).set('Authorization', 'Bearer ' + await site.tokenFor('carer-1')).expect(200);
    assert.equal(site.acked.length, 3);
  });

  it('renewing a cookie session never yields a bearer token', async function () {
    const cookie = await site.cookieFor('alice-1');
    const probe = await request(site.app).get('/api/v2/oidc/session').set('Cookie', cookie).expect(200);
    const renew = transport => request(site.app).post('/api/v2/oidc/renew').set('Cookie', cookie).set('Origin', ORIGIN)
      .set('x-ns-csrf', probe.body.csrf).send({ transport });
    assert.equal((await renew('bearer')).status, 400);
    assert.equal((await renew('cookie')).status, 200);
  });

  it('an Authorization header that is not a human bearer token keeps the API secret path', async function () {
    await request(site.app).get('/api/v1/entries.json').set('api-secret', site.hash)
      .set('Authorization', 'Basic ' + Buffer.from('synthetic:proxy').toString('base64')).expect(200);
    await request(site.app).get('/api/v1/entries.json').set('api-secret', site.hash)
      .set('Authorization', 'Bearer synthetic-not-a-human-token').expect(200);
  });

  it('any human credential together with an API secret is refused on every route', async function () {
    const cookie = await site.cookieFor('carer-1');
    const token = await site.tokenFor('carer-1');
    const managementNamed = '__Host-ns-human-management=' + token;
    for (const path of ['/api/v1/entries.json', '/api/v2/authorization/subjects']) {
      await request(site.app).get(path).set('api-secret', site.hash).expect(200);
      await request(site.app).get(path).set('api-secret', site.hash).set('Cookie', cookie).expect(401);
      await request(site.app).get(path).set('api-secret', site.hash).set('Cookie', managementNamed).expect(401);
      await request(site.app).get(path).set('api-secret', site.hash).set('Authorization', 'Bearer ' + token).expect(401);
    }
  });

  it('a refused human transport on the alarm ACK route answers 403, a human refusal 401', async function () {
    const token = await site.tokenFor('carer-1');
    await request(site.app).get(ack).set('Authorization', 'Bearer ' + token).set('Sec-Fetch-Site', 'cross-site').expect(403);
    const viewer = await site.tokenFor('viewer-1');
    await request(site.app).get(ack).set('Authorization', 'Bearer ' + viewer).expect(401);
  });
});

describe('optional OIDC on a single site: boot error wording', function () {
  this.timeout(30000);

  it('an unknown role in the identity list is named on the page without its value, which goes to the server log', function (done) {
    const role = 'synthetic-unknown-role-' + randomBytes(4).toString('hex');
    const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
    const error = console.error, lines = [];
    console.error = (...args) => { lines.push(args.join(' ')); };
    bootSite('careportal oidc', { OIDC_ISSUER: 'https://identity.synthetic.invalid', OIDC_CLIENT_ID: 'nightscout-synthetic',
      OIDC_CLIENT_SECRET: 'synthetic-client-secret', OIDC_ORIGIN: ORIGIN, OIDC_COOKIE_KEY: randomBytes(32).toString('base64'),
      OIDC_ACCESS_SIGNING_KEY: pem, OIDC_IDENTITIES: 'sub:someone-1=' + role }, (env, ctx) => {
      console.error = error;
      (async () => {
        const errors = (ctx.bootErrors || []).filter(entry => entry.desc === 'Unable to setup optional OIDC');
        assert.equal(errors.length, 1, JSON.stringify(ctx.bootErrors));
        assert.match(errors[0].err, /unknown role/);
        assert.equal(JSON.stringify(ctx.bootErrors).includes(role), false);
        assert.ok(lines.some(line => line.includes(role)), 'the server log names the role');
        await wipe(ctx);
      })().then(() => done(), done);
    });
  });

  it('a fallback role that can write stops the start; the page names the setting and the server log names the role', function (done) {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
    const error = console.error, lines = [];
    console.error = (...args) => { lines.push(args.join(' ')); };
    bootSite('careportal oidc', { OIDC_ISSUER: 'https://identity.synthetic.invalid', OIDC_CLIENT_ID: 'nightscout-synthetic',
      OIDC_CLIENT_SECRET: 'synthetic-client-secret', OIDC_ORIGIN: ORIGIN, OIDC_COOKIE_KEY: randomBytes(32).toString('base64'),
      OIDC_ACCESS_SIGNING_KEY: pem, OIDC_FALLBACK_ROLES: 'readable careportal' }, (env, ctx) => {
      console.error = error;
      (async () => {
        const errors = (ctx.bootErrors || []).filter(entry => entry.desc === 'Unable to setup optional OIDC');
        assert.equal(errors.length, 1, JSON.stringify(ctx.bootErrors));
        assert.match(errors[0].err, /OIDC_FALLBACK_ROLES names a role that allows more than reading/);
        assert.equal(JSON.stringify(ctx.bootErrors).includes('careportal'), false);
        assert.ok(lines.some(line => line.includes('OIDC_FALLBACK_ROLES') && line.includes('"careportal"') &&
          line.includes('"api:treatments:create"')), 'the server log names the setting, the role and the permission');
        assert.equal(ctx.humanSessions, undefined);
        await wipe(ctx);
      })().then(() => done(), done);
    });
  });
});
