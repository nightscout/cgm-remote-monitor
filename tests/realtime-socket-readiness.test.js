'use strict';

// covers: lib/server/realtime/socket-server.js
//
// Realtime restart (contracts C5(6)): a new socket session is accepted only
// while the process is ready; before that it is answered 503 with a jittered
// Retry-After within the constant bound, over polling and over a websocket
// upgrade.
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const socketServer = require('../lib/server/realtime/socket-server');

describe('realtime socket server: new sessions wait for readiness', function () {
  let server, attached, ready, port;
  const refusals = [];
  beforeEach(async function () {
    ready = false; refusals.length = 0;
    server = http.createServer();
    attached = socketServer.attach(server, { maxMessageBytes: 65536, ready: () => ready,
      protocol: { bind () {}, prepare: async () => {}, handshakeRefused: code => refusals.push(code) },
      admission: { resolve: async () => '00000000-0000-4000-8000-000000000001' } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  afterEach(async function () {
    await attached.close();
    await new Promise(resolve => server.close(resolve));
  });
  const poll = () => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/socket.io/?EIO=4&transport=polling' }, res => {
    res.resume(); res.on('end', () => resolve(res));
  }).on('error', reject));
  const upgrade = () => new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write('GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
      'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
    let text = '';
    socket.on('data', chunk => { text += chunk; if (text.includes('\r\n\r\n')) { socket.destroy(); resolve(text); } });
    socket.on('error', reject);
  });
  const bounded = value => {
    const seconds = Number(value);
    assert.ok(Number.isInteger(seconds) && seconds >= socketServer.RETRY_AFTER_SECONDS.min && seconds <= socketServer.RETRY_AFTER_SECONDS.max, 'Retry-After ' + value);
  };

  it('answers a polling handshake 503 with a bounded Retry-After until ready, then accepts it', async function () {
    const refused = await poll();
    assert.equal(refused.statusCode, 503);
    bounded(refused.headers['retry-after']);
    assert.deepEqual(refusals, ['REALTIME_NOT_READY']);
    ready = true;
    assert.equal((await poll()).statusCode, 200);
  });

  it('answers a websocket handshake 503 with a bounded Retry-After until ready, then upgrades it', async function () {
    const refused = await upgrade();
    assert.match(refused, /^HTTP\/1\.1 503 /);
    bounded(/\r\nRetry-After: (\d+)\r\n/.exec(refused)[1]);
    ready = true;
    assert.match(await upgrade(), /^HTTP\/1\.1 101 /);
  });
});
