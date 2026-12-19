'use strict';

/*
 * Only a string is a secret or a token. A number, an object or an array in a
 * credential field gets the answer a failed sign-in gets, at every place a
 * secret or a token is read: HTTP query, header and body, the socket
 * `authorize`, the /storage and /alarm `subscribe`, and the socket recheck.
 * It never reaches a string method, so nothing throws.
 *
 * AUTH_DEFAULT_ROLES=denied, so an anonymous caller is refused too; the
 * admin notification tells a failed sign-in apart from a missing credential.
 * Synthetic values only.
 */

const http = require('http');
const request = require('supertest');
const io = require('socket.io-client');
require('should');
const language = require('../lib/language')();
const apiConst = require('../lib/api3/const.json');

describe('A credential that is not a string is a failed sign-in', function () {
  this.timeout(30000);
  const self = this;

  const NOT_STRINGS = [
    { label: 'a number', value: 42 }
    , { label: 'an object', value: { a: 'x' } }
  ];

  const PASSPHRASE = 'this is my long pass phrase';

  // The SHA-1 of API_SECRET, as the web client and uploaders send it.
  function secretHash () {
    return require('crypto').createHash('sha1').update(PASSPHRASE).digest('hex');
  }

  function failedSignIns () {
    return self.notices.filter(n => n.title === 'Failed authentication').length;
  }

  function noteUnexpected (error) { self.unexpected.push(error); }

  before(function (done) {
    process.env.API_SECRET = PASSPHRASE;
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'denied';
    self.env.settings.enable = ['careportal', 'api'];
    self.sockets = [];
    self.unexpected = [];
    process.on('unhandledRejection', noteUnexpected);
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      ctx.ddata = require('../lib/data/ddata')();
      self.notices = [];
      ctx.bus.on('admin-notify', function (notice) { self.notices.push(notice); });
      const app = require('express')();
      app.use('/api/v1', require('../lib/api/')(self.env, ctx));
      app.use('/api/v3', require('../lib/api3/')(self.env, ctx));
      self.server = http.createServer(app);
      require('../lib/server/websocket')(self.env, ctx, self.server);
      self.server.listen(0, function () {
        self.port = self.server.address().port;
        done();
      });
    });
  });

  after(function (done) {
    process.removeListener('unhandledRejection', noteUnexpected);
    self.sockets.forEach(function (socket) { socket.disconnect(); });
    const storage = self.ctx.authorization.storage;
    const subject = (storage.subjects || []).find(s => s.name === SUBJECT);
    const removed = subject
      ? new Promise(function (resolve) { storage.removeSubject(subject._id, function () { resolve(); }); })
      : Promise.resolve();
    removed.then(function () { self.server.close(function () { done(); }); });
  });

  // A subject whose access token would sign in as a string, so an array that
  // holds it shows the array itself is refused.
  const SUBJECT = 'non-string-credential-reader';

  function readerToken () {
    const storage = self.ctx.authorization.storage;
    const found = (storage.subjects || []).find(s => s.name === SUBJECT);
    if (found) return Promise.resolve(found.accessToken);
    return new Promise(function (resolve, reject) {
      storage.createSubject({ name: SUBJECT, roles: ['readable'], notes: '' }, function (err) {
        if (err) return reject(err);
        resolve(storage.subjects.find(s => s.name === SUBJECT).accessToken);
      });
    });
  }

  describe('an array that holds a valid access token', function () {

    it('does not match a subject through the storage lookup', async function arrayLookup () {
      const token = await readerToken();
      const storage = self.ctx.authorization.storage;
      (storage.findSubject([token]) === null).should.equal(true);
      storage.doesAccessTokenExist([token]).should.equal(false);
      (storage.resolveSubjectAndPermissions([token]).subject === null).should.equal(true);
    });

    it('reads as a string, the control', async function () {
      const token = await readerToken();
      (await api().get('/api/v1/entries.json?token=' + token)).status.should.equal(200);
      (await api().get('/api/v1/entries.json').set('api-secret', token)).status.should.equal(200);
    });

    it('is a failed sign-in over HTTP, in the query and in the body', async function () {
      const token = await readerToken();
      let before = failedSignIns();
      (await api().get('/api/v1/entries.json?token=' + token + '&token=' + token)).status.should.equal(401);
      failedSignIns().should.equal(before + 1);
      for (const field of ['secret', 'token']) {
        before = failedSignIns();
        const res = await api().post('/api/v1/treatments')
          .send({ eventType: 'Note', notes: 'non-string-credential', [field]: [token] });
        res.status.should.equal(401, field);
        failedSignIns().should.equal(before + 1, field);
      }
    });

    it('is a failed sign-in on the socket authorize', async function () {
      const token = await readerToken();
      const before = failedSignIns();
      const socket = await open();
      const outcome = await authorizeOutcome(socket, { client: 'test', secret: [token] });
      outcome.should.eql({ disconnected: 'io server disconnect' });
      failedSignIns().should.equal(before + 1);
    });

    it('is refused on the /storage and /alarm subscribe', async function () {
      const token = await readerToken();
      for (const path of ['/storage', '/alarm']) {
        const socket = await open(path);
        (await call(socket, 'subscribe', { accessToken: token })).success.should.equal(true, path);
        const refused = await open(path);
        const reply = await call(refused, 'subscribe', { accessToken: [token] });
        reply.should.eql({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN }, path);
      }
    });

    it('is not exchanged for a JWT', async function () {
      const token = await readerToken();
      self.ctx.authorization.authorize(token).should.have.property('token');
      (self.ctx.authorization.authorize([token]) === null).should.equal(true);
    });

    it('finds no permission on the socket recheck', async function () {
      const token = await readerToken();
      self.ctx.authorization.recheck({ accessToken: token }).should.have.property('shiros');
      for (const field of ['api_secret', 'accessToken']) {
        (self.ctx.authorization.recheck({ [field]: [token] }) === null).should.equal(true, field);
      }
    });
  });

  afterEach(function () {
    self.unexpected.should.eql([]);
  });

  function api () { return request(self.server); }

  describe('over HTTP', function () {

    it('a query secret or token that is an object or an array answers 401 as a failed sign-in', async function () {
      const queries = ['secret[a]=x', 'secret=a&secret=b', 'token[a]=x', 'token=a&token=b'];
      for (const query of queries) {
        const before = failedSignIns();
        const res = await api().get('/api/v1/entries.json?' + query);
        res.status.should.equal(401, query);
        failedSignIns().should.equal(before + 1, query);
      }
    });

    for (const field of ['secret', 'token']) {
      for (const { label, value } of NOT_STRINGS) {
        it(`a body ${field} that is ${label} answers 401 as a failed sign-in and stores nothing`, async function () {
          const before = failedSignIns();
          const body = { eventType: 'Note', notes: 'non-string-credential', [field]: value };
          const res = await api().post('/api/v1/treatments').send(body);
          res.status.should.equal(401);
          failedSignIns().should.equal(before + 1);
          const stored = await self.ctx.store.collection(self.env.treatments_collection)
            .countDocuments({ notes: 'non-string-credential' });
          stored.should.equal(0);
        });
      }
    }

    it('verifyauth answers UNAUTHORIZED for a non-string secret or token', async function () {
      for (const path of ['/api/v1/verifyauth?secret[a]=x', '/api/v1/verifyauth?token[a]=x']) {
        const res = await api().get(path);
        res.status.should.equal(200, path);
        res.body.message.message.should.equal('UNAUTHORIZED', path);
      }
    });

    it('status answers 401 as a failed sign-in for a non-string secret or token', async function () {
      for (const query of ['secret[a]=x', 'secret=a&secret=b', 'token[a]=x']) {
        const before = failedSignIns();
        const res = await api().get('/api/v1/status.json?' + query);
        res.status.should.equal(401, query);
        failedSignIns().should.equal(before + 1, query);
      }
    });

    it('a header secret is always text: a wrong one is refused and the right one still reads', async function () {
      (await api().get('/api/v1/entries.json').set('api-secret', 'not the secret at all')).status.should.equal(401);
      (await api().get('/api/v1/entries.json').set('api-secret', secretHash())).status.should.equal(200);
    });
  });

  function open (path) {
    const socket = io('http://localhost:' + self.port + (path || ''), {
      transports: ['websocket'], forceNew: true, reconnection: false
    });
    self.sockets.push(socket);
    return new Promise(function (resolve, reject) {
      socket.once('connect', function () { resolve(socket); });
      socket.once('connect_error', reject);
    });
  }

  function call (socket, event, message) {
    return new Promise(function (resolve) { socket.emit(event, message, resolve); });
  }

  // A failed `authorize` closes the socket without a reply.
  function authorizeOutcome (socket, message) {
    return new Promise(function (resolve) {
      socket.once('disconnect', function (reason) { resolve({ disconnected: reason }); });
      socket.emit('authorize', message, function (reply) { resolve({ reply: reply }); });
    });
  }

  describe('over the socket', function () {

    for (const field of ['secret', 'token']) {
      for (const { label, value } of NOT_STRINGS) {
        it(`authorize with a ${field} that is ${label} is closed as a failed sign-in`, async function () {
          const before = failedSignIns();
          const socket = await open();
          const outcome = await authorizeOutcome(socket, { client: 'test', [field]: value });
          outcome.should.eql({ disconnected: 'io server disconnect' });
          failedSignIns().should.equal(before + 1);
        });
      }
    }

    it('authorize with the secret as text still reads (control)', async function () {
      const socket = await open();
      const outcome = await authorizeOutcome(socket, { client: 'test', secret: secretHash() });
      outcome.reply.read.should.equal(true);
    });

    for (const path of ['/storage', '/alarm']) {
      for (const { label, value } of NOT_STRINGS) {
        it(`${path} subscribe with an accessToken that is ${label} is refused`, async function () {
          const socket = await open(path);
          const reply = await call(socket, 'subscribe', { accessToken: value });
          reply.should.eql({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN });
        });
      }
    }

    for (const field of ['secret', 'jwtToken']) {
      for (const { label, value } of NOT_STRINGS) {
        it(`/alarm subscribe with a ${field} that is ${label} is refused as a failed sign-in`, async function () {
          const before = failedSignIns();
          const socket = await open('/alarm');
          const reply = await call(socket, 'subscribe', { [field]: value });
          reply.should.eql({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN });
          failedSignIns().should.equal(before + 1);
        });
      }
    }
  });

  describe('the socket recheck', function () {

    it('finds no permission for a non-string secret, token or access token', function () {
      for (const field of ['api_secret', 'token', 'accessToken']) {
        for (const { label, value } of NOT_STRINGS) {
          (self.ctx.authorization.recheck({ [field]: value }) === null).should.equal(true, field + ' ' + label);
        }
      }
      self.ctx.authorization.recheck({ api_secret: secretHash() }).should.have.property('shiros');
    });
  });

  describe('the lookups underneath', function () {

    it('never call a string method on a non-string value', async function () {
      const authorization = self.ctx.authorization;
      const values = [42, { a: 'x' }, ['x', { a: 'x' }], [['x']], Object.create(null), { toString: 1 }];
      for (const value of values) {
        (authorization.authorize(value) === null).should.equal(true);
        (authorization.resolveAccessToken(value) === null).should.equal(true);
        (authorization.storage.findSubject(value) === null).should.equal(true);
        authorization.storage.doesAccessTokenExist(value).should.equal(false);
        self.env.enclave.isApiKey(value).should.equal(false);
        const resolved = await authorization.resolve({ api_secret: value, ip: '192.0.2.1' });
        resolved.should.eql({});
      }
    });
  });
});
