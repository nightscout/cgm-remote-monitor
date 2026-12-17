'use strict';

// Decision realtime-no-socket-cap (releases/cgm-remote-monitor-16.0.0): every
// server-side disconnect carries a cause code and a counter; a socket with no
// authorization answer and nothing pending is closed after a deadline, never
// while its authorization waits on the api; nothing tenant-scoped reaches an
// unauthorized socket. The actual protocol with synthetic sockets, a
// synthetic projection and api double. Synthetic data only.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const scope = require('../lib/storage/tenant-scope');
const protocolFactory = require('../lib/server/realtime/protocol');
const { CAUSES } = protocolFactory;
const A = '55555555-5555-4555-8555-555555555555', B = '66666666-6666-4666-8666-666666666666';
const env = require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow'] } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until (predicate, timeoutMs) { const t0 = Date.now(); while (!predicate()) { if (Date.now() - t0 > timeoutMs) return false; await sleep(5); } return true; }
class Socket extends EventEmitter {
  constructor () { super(); this.request = { headers: { host: 'a.test' }, rawHeaders: ['Host', 'a.test'], socket: {} }; this.sent = []; this.rooms = new Set(['self']); this.id = 'self'; this.connected = true; }
  emit (event, value) { if (this.emitThrows) throw new Error('synthetic send failure'); this.sent.push({ event, value }); return true; }
  async receive (event, ...args) { return Promise.all(this.listeners(event).map(fn => fn(...args))); }
  join (name) { this.rooms.add(name); }
  leave (name) { this.rooms.delete(name); }
  disconnect () { this.connected = false; this.disconnected = true; super.emit('disconnect'); }
}
const frameOf = sgv => ({ identity: 'same', checkpoint: sgv, rows: [], frame: { delta: false, lastUpdated: sgv, sgvs: [{ mgdl: 100 + sgv, mills: sgv }] } });
function lab ({ deadlineMs = 600000, factory = protocolFactory } = {}) {
  // api: 'read' (all rights), 'noread' (answered, no read), 'denied', 'unavailable' (not ready: codeless, retried)
  const ctl = { api: 'read', window: 'pass', frame: frameOf(1) };
  const runtime = { warm: () => true, wake () {}, last: () => ctl.frame, fresh: async () => ctl.frame, refresh: async () => ctl.frame };
  const operationWindow = { async run (tenant, fn, { onInvalidated } = {}) {
    if (ctl.window === 'invalidate') { if (onInvalidated) onInvalidated(); throw Object.assign(new Error('LIFECYCLE_SYNTHETIC_TRANSPORT'), { code: 'LIFECYCLE_SYNTHETIC_TRANSPORT' }); }
    if (ctl.window === 'reject') throw Object.assign(new Error('LIFECYCLE_SYNTHETIC_REFUSED'), { code: 'LIFECYCLE_SYNTHETIC_REFUSED' });
    return fn();
  } };
  const api = { executeSocketMutation: async () => ({ replyArgs: [] }),
    async authorizeSocket () {
      if (ctl.authorityWait) await ctl.authorityWait;
      if (ctl.api === 'unavailable') throw new Error('SOCKET_IPC_UNAVAILABLE');
      if (ctl.api === 'denied') return { denied: true };
      const read = ctl.api === 'read';
      return { permissions: { read, write: false, write_treatment: false, ack: read }, collections: read ? ['entries'] : [] };
    } };
  const protocol = factory.create({ operationWindow, admission: { resolve: async req => req.headers.host === 'b.test' ? B : A }, api, readCurrent: async () => ({ identity: 'same', env }),
    runtime: () => runtime, domains: ['entries'], retry: { minMs: 5, maxMs: 20 }, unauthorizedDeadlineMs: deadlineMs,
  });
  return { ctl, protocol,
    async socket (namespace, { prepare = true, bind = namespace, host = 'a.test' } = {}) {
      const s = new Socket(); s.request.headers.host = host; s.request.rawHeaders = ['Host', host]; if (prepare) await protocol.prepare(s); protocol.bind(s, bind); return s;
    },
    async primed (namespace = '/') {
      const s = await this.socket(namespace);
      if (namespace !== '/') await s.receive('subscribe', {});
      assert.ok(await until(() => protocol.stats().primed >= 1, 2000), 'primed before the scenario');
      return s;
    },
    count: cause => protocol.stats().disconnects[cause] || 0,
    close () { protocol.close(); } };
}
// One scenario per cause: each must close the socket and count exactly that cause.
const SCENARIOS = {
  [CAUSES.CLOSED]: async f => { f.protocol.close(); return f.socket('/', { prepare: false }); },
  [CAUSES.NAMESPACE]: async f => f.socket('/', { bind: '/unknown' }),
  [CAUSES.UNPREPARED]: async f => f.socket('/', { prepare: false }),
  [CAUSES.CREDENTIAL]: async f => { const s = await f.socket('/'); await s.receive('authorize', { secret: 5 }); return s; },
  [CAUSES.PRIME_REFUSED]: async f => { f.ctl.api = 'denied'; return f.socket('/'); },
  [CAUSES.PRIME_WINDOW]: async f => { f.ctl.window = 'invalidate'; return f.socket('/'); },
  [CAUSES.RECHECK_REFUSED]: async f => { const s = await f.primed(); f.ctl.api = 'denied'; await f.protocol.recheckTenant(A); return s; },
  [CAUSES.RECHECK_READ_LOST]: async f => { const s = await f.primed(); f.ctl.api = 'noread'; await f.protocol.recheckTenant(A); return s; },
  [CAUSES.RETRO_WINDOW]: async f => { const s = await f.primed(); f.ctl.window = 'invalidate'; await s.receive('loadRetro', {}, () => {}); return s; },
  [CAUSES.RETRO_REFUSED]: async f => { const s = await f.primed(); f.ctl.window = 'reject'; await s.receive('loadRetro', {}, () => {}); return s; },
  [CAUSES.WRITE_WINDOW]: async f => { const s = await f.primed(); f.ctl.window = 'invalidate'; await s.receive('dbAdd', { collection: 'treatments', data: {} }, () => {}); return s; },
  [CAUSES.ALARM_READ_LOST]: async f => { const s = await f.primed('/alarm'); f.ctl.api = 'noread'; await f.protocol.alarm({ tenant: A, notification: { level: 1 } }); return s; },
  [CAUSES.ALARM_REFUSED]: async f => { const s = await f.primed('/alarm'); f.ctl.api = 'denied'; await f.protocol.alarm({ tenant: A, notification: { level: 1 } }); return s; },
  // Spike S2: a socket whose authorization could not be renewed within the
  // validity bound cannot be sent a live /storage hint; its transport is
  // closed so the client re-syncs over REST.
  [CAUSES.STORAGE_CONTINUITY]: async f => { const s=await f.primed('/storage');f.ctl.api='unavailable';await f.protocol.recheckTenant(A);f.ctl.api='read';await f.protocol.storageHint({kind:'storage-events-hint-v1',tenant:A,generation:null,events:[{event:'create',colName:'entries',doc:{identifier:'synthetic'}}]});return s; },
  [CAUSES.TENANT_INVALIDATED]: async f => { const s = await f.primed(); f.protocol.invalidateTenant(A, 'role'); return s; },
  [CAUSES.UNAUTHORIZED_DEADLINE]: async f => f.socket('/storage'), // never subscribes; deadline below
  [CAUSES.CREDENTIAL_EXPIRED]: async f => {
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url'), exp = Math.floor(Date.now() / 1000) + 1;
    const s = await f.socket('/'); await s.receive('authorize', { token: part({ alg: 'HS256' }) + '.' + part({ exp }) + '.c2lnbmF0dXJl' });
    assert.ok(await until(() => f.protocol.stats().primed >= 1, 2000), 'primed before expiry');
    await sleep(exp * 1000 - Date.now() + 2); await f.protocol.recheckTenant(A); return s;
  }
};
describe('realtime: a cause code and a counter on every server-side disconnect', function () {
  this.timeout(10000);
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  it('RT_CAUSE_COVERAGE: every cause has a scenario, and every scenario names a cause', function () {
    assert.deepEqual(Object.keys(SCENARIOS).sort(), Object.values(CAUSES).sort());
  });
  for (const [cause, scenario] of Object.entries(SCENARIOS)) {
    it('RT_CAUSE ' + cause + ': the socket is closed and counted once under its cause', async function () {
      const f = lab({ deadlineMs: cause === CAUSES.UNAUTHORIZED_DEADLINE ? 30 : 600000 });
      try {
        const s = await scenario(f);
        assert.ok(await until(() => s.disconnected, 2000), 'RT_CAUSE ' + cause + ' the socket was closed');
        await sleep(20);
        const { disconnects } = f.protocol.stats();
        assert.deepEqual(disconnects, { [cause]: 1 }, 'RT_CAUSE ' + cause + ' counted once under its own cause: ' + JSON.stringify(disconnects));
      } finally { f.close(); }
    });
  }
  it('RT_CAUSE_REASON: a refusal records the refusal code; a tenant invalidation records its source', async function () {
    const f = lab();
    try {
      f.ctl.api = 'denied'; await f.socket('/');
      assert.ok(await until(() => f.count(CAUSES.PRIME_REFUSED) === 1, 2000));
      f.ctl.api = 'read'; await f.primed(); f.protocol.invalidateTenant(A, 'activity');
      assert.deepEqual(f.protocol.stats().disconnectReasons, { [CAUSES.PRIME_REFUSED + ':REALTIME_CLIENT_DENIED']: 1, [CAUSES.TENANT_INVALIDATED + ':activity']: 1 });
    } finally { f.close(); }
  });
  it('RT_NO_CAP: 5,000 bound sockets on one process are all kept; a protocol given maxSockets refuses to start', async function () {
    const f = lab();
    try {
      f.ctl.api = 'unavailable'; // stay unprimed: binding cost only
      const sockets = await Promise.all(Array.from({ length: 5000 }, () => f.socket('/')));
      assert.equal(sockets.filter(s => s.disconnected).length, 0);
      assert.equal(f.protocol.stats().sockets, 5000);
      assert.throws(() => protocolFactory.create({ admission: { resolve () {} }, api: { authorizeSocket () {}, executeSocketMutation () {} }, readCurrent () {}, runtime () {}, domains: [], maxSockets: 10 }),
        /no per-process socket cap/);
    } finally { f.close(); }
  });
});
describe('realtime: the unauthorized-socket deadline', function () {
  this.timeout(10000);
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  it('RT_DEADLINE_IDLE: a socket that never authorizes is closed at the deadline; an answered socket without read is kept', async function () {
    const f = lab({ deadlineMs: 40 });
    try {
      const idle = await f.socket('/storage');
      f.ctl.api = 'noread'; const answered = await f.socket('/'); // the stock web client re-sends authorize on this socket after sign-in
      assert.ok(await until(() => idle.disconnected, 1000), 'RT_DEADLINE_IDLE the idle socket was closed');
      await sleep(200);
      assert.equal(answered.disconnected, undefined, 'RT_DEADLINE_ANSWERED an answered socket is kept');
      assert.ok(answered.sent.some(row => row.event === 'connected'), 'the answered socket was told it connected');
      assert.deepEqual(f.protocol.stats().disconnects, { [CAUSES.UNAUTHORIZED_DEADLINE]: 1 });
    } finally { f.close(); }
  });
  it('RT_DEADLINE_NOT_READY: a socket whose authorization waits on a not-ready api is never closed by the deadline, and primes when the api answers', async function () {
    const f = lab({ deadlineMs: 30 });
    try {
      f.ctl.api = 'unavailable';
      const main = await f.socket('/'), storage = await f.socket('/storage'); storage.receive('subscribe', {});
      await sleep(400); // more than ten deadlines
      assert.equal(main.disconnected, undefined, 'RT_DEADLINE_NOT_READY main socket kept while the api is not ready');
      assert.equal(storage.disconnected, undefined, 'RT_DEADLINE_NOT_READY storage socket kept while the api is not ready');
      assert.ok(f.protocol.stats().deadlineDeferred >= 2, 'the deadline fired and was re-armed: ' + f.protocol.stats().deadlineDeferred);
      f.ctl.api = 'read';
      assert.ok(await until(() => main.sent.some(row => row.event === 'dataUpdate'), 2000), 'primes once the api answers');
      await sleep(100);
      assert.equal(main.disconnected, undefined); assert.equal(storage.disconnected, undefined);
      assert.deepEqual(f.protocol.stats().disconnects, {});
    } finally { f.close(); }
  });
});
describe('realtime: nothing tenant-scoped reaches an unauthorized socket', function () {
  this.timeout(10000);
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  it('RT_NO_FRAME_UNAUTHORIZED: fanout, alarm and recheck send nothing to sockets awaiting authorization; the same sockets get data once authorized', async function () {
    const f = lab();
    try {
      f.ctl.api = 'unavailable';
      const main = await f.socket('/'), storage = await f.socket('/storage'), alarm = await f.socket('/alarm');
      storage.receive('subscribe', {}); alarm.receive('subscribe', {});
      await sleep(50);
      await f.protocol.fanout({ tenant: A, previous: f.ctl.frame, next: frameOf(2) });
      await f.protocol.alarm({ tenant: A, notification: { level: 2 } });
      await f.protocol.recheckTenant(A);
      await sleep(50);
      for (const [name, s] of Object.entries({ main, storage, alarm })) {
        assert.deepEqual(s.sent, [], 'RT_NO_FRAME_UNAUTHORIZED ' + name + ' received ' + JSON.stringify(s.sent.map(row => row.event)));
        assert.equal(s.disconnected, undefined);
      }
      // Positive control: the same sockets are reachable once authorized.
      f.ctl.api = 'read';
      assert.ok(await until(() => main.sent.some(row => row.event === 'dataUpdate'), 2000), 'main socket primes once the api answers');
      assert.ok(await until(() => f.protocol.stats().primed === 3, 2000), 'all three primed');
      await f.protocol.alarm({ tenant: A, notification: { level: 2 } });
      assert.ok(alarm.sent.some(row => row.event === 'urgent_alarm'), 'the authorized alarm socket receives the alarm');
    } finally { f.close(); }
  });
});

