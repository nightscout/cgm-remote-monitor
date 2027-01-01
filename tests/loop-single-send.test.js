'use strict';

// A Loop remote command can dose insulin, so one command is sent to APNs at most
// once, and the reply says "failed" only when Loop cannot have received it
// (maintainer decision, 2026-12-27).
// covers: lib/server/loop.js, lib/api2/loop-notification-errors.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http2 = require('node:http2');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const errorMessage = require('../lib/api2/loop-notification-errors');
const fakeApns = require('./fixtures/fake-apns');

const bolus = { eventType: 'Remote Bolus Entry', remoteBolus: '1.5', otp: '987654' };
const UNKNOWN = /^Nightscout did not get a clear answer from Apple, so it is not known whether Loop received this command\. It may still arrive\. Check Loop before sending it again\.$/;
const NOT_SENT = /could not connect to Apple's push service\. The command was not sent\./;

describe('Loop remote commands are sent once', function () {
  this.timeout(20000);
  const original = { log: console.log, error: console.error };
  let apns, loop, restore;

  before(async function () {
    apns = await fakeApns.start();
    loop = require('../lib/server/loop')({ extendedSettings: { loop: {
      apnsKey: crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' })
      , apnsKeyId: 'TESTKEY001', developerTeamId: 'TEAMID1234'
    } } }, { ddata: { profiles: [{ loopSettings: { deviceToken: 'synthetic-device-token', bundleIdentifier: 'com.example.loop' } }] } });
  });
  after(function () { return apns.close(); });
  beforeEach(function () {
    apns.requests.length = 0;
    restore = fakeApns.redirect(apns.port);
    console.log = console.error = function () {};
  });
  afterEach(function () { restore(); Object.assign(console, original); });

  function through (port, trust) { restore(); restore = fakeApns.redirect(port, trust); }

  async function listen (handler, options) {
    const server = net.createServer(options || {}, handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return server;
  }

  // The text the caregiver reads, or 'OK'. A second answer fails the test.
  async function send (limit = 12000) {
    let answers = 0;
    const answer = await Promise.race([
      new Promise(resolve => loop.sendNotification(bolus, '192.0.2.1', error => { answers++; resolve(error ? errorMessage(error) : 'OK'); }))
      , delay(limit, 'NO REPLY', { ref: false })]);
    await delay(20);
    assert(answers <= 1, 'answered once');
    return answer;
  }

  it('sends one push when APNs refuses it, then does not answer, then would accept it', async function () {
    apns.reply = () => [{ status: 503, reason: 'ServiceUnavailable' }, { hang: true }][apns.requests.length - 1] || { status: 200 };
    const text = await send();
    assert.equal(apns.requests.length, 1);
    assert.match(text, /^Failed to send notification \(APNs: ServiceUnavailable\)\./);
  });

  for (const [status, reason] of [[400, 'BadDeviceToken'], [403, 'ExpiredProviderToken'], [403, 'InvalidProviderToken'],
    [408, 'IdleTimeout'], [410, 'Unregistered'], [429, 'TooManyRequests'], [503, 'ServiceUnavailable']]) {
    it('reports a refusal once, with Apple\'s reason: ' + status + ' ' + reason, async function () {
      apns.reply = () => apns.requests.length === 1 ? { status, reason } : { status: 200 };
      const text = await send();
      assert.equal(apns.requests.length, 1);
      assert(text.startsWith('Failed to send notification (APNs: ' + reason + ').'), text);
    });
  }

  // Each of these ends after the push was read, so Loop may act on it.
  for (const [name, reply] of [
    ['never answers', { hang: true }],
    ['resets the stream', { act: stream => stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR) }],
    ['refuses the stream', { act: stream => stream.close(http2.constants.NGHTTP2_REFUSED_STREAM) }],
    ['drops the connection', { act: (stream, session) => session.destroy() }],
    ['closes the TCP connection', { act: () => { for (const socket of apns.sockets) socket.destroy(); } }],
    ['goes away', { act: (stream, session) => session.goaway(http2.constants.NGHTTP2_INTERNAL_ERROR, 0) }],
    ['answers a status with no reason', { status: 502 }],
    ['answers something that is not Apple\'s', { act: stream => { stream.respond({ ':status': 500 }); stream.end('not json'); } }]
  ]) {
    it('says it is not known whether the command arrived when Apple ' + name, async function () {
      apns.reply = () => apns.requests.length === 1 ? reply : { status: 200 };
      const text = await send();
      assert.equal(apns.requests.length, 1, 'one push');
      assert.match(text, UNKNOWN);
    });
  }

  it('says it is not known, with Apple\'s reason, after an internal error at Apple', async function () {
    apns.reply = () => apns.requests.length === 1 ? { status: 500, reason: 'InternalServerError' } : { status: 200 };
    const text = await send();
    assert.equal(apns.requests.length, 1);
    assert.match(text, /APNs: InternalServerError/);
    assert.match(text, /not known whether Loop received this command\. It may still arrive\. Check Loop before sending it again\.$/);
  });

  describe('when no connection to Apple is made', function () {
    it('says the command was not sent when the connection is refused', async function () {
      const server = await listen(() => {}), port = server.address().port;
      await new Promise(resolve => server.close(resolve));
      through(port);
      assert.match(await send(), NOT_SENT);
    });

    it('says the command was not sent when Apple\'s certificate is not trusted', async function () {
      through(apns.port, {});
      assert.match(await send(), NOT_SENT);
      assert.equal(apns.requests.length, 0);
    });

    it('says the command was not sent when the connection never completes, and never sends it later', async function () {
      // Holds the connection for 6 s, past the library's 5 s, then lets it complete.
      const server = await listen(socket => {
        socket.on('error', () => {}); socket.pause();
        setTimeout(() => { const up = net.connect(apns.port, '127.0.0.1'); up.on('error', () => {}); socket.pipe(up).pipe(socket); }, 6000);
      });
      try {
        through(server.address().port);
        assert.match(await send(), NOT_SENT);
        await delay(2500);
        assert.equal(apns.requests.length, 0);
      } finally { await new Promise(resolve => server.close(resolve)); }
    });
  });

  describe('when Apple stops reading', function () {
    let server, deaf, open;
    // Passes everything until `deaf`, then nothing more from Nightscout, and never closes.
    beforeEach(async function () {
      deaf = false; open = new Set();
      server = await listen(socket => {
        const up = net.connect({ port: apns.port, host: '127.0.0.1', allowHalfOpen: true });
        for (const side of [socket, up]) side.on('error', () => {});
        socket.on('data', chunk => { if (!deaf) up.write(chunk); }); up.on('data', chunk => socket.write(chunk));
        open.add(socket); socket.on('close', () => { open.delete(socket); up.destroy(); }); socket.on('end', () => { if (!deaf) up.end(); });
      }, { allowHalfOpen: true });
      through(server.address().port);
    });
    afterEach(async function () { for (const socket of open) socket.destroy(); await new Promise(resolve => server.close(resolve)); });

    // Half-closing is not enough: a socket Nightscout still holds accepts more
    // data, one it has destroyed resets the peer that sends it.
    async function released () {
      assert.equal(open.size, 1, 'the peer has not closed');
      for (let i = 0; i < 20 && open.size; i++) { for (const socket of open) socket.write(Buffer.alloc(1)); await delay(20); }
      return open.size === 0;
    }

    it('answers within the time limit after a 500, and closes its connection', async function () {
      apns.reply = () => { deaf = true; return { status: 500, reason: 'InternalServerError' }; };
      assert.match(await send(10000), UNKNOWN);
      assert(await released(), 'the connection is still open');
    });

    it('closes its connection after no answer', async function () {
      apns.reply = () => { deaf = true; return { hang: true }; };
      assert.match(await send(), UNKNOWN);
      assert(await released(), 'the connection is still open');
    });
  });
});
