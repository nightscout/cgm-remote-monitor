'use strict';

/*
 * A socket keeps only what its credential holds now.
 *
 * Inbound: dbAdd and the alarm ack are decided on the subject's permission at
 * the event, not on the one captured at authorize/subscribe, and a socket has
 * one ack listener however often it subscribes.
 * Outbound: a socket on a JWT is closed at its exp, so no frame goes out on an
 * expired credential, and the recheck closes a socket whose credential was
 * revoked or lost read. Both close the transport, not the namespace, so a
 * stock client reconnects with the credential it holds now.
 *
 * Synthetic subjects only; AUTH_DEFAULT_ROLES=denied so nothing is granted
 * anonymously.
 */

const http = require('http');
const io = require('socket.io-client');
require('should');
const language = require('../lib/language')();

describe('Socket authorization follows the current credential', function () {
  this.timeout(30000);
  const self = this;
  const CATEGORY = 'socket-authority-test';

  function storage () { return self.ctx.authorization.storage; }

  function createSubject (name, roles) {
    return new Promise(function (resolve, reject) {
      storage().createSubject({ name: 'socket-authority-' + name, roles: roles, notes: '' }, function (err) {
        if (err) return reject(err);
        resolve(storage().subjects.find(s => s.name === 'socket-authority-' + name));
      });
    });
  }

  function setRoles (subject, roles) {
    return new Promise(function (resolve, reject) {
      storage().saveSubject({ _id: subject._id, name: subject.name, roles: roles, notes: '' }, function (err) {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  function removeSubject (subject) {
    return new Promise(function (resolve, reject) {
      storage().removeSubject(subject._id, function (err) { if (err) return reject(err); resolve(); });
    });
  }

  function jwtFor (subject, lifetime) {
    return self.env.enclave.signJWT({ accessToken: subject.accessToken }, lifetime);
  }

  function expOf (token) {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp * 1000;
  }

  // Each client gets its own engine connection, so closing one transport
  // closes only that client.
  function open (path, opts) {
    const socket = io('http://localhost:' + self.port + (path || ''), Object.assign({
      transports: ['websocket'], forceNew: true, reconnection: false
    }, opts || {}));
    socket.reasons = [];
    socket.on('disconnect', function (reason) { socket.reasons.push({ reason: reason, at: Date.now() }); });
    self.sockets.push(socket);
    return socket;
  }

  function connected (socket) {
    if (socket.connected) return Promise.resolve(socket);
    return new Promise(function (resolve, reject) {
      socket.once('connect', function () { resolve(socket); });
      socket.once('connect_error', reject);
    });
  }

  function call (socket, event, message) {
    return new Promise(function (resolve) { socket.emit(event, message, resolve); });
  }

  function disconnected (socket, ms) {
    if (socket.reasons.length) return Promise.resolve(socket.reasons[0]);
    return new Promise(function (resolve) {
      const timer = setTimeout(function () { resolve(null); }, ms);
      socket.once('disconnect', function (reason) { clearTimeout(timer); resolve({ reason: reason, at: Date.now() }); });
    });
  }

  function settle (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms || 200); }); }

  function food () { return { collection: 'food', data: { type: 'food', category: CATEGORY, name: 'synthetic', carbs: 1 } }; }

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'denied';
    self.env.settings.enable = ['careportal', 'api'];
    self.sockets = [];
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      ctx.ddata = require('../lib/data/ddata')();
      require('../lib/api3/')(self.env, ctx);
      self.acked = [];
      ctx.notifications.ackFromClient = function recordAck (level, group, silenceTime) {
        self.acked.push({ level, group, silenceTime });
        return true;
      };
      self.server = http.createServer(require('express')());
      self.ws = require('../lib/server/websocket')(self.env, ctx, self.server);
      self.server.listen(0, function () {
        self.port = self.server.address().port;
        // Fill the retained window, so an authorize is sent the full frame.
        ctx.bus.emit('data-processed');
        done();
      });
    });
  });

  after(function (done) {
    self.sockets.forEach(function (socket) { socket.io.opts.reconnection = false; socket.disconnect(); });
    const subjects = (storage().subjects || []).filter(s => s.name.indexOf('socket-authority-') === 0);
    Promise.all(subjects.map(removeSubject))
      .then(function () { return self.ctx.store.collection(self.env.food_collection).deleteMany({ category: CATEGORY }); })
      .then(function () { self.server.close(function () { done(); }); }, done);
  });

  describe('inbound commands', function () {

    it('refuses a dbAdd once the subject loses write, and once it is deleted', async function () {
      const writer = await createSubject('writer', ['admin']);
      const socket = await connected(open());
      const auth = await call(socket, 'authorize', { client: 'test', token: jwtFor(writer, '8h') });
      auth.write.should.equal(true);

      const first = await call(socket, 'dbAdd', food());
      first.should.not.have.property('result');

      await setRoles(writer, ['readable']);
      (await call(socket, 'dbAdd', food())).should.eql({ result: 'Not permitted' });

      await removeSubject(writer);
      (await call(socket, 'dbAdd', food())).should.eql({ result: 'Not authorized' });
    });

    it('has one ack listener per socket and acts on the permission held at the ack', async function () {
      const acker = await createSubject('acker', ['admin']);
      const reader = await createSubject('reader', ['readable']);
      const socket = await connected(open('/alarm'));
      const before = self.acked.length;

      for (let i = 0; i < 3; i++) {
        (await call(socket, 'subscribe', { accessToken: acker.accessToken })).success.should.equal(true);
      }
      socket.emit('ack', 2, 'default', 60000);
      await settle();
      (self.acked.length - before).should.equal(1, 'three subscribes, one ack');

      const refusals = [];
      socket.on('ack_error', function onRefusal (event) { refusals.push(event); });
      await setRoles(acker, ['readable']);
      socket.emit('ack', 2, 'default', 60000);
      const refused = await socket.timeout(3000).emitWithAck('ack', 2, 'default', 60000);
      (self.acked.length - before).should.equal(1, 'ack refused after the role is stripped');
      refused.should.eql({ success: false });
      refusals.should.eql([{ success: false }], 'only the callback-free refusal emits an error');

      await setRoles(acker, ['admin']);
      socket.emit('ack', 2, 'default', 60000);
      await settle();
      (self.acked.length - before).should.equal(2, 'ack honoured once the role is back');

      // The latest subscribe decides: a read-only token re-subscribing on the
      // same socket cannot ack through the earlier subscription.
      (await call(socket, 'subscribe', { accessToken: reader.accessToken })).success.should.equal(true);
      socket.emit('ack', 2, 'default', 60000);
      await settle();
      (self.acked.length - before).should.equal(2, 'ack refused after a read-only re-subscribe');
    });

    it('refuses a web-path ack once the subject is deleted', async function () {
      const acker = await createSubject('web-acker', ['admin']);
      const socket = await connected(open('/alarm'));
      const before = self.acked.length;
      const reply = await call(socket, 'subscribe', { jwtToken: jwtFor(acker, '8h') });
      reply.ack.should.equal(true);
      socket.emit('ack', 2, 'default', 60000);
      await settle();
      (self.acked.length - before).should.equal(1);

      await removeSubject(acker);
      socket.emit('ack', 2, 'default', 60000);
      await settle();
      (self.acked.length - before).should.equal(1, 'ack refused after the subject is deleted');
    });
  });

  describe('outbound delivery', function () {

    it('closes the transport at the JWT exp, sends no frame past it, and a reconnect with the renewed token is served', async function () {
      const viewer = await createSubject('viewer', ['readable']);
      let held = jwtFor(viewer, '2s');
      const exp = expOf(held);
      const frames = [];
      const socket = open('', { reconnection: true, reconnectionDelay: 100, reconnectionDelayMax: 200 });
      // As the stock web client: authorize on every (re)connect with the token it holds.
      socket.on('connect', function () { socket.emit('authorize', { client: 'web', token: held }); });
      socket.on('dataUpdate', function () { frames.push({ at: Date.now(), id: socket.id }); });
      await connected(socket);
      const first = socket.id;
      await settle();
      frames.filter(f => f.id === first).length.should.be.above(0, 'the full frame on authorize');

      // The client renews before exp but does not re-send authorize.
      held = jwtFor(viewer, '8h');

      // A new reading broadcast just after exp: it must not reach the
      // connection that authorized with the expired token.
      const broadcast = setTimeout(function () {
        const now = Date.now();
        self.ctx.ddata.sgvs = self.ctx.ddata.sgvs.concat([{ mills: now, mgdl: 101, sgv: 101, type: 'sgv', direction: 'Flat' }]);
        self.ctx.ddata.lastUpdated = now;
        self.ctx.bus.emit('data-processed');
      }, exp - Date.now() + 300);

      const closed = await disconnected(socket, exp - Date.now() + 3000);
      if (closed) await connected(socket);
      await settle(800);
      clearTimeout(broadcast);
      frames.filter(f => f.id === first && f.at >= exp).length.should.equal(0, 'no frame on the expired credential');
      (closed !== null).should.equal(true, 'socket must be closed at exp');
      closed.reason.should.equal('transport close');
      closed.at.should.be.within(exp, exp + 1000);
      frames.filter(f => f.id !== first).length.should.be.above(0, 'the reconnect is sent the full frame');
      socket.reasons.length.should.equal(1);
    });

    it('closes an alarm subscription at its JWT exp', async function () {
      const viewer = await createSubject('alarm-viewer', ['readable']);
      const token = jwtFor(viewer, '2s');
      const socket = await connected(open('/alarm'));
      (await call(socket, 'subscribe', { jwtToken: token })).read.should.equal(true);
      const closed = await disconnected(socket, expOf(token) - Date.now() + 3000);
      (closed !== null).should.equal(true, 'alarm socket must be closed at exp');
      closed.reason.should.equal('transport close');
    });

    it('the recheck closes sockets whose credential lost read or was revoked, and keeps the rest', async function () {
      const viewer = await createSubject('lost-read', ['readable']);
      const uploader = await createSubject('storage-revoked', ['readable']);
      const control = await createSubject('control', ['readable']);

      const main = await connected(open());
      (await call(main, 'authorize', { client: 'test', token: jwtFor(viewer, '8h') })).read.should.equal(true);
      const alarm = await connected(open('/alarm'));
      (await call(alarm, 'subscribe', { accessToken: viewer.accessToken })).success.should.equal(true);
      const store = await connected(open('/storage'));
      (await call(store, 'subscribe', { accessToken: uploader.accessToken, collections: ['entries'] })).success.should.equal(true);
      const kept = await connected(open());
      (await call(kept, 'authorize', { client: 'test', token: jwtFor(control, '8h') })).read.should.equal(true);

      self.ws.authority.sweep();
      await settle();
      [main, alarm, store, kept].forEach(socket => socket.connected.should.equal(true));

      await setRoles(viewer, ['denied']);
      await removeSubject(uploader);
      self.ws.authority.sweep();

      (await disconnected(main, 2000) || {}).reason.should.equal('transport close');
      (await disconnected(alarm, 2000) || {}).reason.should.equal('transport close');
      (await disconnected(store, 2000) || {}).reason.should.equal('transport close');
      await settle();
      kept.connected.should.equal(true);
    });
  });
});
