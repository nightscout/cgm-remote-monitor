'use strict';
// `nightscout multitenant socket-edge` (moved from nightscout-deploy
// bindings/compose/multitenant/socket-edge.test.js and the route-map reader's part of
// static-ownership.test.js).
// covers: lib/server/serve/socket-edge.js, lib/server/serve/realtime-route-map.js
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const { create } = require('../lib/server/serve/socket-edge');
const routeMap = require('../lib/server/serve/realtime-route-map');
const { bucket, RULE, MAX_MEMBERS } = require('../lib/pool-membership/slice');
const BIN = path.resolve(__dirname, '../bin/nightscout.js');
const tenant = index => '11111111-1111-4111-8111-' + String(index).padStart(12, '0');
const mapOf = (k, port = 1339, namespace = 'n'.repeat(63)) => ({ version: 1, rule: RULE, count: k,
  upstreams: Array.from({ length: k }, (_, i) => 'http://realtime-k' + k + '-' + i + '.realtime-peers.' + namespace + '.svc:' + port + '/') });
async function listen(server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return 'http://127.0.0.1:' + server.address().port; }
function get(origin, host, path = '/socket.io/?EIO=4&transport=polling', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(origin + path, { headers: { host, ...headers }, agent: false }, res => {
      let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    }); req.on('error', reject);
  });
}
describe('multitenant socket-edge role', function () {
  this.timeout(20000);
it('canonical tenant routing follows current map; selectors and unknown hosts never reach a backend', async function () {
  const ui = require('../lib/server/serve/ui-registry');
  const resolverFactory = require('../lib/tenant-registry/resolver').createRegistryResolver;
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
  let calls = 0;
  let forwarded;
  const servers = ['one','two'].map(label => http.createServer((req, res) => { calls++; forwarded = [req.headers['x-forwarded-host'], req.headers['x-forwarded-proto']]; res.end(label + ':' + req.headers.host); }));
  const origins = await Promise.all(servers.map(listen));
  const reader = ui.create({ settings: { maxTenants: 2, refreshMs: 250, maxInflight: 8, theme: 'default' },
    store: { revision: async () => '1', entry: async () => { throw new Error('No tenant attributes'); }, lookup: async host => ({ 'one.example.test': a, 'two.example.test': b })[host] ? { tenant: ({ 'one.example.test': a, 'two.example.test': b })[host], state: 'active', kind: 'alias' } : null }, resolverFactory });
  await reader.start();
  const routes = new Map([[a, origins[0]], [b, origins[1]]]);
  const edge = create({ resolver: reader, placement: { route: tenant => ({ consumerOrigin: routes.get(tenant) }) } });
  const origin = await listen(edge.server);
  try {
    assert.deepEqual(await get(origin, 'one.example.test'), { status: 200, body: 'one:one.example.test' });
    assert.equal((await get(origin, 'two.example.test')).body, 'two:two.example.test');
    const before = calls;
    for (const [host, headers] of [['unknown.example.test', {}], ['one.example.test', { 'x-resolved-tenant': b }], ['one.example.test', { 'x-resolved-tenant': b, 'x-forwarded-host': 'one.example.test' }]]) assert.equal((await get(origin, host, undefined, headers)).status, 421);
    assert.equal(calls, before);
    // Forwarded headers (passed by nginx from its trusted peers only) never select the route: Host does, and
    // they reach realtime unchanged for its origin check; realtime's own resolver judges a conflicting one.
    assert.deepEqual(await get(origin, 'one.example.test', undefined, { 'x-forwarded-host': 'two.example.test', 'x-forwarded-proto': 'https' }), { status: 200, body: 'one:one.example.test' });
    assert.deepEqual(forwarded, ['two.example.test', 'https']);
    assert.equal((await get(origin, 'unknown.example.test', undefined, { 'x-forwarded-host': 'one.example.test' })).status, 421);
    assert.equal(calls, before + 1);
    routes.set(a, origins[1]);
    assert.equal((await get(origin, 'one.example.test')).body, 'two:one.example.test');
    assert.equal((await get(origin, 'two.example.test')).body, 'two:two.example.test');
  } finally { await edge.close(); await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
});
it('upgrade streams both heads and socket bytes and closes the owned transport', async function () {
  const backend = http.createServer();
  const sockets = new Set();
  backend.on('upgrade', (req, socket, head) => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nbackend-head');
    if (head.length) socket.write(head);
    socket.on('data', chunk => socket.write(chunk));
  });
  const destination = await listen(backend);
  const edge = create({ resolver: { resolveTenant: async () => 'tenant', close: async () => {} }, placement: { route: () => ({ consumerOrigin: destination }) } });
  const origin = new URL(await listen(edge.server));
  const socket = net.connect(Number(origin.port), '127.0.0.1');
  await once(socket, 'connect');
  try {
    let received = '';
    const echoed = new Promise((resolve, reject) => {
      socket.on('data', bytes => { received += bytes; if (received.includes('backend-head') && received.includes('client-head')) resolve(); });
      socket.on('error', reject);
    });
    socket.write('GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: one.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nclient-head');
    await Promise.race([echoed, new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('UPGRADE_TIMEOUT')), 2000); timer.unref(); })]);
    assert.match(received, /^HTTP\/1.1 101/);
  } finally { socket.destroy(); await edge.close(); for (const connection of sockets) connection.destroy(); await new Promise(resolve => backend.close(resolve)); }
});
it('unavailable destination refuses within a bounded header deadline', async function () {
  const backend = http.createServer(() => {}), destination = await listen(backend);
  const edge = create({ resolver: { resolveTenant: async () => 'tenant', close: async () => {} }, placement: { route: () => ({ consumerOrigin: destination }) }, timeoutMs: 20, connectTimeoutMs: 10 });
  const origin = await listen(edge.server);
  try { assert.equal((await get(origin, 'one.example.test')).status, 503); assert.equal((await get(origin, 'one.example.test', '/api/v3/entries')).status, 404); }
  finally { await edge.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
});
it('stock long polling remains connected while its next response waits beyond five seconds', async function () { this.timeout(15000);
  const { Server } = require('socket.io');
  const { io } = require('socket.io-client');
  const backend = http.createServer(), sockets = new Server(backend, { serveClient: false, transports: ['polling'], pingInterval: 10000, pingTimeout: 5000 });
  const destination = await listen(backend);
  const edge = create({ resolver: { resolveTenant: async () => 'tenant', close: async () => {} }, placement: { route: () => ({ consumerOrigin: destination }) } });
  const origin = new URL(await listen(edge.server));
  const agent = new http.Agent({ lookup: (host, options, done) => options?.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) });
  const client = io('http://one.example.test:' + origin.port, { transports: ['polling'], upgrade: false, reconnection: false, agent, autoConnect: false });
  const disconnected = [];
  client.on('disconnect', reason => disconnected.push(reason));
  try {
    const connected = new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); }); client.connect(); await connected;
    await new Promise(resolve => setTimeout(resolve, 6200));
    assert.equal(client.connected, true); assert.deepEqual(disconnected, []);
  } finally { client.disconnect(); agent.destroy(); await edge.close(); await new Promise(resolve => sockets.close(resolve)); }
});
// Upstream connections (lane E, 2026-11-24). On Kubernetes each route-map upstream is a Pod DNS name
// (realtime-<i>.realtime-peers.<ns>.svc) and dns.lookup runs on libuv's 4-thread pool, walking the
// ndots:5 search list. A per-request lookup queues under a priming burst until the connect timer
// answers 503 while realtime is idle (lane L viewer-path diagnostic, kind c2-06). The slow resolver
// below models that pool: four workers, a fixed latency per lookup, names under .svc only.
function slowResolver({ workers = 4, latencyMs = 150, addresses }) {
  const dns = require('node:dns');
  const original = dns.lookup;
  const queue = [];
  let busy = 0;
  const stats = { lookups: 0 };
  const pump = () => {
    while (busy < workers && queue.length) {
      const [host, options, done] = queue.shift(); busy++;
      setTimeout(() => {
        busy--; pump();
        const address = addresses.get(host);
        if (!address) return done(Object.assign(new Error('getaddrinfo ENOTFOUND ' + host), { code: 'ENOTFOUND' }));
        if (options?.all) done(null, [{ address, family: 4 }]); else done(null, address, 4);
      }, latencyMs);
    }
  };
  dns.lookup = function lookup(host, options, done) {
    if (typeof options === 'function') { done = options; options = {}; }
    if (!/\.svc\.?$/.test(host)) return original.call(dns, host, options, done);
    stats.lookups++; queue.push([host, typeof options === 'number' ? { family: options } : options, done]); pump();
  };
  stats.restore = () => { dns.lookup = original; };
  return stats;
}
function counted(handler) {
  const server = http.createServer(handler);
  server.connections = 0;
  server.on('connection', () => { server.connections++; });
  return server;
}
const fixed = consumerOrigin => ({ resolver: { resolveTenant: async () => 'tenant', close: async () => {} }, placement: { route: () => ({ consumerOrigin }) } });
it('a priming burst through a slow resolver is answered by the owner, not 503, and resolves the destination once', async function () { this.timeout(20000);
  const backend = counted((req, res) => res.end('ok'));
  const port = new URL(await listen(backend)).port;
  const name = 'realtime-0.realtime-peers.lanee.svc';
  const resolver = slowResolver({ addresses: new Map([[name, '127.0.0.1']]) });
  const edge = create({ ...fixed('http://' + name + ':' + port + '/'), timeoutMs: 8000, connectTimeoutMs: 1000 });
  const origin = await listen(edge.server);
  try {
    // 120 lookups at 4 x 150 ms take 4.5 s: past the 1 s connect deadline when each request resolves.
    const results = await Promise.all(Array.from({ length: 120 }, (_, i) => get(origin, 'v' + i + '.example.test')));
    const statuses = results.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {});
    assert.deepEqual(statuses, { 200: 120 });
    assert.ok(resolver.lookups <= 2, 'destination lookups ' + resolver.lookups);
  } finally { resolver.restore(); await edge.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
});
it('sequential polling requests reuse kept-alive upstream connections, also when the client sends Connection: close', async function () {
  const backend = counted((req, res) => res.end(req.headers.connection || ''));
  const destination = await listen(backend);
  const edge = create(fixed(destination));
  const origin = await listen(edge.server);
  try {
    for (let i = 0; i < 20; i++) assert.equal((await get(origin, 'one.example.test')).status, 200);
    assert.ok(backend.connections <= 2, 'upstream connections ' + backend.connections);
  } finally { await edge.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
});
it('a reused upstream connection is not cut by the connect deadline while a long poll waits', async function () {
  const backend = counted((req, res) => setTimeout(() => res.end('late'), 250));
  const destination = await listen(backend);
  const edge = create({ ...fixed(destination), timeoutMs: 5000, connectTimeoutMs: 100 });
  const origin = await listen(edge.server);
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual(await get(origin, 'one.example.test'), { status: 200, body: 'late' });
  } finally { await edge.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
});
it('a failed connect re-resolves the destination (a restarted Pod has a new address)', async function () { this.timeout(10000);
  const backend = counted((req, res) => res.end('ok'));
  const port = new URL(await listen(backend)).port;
  const name = 'realtime-1.realtime-peers.lanee.svc';
  const addresses = new Map([[name, '127.0.0.2']]); // nothing listens there: connection refused
  const resolver = slowResolver({ addresses, latencyMs: 5 });
  const edge = create({ ...fixed('http://' + name + ':' + port + '/'), timeoutMs: 2000, connectTimeoutMs: 1000 });
  const origin = await listen(edge.server);
  try {
    assert.equal((await get(origin, 'one.example.test')).status, 503);
    addresses.set(name, '127.0.0.1');
    assert.equal((await get(origin, 'one.example.test')).status, 200);
    assert.equal((await get(origin, 'one.example.test')).status, 200);
  } finally { resolver.restore(); await edge.close(); backend.closeAllConnections(); await new Promise(resolve => backend.close(resolve)); }
});
it('websocket upgrades through a named destination use the resolved address', async function () {
  const backend = http.createServer();
  const sockets = new Set();
  backend.on('upgrade', (req, socket) => { sockets.add(socket); socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'); socket.on('data', chunk => socket.write(chunk)); });
  const port = new URL(await listen(backend)).port;
  const name = 'realtime-0.realtime-peers.lanee.svc';
  const resolver = slowResolver({ addresses: new Map([[name, '127.0.0.1']]), latencyMs: 5 });
  const edge = create(fixed('http://' + name + ':' + port + '/'));
  const origin = new URL(await listen(edge.server));
  const clients = [];
  try {
    for (let i = 0; i < 5; i++) {
      const socket = net.connect(Number(origin.port), '127.0.0.1'); clients.push(socket);
      await once(socket, 'connect');
      let received = '';
      const echoed = new Promise(resolve => socket.on('data', bytes => { received += bytes; if (received.includes('ping' + i)) resolve(); }));
      socket.write('GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: one.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nping' + i);
      await echoed;
      assert.match(received, /^HTTP\/1.1 101/);
    }
    assert.ok(resolver.lookups <= 2, 'destination lookups ' + resolver.lookups);
  } finally { resolver.restore(); for (const s of clients) s.destroy(); await edge.close(); for (const s of sockets) s.destroy(); await new Promise(resolve => backend.close(resolve)); }
});
it('a slice that is not ready: socket-edge answers 503 with a Retry-After within the constant bound (core C5(6))', async function () {
  const { RETRY_AFTER_SECONDS: bound } = require('../lib/server/serve/socket-edge');
  const within = value => { const n = Number(value); assert.ok(Number.isInteger(n) && n >= bound.min && n <= bound.max, 'Retry-After ' + value); };
  // The slice is down (its address refuses connections), then up but refusing new sessions until ready.
  const reserve = http.createServer(); const down = await listen(reserve); await new Promise(resolve => reserve.close(resolve));
  let destination = down;
  const slice = http.createServer((req, res) => { res.writeHead(503, { 'Retry-After': '3' }); res.end(); });
  slice.on('upgrade', (req, socket) => socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\nContent-Length: 0\r\n\r\n'));
  const notReady = await listen(slice);
  const edge = create({ resolver: { resolveTenant: async () => 'tenant', close: async () => {} }, placement: { route: () => ({ consumerOrigin: destination }) } });
  const origin = await listen(edge.server);
  const head = () => new Promise((resolve, reject) => http.get(origin + '/socket.io/?EIO=4&transport=polling', { agent: false }, res => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject));
  const upgrade = () => new Promise((resolve, reject) => {
    const url = new URL(origin), socket = net.connect(Number(url.port), '127.0.0.1', () => socket.write('GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: tenant.example.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'));
    let text = ''; socket.on('data', chunk => { text += chunk; }); socket.on('end', () => resolve(text)); socket.on('close', () => resolve(text)); socket.on('error', reject);
  });
  try {
    const polling = await head(); assert.equal(polling.statusCode, 503); within(polling.headers['retry-after']);
    const refused = await upgrade(); assert.match(refused, /^HTTP\/1\.1 503 /); within(/\r\nRetry-After: (\d+)\r\n/.exec(refused)[1]);
    destination = notReady;
    const passed = await head(); assert.equal(passed.statusCode, 503); assert.equal(passed.headers['retry-after'], '3', 'the slice\'s own answer passes through');
    const upgraded = await upgrade(); assert.match(upgraded, /^HTTP\/1\.1 503 /); within(/\r\nRetry-After: (\d+)\r\n/.exec(upgraded)[1]);
  } finally { await edge.close(); await new Promise(resolve => slice.close(resolve)); }
});

  it('the route map routes canonical ids with core\'s slice bucket and rejects the old short hash', function () {
    const modulePath = require.resolve('../lib/server/serve/realtime-route-map');
    const original = fs.readFileSync(modulePath, 'utf8');
    const ablation = original.replace('upstreams[bucket(tenant, expectedCount)]',
      "upstreams[require('node:crypto').createHash('sha256').update(tenant).digest().readUInt32BE(0) % expectedCount]");
    assert.notEqual(ablation, original);
    const broken = { exports: {} };
    vm.runInThisContext('(function(require,module){' + ablation + '\n})', { filename: modulePath })(createRequire(modulePath), broken);
    function verify (implementation) {
      for (const k of [1, 2, 3, 7, 8, 9, 32, 42]) {
        const document = mapOf(k);
        const routing = implementation.load({ [routeMap.MAP]: JSON.stringify(document), [routeMap.COUNT]: String(k) });
        for (let i = 0; i < 256; i++) assert.equal(routing.route(tenant(i)).consumerOrigin, document.upstreams[bucket(tenant(i), k)], 'EDGE_CORE_BUCKET_PARITY');
      }
    }
    verify(routeMap);
    assert.throws(() => verify(broken.exports), /EDGE_CORE_BUCKET_PARITY/);
    const longest = mapOf(42, 19003);
    for (const count of ['0', '43', '09', '9x', '']) assert.throws(() => routeMap.load({ [routeMap.MAP]: JSON.stringify(longest), [routeMap.COUNT]: count }), /STATIC_REALTIME_ROUTE_MAP/);
    const good = mapOf(2);
    assert.throws(() => routeMap.compile(good, 1), /STATIC_REALTIME_ROUTE_MAP/);
    assert.throws(() => routeMap.compile(good, 0), /STATIC_REALTIME_ROUTE_MAP/);
    assert.throws(() => routeMap.compile(good, 2).route('11111111-1111-4111-A111-111111111111'), /Canonical tenant id/);
    for (const mutate of [d => { d.rule = 'sha256-short'; }, d => { d.upstreams[1] = d.upstreams[0]; }, d => { d.upstreams[0] = 'https://realtime-0:1339/'; },
      d => { d.upstreams[0] = 'http://user:pw@realtime-0:1339/'; }, d => { d.upstreams[0] = 'http://realtime-0:80/'; }, d => { d.extra = 1; }]) {
      const document = mapOf(2); mutate(document);
      assert.throws(() => routeMap.compile(document, 2), /STATIC_REALTIME_ROUTE_MAP/);
    }
    assert.throws(() => routeMap.load({ [routeMap.MAP]: '{', [routeMap.COUNT]: '2' }), /STATIC_REALTIME_ROUTE_MAP/);
  });

  // Slice counts follow the inputs (C5(6), 2026-12-04): any K core's slice function takes and nothing above it.
  it('the route map follows K: 43, 64 and core\'s slice limit load under the longest namespace; above it refuses', function () {
    for (const k of [43, 64, MAX_MEMBERS]) {
      const document = mapOf(k);
      const routing = routeMap.load({ [routeMap.MAP]: JSON.stringify(document), [routeMap.COUNT]: String(k) });
      for (let i = 0; i < 64; i++) assert.equal(routing.route(tenant(i)).consumerOrigin, document.upstreams[bucket(tenant(i), k)], 'K ' + k);
    }
    assert.throws(() => routeMap.load({ [routeMap.MAP]: JSON.stringify(mapOf(MAX_MEMBERS + 1)), [routeMap.COUNT]: String(MAX_MEMBERS + 1) }), /STATIC_REALTIME_ROUTE_MAP/);
  });

  it('refuses the retired dynamic placement, a missing map and a count disagreement before opening the registry', async function () {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-socket-edge-'));
    try {
      const file = path.join(workspace, 'ui.json');
      fs.writeFileSync(file, '{}');
      const source = { UI_PUBLIC_CONFIG: file, [routeMap.COUNT]: '2', [routeMap.MAP]: JSON.stringify(mapOf(2)) };
      const { main } = require('../lib/server/serve/socket-edge');
      await assert.rejects(main({ ...source, MULTITENANT_REALTIME_ROUTES: '/unused.json' }), /REALTIME_ROUTE_PROFILE_CONFLICT/);
      await assert.rejects(main({ ...source, [routeMap.COUNT]: '1' }), /STATIC_REALTIME_ROUTE_MAP/);
      await assert.rejects(main({ UI_PUBLIC_CONFIG: file }), /STATIC_REALTIME_ROUTE_MAP/);
      // The shipping command: one line, exit 1; alone in its process (exit 64).
      const { spawnSync } = require('node:child_process');
      const refused = spawnSync(process.execPath, [BIN, 'multitenant', 'socket-edge'], { env: { PATH: process.env.PATH, UI_PUBLIC_CONFIG: file }, encoding: 'utf8' });
      assert.equal(refused.status, 1); assert.equal(refused.stderr, 'Socket edge unavailable\n');
      const mixed = spawnSync(process.execPath, [BIN, 'multitenant', 'realtime,socket-edge'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
      assert.equal(mixed.status, 64); assert.match(mixed.stderr, /socket-edge runs alone in its process/);
    } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
  });

  it('real Socket.IO polling and upgrade retain the owning slice across registry additions and a dead peer', async function () {
    this.timeout(18000);
    const { Server } = require('socket.io'), { io } = require('socket.io-client');
    const roster = [0, 1].map(ordinal => {
      const server = http.createServer();
      const sockets = new Server(server, { serveClient: false });
      const seen = { polling: 0, websocket: 0 };
      server.on('request', req => { if (req.url.includes('transport=polling')) seen.polling++; });
      server.on('upgrade', req => { if (req.url.includes('transport=websocket')) seen.websocket++; });
      sockets.on('connection', socket => socket.on('owner', reply => reply(ordinal)));
      return { server, sockets, seen, closed: false };
    });
    const refs = Array.from({ length: 40 }, (_, index) => tenant(index));
    const initial = [refs.find(id => bucket(id, 2) === 0), refs.find(id => bucket(id, 2) === 1)];
    const next = refs.find(id => id !== initial[1] && bucket(id, 2) === 1);
    assert(next);
    const hosts = new Map([['one.example.test', initial[0]], ['two.example.test', initial[1]]]);
    let revision = 1;
    const reader = require('../lib/server/serve/ui-registry').create({
      settings: { maxTenants: 4, refreshMs: 250, maxInflight: 8, theme: 'default' },
      store: { revision: async () => String(revision),
        entry: async () => { throw new Error('The routing fixture only admits host lookup'); },
        lookup: async host => hosts.has(host) ? { tenant: hosts.get(host), state: 'active', kind: 'alias' } : null },
      resolverFactory: require('../lib/tenant-registry/resolver').createRegistryResolver
    });
    let edge, origin;
    const agent = new http.Agent({ lookup: (host, options, done) => options?.all
      ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4) });
    const clients = [];
    async function connect (host, ordinal) {
      const client = io('http://' + host + ':' + new URL(origin).port, {
        transports: ['polling', 'websocket'], agent, timeout: 3500, reconnection: false, autoConnect: false
      });
      clients.push(client);
      const connected = new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
      client.connect();
      const upgraded = once(client.io.engine, 'upgrade', { signal: AbortSignal.timeout(4500) });
      await Promise.all([connected, upgraded]);
      assert.equal(client.io.engine.transport.name, 'websocket');
      assert.equal(await client.timeout(2000).emitWithAck('owner'), ordinal);
    }
    async function closeBackend (row) {
      if (row.closed) return;
      row.closed = true;
      await new Promise(resolve => row.sockets.close(resolve));
    }
    const probe = (host) => new Promise((resolve, reject) => {
      const request = http.get(new URL('/socket.io/?EIO=4&transport=polling', origin), { headers: { host }, agent: false, timeout: 3000 },
        response => { response.resume(); resolve(response.statusCode); });
      request.on('timeout', () => request.destroy()); request.on('error', reject);
    });
    try {
      await reader.start();
      const upstreams = (await Promise.all(roster.map(row => listen(row.server)))).map(value => value + '/');
      edge = create({ resolver: reader, placement: routeMap.compile({ version: 1, rule: RULE, count: 2, upstreams }, 2) });
      origin = await listen(edge.server);
      await connect('one.example.test', 0);
      await connect('two.example.test', 1);
      for (const row of roster) assert(row.seen.polling > 0 && row.seen.websocket > 0, 'BOTH_TRANSPORTS_HIT_OWNING_BACKEND');
      assert.equal(await probe('new.example.test'), 421);
      hosts.set('new.example.test', next); revision++;
      await reader.poll();
      await connect('new.example.test', 1);
      hosts.delete('new.example.test'); revision++;
      await reader.poll();
      assert.equal(await probe('new.example.test'), 421);
      const before = roster[1].seen.polling;
      await closeBackend(roster[0]);
      assert.equal(await probe('one.example.test'), 503);
      assert.equal(roster[1].seen.polling, before, 'UNAVAILABLE_OWNER_MUST_NOT_FALL_THROUGH');
      await connect('two.example.test', 1);
    } finally {
      for (const client of clients) client.disconnect();
      agent.destroy();
      if (edge) await edge.close();
      else await reader.close();
      await Promise.all(roster.map(closeBackend));
    }
  });
});
