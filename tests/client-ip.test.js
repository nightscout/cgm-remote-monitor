'use strict';

const withPorts = require('./fixtures/storage-ports');

const assert = require('node:assert/strict');
const http = require('node:http');
const request = require('supertest');
const express = require('express');
const { Server } = require('socket.io');
const connect = require('socket.io-client');
const { trustFor, clientIPFor } = require('../lib/server/client-ip');

// A resolver or policy for one TRUST_PROXY value, as Nightscout builds it from env.
const resolverFor = trustProxy => clientIPFor({ trustProxy });
const policyFor = trustProxy => trustFor({ trustProxy });

function raw (peer, headers = {}) { return { socket: { remoteAddress: peer }, headers }; }

// bf2/auth-hardening: with TRUST_PROXY unset the client address comes from
// forwarded-for, exactly as on dev, and forwarded-for keeps module-level state:
// it moves whichever header family last matched to the front of its search
// order. Tests that assert the default reset that order to the package's
// initial one first, which is what a freshly started Nightscout has.
const forwardedFor = require('forwarded-for');
const INITIAL_ORDER = ['fastly-client-ip', 'x-forwarded-for', 'z-forwarded-for', 'forwarded', 'x-real-ip'];
function freshProcessOrder () {
  forwardedFor.proxies.sort((a, b) => INITIAL_ORDER.indexOf(a.ip) - INITIAL_ORDER.indexOf(b.ip));
}

function appFor (trustProxy) {
  const app = express();
  const env = { trustProxy };
  app.set('trust proxy', trustFor(env));
  const resolve = clientIPFor(env);
  app.get('/', (req, res) => res.json({ ip: resolve(req), expressIP: req.ip, secure: req.secure, hostname: req.hostname }));
  return app;
}

