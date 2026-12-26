'use strict';

// One serve.internal per role process (decision internal-listener-ory-pattern).
// The actual serve/index start() with stand-in role boots: the roles' code
// decides the contracts, the listener opens before the roles boot, a
// co-resident caller reaches api during realtime's boot, a role cannot bind a
// contract it does not own, and an unbound contract refuses start-up. Actual
// UDS listener, production transport, contracts and alarm handlers; the role
// contexts are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const listenerConfig = require('../lib/server/internal-api/listener-config');
const internalListener = require('../lib/server/serve/internal-listener');
const clients = require('../lib/server/internal-api/clients');
const contracts = require('../lib/server/internal-api/contracts');

const A = '11111111-1111-4111-8111-111111111111';
const BOUNDS = { maxMessageBytes: 100000, operationTimeoutMs: 2000 };
const routes = service => Object.values(service.operations).map(operation => 'POST ' + operation.path);

function load (relative, overrides, mutate) {
  const file = path.resolve(__dirname, relative), output = { exports: {} };
  const source = fs.readFileSync(file, 'utf8'), changed = mutate ? mutate(source) : source;
  if (mutate && changed === source) throw new Error('Mutation marker must match actual source');
  const original = Module.createRequire(file);
  vm.runInThisContext('(function(require,module,exports){' + changed + '\n})', { filename: file })(
    name => Object.hasOwn(overrides, name) ? overrides[name] : original(name), output, output.exports);
  return output.exports;
}
function runtime () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-internal-')); fs.chmodSync(dir, 0o700);
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
// serve/index with stand-in roles. `roles` maps role -> async boot(config, internal) -> ctx.
function serve (roles, internalModule = internalListener) {
  return load('../lib/server/serve/index.js', {
    './listeners': { resolve: () => [], close: async () => {} },
    './internal-listener': internalModule,
    ...Object.fromEntries([['api', 'preview-api'], ['realtime', 'preview-realtime'], ['evaluator', 'evaluator-preview'], ['tenant-admin', 'owner-preview']]
      .map(([role, file]) => ['./' + file, { boot: config => roles[role](config) }]))
  });
}
const authority = { permissions: { read: true, write: false, write_treatment: false, ack: false }, collections: ['entries'] };