// Evaluate the actual module with a local Set subclass: no production debug
// seam or global monkey-patch. Count state visits, including rejected peers,
// and inspect retained membership so closed-but-filtered ghosts cannot hide.
function indexedProtocol () {
  const filename = require.resolve('../lib/server/realtime/protocol');
  const rosters = new Set(), visits = [];
  class Roster extends Set {
    add (value) { if (value?.socket) rosters.add(this); return super.add(value); }
    * [Symbol.iterator] () {
      for (const value of super[Symbol.iterator]()) {
        if (value?.socket) visits.push(value.tenant);
        yield value;
      }
    }
  }
  const local = { exports: {} };
  const compile = require('node:vm').runInThisContext('(function(require,module,exports,Set){' + require('node:fs').readFileSync(filename, 'utf8') + '\n})', { filename });
  compile(require('node:module').createRequire(filename), local, local.exports, Roster);
  return { factory: local.exports, visits, rosters,
    retained: socket => [...rosters].reduce((n, set) => n + [...set].filter(state => state.socket === socket).length, 0) };
}
describe('realtime tenant roster (actual protocol with state-visit instrument)', function () {
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  it('RT_TENANT_INDEX: every namespace stays local through hold, recovery, reconnect and cleanup', async function () {
    const instrument = indexedProtocol(), f = lab({ factory: instrument.factory });
    try {
      const sockets = {};
      for (const host of ['a.test', 'b.test']) {
        sockets[host] = [];
        for (const namespace of ['/', '/storage', '/alarm']) {
          const socket = await f.socket(namespace, { host });
          await socket.receive(namespace === '/' ? 'authorize' : 'subscribe', {});
          sockets[host].push(socket);
        }
      }
      assert.equal(f.protocol.stats().primed, 6);
      const [main, storage, alarm] = sockets['a.test'], others = sockets['b.test'];
      const before = others.map(s => s.sent.length);
      for (const [expectedVisits, action] of [
        [6, () => { const previous = f.ctl.frame; f.ctl.frame = frameOf(2); return f.protocol.fanout({ tenant: A, previous, next: f.ctl.frame }); }],
        [6, () => f.protocol.recheckTenant(A)],
        [3, () => f.protocol.alarm({ tenant: A, notification: { level: 2 } })]
      ]) {
        instrument.visits.length = 0;
        await action();
        assert(instrument.visits.length > 0, 'instrument observed socket iteration');
        assert(instrument.visits.every(t => t === A), 'RT_LOCAL_VISITS unrelated state visited');
        assert.equal(instrument.visits.length, expectedVisits, 'RT_LOCAL_VISIT_COUNT');
      }
      assert.equal(main.sent.filter(r => r.event === 'dataUpdate').length, 2);
      assert.equal(main.sent.filter(r => r.event === 'clients').at(-1).value, 1);
      assert(storage.rooms.has(protocolFactory.room(A, '/storage', 'entries')));
      assert(alarm.sent.some(r => r.event === 'urgent_alarm'));
      assert.deepEqual(others.map(s => s.sent.length), before);
      f.ctl.api = 'unavailable'; await f.protocol.recheckTenant(A);
      const held = main.sent.length;
      f.ctl.frame = frameOf(3);
      await f.protocol.fanout({ tenant: A, previous: frameOf(2), next: f.ctl.frame });
      assert.equal(main.sent.length, held);
      f.ctl.api = 'read'; await f.protocol.recheckTenant(A);
      assert(await until(() => main.sent.filter(r => r.event === 'dataUpdate').length === 3, 1000));
      main.disconnect(); main.disconnect();
      assert.equal(instrument.retained(main), 0, 'RT_INDEX_CLEANUP disconnected state retained');
      const replacement = await f.socket('/'); await replacement.receive('authorize', {});
      assert.equal(replacement.sent.filter(r => r.event === 'clients').at(-1).value, 1);
      f.protocol.invalidateTenant(A); f.protocol.invalidateTenant(A);
      for (const socket of [...sockets['a.test'], replacement]) assert.equal(instrument.retained(socket), 0, 'RT_INDEX_INVALIDATE retained state');
      assert.deepEqual(f.protocol.stats().disconnects, { [CAUSES.TENANT_INVALIDATED]: 3 });
      assert.equal(f.protocol.stats().sockets, 3);
      f.close();
      assert.equal(f.protocol.stats().sockets, 0);
      instrument.visits.length = 0;
      await f.protocol.recheckTenant(B);
      assert.equal(instrument.visits.length, 0, 'closed protocol retains no reachable tenant roster');
    } finally { f.close(); }
  });
  it('RT_INDEX_AWAIT: invalidation during authority await cannot revive a removed state', async function () {
    const instrument = indexedProtocol(), f = lab({ factory: instrument.factory });
    try {
      const socket = await f.primed();
      let release; f.ctl.authorityWait = new Promise(resolve => { release = resolve; });
      const priming = await f.socket('/storage');
      const pending = Promise.all([f.protocol.recheckTenant(A), priming.receive('subscribe', {})]);
      await sleep(0);
      f.protocol.invalidateTenant(A);
      const sent = socket.sent.length;
      release(); await pending;
      assert.equal(socket.sent.length, sent);
      assert.equal(f.protocol.stats().sockets, 0);
      assert.equal(instrument.retained(socket), 0);
      assert.equal(instrument.retained(priming), 0);
      assert.deepEqual(priming.sent, [], 'invalidated prime sends nothing');
      socket.disconnect();
      assert.deepEqual(f.protocol.stats().disconnects, { [CAUSES.TENANT_INVALIDATED]: 2 });
    } finally { f.close(); }
  });
  it('RT_INDEX_LIVE: alarm iteration follows a replacement after its last old member disconnects', async function () {
    const f = lab();
    try {
      const old = await f.primed('/alarm');
      let release; f.ctl.authorityWait = new Promise(resolve => { release = resolve; });
      const delivery = f.protocol.alarm({ tenant: A, notification: { level: 1 } });
      await sleep(0);
      old.disconnect();
      const replacement = await f.socket('/alarm');
      // Let the replacement prime before the original alarm loop continues.
      f.ctl.authorityWait = null;
      await replacement.receive('subscribe', {});
      release(); await delivery;
      assert(replacement.sent.some(row => row.event === 'alarm'), 'RT_LIVE_REPLACEMENT skipped new roster');
      assert(!old.sent.some(row => row.event === 'alarm'));
    } finally { f.close(); }
  });

  it('alarms reach a socket in hand-off order although a later rights check answers first, and a withheld alarm is logged', async function () {
    const f = lab();
    const warn = console.warn, lines = [];
    try {
      const socket = await f.primed('/alarm');
      let release; f.ctl.authorityWait = new Promise(resolve => { release = resolve; });
      const first = f.protocol.alarm({ tenant: A, notification: { level: 2, title: 'synthetic urgent' } });
      await sleep(0);
      f.ctl.authorityWait = null;
      const second = f.protocol.alarm({ tenant: A, notification: { clear: true, title: 'synthetic clear' } });
      await sleep(10);
      release(); await Promise.all([first, second]);
      assert.deepEqual(socket.sent.filter(row => /alarm$/.test(row.event)).map(row => row.event), ['urgent_alarm', 'clear_alarm']);
      console.warn = (...args) => { lines.push(args.join(' ')); };
      f.ctl.api = 'noread';
      await f.protocol.alarm({ tenant: A, notification: { level: 1 } });
      assert(socket.disconnected);
      assert.equal(lines.length, 1);
      assert.match(lines[0], new RegExp('alarm withheld from socket ' + socket.id + ' ' + CAUSES.ALARM_READ_LOST));
    } finally { console.warn = warn; f.close(); }
  });

  it('RT_INDEX_PARTIAL_PRIME: a failed subscription join removes only that state', async function () {
    const instrument = indexedProtocol(), f = lab({ factory: instrument.factory });
    try {
      const kept = await f.primed('/alarm');
      const failed = await f.socket('/storage');
      failed.join = () => { throw new Error('synthetic join failure'); };
      await failed.receive('subscribe', {});
      assert(failed.disconnected);
      assert.equal(instrument.retained(failed), 0);
      assert.equal(f.protocol.stats().sockets, 1);
      await f.protocol.alarm({ tenant: A, notification: { level: 1 } });
      assert(kept.sent.some(row => row.event === 'alarm'));
      assert.deepEqual(f.protocol.stats().disconnects, { [CAUSES.PRIME_REFUSED]: 1 });
    } finally { f.close(); }
  });

});

// C5(6), ruled 2026-12-02: a restore, generation (role) or datastore
// invalidation closes the socket's transport, so the stock client reconnects
// and is sent the full frame; revocation and removal keep the namespace
// disconnect, which ends the client's reconnect.
describe('realtime: invalidation closes by transport only for restore, role and datastore', function () {
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  for (const source of ['restore', 'role', 'datastore', 'registry', 'activity', 'completed-output']) {
    const reconnects = ['restore', 'role', 'datastore'].includes(source);
    it('RT_INVALIDATE ' + source + ': ' + (reconnects ? 'transport close (client reconnects)' : 'namespace disconnect (client stops)'), async function () {
      const f = lab();
      try {
        const s = await f.primed();
        s.conn = { closed: false, close () { this.closed = true; } };
        f.protocol.invalidateTenant(A, source);
        assert.equal(s.conn.closed, reconnects, 'transport closed');
        assert.equal(!!s.disconnected, !reconnects, 'namespace disconnect');
        assert.deepEqual(f.protocol.stats().disconnectReasons, { [CAUSES.TENANT_INVALIDATED + ':' + source]: 1 });
      } finally { f.close(); }
    });
  }
});
