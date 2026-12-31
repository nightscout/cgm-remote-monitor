'use strict';

// A local HTTP/2 APNs. redirect(port) sends every provider this process builds
// to it; as a child's preload (NODE_OPTIONS --require, NS_TEST_FAKE_APNS_PORT)
// it does the same for the shipping CLI. The production host is reached as
// 127.0.0.1 and the sandbox as localhost, so :authority shows which was chosen.
// fake.reply(row) answers { status, reason }, { hang: true } for no answer, or
// { act: (stream, session) => {} } to break the exchange after the push was read.
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');

function redirect (port, trust = { rejectUnauthorized: false }) {
  const apn = require('@parse/node-apn'), Provider = apn.Provider;
  apn.Provider = function RedirectedProvider (options) {
    return new Provider({ ...options, address: options.production ? '127.0.0.1' : 'localhost', port, ...trust });
  };
  return () => { apn.Provider = Provider; };
}

async function start () {
  const server = http2.createSecureServer({ key: fs.readFileSync(path.join(__dirname, 'localhost.key')), cert: fs.readFileSync(path.join(__dirname, 'localhost.crt')) });
  const requests = [], sessions = new Set(), sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); });
  const fake = { requests, sockets, reply: () => ({ status: 200 }), port: 0,
    async close () { for (const session of sessions) session.destroy(); await new Promise(resolve => server.close(resolve)); } };
  server.on('session', session => { sessions.add(session); session.on('error', () => {}); session.on('close', () => sessions.delete(session)); });
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.on('error', () => {}); stream.setEncoding('utf8'); stream.on('data', chunk => { body += chunk; });
    stream.on('end', () => {
      const [head, claims] = String(headers.authorization).replace(/^bearer /, '').split('.').slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url')));
      const row = { device: headers[':path'].replace('/3/device/', ''), topic: headers['apns-topic'], pushType: headers['apns-push-type'], priority: headers['apns-priority'],
        production: headers[':authority'].startsWith('127.0.0.1'), jwt: headers.authorization.slice(7), keyId: head.kid, teamId: claims.iss, body: JSON.parse(body) };
      requests.push(row);
      const { status, reason, hang, act } = fake.reply(row);
      if (hang) return;
      if (act) return act(stream, stream.session);
      stream.respond({ ':status': status }); stream.end(reason ? JSON.stringify({ reason }) : '');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fake.port = server.address().port;
  return fake;
}

if (process.env.NS_TEST_FAKE_APNS_PORT) redirect(Number(process.env.NS_TEST_FAKE_APNS_PORT));
module.exports = { start, redirect };