describe('serve.internal: one private listener per role process', function () {
  this.timeout(10000);
  it('composes the contracts the roles own on one listener, before the roles boot; a co-resident caller reaches api during realtime boot', async function () {
    const r = runtime(), events = [], delivered = [];
    const internal = listenerConfig.resolve(['api', 'realtime'], { NS_SERVE_INTERNAL_SOCKET: path.join(r.dir, 'api+realtime.sock') });
    const roles = {
      async api () {
        events.push('boot:api');
        return { internal: { 'socket-authority': { create: token => ({
          async authorizeSocket (request, body) { assert.equal(request.transport, token); events.push('authorize:' + body.tenant); return authority; },
          async executeSocketMutation () { throw new Error('unused'); } }) } }, close: async () => events.push('close:api') };
      },
      async realtime (config) {
        events.push('boot:realtime');
        // As preview-realtime warms its tenants: the api peer is this process's listener.
        const reply = await clients.socketAuthority(config.api).authorizeSocket({ host: 'a.test', tenant: A, namespace: '/', credential: {} });
        assert.deepEqual(reply, authority);
        return { internal: { 'alarm-delivery': { create: token => require('../lib/server/realtime/alarm-transport').operations({ token, deliver: async value => delivered.push(value) }) } },
          close: async () => events.push('close:realtime') };
      }
    };
    try {
      const running = await serve(roles).start(['api', 'realtime'], {}, null, {}, { internal,
        preview: { writeClock: true, socketForwarding: BOUNDS }, realtimePreview: { ...BOUNDS, api: internal.peer('api', { maxBytes: BOUNDS.maxMessageBytes, timeoutMs: BOUNDS.operationTimeoutMs }) } });
      assert.deepEqual([...running.internalListener.routes].sort(), [...routes(contracts.socketAuthority), ...routes(contracts.alarmDelivery)].sort(), 'INTERNAL_ROUTES_FROM_ROLE_CODE');
      assert.deepEqual(events, ['boot:api', 'boot:realtime', 'authorize:' + A]);
      const peer = internal.peer('realtime', { maxBytes: 100000, timeoutMs: 2000 });
      assert.equal(peer.socketPath, path.join(r.dir, 'api+realtime.sock'), 'realtime is reached on the same listener');
      assert.deepEqual(await clients.alarmDelivery(peer).deliverAlarm({ tenant: A, id: A, attempt: 1, notification: { title: 'synthetic' }, receipts: [] }),
        { accepted: true, receipt: null, clearedRequestIds: [] });
      assert.equal(delivered.length, 1);
      await running.stop();
      assert.equal(fs.existsSync(peer.socketPath), false, 'listener closed and unlinked on stop');
    } finally { r.cleanup(); }
  });
  it('logs one warning at boot, and still listens, on a non-loopback bind without the acknowledgement; the acknowledgement silences it', async function () {
    const free = await new Promise(resolve => { const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });
    const roles = { async api () { return { internal: { 'socket-authority': { create: () => ({ async authorizeSocket () { return authority; }, async executeSocketMutation () { throw new Error('unused'); } }) } }, close: async () => {} }; } };
    const warned = async ack => {
      const original = console.warn, lines = [];
      console.warn = (...args) => lines.push(args.join(' '));
      const source = { NS_SERVE_INTERNAL_HOST: '0.0.0.0', NS_SERVE_INTERNAL_PORT: String(free), ...(ack ? { ADMIN_INSECURE_BIND_ACKNOWLEDGED: 'true' } : {}) };
      try {
        const running = await serve(roles).start(['api'], {}, null, {}, { internal: listenerConfig.resolve(['api'], source), preview: { writeClock: true, socketForwarding: BOUNDS } });
        await running.stop();
      } finally { console.warn = original; }
      return lines.filter(line => line.includes('Internal listener'));
    };
    const unacknowledged = await warned(false);
    assert.equal(unacknowledged.length, 1, 'one warning');
    assert.match(unacknowledged[0], /no credential/);
    assert.deepEqual(await warned(true), [], 'acknowledged: no warning');
  });
  it('opens no private listener when the process serves no internal contract', async function () {
    const running = await serve({ async evaluator () { return { close: async () => {} }; } }).start(['evaluator'], {}, null, {}, { evaluatorPreview: {} });
    assert.equal(running.internalListener, undefined);
    await running.stop();
  });
  it('refuses at start-up a role that binds a contract it does not own, or leaves an owned contract unbound', async function () {
    const r = runtime();
    try {
      const internal = listenerConfig.resolve(['realtime', 'evaluator'], { NS_SERVE_INTERNAL_SOCKET: path.join(r.dir, 'rt.sock') });
      const alarm = token => require('../lib/server/realtime/alarm-transport').operations({ token, deliver: async () => {} });
      // evaluator offers realtime's alarm-delivery handlers on the shared listener.
      const unowned = serve({ async realtime () { return { close: async () => {} }; },
        async evaluator () { return { internal: { 'alarm-delivery': { create: alarm } }, close: async () => {} }; } });
      await assert.rejects(unowned.start(['realtime', 'evaluator'], {}, null, {}, { internal, realtimePreview: { ...BOUNDS }, evaluatorPreview: {} }),
        { code: 'INTERNAL_API_CONTRACT_UNOWNED' }, 'INTERNAL_UNOWNED_CONTRACT_REFUSED');
      const absent = serve({ async realtime () { return { internal: { 'alarm-delivery': { create: alarm } }, close: async () => {} }; },
        async evaluator () { return { internal: { 'socket-authority': { create: () => ({}) } }, close: async () => {} }; } });
      await assert.rejects(absent.start(['realtime', 'evaluator'], {}, null, {}, { internal, realtimePreview: { ...BOUNDS }, evaluatorPreview: {} }),
        { code: 'INTERNAL_API_CONTRACT_UNOWNED' }, 'a contract this process does not serve');
      assert.equal(fs.existsSync(path.join(r.dir, 'rt.sock')), false, 'the listener is closed again after a refused start-up');
      const unbound = serve({ async realtime () { return { close: async () => {} }; }, async evaluator () { return { close: async () => {} }; } });
      await assert.rejects(unbound.start(['realtime', 'evaluator'], {}, null, {}, { internal, realtimePreview: { ...BOUNDS }, evaluatorPreview: {} }),
        { code: 'INTERNAL_API_CONTRACT_UNBOUND' });
    } finally { r.cleanup(); }
  });
  // C5(6): on SIGTERM the process stops accepting on every listener at once; an
  // internal call held to its deadline must not leave the public plane
  // accepting new connections, nor spend the public plane's drain.
  it('stop() closes the public listeners alongside serve.internal, not after its drain', async function () {
    const events = [];
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const server = { address: () => ({ address: '127.0.0.1', port: 1 }) };
    const running = await load('../lib/server/serve/index.js', {
      './listeners': { resolve: () => [{ role: 'evaluator' }], open: async () => server,
        close: async (closing, graceMs) => { events.push(['public:close', closing === server, graceMs > 0]); } },
      './internal-listener': { plan: () => [], open: async () => ({ routes: [], bind () {}, assertBound () {},
        close: () => { events.push(['internal:close']); return held; } }) },
      './evaluator-preview': { boot: async () => ({ app: () => {}, quiesce: async () => events.push(['quiesce']), close: async () => events.push(['context:close']) }) }
    }).start(['evaluator'], {}, null, {}, { internal: { listen: { url: 'http://127.0.0.1:1/' }, shutdownTimeoutMs: 5000 },
      evaluatorPreview: {} });
    const stopped = running.stop();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events.map(event => event[0]).filter(name => name.endsWith(':close')).sort(), ['internal:close', 'public:close'],
      'both planes stop accepting while serve.internal still drains');
    assert.deepEqual(events.find(event => event[0] === 'public:close'), ['public:close', true, true], 'with the full drain deadline');
    assert.equal(events.some(event => event[0] === 'context:close'), false, 'contexts stay alive while a plane drains');
    release();
    await stopped;
    assert.equal(events.at(-1)[0], 'context:close');
  });
  it('plans contracts from role code only, refusing a contract on a role that does not own it', function () {
    assert.deepEqual(internalListener.plan(['evaluator'], {}), []);
    // The evaluator's inspection read follows its own parsed settings (evaluator-config inspectionFor).
    assert.deepEqual(internalListener.plan(['evaluator'], { evaluatorPreview: { inspection: true } }).map(row => row.id), ['evaluator-inspection','evaluator-readiness-witness']);
    assert.deepEqual(internalListener.plan(['evaluator'], { evaluatorPreview: { inspection: false } }), []);
    assert.deepEqual(internalListener.plan(['api'], { evaluatorPreview: { inspection: true } }), [], 'only an evaluator process serves it');
    assert.deepEqual(internalListener.plan(['api'], { preview: {} }), [], 'socket-authority only with socket forwarding');
    assert.deepEqual(internalListener.plan(['evaluator'], { preview: { socketForwarding: BOUNDS }, realtimePreview: BOUNDS }), [],
      'another role\'s settings cannot place its contract on this process');
    assert.deepEqual(Object.keys(internalListener.OWNED).sort(), [...listenerConfig.ROLES].sort());
  });
  // A combined `serve api,evaluator` writer-driven process: the api's post-commit
  // sender calls the evaluator's `changed` handler in process. The sender calls
  // a local handler as (kind, tenant, hint); the evaluator must get the tenant.
  it('a co-resident evaluator receives the api\'s `changed` hint for the tenant written', async function () {
    const seen = [];
    let localChanged;
    const running = await load('../lib/server/serve/index.js', {
      './listeners': { resolve: () => [], close: async () => {} },
      './internal-listener': { plan: () => [], open: async () => ({ routes: [], bind () {}, assertBound () {}, close: async () => {} }) },
      './preview-api': { boot: async (config, extra) => { localChanged = extra.localChanged; return { close: async () => {} }; } },
      './evaluator-preview': { boot: async () => ({ internal: { changed: { receive: (tenant, fields) => { seen.push([tenant, fields]); } } }, close: async () => {} }) }
    }).start(['api', 'evaluator'], {}, null, {}, { internal: { listen: { socketPath: '/run/nightscout-test/api+evaluator.sock' } },
      preview: { writeClock: true }, evaluatorPreview: { writerDriven: {} } });
    const sender = require('../lib/writer-driven').changedSender({}, localChanged);
    try {
      sender.changed(A, { source: 'api' });
      for (let i = 0; i < 50 && !seen.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(seen, [[A, { source: 'api' }]]);
      assert.equal(sender.stats().accepted, 1);
    } finally { await sender.close(); await running.stop(); }
  });
  it('control: without the ownership check, a role binding a foreign contract is accepted', async function () {
    const r = runtime();
    try {
      const mutant = load('../lib/server/serve/internal-listener.js', {}, source => source.replace("if (!OWNED[role] || !OWNED[role].includes(id) || !slot || !slot.row.roles.includes(role)) fail('INTERNAL_API_CONTRACT_UNOWNED', role + ' ' + id);",
        "if (!slot) fail('INTERNAL_API_CONTRACT_UNOWNED', role + ' ' + id);"));
      const internal = listenerConfig.resolve(['realtime', 'evaluator'], { NS_SERVE_INTERNAL_SOCKET: path.join(r.dir, 'rt.sock') });
      const alarm = token => require('../lib/server/realtime/alarm-transport').operations({ token, deliver: async () => {} });
      const running = await serve({ async realtime () { return { close: async () => {} }; },
        async evaluator () { return { internal: { 'alarm-delivery': { create: alarm } }, close: async () => {} }; } }, mutant)
        .start(['realtime', 'evaluator'], {}, null, {}, { internal, realtimePreview: { ...BOUNDS }, evaluatorPreview: {} });
      await running.stop();
    } finally { r.cleanup(); }
  });
});
