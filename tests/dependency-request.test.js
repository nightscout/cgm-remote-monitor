'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const {promisify} = require('node:util');
const share = require('share2nightscout-bridge');
const {nightscout} = require('minimed-connect-to-nightscout');

describe('Legacy request consumers', function () {
  const glucose = [{Value: 101, Trend: 4, WT: '/Date(1700000000000)/'}];
  const replies = new Map([
    ['/authenticate', 'fixture-account'],
    ['/login', 'fixture-session'],
    ['/glucose', glucose],
    ['/api/v1/entries.json', {saved: true}]
  ]);
  let server, baseURL, requests;

  beforeEach(async function () {
    requests = [];
    server = http.createServer((req, res) => {
      const url = new URL(req.url, baseURL);
      if (!replies.has(url.pathname)) {
        res.writeHead(404).end();
        return;
      }

      const received = {url, method: req.method, headers: req.headers};
      requests.push(received);
      res.setHeader('Content-Type', 'application/json');
      const reply = () => res.end(JSON.stringify(replies.get(url.pathname)));
      // The legacy Share poll declares a zero-length POST. Reply as soon
      // as its headers arrive, since this endpoint has no input body.
      if (url.pathname === '/glucose') {
        reply();
        return;
      }
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        received.body = Buffer.concat(chunks).toString();
        reply();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseURL = 'http://127.0.0.1:' + server.address().port;
  });

  afterEach(async function () {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  it('authenticates, logs in and reads glucose through the Share bridge', async function () {
    const session = await promisify(share.authorize)({
      auth: baseURL + '/authenticate',
      login: baseURL + '/login',
      accountName: 'fixture-user',
      password: 'fixture-password'
    });
    assert.equal(session.statusCode, 200);
    assert.equal(session.body, 'fixture-session');
    const reading = await promisify(share.fetch)({
      LatestGlucose: baseURL + '/glucose',
      sessionID: session.body,
      maxCount: 3
    });
    assert.equal(reading.statusCode, 200);
    assert.deepEqual(reading.body, glucose);
    assert.deepEqual(requests.map(request => request.url.pathname), ['/authenticate', '/login', '/glucose']);
    assert.deepEqual(requests.map(request => request.method), ['POST', 'POST', 'POST']);
    assert.equal(JSON.parse(requests[0].body).accountName, 'fixture-user');
    assert.equal(JSON.parse(requests[1].body).accountId, 'fixture-account');
    assert.equal(requests[2].url.searchParams.get('sessionID'), 'fixture-session');
    assert.equal(requests[2].url.searchParams.get('maxCount'), '3');
  });

  it('uploads glucose through the MiniMed Nightscout client', async function () {
    const entries = [{sgv: 101, type: 'sgv'}];
    const response = await promisify(nightscout.upload)(entries, baseURL + '/api/v1/entries.json', 'fixture-secret');
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, {saved: true});
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['content-type'], 'application/json');
    assert.match(requests[0].headers['api-secret'], /^[a-f0-9]{40}$/);
    assert.deepEqual(JSON.parse(requests[0].body), entries);
  });
});