describe('explicit trusted proxies', function () {
  it('ignores every forwarding header for direct peers, independently of request history', function () {
    const resolve = resolverFor('false');
    for (let cycle = 0; cycle < 2; cycle++) {
      for (const headers of [
        { 'fastly-client-ip': '192.0.2.1', 'x-real-ip': '192.0.2.2' },
        { 'x-real-ip': '192.0.2.2' },
        { 'x-forwarded-for': '198.51.100.77', forwarded: 'for=198.51.100.88', 'z-forwarded-for': '192.0.2.3' }
      ]) assert.equal(resolve(raw('203.0.113.10', headers)), '203.0.113.10');
    }
  });

  it('walks trusted hops from right to left and stops at the first untrusted address', function () {
    const resolve = resolverFor('10.1.0.0/16,2001:db8:1::/48');
    assert.equal(resolve(raw('10.1.0.2', { 'x-forwarded-for': '192.0.2.99, 198.51.100.4, 10.1.0.3' })), '198.51.100.4');
    assert.equal(resolve(raw('10.2.0.2', { 'x-forwarded-for': '198.51.100.4' })), '10.2.0.2');
    assert.equal(resolve(raw('::ffff:10.1.0.2', { 'x-forwarded-for': '2001:db8:2::4, 2001:db8:1::3' })), '2001:db8:2::4');
    assert.equal(resolve(raw('2001:db8:1::2', { 'x-forwarded-for': '2001:db8:2::4' })), '2001:db8:2::4');
  });

  // GHSA-jqcg-44mw-7w3h: proxy-addr before 2.0.8 compiles an IPv6 subnet with
  // zero leading bits so that it matches every IPv4 address, which made any
  // client a trusted proxy. 2.0.8 matches only the block the entry names.
  it('trusts only the IPv4 block an IPv6-notation entry names', function () {
    for (const entry of ['::ffff:10.0.0.0/8', '::/1']) {
      const resolve = resolverFor(entry);
      assert.equal(resolve(raw('203.0.113.10', { 'x-forwarded-for': '192.0.2.1' })), '203.0.113.10');
    }
    const resolve = resolverFor('::ffff:10.0.0.0/104');
    assert.equal(resolve(raw('203.0.113.10', { 'x-forwarded-for': '192.0.2.1' })), '203.0.113.10');
    assert.equal(resolve(raw('10.1.2.3', { 'x-forwarded-for': '192.0.2.1' })), '192.0.2.1');
  });

  it('ignores alternate headers even for trusted peers', function () {
    const resolve = resolverFor('10.1.0.2');
    for (let cycle = 0; cycle < 2; cycle++) {
      assert.equal(resolve(raw('10.1.0.2', { 'x-real-ip': '192.0.2.1' })), '10.1.0.2');
      assert.equal(resolve(raw('10.1.0.2', { 'x-real-ip': '192.0.2.1', 'fastly-client-ip': '192.0.2.2', 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4');
    }
  });

  // CHANGED FROM THE CHERRY-PICKED TEST (395f3207), AND WHY: it asserted that
  // `198.51.100.4:1234` and `[2001:db8::4]:1234` fall back to the peer. Azure
  // App Service writes every X-Forwarded-For entry with a port, so under that
  // rule no explicit TRUST_PROXY value worked there: every visitor resolved to
  // the front end's address and shared one failed-login delay. A numeric port
  // on a valid address is now removed; the other malformed values below still
  // fall back to the peer, as before.
  it('removes a numeric port from a forwarded address', function () {
    const resolve = resolverFor('10.1.0.2');
    for (const [value, expected] of [
      ['198.51.100.4:1234', '198.51.100.4'],
      ['[2001:db8::4]:1234', '2001:db8::4'],
      ['[2001:db8::4]', '2001:db8::4']
    ]) {
      assert.equal(resolve(raw('10.1.0.2', { 'x-forwarded-for': value })), expected);
    }
  });

  it('resolves an Azure-style chain, where the front end adds client:port, with a hop count', function () {
    const resolve = resolverFor('1');
    assert.equal(resolve(raw('10.1.0.2', { 'x-forwarded-for': '192.0.2.99, 198.51.100.4:51234' })), '198.51.100.4');
    assert.equal(resolve(raw('10.1.0.2', { 'x-forwarded-for': '198.51.100.4:51234' })), '198.51.100.4');
  });

  it('falls back to the peer for malformed addresses', function () {
    const resolve = resolverFor('10.1.0.2');
    for (const value of ['unknown', '"198.51.100.4"', '198.51.100.4:abc', '198.51.100.4:1234567', '[not-an-ip]:443']) {
      assert.equal(resolve(raw('10.1.0.2', { 'x-forwarded-for': value })), '10.1.0.2');
    }
  });

  it('rejects permissive shortcuts and invalid configuration', function () {
    for (const value of ['loopback', '*', '10.0.0.1,', '10.0.0.0/33', '::1/129']) {
      assert.throws(() => policyFor(value));
    }
  });

  it('keeps policies isolated between application instances', function () {
    const trusted = resolverFor('10.1.0.2');
    const direct = resolverFor('false');
    const req = raw('10.1.0.2', { 'x-forwarded-for': '198.51.100.4' });
    assert.equal(trusted(req), '198.51.100.4');
    assert.equal(direct(req), '10.1.0.2');
    assert.equal(trusted(req), '198.51.100.4');
  });

  it('uses the same explicit trust for HTTP IP, hostname and TLS metadata', async function () {
    for (const trusted of [false, true]) {
      const res = await request(appFor(trusted ? '127.0.0.1,::1' : 'false')).get('/')
        .set('Host', 'direct.example').set('X-Forwarded-For', '198.51.100.4')
        .set('X-Forwarded-Host', 'edge.example').set('X-Forwarded-Proto', 'https').expect(200);
      assert.equal(res.body.ip, res.body.expressIP);
      assert.equal(res.body.ip === '198.51.100.4', trusted);
      assert.equal(res.body.secure, trusted);
      assert.equal(res.body.hostname, trusted ? 'edge.example' : 'direct.example');
    }
  });

  // CHANGED FROM THE CHERRY-PICKED TEST (395f3207), AND WHY: bf/throttle
  // (merged into this branch before the backport) changed the delay list's
  // interface from a bare address string to the keys returned by keysFor(). The
  // modernization version of this test hands the list raw address strings,
  // which the new list ignores, so it failed here. Only the calls are adapted
  // (addr = the key keysFor() derives from the resolved address); every
  // expectation is the one 395f3207 asserts.
  it('prevents spoofed IPs from escaping the authentication delay list', function () {
    const resolve = resolverFor('false');
    const delay = require('../lib/authorization/delaylist')({settings: {authFailDelay: 10000}});
    const addr = ip => delay.keysFor({ ip });
    delay.addFailedRequest(addr(resolve(raw('203.0.113.10', { 'x-forwarded-for': '192.0.2.1' }))));
    assert.ok(delay.shouldDelayRequest(addr(resolve(raw('203.0.113.10', { 'x-forwarded-for': '192.0.2.2' })))) > 0);
    assert.equal(delay.shouldDelayRequest(addr('203.0.113.11')), false);
    delay.requestSucceeded(addr(resolve(raw('203.0.113.10'))));
    assert.equal(delay.shouldDelayRequest(addr('203.0.113.10')), false);
  });

  for (const transport of ['polling', 'websocket']) {
    it('applies the policy to raw Socket.IO ' + transport + ' handshakes over two lifecycles', async function () {
      for (const trusted of [false, true]) {
        const server = http.createServer();
        const io = new Server(server);
        const resolve = resolverFor(trusted ? '127.0.0.1,::1' : 'false');
        io.on('connection', socket => socket.emit('client-address', resolve(socket.request)));
        await new Promise(done => server.listen(0, '127.0.0.1', done));
        try {
          for (let cycle = 0; cycle < 2; cycle++) {
            const client = connect('http://127.0.0.1:' + server.address().port, {
              transports: [transport], reconnection: false, forceNew: true,
              extraHeaders: { 'X-Forwarded-For': '198.51.100.4' }
            });
            try {
              const address = await new Promise((resolve, reject) => {
                client.once('client-address', resolve);
                client.once('connect_error', reject);
              });
              assert.equal(address, trusted ? '198.51.100.4' : '127.0.0.1');
            } finally { client.disconnect(); }
          }
        } finally { await new Promise(done => io.close(done)); }
      }
    });
  }

  it('passes the configured client IP to API v3 authentication', async function () {
    const security = require('../lib/api3/security');
    for (const trusted of [false, true]) {
      const env = { trustProxy: trusted ? '10.1.0.2' : 'false' };
      const app = express();
      app.set('API3_SECURITY_ENABLE', true);
      const req = raw('10.1.0.2', { 'x-forwarded-for': '198.51.100.4' });
      req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
      let observed;
      const ctx = { authorization: { resolve(data, callback) { observed = data; callback(null, {shiros: []}); } } };
      await security.authenticate({app, ctx, env, req, res: {}});
      assert.equal(observed.ip, trusted ? '198.51.100.4' : '10.1.0.2');
      assert.equal(observed.token, 'owned-test-token');
    }
  });

  // lib/api3/security.js keys the failed-login delay with the policy compiled
  // from opCtx.env, the one every other consumer reads. A 'trust proxy' the v3
  // app sets itself, or inherits from the app it is mounted under, is Express's
  // (req.ip, req.secure) and does not move the key.
  it('keys API v3 authentication on env, not on the v3 app\'s own trust proxy', async function () {
    const security = require('../lib/api3/security');
    const keyThrough = async (envTrust, appTrust) => {
      const parent = express();
      parent.set('trust proxy', policyFor('true'));
      const v3 = express();
      v3.set('trust proxy', policyFor(appTrust));
      parent.use('/api/v3', v3);
      v3.set('API3_SECURITY_ENABLE', true);
      freshProcessOrder();
      const req = raw('10.1.0.2', { 'x-forwarded-for': '198.51.100.4, 203.0.113.50' });
      req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
      let observed;
      const ctx = { authorization: { resolve (data, callback) { observed = data; callback(null, { shiros: [] }); } } };
      await security.authenticate({ app: v3, ctx, env: { trustProxy: envTrust }, req, res: {} });
      return observed.ip;
    };
    for (const appTrust of [undefined, 'false', '2', 'true']) {
      assert.equal(await keyThrough(undefined, appTrust), '198.51.100.4', String(appTrust));
      assert.equal(await keyThrough('1', appTrust), '203.0.113.50', String(appTrust));
      assert.equal(await keyThrough('false', appTrust), '10.1.0.2', String(appTrust));
    }
  });

  // One way to do it: a second export (a raw compiler, a resolver built from a
  // bare value) would let new code compile its own policy again.
  it('exports only trustFor and clientIPFor', function () {
    assert.deepEqual(Object.keys(require('../lib/server/client-ip')).sort(), ['clientIPFor', 'trustFor']);
  });

  // app.js hands Express the same compiled policy every other consumer reads,
  // so req.ip, req.secure and the failed-login key cannot disagree.
  it('compiles one TRUST_PROXY policy per env and hands that one to Express', function () {
    const createApp = require('../lib/server/app');
    for (const value of [undefined, 'false', 'true', '1', '10.1.0.2']) {
      const env = { name: 'proxy-test', version: '1', trustProxy: value,
        insecureUseHttp: false, secureHstsHeader: false, static_files: '/static', settings: require('../lib/settings')() };
      const trust = trustFor(env);
      assert.equal(trustFor(env), trust, String(value));
      assert.equal(clientIPFor(env), clientIPFor(env), String(value));
      const app = createApp(env, { bootErrors: [{ desc: 'test', err: 'test' }] });
      assert.equal(app.get('trust proxy fn'), trust, String(value));
      env.trustProxy = '2';
      assert.equal(trustFor(env).trustedHops, 2, String(value));
    }
  });

  it('passes the configured client IP to HTTP authorization', function () {
    const init = require('../lib/authorization');
    for (const trusted of [false, true]) {
      const env = { trustProxy: trusted ? '10.1.0.2' : 'false', settings: {} };
      const ctx = withPorts({ store: {collection() { return {}; }}, language: {translate: text => text} });
      const authorization = init(env, ctx);
      let observed;
      authorization.resolve = data => { observed = data; };
      const req = raw('10.1.0.2', { 'x-forwarded-for': '198.51.100.4' });
      req.header = () => undefined;
      req.query = {};
      authorization.resolveWithRequest(req, () => {});
      assert.equal(observed.ip, trusted ? '198.51.100.4' : '10.1.0.2');
    }
  });

  it('enforces the actual Nightscout HTTPS redirect against untrusted headers', async function () {
    const createApp = require('../lib/server/app');
    for (const trusted of [false, true]) {
      const env = { name: 'proxy-test', version: '1', trustProxy: trusted ? '127.0.0.1,::1' : 'false',
        insecureUseHttp: false, secureHstsHeader: false, static_files: '/static', settings: require('../lib/settings')() };
      const app = createApp(env, { bootErrors: [{ desc: 'test', err: 'test' }] });
      await request(app).get('/robots.txt').set('X-Forwarded-Proto', 'https').expect(trusted ? 200 : 307);
      await request(app).get('/robots.txt').expect(307);
    }
  });
});

describe('proxy compatibility default', function () {
  // !!! EXPECTATIONS CHANGED FROM THE CHERRY-PICKED TEST (395f3207) !!!
  //
  // 395f3207 asserts its own fixed-precedence reimplementation of the legacy
  // header handling. This branch keeps dev's actual behaviour instead (see the
  // BACKPORT DIFFERENCE note in lib/server/client-ip.js), so two expectations
  // are changed to what dev 74fc6619 returns, and each assertion now starts
  // from a freshly started process's header order:
  //   1. 'x-real-ip' + 'x-forwarded-for': 395f3207 expects x-forwarded-for on
  //      every cycle. Dev returns x-forwarded-for only while no earlier request
  //      has matched x-real-ip alone; after one has, dev returns x-real-ip.
  //      Pinned separately below, as history dependence.
  //   2. peer '::1', 'x-forwarded-for: 2001:db8::4, ::1': 395f3207 expects
  //      2001:db8::4. Dev rejects the chain (the space before the second IPv6
  //      entry defeats forwarded-for's IPv6 check) and returns the peer, '::1'.
  // Every other expectation is 395f3207's, unchanged.
  it('retains validated legacy client headers (dev precedence, from a fresh process)', function () {
    for (const setting of [undefined, null, '', '   ']) {
      const resolve = resolverFor(setting);
      const fresh = req => { freshProcessOrder(); return resolve(req); };
      for (let cycle = 0; cycle < 2; cycle++) {
        assert.equal(fresh(raw('10.1.0.2', {'x-real-ip': '198.51.100.4'})), '198.51.100.4');
        assert.equal(fresh(raw('10.1.0.3', {'x-real-ip': '198.51.100.4', 'x-forwarded-for': '198.51.100.5, 10.1.0.2'})), '198.51.100.5');
        assert.equal(fresh(raw('10.1.0.3', {'fastly-client-ip': '198.51.100.6', 'x-forwarded-for': '198.51.100.5'})), '198.51.100.6');
        for (const header of ['z-forwarded-for', 'forwarded']) {
          assert.equal(fresh(raw('10.1.0.2', {[header]: '198.51.100.7'})), '198.51.100.7');
        }
        assert.equal(fresh(raw('10.1.0.2', {'x-forwarded-for': '198.51.100.4:443, 10.1.0.3:1234'})), '198.51.100.4');
        assert.equal(fresh(raw('::1', {'x-forwarded-for': '2001:db8::4, ::1'})), '::1'); // CHANGED: 395f3207 expects '2001:db8::4'
        for (const value of ['unknown', '198.51.100.4, unknown', 'for=198.51.100.4', '']) {
          assert.equal(fresh(raw('10.1.0.2', {'x-forwarded-for': value, 'x-real-ip': '198.51.100.9'})), '10.1.0.2');
        }
        assert.equal(fresh(raw('10.1.0.2')), '10.1.0.2');
      }
    }
    freshProcessOrder();
  });

  for (const setting of [undefined, '', 'false', '127.0.0.1,::1']) {
    const enabled = setting !== 'false';
    it('handles HTTPS, client identity and changing ingress peers with setting ' + JSON.stringify(setting), async function () {
      const createApp = require('../lib/server/app');
      const env = {name: 'proxy-compatibility-test', version: '1', trustProxy: setting,
        insecureUseHttp: false, secureHstsHeader: false, static_files: '/static', settings: require('../lib/settings')()};
      const app = createApp(env, {bootErrors: [{desc: 'test', err: 'test'}]});
      await request(app).get('/robots.txt').set('X-Forwarded-Proto', 'https').expect(enabled ? 200 : 307);
      await request(app).get('/robots.txt').expect(307);
      const metadata = await request(appFor(setting)).get('/').set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-Host', 'edge.example').set('X-Forwarded-For', '198.51.100.4, 127.0.0.1').expect(200);
      assert.equal(metadata.body.secure, enabled);
      assert.equal(metadata.body.ip === '198.51.100.4', enabled);
      assert.equal(metadata.body.hostname === 'edge.example', enabled);
      if (setting === undefined || setting === '') {
        const resolve = resolverFor(setting);
        for (const peer of ['10.1.0.2', '10.1.0.3', '10.1.0.4']) {
          assert.equal(resolve(raw(peer, {'x-forwarded-for': '198.51.100.4, 10.1.0.5'})), '198.51.100.4');
        }
      }
    });
  }

  // CHANGED FROM THE CHERRY-PICKED TEST (395f3207): calls adapted to
  // bf/throttle's keysFor() interface, as above; expectations unchanged.
  it('keeps different clients on independent authentication delay keys by default', function () {
    const resolve = resolverFor();
    const delay = require('../lib/authorization/delaylist')({settings: {authFailDelay: 10000}});
    const first = delay.keysFor({ ip: resolve(raw('10.1.0.2', {'x-forwarded-for': '198.51.100.4'})) });
    const second = delay.keysFor({ ip: resolve(raw('10.1.0.2', {'x-forwarded-for': '198.51.100.5'})) });
    delay.addFailedRequest(first);
    assert.ok(delay.shouldDelayRequest(first) > 0);
    assert.equal(delay.shouldDelayRequest(second), false);
    delay.requestSucceeded(first);
  });

  for (const transport of ['polling', 'websocket']) {
    it('retains the original client on default raw Socket.IO ' + transport + ' connections', async function () {
      const server = http.createServer();
      const io = new Server(server);
      const resolve = resolverFor();
      io.on('connection', socket => socket.emit('client-address', resolve(socket.request)));
      await new Promise(done => server.listen(0, '127.0.0.1', done));
      try {
        for (let cycle = 0; cycle < 2; cycle++) {
          const client = connect('http://127.0.0.1:' + server.address().port, {
            transports: [transport], reconnection: false, forceNew: true,
            extraHeaders: {'X-Forwarded-For': '198.51.100.4, 10.1.0.2'}
          });
          try {
            const address = await new Promise((resolve, reject) => {
              client.once('client-address', resolve);
              client.once('connect_error', reject);
            });
            assert.equal(address, '198.51.100.4');
          } finally {client.disconnect();}
        }
      } finally {await new Promise(done => io.close(done));}
    });
  }

  it('passes default client identity through HTTP and API3 authorization', async function () {
    const req = raw('10.1.0.2', {'x-forwarded-for': '198.51.100.4'});
    req.header = () => undefined;
    req.query = {};
    const authorization = require('../lib/authorization')({settings: {}}, withPorts({
      store: {collection() {return {};}}, language: {translate: text => text}
    }));
    let observed;
    authorization.resolve = data => {observed = data;};
    authorization.resolveWithRequest(req, () => {});
    assert.equal(observed.ip, '198.51.100.4');
    const app = appFor();
    app.set('API3_SECURITY_ENABLE', true);
    req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
    const ctx = {authorization: {resolve(data, callback) {observed = data; callback(null, {shiros: []});}}};
    await require('../lib/api3/security').authenticate({app, ctx, req, res: {}});
    assert.equal(observed.ip, '198.51.100.4');
  });
});

// bf2/auth-hardening. THE COMPATIBILITY DEFAULT, PINNED. With TRUST_PROXY unset
// the client address and the HTTPS decision must be what origin/dev 74fc6619
// gives today. Every expected value below was measured on that commit by
// running dev's own resolver (forwarded-for) and dev's lib/server/app.js; none
// is derived from reading. Flipping the default (e.g. unset -> trust nothing)
// or reverting to 395f3207's reimplementation fails these.
describe('dev behaviour with TRUST_PROXY unset', function () {
  beforeEach(freshProcessOrder);
  after(freshProcessOrder);

  function unsetResolver () {
    const saved = { TRUST_PROXY: process.env.TRUST_PROXY, CUSTOMCONNSTR_TRUST_PROXY: process.env.CUSTOMCONNSTR_TRUST_PROXY };
    try {
      delete process.env.TRUST_PROXY;
      delete process.env.CUSTOMCONNSTR_TRUST_PROXY;
      return clientIPFor(require('../lib/server/env')());
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  }

  // [description, socket peer, headers, what dev 74fc6619 returns]
  const MEASURED = [
    ['no proxy: no forwarding header', '10.0.0.1', {}, '10.0.0.1'],
    ['one proxy: X-Forwarded-For client', '10.0.0.1', {'x-forwarded-for': '198.51.100.4'}, '198.51.100.4'],
    ['two proxies: client, proxy', '10.0.0.1', {'x-forwarded-for': '198.51.100.4, 10.0.0.2'}, '198.51.100.4'],
    ['three hops', '10.0.0.1', {'x-forwarded-for': '198.51.100.4, 10.0.0.3, 10.0.0.2'}, '198.51.100.4'],
    ['IPv4 with port', '10.0.0.1', {'x-forwarded-for': '198.51.100.4:443'}, '198.51.100.4'],
    ['IPv4 with non-numeric port suffix', '10.0.0.1', {'x-forwarded-for': '198.51.100.4:abc'}, '198.51.100.4'],
    ['IPv6 first', '10.0.0.1', {'x-forwarded-for': '2001:db8::4, 10.0.0.2'}, '2001:db8::4'],
    ['IPv6 after comma-space: chain rejected', '10.0.0.1', {'x-forwarded-for': '198.51.100.4, 2001:db8::2'}, '10.0.0.1'],
    ['IPv6 after bare comma', '10.0.0.1', {'x-forwarded-for': '198.51.100.4,2001:db8::2'}, '198.51.100.4'],
    ['bracketed IPv6 with port', '10.0.0.1', {'x-forwarded-for': '[2001:db8::4]:443'}, '10.0.0.1'],
    ['unknown', '10.0.0.1', {'x-forwarded-for': 'unknown'}, '10.0.0.1'],
    ['empty', '10.0.0.1', {'x-forwarded-for': ''}, '10.0.0.1'],
    ['invalid XFF does not fall through to X-Real-IP', '10.0.0.1', {'x-forwarded-for': 'unknown', 'x-real-ip': '198.51.100.9'}, '10.0.0.1'],
    ['X-Real-IP', '10.0.0.1', {'x-real-ip': '198.51.100.9'}, '198.51.100.9'],
    ['Fastly-Client-IP beats XFF (fresh order)', '10.0.0.1', {'fastly-client-ip': '198.51.100.6', 'x-forwarded-for': '198.51.100.5'}, '198.51.100.6'],
    ['XFF beats X-Real-IP (fresh order)', '10.0.0.1', {'x-forwarded-for': '198.51.100.5', 'x-real-ip': '198.51.100.9'}, '198.51.100.5'],
    ['RFC 7239 Forwarded is not parsed', '10.0.0.1', {'forwarded': 'for=198.51.100.4'}, '10.0.0.1'],
    ['bare address in Forwarded', '10.0.0.1', {'forwarded': '198.51.100.4'}, '198.51.100.4'],
    ['Z-Forwarded-For', '10.0.0.1', {'z-forwarded-for': '198.51.100.7'}, '198.51.100.7'],
    ['IPv6 peer', '::1', {}, '::1'],
    ['IPv4-mapped peer', '::ffff:10.0.0.1', {}, '::ffff:10.0.0.1'],
    ['no socket address, header present', undefined, {'x-forwarded-for': '198.51.100.4'}, '198.51.100.4'],
    ['no socket address, no header', undefined, {}, '127.0.0.1'],
  ];

  for (const [name, peer, headers, expected] of MEASURED) {
    it('client address: ' + name, function () {
      assert.equal(unsetResolver()(raw(peer, headers)), expected);
    });
  }

  it('client address: header precedence depends on earlier requests, as on dev', function () {
    const resolve = unsetResolver();
    const both = {'x-forwarded-for': '198.51.100.5', 'x-real-ip': '198.51.100.9'};
    assert.equal(resolve(raw('10.0.0.1', both)), '198.51.100.5');
    assert.equal(resolve(raw('10.0.0.1', {'x-real-ip': '198.51.100.9'})), '198.51.100.9');
    assert.equal(resolve(raw('10.0.0.1', both)), '198.51.100.9');
  });

  it('client address: the same through HTTP authorization and API v3 authentication', async function () {
    const req = raw('10.1.0.2', {'x-forwarded-for': '198.51.100.4, 2001:db8::2'});
    req.header = () => undefined;
    req.query = {};
    const authorization = require('../lib/authorization')({settings: {}}, withPorts({
      store: {collection() { return {}; }}, language: {translate: text => text}
    }));
    let observed;
    authorization.resolve = data => { observed = data; };
    authorization.resolveWithRequest(req, () => {});
    assert.equal(observed.ip, '10.1.0.2');
    const app = appFor();
    app.set('API3_SECURITY_ENABLE', true);
    req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
    const ctx = {authorization: {resolve (data, callback) { observed = data; callback(null, {shiros: []}); }}};
    await require('../lib/api3/security').authenticate({app, ctx, req, res: {}});
    assert.equal(observed.ip, '10.1.0.2');
  });

  // [X-Forwarded-Proto sent (null = none), status dev 74fc6619 returns]
  // 200 = treated as HTTPS; 307 = redirected to https.
  const HTTPS_MEASURED = [
    [null, 307], ['https', 200], ['http', 307], ['https, http', 200],
    ['http, https', 307], ['HTTPS', 307], [' https', 200]
  ];

  it('HTTPS detection: X-Forwarded-Proto is honoured from any peer, as on dev', async function () {
    const createApp = require('../lib/server/app');
    const env = {name: 'proxy-default-test', version: '1', trustProxy: undefined,
      insecureUseHttp: false, secureHstsHeader: false, static_files: '/static', settings: require('../lib/settings')()};
    const app = createApp(env, {bootErrors: [{desc: 'test', err: 'test'}]});
    for (const [proto, status] of HTTPS_MEASURED) {
      let req = request(app).get('/robots.txt');
      if (proto !== null) req = req.set('X-Forwarded-Proto', proto);
      const res = await req;
      assert.equal(res.status, status, 'X-Forwarded-Proto: ' + JSON.stringify(proto));
    }
  });
});

// bf2/auth-hardening. TRUST_PROXY also takes Express's other two forms: a hop
// count n (trust the n closest hops) and true (trust every hop). Both resolve
// through proxy-addr, so req.ip, req.secure and the throttle's address agree.
// Neither is the compatibility default above.
describe('TRUST_PROXY hop counts and true', function () {
  const INVALID = /^Error: TRUST_PROXY must be false, true, a whole number of proxy hops/;
  // peer 10.0.0.1 appended the right-most entry; the one before it was
  // appended by the proxy two hops away; the left-most came from the caller.
  const CHAIN = raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4, 203.0.113.50, 10.0.0.2' });

  it('accepts whole numbers and true, and neither takes the legacy path', function () {
    for (const [value, hops] of [['1', 1], ['2', 2], [' 3 ', 3], ['10', 10], [2, 2]]) {
      const trust = policyFor(value);
      assert.equal(trust.trustedHops, hops, JSON.stringify(value));
      assert.equal(trust.legacyForwardedHeaders, undefined);
      assert.equal(trust.trustsEveryHop, undefined);
    }
    for (const value of ['true', 'TRUE', ' True ', true]) {
      const trust = policyFor(value);
      assert.equal(trust.trustsEveryHop, true, JSON.stringify(value));
      assert.equal(trust.legacyForwardedHeaders, undefined);
      assert.notEqual(trust, policyFor());
    }
  });

  it('rejects zero, negative, fractional and non-decimal numbers, and numbers mixed with addresses', function () {
    for (const value of ['0', '-1', '1.5', '0x2', '1e1', '01', '+1', '1 2', '2,10.0.0.1', '10.0.0.1,2', '1,', 0, -1, 1.5]) {
      assert.throws(() => policyFor(value), INVALID, JSON.stringify(value));
    }
  });

  it('refuses subnet aliases on their own path', function () {
    for (const value of ['loopback', 'linklocal', 'uniquelocal', '10.0.0.1,loopback']) {
      assert.throws(() => policyFor(value), /subnet aliases loopback, linklocal, uniquelocal are not accepted/, value);
    }
  });

  it('with a hop count, the client is the entry the n-th closest proxy added', function () {
    assert.equal(resolverFor('1')(CHAIN), '10.0.0.2');
    assert.equal(resolverFor('2')(CHAIN), '203.0.113.50');
    assert.equal(resolverFor('3')(CHAIN), '198.51.100.4');
    assert.equal(resolverFor('5')(CHAIN), '198.51.100.4');
    assert.equal(resolverFor('1')(raw('10.0.0.1')), '10.0.0.1');
    assert.equal(resolverFor('1')(raw('10.0.0.1', { 'x-real-ip': '198.51.100.9' })), '10.0.0.1');
  });

  it('with true, the client is the left-most entry', function () {
    assert.equal(resolverFor('true')(CHAIN), '198.51.100.4');
  });

  it('req.ip, req.secure and the throttle address agree through Express', async function () {
    // [TRUST_PROXY, what the loopback peer's request resolves to]
    for (const [setting, expected] of [['1', '203.0.113.50'], ['2', '198.51.100.4'], ['true', '198.51.100.4']]) {
      const res = await request(appFor(setting)).get('/')
        .set('Host', 'direct.example').set('X-Forwarded-For', '198.51.100.4, 203.0.113.50')
        .set('X-Forwarded-Host', 'edge.example').set('X-Forwarded-Proto', 'https').expect(200);
      assert.equal(res.body.ip, expected, setting);
      assert.equal(res.body.expressIP, expected, setting);
      assert.equal(res.body.secure, true, setting);
      assert.equal(res.body.hostname, 'edge.example', setting);
    }
  });

  it('honours forwarded HTTPS in the actual Nightscout app with a hop count or true', async function () {
    const createApp = require('../lib/server/app');
    for (const setting of ['1', '2', 'true']) {
      const env = { name: 'proxy-hops-test', version: '1', trustProxy: setting,
        insecureUseHttp: false, secureHstsHeader: false, static_files: '/static', settings: require('../lib/settings')() };
      const app = createApp(env, { bootErrors: [{ desc: 'test', err: 'test' }] });
      await request(app).get('/robots.txt').set('X-Forwarded-Proto', 'https').expect(200);
      await request(app).get('/robots.txt').expect(307);
    }
  });

  it('passes the hop-count client address to HTTP authorization and API v3 authentication', async function () {
    for (const [setting, expected] of [['1', '203.0.113.50'], ['2', '198.51.100.4']]) {
      const req = raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4, 203.0.113.50' });
      req.header = () => undefined;
      req.query = {};
      const authorization = require('../lib/authorization')({ trustProxy: setting, settings: {} }, withPorts({
        store: { collection () { return {}; } }, language: { translate: text => text }
      }));
      let observed;
      authorization.resolve = data => { observed = data; };
      authorization.resolveWithRequest(req, () => {});
      assert.equal(observed.ip, expected, setting);
      const app = express();
      app.set('API3_SECURITY_ENABLE', true);
      req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
      const ctx = { authorization: { resolve (data, callback) { observed = data; callback(null, { shiros: [] }); } } };
      await require('../lib/api3/security').authenticate({ app, ctx, env: { trustProxy: setting }, req, res: {} });
      assert.equal(observed.ip, expected, setting);
    }
  });

  // Measured: on 11 of the 25 unset-default fixtures (the table above plus the
  // two chain cases in the legacy test) true and unset give different answers.
  // These are some of them. The chain cases differ because forwarded-for
  // rejects an IPv6 entry after a comma and a space, and proxy-addr does not.
  it('true is not the compatibility default', function () {
    const truly = resolverFor('true');
    const unset = resolverFor();
    // [socket peer, headers, true, unset]
    for (const [peer, headers, whenTrue, whenUnset] of [
      ['10.0.0.1', { 'x-forwarded-for': '198.51.100.4, 2001:db8::2' }, '198.51.100.4', '10.0.0.1'],
      ['::1', { 'x-forwarded-for': '2001:db8::4, ::1' }, '2001:db8::4', '::1'],
      ['10.0.0.1', { 'x-real-ip': '198.51.100.9' }, '10.0.0.1', '198.51.100.9'],
      ['10.0.0.1', { 'x-forwarded-for': '[2001:db8::4]:443' }, '2001:db8::4', '10.0.0.1'],
      [undefined, {}, undefined, '127.0.0.1']
    ]) {
      freshProcessOrder();
      assert.equal(truly(raw(peer, headers)), whenTrue, JSON.stringify(headers));
      assert.equal(unset(raw(peer, headers)), whenUnset, JSON.stringify(headers));
    }
    freshProcessOrder();
  });
});

describe('TRUST_PROXY=private', function () {
  const resolve = resolverFor('private');

  it('is accepted alone, in any case, and listed with addresses; not with a hop count or other aliases', function () {
    for (const value of ['private', ' Private ', 'PRIVATE', 'private,203.0.113.7', '203.0.113.0/24, private']) {
      const trust = policyFor(value);
      assert.equal(trust.trustsPrivate, true, value);
      assert.equal(trust.legacyForwardedHeaders, undefined, value);
    }
    assert.equal(resolverFor('private,203.0.113.7')(raw('203.0.113.7', { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4');
    for (const value of ['2,private', 'private,2', 'private,loopback', 'private,linklocal', 'internal', 'private,']) {
      assert.throws(() => policyFor(value), /^Error: TRUST_PROXY must be false, true, a whole number of proxy hops/, value);
    }
  });

  it('does not believe a chain from a peer outside private networks', function () {
    for (const peer of ['203.0.113.10', '198.51.100.20', '2001:db8::10', '::ffff:203.0.113.10']) {
      assert.equal(resolve(raw(peer, { 'x-forwarded-for': '192.0.2.1' })), peer, peer);
      assert.equal(resolve(raw(peer, { 'x-forwarded-for': '192.0.2.1, 10.0.0.2' })), peer, peer);
    }
  });

  it('walks a chain of private hops to the first address outside them, at any hop count', function () {
    // The caller forged 192.0.2.99; the edge appended the caller's real
    // 198.51.100.4; two more private hops appended theirs.
    const chain = '192.0.2.99, 198.51.100.4, 172.16.5.5, 192.168.1.2';
    for (const peer of ['10.0.0.1', '127.0.0.1', '::1', '::ffff:10.0.0.1', 'fd00::1']) {
      assert.equal(resolve(raw(peer, { 'x-forwarded-for': chain })), '198.51.100.4', peer);
    }
    assert.equal(resolve(raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4');
    assert.equal(resolve(raw('fd12::3', { 'x-forwarded-for': '2001:db8:2::4, fd12::9' })), '2001:db8:2::4');
    assert.equal(resolve(raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4:51234, [fd12::9]:443' })), '198.51.100.4');
  });

  // Maintainer, 2026-12-18: link-local and carrier-grade NAT are private
  // (Azure App Service's front end, Railway, Tailscale); the internet does not
  // route to them. The next public address is not trusted.
  it('trusts link-local and carrier-grade NAT peers, and nothing just outside them', function () {
    for (const peer of ['169.254.1.1', 'fe80::1', '100.64.0.1', '100.127.255.254']) {
      assert.equal(resolve(raw(peer, { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4', peer);
    }
    for (const peer of ['100.128.0.1', '100.63.255.255', '169.255.0.1', '172.32.0.1']) {
      assert.equal(resolve(raw(peer, { 'x-forwarded-for': '198.51.100.4' })), peer, peer);
    }
  });

  // A stated weakness: every host on a private network is trusted, so a LAN
  // caller (or a co-tenant) connecting directly chooses its own address.
  it('believes a chain from any private peer, including a direct LAN caller', function () {
    assert.equal(resolve(raw('192.168.1.20', { 'x-forwarded-for': '198.51.100.66' })), '198.51.100.66');
  });

  it('agrees with Express req.ip, req.secure and hostname', async function () {
    const res = await request(appFor('private')).get('/')
      .set('Host', 'direct.example').set('X-Forwarded-For', '192.0.2.99, 198.51.100.4, 10.0.0.2')
      .set('X-Forwarded-Host', 'edge.example').set('X-Forwarded-Proto', 'https').expect(200);
    assert.equal(res.body.ip, '198.51.100.4');
    assert.equal(res.body.expressIP, '198.51.100.4');
    assert.equal(res.body.secure, true);
    assert.equal(res.body.hostname, 'edge.example');
  });

  it('reaches HTTP authorization and API v3 authentication', async function () {
    const env = { trustProxy: 'private', settings: {} };
    const req = raw('10.0.0.1', { 'x-forwarded-for': '192.0.2.99, 198.51.100.4' });
    req.header = () => undefined;
    req.query = {};
    const authorization = require('../lib/authorization')(env, withPorts({
      store: { collection () { return {}; } }, language: { translate: text => text }
    }));
    let observed;
    authorization.resolve = data => { observed = data; };
    authorization.resolveWithRequest(req, () => {});
    assert.equal(observed.ip, '198.51.100.4');
    const app = express();
    app.set('API3_SECURITY_ENABLE', true);
    req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
    const ctx = { authorization: { resolve (data, callback) { observed = data; callback(null, { shiros: [] }); } } };
    await require('../lib/api3/security').authenticate({ app, ctx, env, req, res: {} });
    assert.equal(observed.ip, '198.51.100.4');
  });
});

describe('TRUST_PROXY_CLIENT_HEADER', function () {
  const HEADER = 'X-Client-Address';
  const resolverWith = (trustProxy, trustProxyClientHeader = HEADER) => clientIPFor({ trustProxy, trustProxyClientHeader });

  it('is the client address when a trusted peer sends exactly one valid address', function () {
    for (const setting of ['private', '1', 'true', '10.0.0.1']) {
      const resolve = resolverWith(setting);
      assert.equal(resolve(raw('10.0.0.1', { 'x-client-address': '198.51.100.4', 'x-forwarded-for': '192.0.2.1, 10.0.0.9' })), '198.51.100.4', setting);
      assert.equal(resolve(raw('10.0.0.1', { 'x-client-address': ' 2001:db8::4 ' })), '2001:db8::4', setting);
      assert.equal(resolve(raw('10.0.0.1', { 'x-client-address': '198.51.100.4:51234' })), '198.51.100.4', setting);
    }
  });

  it('is ignored from a peer TRUST_PROXY does not trust', function () {
    const resolve = resolverWith('private');
    assert.equal(resolve(raw('203.0.113.10', { 'x-client-address': '198.51.100.4' })), '203.0.113.10');
    assert.equal(resolve(raw('203.0.113.10', { 'x-client-address': '198.51.100.4', 'x-forwarded-for': '192.0.2.1' })), '203.0.113.10');
    assert.equal(resolverWith('10.0.0.1')(raw('10.0.0.2', { 'x-client-address': '198.51.100.4' })), '10.0.0.2');
  });

  it('falls back to the normal resolution for a missing, listed, repeated or invalid value', function () {
    const resolve = resolverWith('private');
    const xff = { 'x-forwarded-for': '192.0.2.99, 198.51.100.4, 10.0.0.2' };
    for (const value of [undefined, '', '198.51.100.7, 198.51.100.8', 'unknown', '198.51.100.7:abc', '"198.51.100.7"', '10.0.0.0/8']) {
      const headers = value === undefined ? xff : Object.assign({ 'x-client-address': value }, xff);
      assert.equal(resolve(raw('10.0.0.1', headers)), '198.51.100.4', String(value));
      const bare = value === undefined ? {} : { 'x-client-address': value };
      assert.equal(resolve(raw('10.0.0.1', bare)), '10.0.0.1', String(value));
    }
  });

  it('treats a header sent twice on the wire as a list', async function () {
    const resolve = resolverWith('private');
    const server = http.createServer((req, res) => res.end(String(resolve(req))));
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    try {
      const body = await new Promise((done, fail) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/' }, res => {
          let data = ''; res.on('data', chunk => { data += chunk; }); res.on('end', () => done(data));
        });
        req.on('error', fail);
        req.setHeader('X-Client-Address', ['198.51.100.7', '198.51.100.8']);
        req.end();
      });
      assert.equal(body, '127.0.0.1');
    } finally { server.close(); }
  });

  // Maintainer, 2026-12-18: the header with TRUST_PROXY unset implies
  // private; a setting that cannot work warns once and is ignored.
  it('with TRUST_PROXY unset, implies private: read from a private peer, never from a public one', function () {
    for (const setting of [undefined, '', '  ']) {
      const resolve = resolverWith(setting);
      assert.equal(resolve(raw('10.0.0.1', { 'x-client-address': '198.51.100.4' })), '198.51.100.4', String(setting));
      // A public caller's header and chain are both ignored, as under private.
      assert.equal(resolve(raw('203.0.113.9', { 'x-client-address': '198.51.100.4', 'x-forwarded-for': '198.51.100.5' })), '203.0.113.9', String(setting));
      assert.equal(trustFor({ trustProxy: setting, trustProxyClientHeader: HEADER }).trustsPrivate, true, String(setting));
    }
  });

  it('warns once and is ignored with TRUST_PROXY=false or a name that is not one header', function () {
    // A fresh copy of the module, so "once per process" starts from nothing.
    const path = require.resolve('../lib/server/client-ip');
    const shared = require.cache[path];
    delete require.cache[path];
    const fresh = require('../lib/server/client-ip');
    require.cache[path] = shared;
    const freshWith = (trustProxy, trustProxyClientHeader = HEADER) => fresh.clientIPFor({ trustProxy, trustProxyClientHeader });
    const lines = [];
    const warn = console.warn;
    console.warn = line => lines.push(line);
    try {
      for (let i = 0; i < 2; i++) {
        assert.equal(freshWith('false')(raw('10.0.0.1', { 'x-client-address': '198.51.100.4' })), '10.0.0.1');
        for (const name of ['X-A, X-B', 'X A', 'X-A:']) {
          assert.equal(freshWith('private', name)(raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4', name);
        }
      }
    } finally { console.warn = warn; }
    assert.equal(lines.filter(line => line.includes('TRUST_PROXY=false trusts no proxy')).length, 1, lines.join('\n'));
    assert.equal(lines.filter(line => line.includes('must be the name of one HTTP header')).length, 1, lines.join('\n'));
    assert.equal(lines.length, 2, lines.join('\n'));
    // Empty is unset: nothing changes.
    assert.equal(resolverWith(undefined, '')(raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4');
  });

  it('reaches HTTP authorization, API v3 authentication and Socket.IO handshakes', async function () {
    const env = { trustProxy: 'private', trustProxyClientHeader: HEADER, settings: {} };
    const req = raw('10.0.0.1', { 'x-client-address': '198.51.100.4', 'x-forwarded-for': '192.0.2.1' });
    req.header = () => undefined;
    req.query = {};
    const authorization = require('../lib/authorization')(env, withPorts({
      store: { collection () { return {}; } }, language: { translate: text => text }
    }));
    let observed;
    authorization.resolve = data => { observed = data; };
    authorization.resolveWithRequest(req, () => {});
    assert.equal(observed.ip, '198.51.100.4');
    const app = express();
    app.set('API3_SECURITY_ENABLE', true);
    req.header = name => name === 'Authorization' ? 'Bearer owned-test-token' : undefined;
    const ctx = { authorization: { resolve (data, callback) { observed = data; callback(null, { shiros: [] }); } } };
    await require('../lib/api3/security').authenticate({ app, ctx, env, req, res: {} });
    assert.equal(observed.ip, '198.51.100.4');

    const server = http.createServer();
    const io = new Server(server);
    const resolve = clientIPFor(env);
    io.on('connection', socket => socket.emit('client-address', resolve(socket.request)));
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    try {
      for (const transport of ['polling', 'websocket']) {
        const client = connect('http://127.0.0.1:' + server.address().port, {
          transports: [transport], reconnection: false, forceNew: true,
          extraHeaders: { 'X-Client-Address': '198.51.100.4', 'X-Forwarded-For': '192.0.2.1' }
        });
        try {
          const address = await new Promise((done, fail) => {
            client.once('client-address', done);
            client.once('connect_error', fail);
          });
          assert.equal(address, '198.51.100.4', transport);
        } finally { client.disconnect(); }
      }
    } finally { await new Promise(done => io.close(done)); }
  });

  it('is named in the boot line', function () {
    const lines = [];
    const info = console.info;
    console.info = line => lines.push(line);
    try {
      require('../lib/authorization/delaylist')({ trustProxy: 'private', trustProxyClientHeader: HEADER, settings: {} });
      require('../lib/authorization/delaylist')({ trustProxy: '1', trustProxyClientHeader: HEADER, settings: {} });
    } finally { console.info = info; }
    assert.equal(lines.length, 2);
    assert.ok(lines[0].includes('TRUST_PROXY=private: proxies on loopback and private networks are trusted'), lines[0]);
    for (const line of lines) assert.ok(line.includes('a single address in the ' + HEADER + ' header is used first'), line);
  });
});

describe('TRUST_PROXY unset: what private would resolve', function () {
  function capture (fn) {
    const lines = [];
    const info = console.info;
    console.info = line => lines.push(String(line));
    try { fn(); } finally { console.info = info; }
    return lines;
  }

  it('leaves the unset answer unchanged and says once per kind, without addresses, when private would differ', function () {
    const resolve = resolverFor();
    const lines = capture(() => {
      for (let i = 0; i < 3; i++) {
        freshProcessOrder();
        // No headers: the same answer, no line.
        assert.equal(resolve(raw('203.0.113.10')), '203.0.113.10');
        assert.equal(resolve(raw('10.0.0.1', { 'x-forwarded-for': '198.51.100.4' })), '198.51.100.4');
        // A public peer's chain: unset believes it, private would not.
        assert.equal(resolve(raw('203.0.113.10', { 'x-forwarded-for': '192.0.2.1' })), '192.0.2.1');
      }
      for (let i = 0; i < 3; i++) {
        freshProcessOrder();
        // A private peer with the caller's entry left of the edge's.
        assert.equal(resolve(raw('10.0.0.1', { 'x-forwarded-for': '192.0.2.99, 198.51.100.4' })), '192.0.2.99');
      }
    });
    freshProcessOrder();
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.ok(lines[0].includes('TRUST_PROXY=private') && lines[0].includes('outside loopback and private networks'), lines[0]);
    assert.ok(lines[1].includes('TRUST_PROXY=private') && lines[1].includes('loopback or private network'), lines[1]);
    for (const line of lines) assert.ok(!/\d+\.\d+\.\d+\.\d+|[0-9a-f]*::/i.test(line.replace('RFC 1918', '')), line);
  });

  it('says nothing when TRUST_PROXY is set', function () {
    for (const setting of ['private', 'false', '1', 'true', '10.0.0.1']) {
      const resolve = resolverFor(setting);
      const lines = capture(() => resolve(raw('203.0.113.10', { 'x-forwarded-for': '192.0.2.1' })));
      assert.deepEqual(lines, [], setting);
    }
  });
});
