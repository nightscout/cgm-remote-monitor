'use strict';

const assert = require('node:assert/strict');
const connect = require('socket.io-client');
const request = require('supertest');
const policy = require('../lib/server/socket-origin');
const { onlyIn } = require('./fixtures/api3/role');

describe('Socket origin policy', function () {
  function accepts (env, headers, encrypted = false) {
    const req = { headers, socket: { remoteAddress: '127.0.0.1', encrypted } };
    let accepted;
    policy(env).check(req, {}, err => { accepted = !err; });
    return accepted;
  }

  it('matches the browser scheme, normalized host and effective port', function () {
    const env = { trustProxy: 'false' };
    const host = 'Site.Test:443';
    assert.ok(accepts(env, { host, origin: 'https://site.test' }, true));
    assert.ok(accepts(env, { host: '[::1]:1337', origin: 'http://[::1]:1337' }));
    for (const origin of ['http://site.test', 'https://site.test:444', 'https://sub.site.test',
      'https://site.test.example', 'https://site.test/', 'null', '', 'file://site.test',
      'https://user@site.test', 'https://site.test?', 'https://site.test#', 'https://site.test:65536',
      'https://site.test, https://other.test', 'https://site.test\\', ['https://site.test']]) {
      assert.equal(accepts(env, { host, origin }, true), false);
    }
  });

  it('respects proxy trust and the external port with Nightscout Pro headers', function () {
    const headers = { host: 'internal:1337', 'x-forwarded-host': 'site.test:8443',
      'x-forwarded-proto': 'https', origin: 'https://site.test:8443' };
    for (const trustProxy of ['', '1', 'true', '127.0.0.1']) {
      assert.ok(accepts({ trustProxy }, headers));
      assert.equal(accepts({ trustProxy }, { ...headers, origin: 'https://site.test' }), false);
    }
    for (const trustProxy of ['false', '192.0.2.1']) {
      assert.equal(accepts({ trustProxy }, headers), false);
      assert.ok(accepts({ trustProxy }, { ...headers, origin: 'http://internal:1337' }));
    }
  });

  it('requires trusted proxy and browser metadata on both halves of a rewritten polling session', function () {
    const headers = { host: 'site.region.test', 'x-forwarded-host': 'site.region.test',
      'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
    function retry (trustProxy, initial = {}, later = {}, transport = 'polling') {
      const socket = { remoteAddress: '127.0.0.1' };
      const get = { method: 'GET', socket, headers: { ...headers, ...initial }, _query: { transport: 'polling' } };
      const post = { method: 'POST', socket, headers: { ...headers, origin: 'https://site.test', ...later },
        _query: { transport, sid: 'active' } };
      const origins = policy({ trustProxy }, sid => sid === 'active' ? get : undefined);
      origins.check(get, {}, assert.ifError);
      let accepted;
      origins.check(post, {}, err => { accepted = !err; });
      return accepted;
    }
    assert.ok(retry('127.0.0.1'));
    assert.equal(retry('false'), false);
    assert.equal(retry('192.0.2.1'), false);
    assert.equal(retry('1', { origin: 'https://site.region.test' }), false);
    assert.equal(retry('1', {}, {}, 'websocket'), false);
    for (const change of [{ 'sec-fetch-site': undefined }, { 'sec-fetch-mode': 'navigate' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-host': undefined },
      { 'x-forwarded-host': 'site.region.test, other.test' }]) {
      assert.equal(retry('1', change), false);
      assert.equal(retry('1', {}, change), false);
    }
  });

  it('keeps HTTP CORS independent and exceptions exact and per instance', function () {
    const headers = { host: 'site.test', origin: 'https://remote.test' };
    const env = { extendedSettings: { cors: { allowOrigin: '*' } } };
    assert.equal(accepts(env, headers), false);
    const custom = { socketAllowedOrigins: 'https://first.test, https://REMOTE.test:443' };
    assert.ok(accepts(custom, headers));
    assert.equal(accepts(custom, { ...headers, origin: 'https://remote.test:8443' }), false);
    assert.equal(accepts(env, headers), false);
    for (const socketAllowedOrigins of ['*', 'null', 'https://*.test', 'https://site.test/path', 'https://user@site.test']) {
      assert.throws(() => policy({ socketAllowedOrigins }), /SOCKET_ALLOWED_ORIGINS/);
    }
  });

  it('keeps native clients and same-origin GETs, and checks browser fetch metadata when Origin is absent', function () {
    assert.ok(accepts({}, {}));
    assert.ok(accepts({}, { 'sec-fetch-site': 'same-origin' }));
    assert.equal(accepts({}, { 'sec-fetch-site': 'cross-site' }), false);
    assert.equal(accepts({}, { 'sec-fetch-site': 'same-site' }), false);
  });
});

onlyIn('single', 'uses the live Socket.IO server').describe('Socket origin enforcement', function () {
  this.timeout(15000);
  const trusted = 'https://viewer.test';
  const other = 'https://other.test';
  const polling = '/socket.io/?EIO=4&transport=polling';
  let site, baseUrl;

  before(async function () {
    const previous = process.env.SOCKET_ALLOWED_ORIGINS;
    try {
      process.env.SOCKET_ALLOWED_ORIGINS = trusted;
      site = await require('./fixtures/api3/instance').create({ useHttps: false, authDefaultRoles: 'readable' });
      // The Node polling client drops the brackets from IPv6 Host headers.
      // Use IPv4 for this client and test IPv6 authority parsing separately.
      baseUrl = site.baseUrl.replace('[::1]', '127.0.0.1');
    } finally {
      if (previous === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS;
      else process.env.SOCKET_ALLOWED_ORIGINS = previous;
    }
  });

  after(function () { site?.ctx.bus.teardown(); });

  function open (transport, origin, namespace = '') {
    const client = connect(baseUrl + namespace, {
      transports: [transport], forceNew: true, reconnection: false, timeout: 3000,
      extraHeaders: origin === undefined ? {} : { Origin: origin }
    });
    return new Promise((resolve, reject) => {
      client.once('connect', () => { client.disconnect(); resolve(); });
      client.once('connect_error', err => { client.disconnect(); reject(err); });
    });
  }

  for (const transport of ['polling', 'websocket']) {
    it('checks ' + transport + ' before admission on each namespace', async function () {
      for (const ns of ['', '/alarm', '/storage']) {
        await open(transport, baseUrl, ns);
        await open(transport, undefined, ns);
        await open(transport, trusted, ns);
        await assert.rejects(open(transport, other, ns), /xhr poll error|websocket error/);
        await assert.rejects(open(transport, 'null', ns), /xhr poll error|websocket error/);
      }
    });
  }

  it('checks legacy polling and the WebSocket upgrade of an existing session', async function () {
    const http = request(baseUrl);
    const legacy = polling.replace('EIO=4', 'EIO=3');
    await http.get(legacy).set('Origin', other).expect(400);
    await http.get(legacy).expect(200);

    const client = connect(baseUrl, {
      transports: ['polling', 'websocket'], reconnection: false, forceNew: true,
      transportOptions: {
        polling: { extraHeaders: { Origin: baseUrl } },
        websocket: { extraHeaders: { Origin: other } }
      }
    });
    try {
      const engine = client.io.engine;
      await new Promise((resolve, reject) => {
        engine.once('upgradeError', resolve);
        engine.once('upgrade', () => reject(new Error('Unexpected transport upgrade')));
        client.once('connect_error', reject);
      });
      assert.equal(engine.transport.name, 'polling');
      const permissions = await client.timeout(3000).emitWithAck('authorize', {});
      assert.equal(permissions.read, true);
      assert.equal(permissions.write, false);
    } finally {
      client.disconnect();
    }
  });

  it('keeps same-origin polling working when a trusted HTTPS proxy rewrites the host', async function () {
    const http = request(baseUrl);
    const edge = { Host: 'site.region.test', 'X-Forwarded-Host': 'site.region.test',
      'X-Forwarded-Proto': 'https', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors' };
    const dashboard = { ...edge, Origin: 'https://site.test' };
    const res = await http.get(polling).set(edge).expect(200);
    const { sid } = JSON.parse(res.text.slice(1));
    const session = polling + '&sid=' + encodeURIComponent(sid);
    const post = headers => http.post(session).set(headers).type('text').send('40');

    await http.get(polling).set(dashboard).expect(400);
    await http.get(session).set(dashboard).expect(400);
    for (const site of ['same-site', 'cross-site', 'none', 'same-origin, cross-site']) {
      await post({ ...dashboard, 'Sec-Fetch-Site': site }).expect(400);
    }
    for (const origin of ['null', 'http://site.test', 'https://site.test:444', 'https://site.test/']) {
      await post({ ...dashboard, Origin: origin }).expect(400);
    }
    await post({ ...dashboard, 'X-Forwarded-Host': 'other.region.test' }).expect(400);
    const response = await post(dashboard).expect(200);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    const connected = await http.get(session).set(edge).expect(200);
    assert.match(connected.text, /^40/);
    await post({ ...dashboard, Origin: 'https://different.test' }).expect(400);
    await http.post(session).set(dashboard).type('text').send('1').expect(200);
  });

  it('limits polling CORS and checks subsequent requests on the session', async function () {
    const http = request(site.baseUrl);
    await http.options(polling).set('Origin', trusted).set('Access-Control-Request-Method', 'POST')
      .expect(204).expect('Access-Control-Allow-Origin', trusted);
    const denied = await http.get(polling).set('Origin', other).expect(400);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    const res = await http.get(polling).set('Origin', trusted).expect(200).expect('Access-Control-Allow-Origin', trusted);
    const { sid } = JSON.parse(res.text.slice(1));
    assert.ok(sid);
    const session = polling + '&sid=' + encodeURIComponent(sid);
    await http.post(session).set('Origin', other).type('text').send('1').expect(400);
    await http.post(session).set('Origin', trusted).type('text').send('1').expect(200);
  });
});
