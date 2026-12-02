'use strict';

// The realtime role's Socket.IO server on its HTTP listener (BF-233).
// Shutdown closes the transports (engine.close via io.close), never each
// socket from the server side. A server-side disconnect makes socket.io-client
// stop for good ("io server disconnect"), which left every stock browser dark
// after a restart; and each such polling socket kept its engine connection and
// two timers waiting for a client that no longer polls, which held the process
// past the 10 s shutdown bound (measured: 829 TCP sockets and 1,656 timers left
// after stop() for 828 disconnected sockets). A transport close makes the
// client reconnect with its own backoff.
//
// Restart (C5(6)): while `ready()` is false (the process's /healthz/ready), a
// new session (an engine.io request without a sid, polling or websocket) is
// answered 503 REALTIME_NOT_READY with a Retry-After jittered over a constant
// bound, so clients spread their retries, unless `loaded(request)` says the
// slice, still priming, has already loaded the request's tenant: that session
// proceeds to admission as usual. Sessions already open are left to their own
// checks.
const http = require('node:http');
const protocolFactory = require('./protocol');
const NAMESPACES = Object.freeze(['/', '/storage', '/alarm']);
const RETRY_AFTER_SECONDS = Object.freeze({ min: 1, max: 5 });
const NOT_READY_BODY = JSON.stringify({ error: 'REALTIME_NOT_READY' });
const retryAfter = () => String(RETRY_AFTER_SECONDS.min + Math.floor(Math.random() * (RETRY_AFTER_SECONDS.max - RETRY_AFTER_SECONDS.min + 1)));
function notReady (res) {
  const seconds = retryAfter();
  if (res instanceof http.ServerResponse) {
    res.writeHead(503, { 'Retry-After': seconds, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(NOT_READY_BODY), Connection: 'close' });
    res.end(NOT_READY_BODY); return;
  }
  // An upgrade: engine.io's response stand-in only holds the raw socket.
  res.socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: ' + seconds + '\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ' +
    Buffer.byteLength(NOT_READY_BODY) + '\r\n\r\n' + NOT_READY_BODY);
}
function attach (server, { protocol, admission, maxMessageBytes, ready, loaded }) {
  if (typeof server?.listen !== 'function' || typeof protocol?.bind !== 'function' || typeof admission?.resolve !== 'function') throw new TypeError('Realtime socket server requires a listener, protocol and admission');
  if (ready !== undefined && typeof ready !== 'function' || loaded !== undefined && typeof loaded !== 'function') throw new TypeError('Realtime socket readiness must be a function');
  const refusedHandshake = code => { if (typeof protocol.handshakeRefused === 'function') protocol.handshakeRefused(code); };
  const io = require('socket.io')({}).listen(server, { allowEIO3: true, transports: ['polling', 'websocket'], maxHttpBufferSize: maxMessageBytes,
    // A handshake refusal is an HTTP error the stock client retries with its
    // own backoff; it is counted (protocol.handshakeRefused), never a cap.
    allowRequest: (request, callback) => {
      if (!protocolFactory.origin(request)) { refusedHandshake('REALTIME_ORIGIN_REFUSED'); return callback(null, false); }
      admission.resolve(request).then(() => callback(null, true), error => { refusedHandshake(error?.code || 'SOCKET_ADMISSION_REFUSED'); callback(null, false); });
    } });
  if (ready) io.engine.use((req, res, next) => {
    if (ready() === true || new URL(req.url, 'http://internal.invalid').searchParams.has('sid')) return next();
    const refuse = () => { refusedHandshake('REALTIME_NOT_READY'); notReady(res); };
    if (!loaded) return refuse();
    Promise.resolve().then(() => loaded(req)).then(yes => yes === true ? next() : refuse(), refuse);
  });
  for (const namespace of NAMESPACES) {
    const channel = io.of(namespace);
    channel.use((socket, next) => protocol.prepare(socket).then(() => next(), error => { refusedHandshake('REALTIME_HANDSHAKE_REFUSED:' + (error?.code || 'UNSPECIFIED')); next(new Error('REALTIME_HANDSHAKE_REFUSED')); }));
    channel.on('connection', socket => protocol.bind(socket, namespace));
  }
  let closing;
  return Object.freeze({ io,
    // Close every transport and keep listening: each client sees a transport
    // close and reconnects with its own backoff (never a server disconnect).
    drop () { for (const client of Object.values(io.engine?.clients || {})) { try { client.close(); } catch { /* already closing */ } } },
    close () {
      if (closing) return closing;
      closing = io.close(); // namespaces, then engine.close(): every transport closes
      return closing;
    } });
}
module.exports = { attach, NAMESPACES, RETRY_AFTER_SECONDS };
