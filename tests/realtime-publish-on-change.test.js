'use strict';

// Publish on change (decision cost-proportional-to-activity): the actual
// realtime protocol, runtime and change detector with synthetic sockets, a
// counting api double and a synthetic projection. No listener, PG or Vault.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const scope = require('../lib/storage/tenant-scope');
const protocolFactory = require('../lib/server/realtime/protocol');
const runtimeFactory = require('../lib/server/realtime/runtime');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const env = require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow'] } });
class Socket extends EventEmitter {
  constructor (host) { super(); this.request = { headers: { host }, rawHeaders: ['Host', host], socket: {} }; this.sent = []; this.rooms = new Set(['self']); this.id = 'self'; }
  emit (event, value) { this.sent.push({ event, value, at: Date.now() }); return true; }
  async receive (event, ...args) { return Promise.all(this.listeners(event).map(fn => fn(...args))); }
  join (name) { this.rooms.add(name); }
  leave (name) { this.rooms.delete(name); }
  disconnect () { this.disconnected = true; this.disconnectedAt = Date.now(); super.emit('disconnect'); }
  frames () { return this.sent.filter(row => row.event === 'dataUpdate'); }
}
function jwt (exp) {
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return part({ alg: 'HS256', typ: 'JWT' }) + '.' + part({ accessToken: 'synthetic', exp }) + '.c2lnbmF0dXJl';
}
// pool: optional { capacity } makes the operation window refuse (as a pool
// connect timeout does) while more than `capacity` windows are open.
async function fixture ({ recoveryIntervalMs = 20, authorizationRecheckMs = 60000, pool, tenants = [A, B], activity, acquireMs = 0 } = {}) {
  const state = { writes: new Map(tenants.map(t => [t, 0])), visible: new Map(tenants.map(t => [t, 0])), revoked: new Set(),
    calls: 0, acquisitions: 0, windows: 0, open: 0, refusedWindows: 0, activity: new Map(tenants.map(t => [t, 'active'])) };
  const hosts = { 'a.test': A, 'b.test': B, ...Object.fromEntries(tenants.map((t, i) => ['t' + i + '.test', t])) };
  const admission = { resolve: async req => { const t = hosts[req.headers.host]; if (!t) throw new Error('UNKNOWN'); return t; } };
  let protocol, runtime;
  const configRead = async tenant => ({ tenant, identity: 'same', env });
  const readCurrent = activity ? require('../lib/tenant-activity/serving').gateReadCurrent({
    check: require('../lib/tenant-activity/eligibility').create({ read: async t => ({ state: state.activity.get(t) }) }).check,
    readCurrent: configRead, invalidate: t => protocol.invalidateTenant(t) }) : configRead;
  const api = {
    executeSocketMutation: async () => ({ replyArgs: [{ result: 'success' }] }),
    async authorizeSocket (body) {
      state.calls++;
      if (state.authFail) throw new Error('SOCKET_IPC_UNAVAILABLE');
      if (state.authDelayMs) await sleep(state.authDelayMs);
      const credential = Object.values(body.credential)[0];
      if (state.revoked.has(credential)) return { denied: true };
      const exp = protocolFactory.expiryOf(body.credential);
      if (exp !== null && exp <= Date.now()) return { denied: true };
      const read = Object.keys(body.credential).length > 0;
      return { permissions: { read, write: read, write_treatment: read, ack: read }, collections: read ? ['entries'] : [] };
    } };
  const operationWindow = pool ? {
    async run (tenant, fn) {
      // Exhausted: other tenants' and roles' work holds the pool until exhaustedUntil.
      if (state.open >= pool.capacity || Date.now() < (pool.exhaustedUntil || 0)) { state.refusedWindows++; await sleep(2); throw new Error('timeout exceeded when trying to connect'); }
      state.open++; state.windows++;
      try { await sleep(5); return await fn(); } finally { state.open--; }
    },
    current: () => true } : undefined;
  protocol = protocolFactory.create({ admission, api, readCurrent, runtime: () => runtime, domains: ['entries'],
    operationWindow, authorizationRecheckMs, retry: { minMs: 5, maxMs: 40 } });
  // The level read: each asked tenant's eligibility and write clock.
  const detector={polls:0,poll:async list=>{
    detector.polls++;
    return new Map(list.map(t=>[t,activity&&state.activity.get(t)!=='active'?{eligible:false}:{eligible:true,clock:String(state.writes.get(t))}]));
  }};
  // Reads undebounced: the debounce (C2(5)) has its own test (realtime-window-read.test.js).
  runtime = await runtimeFactory({ tenants, readCurrent, levelMs:recoveryIntervalMs, flushMs:5, readRevisions: detector.poll, concurrency: 2, debounceMs: 0, debounceMaxMs: 0,
    watched: () => protocol.watchedTenants(), isWatched: tenant => protocol.watched(tenant), lagging: () => protocol.lagging(),
    onIneligible: tenant => protocol.invalidateTenant(tenant),
    create: selected => ({ async acquire () {
      state.acquisitions++;
      if (acquireMs) await sleep(acquireMs);
      const n = state.visible.get(selected.tenant);
      return { tenant: selected.tenant, checkpoint: state.writes.get(selected.tenant), clock: String(state.writes.get(selected.tenant)), rows: [],
        frame: { delta: false, lastUpdated: Date.now(), sgvs: Array.from({ length: n }, (_, i) => ({ mgdl: 100 + i, mills: 1000 + i })) } };
    } }), fanout: protocol.fanout });
  return { state, protocol, runtime, detector,
    // A hard delete (decision write-clock-complete): the reading disappears and
    // the write clock moves, as postgres-entries-write.js remove records it.
    hardDelete (tenant) { state.visible.set(tenant, state.visible.get(tenant) - 1); state.writes.set(tenant, state.writes.get(tenant) + 1);runtime.wake(tenant); },
    write (tenant, visible = true) { state.writes.set(tenant, state.writes.get(tenant) + 1); if (visible) state.visible.set(tenant, state.visible.get(tenant) + 1);runtime.wake(tenant); },
    async socket (host = 'a.test', credential = { secret: 'synthetic' }, namespace = '/') {
      const socket = new Socket(host); await protocol.prepare(socket); protocol.bind(socket, namespace);
      await socket.receive(namespace === '/' ? 'authorize' : 'subscribe', credential); return socket;
    },
    async close () { protocol.close(); await runtime.close(); } };
}
async function until (predicate, timeoutMs, stepMs = 5) {
  const start = Date.now();
  while (!predicate()) { if (Date.now() - start > timeoutMs) return false; await sleep(stepMs); }
  return true;
}
describe('realtime publish on change (actual protocol, runtime and detector)', function () {
  this.timeout(20000);
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));

  it('RT_SHARED_ENCODING: compatible authorized viewers share one native Socket.IO encoding; a slow viewer is withheld, not closed, and catches up', async function () {
    const f = await fixture();
    try {
      const a=await f.socket(), b=await f.socket(), slow=await f.socket();
      assert(await until(()=>a.frames().length && b.frames().length && slow.frames().length,1000));
      let encodes=0, deliveries=0;
      const encoder=new (require('socket.io-parser').Encoder)();
      const encode=encoder.encode.bind(encoder);encoder.encode=packet=>{if(packet.data?.[0]==='dataUpdate')encodes++;return encode(packet);};
      const namespace={name:'/',server:{encoder},sockets:new Map()};
      const adapter=new (require('socket.io-adapter').Adapter)(namespace);
      namespace.to=ids=>({emit:(event,value)=>adapter.broadcast({type:2,data:[event,value]}, {rooms:new Set(ids),except:new Set(),flags:{}})});
      for(const [i,socket] of [a,b,slow].entries()){
        socket.id='socket-'+i;socket.nsp=namespace;
        socket.client={writeToEngine:packets=>{if(packets[0].includes('dataUpdate'))deliveries++;}};
        namespace.sockets.set(socket.id,socket);adapter.addAll(socket.id,new Set([socket.id]));
      }
      slow.conn={writeBuffer:Array.from({length:128},()=>({data:'queued'}))};
      f.write(A);await f.runtime.tick();
      assert.equal(encodes,1,'COMPATIBLE_VIEWERS_MUST_ENCODE_ONCE');
      assert.equal(deliveries,2,'ONLY_BOUNDED_AUTHORIZED_VIEWERS_RECEIVE');
      assert.notEqual(slow.disconnected,true,'SLOW_VIEWER_IS_WITHHELD_NOT_CLOSED');
      slow.conn={writeBuffer:[]};
      assert.ok(await until(()=>deliveries===3,2000),'SLOW_VIEWER_CATCHES_UP once its buffer drains: '+deliveries);
    } finally {await f.close();}
  });

  it('RT_IDLE_NO_FRAME: no change sends no frame, acquires nothing and calls the api for nothing', async function () {
    const f = await fixture();
    try {
      const sockets = await Promise.all(Array.from({ length: 20 }, () => f.socket()));
      // The priming frame follows the authorize answer; wait for it, then measure the idle window.
      assert.ok(await until(() => sockets.every(s => s.frames().length === 1), 2000), 'each socket primed with one frame');
      const calls = f.state.calls, acquisitions = f.state.acquisitions, ticks = f.runtime.stats().ticks;
      await sleep(400);
      assert.ok(f.runtime.stats().ticks>ticks,'the level pass ran while idle');
      assert.equal(sockets.reduce((sum, s) => sum + s.frames().length, 0), 20, 'RT_IDLE_NO_FRAME no frame after priming');
      assert.equal(f.state.acquisitions, acquisitions, 'RT_IDLE_NO_ACQUISITION no projection read while the stamp is unchanged');
      assert.equal(f.state.calls, calls, 'RT_IDLE_NO_AUTHORIZATION no api call while idle');
    } finally { await f.close(); }
  });

  it('RT_SHARED_VIEW: compares one shared publication once and keeps lagged views and later mutations independent', async function () {
    const f = await fixture({ recoveryIntervalMs: 60000 });
    try {
      const sockets = await Promise.all(Array.from({ length: 20 }, () => f.socket()));
      f.write(A); await f.runtime.tick();
      const previous=f.runtime.last(A), rows=previous.frame.sgvs;
      const next={...previous,frame:{...previous.frame,lastUpdated:previous.frame.lastUpdated+1}};
      let comparisons=0;
      Object.defineProperty(previous.frame,'sgvs',{enumerable:true,configurable:true,get(){comparisons++;return rows;}});
      const counts=sockets.map(socket=>socket.frames().length);
      await f.protocol.fanout({tenant:A,previous,next});
      assert.equal(comparisons,1,'RT_SHARED_COMPARISON_BOUND one common view comparison per fanout');
      assert.deepEqual(sockets.map(socket=>socket.frames().length),counts);
      // Every socket still holds previous. An unrelated published predecessor
      // cannot stand in for those lagged per-socket views.
      const unrelated={...next,frame:{...next.frame,sgvs:[{mgdl:999,mills:1}]}};
      await f.protocol.fanout({tenant:A,previous:unrelated,next:unrelated});
      assert(sockets.every((socket,i)=>socket.frames().length===counts[i]+1),'RT_LAGGED_VIEW receives content absent from its own view');
      unrelated.frame.sgvs[0].mgdl=998;
      const changed={...unrelated,frame:{...unrelated.frame,sgvs:[{mgdl:997,mills:1}]}};
      await f.protocol.fanout({tenant:A,previous:unrelated,next:changed});
      assert(sockets.every((socket,i)=>socket.frames().length===counts[i]+2),'RT_NO_PERSISTENT_COMPARISON across fanout calls');
      await assert.rejects(f.protocol.fanout({tenant:A,previous:changed,next:unrelated,assertCurrent:()=>{throw new Error('WITHDRAWN_WORKER');}}),/WITHDRAWN_WORKER/);
      assert(sockets.every((socket,i)=>socket.frames().length===counts[i]+2),'RT_WORKER_FENCE before any effect');
    } finally {await f.close();}
  });

  it('RT_WRITE_FRAME: a write reaches every socket of the tenant within one interval; others get nothing', async function () {
    const f = await fixture({ recoveryIntervalMs: 50 });
    try {
      const a = await Promise.all(Array.from({ length: 5 }, () => f.socket())), b = await f.socket('b.test');
      const at = Date.now(); f.write(A);
      assert.ok(await until(() => a.every(s => s.frames().length === 2), 1000), 'every A socket receives the new frame');
      const latency = Math.max(...a.map(s => s.frames()[1].at)) - at;
      assert.ok(latency <= 50 + 40, 'RT_WRITE_BOUND on an addressed control event (+ scheduling): ' + latency + ' ms');
      assert.equal(a[0].frames()[1].value.sgvs.length, 1); assert.equal(a[0].frames()[1].value.delta, true, 'RT_DELTA a socket holding the previous frame is sent the delta');
      assert.equal(b.frames().length, 1, 'RT_TENANT_FANOUT B receives nothing');
      f.write(A, false); const acquisitions = f.state.acquisitions;
      assert.ok(await until(() => f.state.acquisitions > acquisitions, 1000));
      await sleep(120);
      assert.ok(a.every(s => s.frames().length === 2), 'RT_SAME_VIEW a stamp move with an unchanged view sends nothing');
    } finally { await f.close(); }
  });

  it('RT_HARD_DELETE: a hard delete moves the write clock and reaches every socket within a few ticks', async function () {
    const f = await fixture({ recoveryIntervalMs: 20 });
    try {
      f.write(A); f.write(A);
      const sockets = await Promise.all(Array.from({ length: 3 }, () => f.socket()));
      assert.ok(await until(() => sockets.every(s => s.frames().at(-1)?.value.sgvs.length === 2), 1000), 'writes made while nobody watched reach the new sockets');
      const at = Date.now(); f.hardDelete(A);
      assert.ok(await until(() => sockets.every(s => s.frames().at(-1).value.sgvs.length === 1), 2000), 'RT_HARD_DELETE the deleted reading leaves every display');
      const latency = Math.max(...sockets.map(s => s.frames().at(-1).at)) - at;
      assert.ok(latency <= 200, 'RT_HARD_DELETE_BOUND within a few ticks: ' + latency + ' ms');
    } finally { await f.close(); }
  });
  it('RT_HARD_DELETE_EVENT: a completed-output revision event the deleted reading leaves the display', async function () {
    const f = await fixture({ recoveryIntervalMs: 20 });
    try {
      f.write(A); f.write(A);
      const socket = await f.socket();
      f.hardDelete(A); await sleep(400);
      assert.equal(socket.frames().at(-1).value.sgvs.length, 1, 'RT_HARD_DELETE_STAMP_ONLY stamp-only detection publishes the hard delete');
    } finally { await f.close(); }
  });
  it('RT_NO_PERIODIC_REFRESH: 200 unchanged tenants are never refreshed; one write refreshes one tenant', async function () {
    const many = Array.from({ length: 200 }, (_, i) => '33333333-3333-4333-8333-' + String(i).padStart(12, '0'));
    const f = await fixture({ tenants: [A, ...many], recoveryIntervalMs: 20 });
    try {
      const socket = await f.socket();
      const settled = f.state.acquisitions;
      await sleep(300);
      assert.equal(f.state.acquisitions, settled, 'RT_NO_PERIODIC_REFRESH refreshes of unchanged tenants over 300 ms (15 ticks)');
      f.write(A);
      assert.ok(await until(() => socket.frames().length === 2, 2000), 'the write is published');
      assert.equal(f.state.acquisitions, settled + 1, 'one refresh for one changed tenant');
    } finally { await f.close(); }
  });
  it('RT_REVOCATION: a revoked credential is disconnected within the recheck bound and receives nothing after', async function () {
    const f = await fixture({ authorizationRecheckMs: 100 });
    try {
      const revoked = await f.socket('a.test', { secret: 'revoke-me' }), kept = await f.socket('a.test', { secret: 'keep' });
      const at = Date.now(); f.state.revoked.add('revoke-me');
      await sleep(100 + 60); f.write(A);
      assert.ok(await until(() => kept.frames().length === 2, 1000));
      assert.equal(revoked.frames().length, 1, 'RT_REVOCATION_NO_DATA no frame after one recheck interval');
      assert.equal(revoked.disconnected, true, 'disconnected');
      const latency = revoked.disconnectedAt - at;
      assert.ok(latency <= 100 + 60, 'RT_REVOCATION_BOUND within one recheck interval: ' + latency + ' ms');
      assert.notEqual(kept.disconnected, true);
    } finally { await f.close(); }
  });

  it('RT_RESEND_ONLY_MISSED: a socket held by a failed recheck gets a frame afterwards only if it missed one', async function () {
    const f = await fixture({ authorizationRecheckMs: 60 });
    try {
      const socket = await f.socket();
      f.state.authFail = true; await sleep(100);
      f.state.authFail = false; await sleep(150);
      assert.equal(socket.frames().length, 1, 'RT_RESEND_NONE no frame for an unchanged view after the hold');
      f.state.authFail = true; await sleep(90); f.write(A); await sleep(60);
      assert.equal(socket.frames().length, 1, 'held: the write is not sent while authority is unknown');
      f.state.authFail = false;
      assert.ok(await until(() => socket.frames().length >= 2, 1000), 'RT_RESEND_MISSED the missed write arrives once authority answers');
      await sleep(150);
      assert.equal(socket.frames().length, 2, 'RT_RESEND_ONCE the missed write arrives exactly once');
      assert.equal(socket.frames()[1].value.sgvs.length, 1);
      assert.notEqual(socket.disconnected, true);
    } finally { await f.close(); }
  });
  it('RT_RECHECK_BOUNDED: a sweep authorizes a bounded number of tenants at a time', async function () {
    const many = Array.from({ length: 40 }, (_, i) => '55555555-5555-4555-8555-' + String(i).padStart(12, '0'));
    const f = await fixture({ tenants: many, authorizationRecheckMs: 100 });
    try {
      for (let i = 0; i < many.length; i++) await f.socket('t' + i + '.test');
      const before = f.protocol.stats().authorizeInFlightMax;
      f.state.authDelayMs = 40;
      await sleep(400);
      const max = f.protocol.stats().authorizeInFlightMax;
      assert.ok(f.state.calls >= 80, 'two sweeps ran: ' + f.state.calls);
      assert.ok(max <= Math.max(before, 8), 'RT_RECHECK_BOUNDED ' + max + ' authorizations in flight for 40 tenants');
    } finally { await f.close(); }
  });
  it('RT_RECHECK_DEDUP: one api call per distinct credential per recheck, not per socket', async function () {
    const f = await fixture({ authorizationRecheckMs: 100 });
    try {
      await Promise.all(Array.from({ length: 20 }, () => f.socket('a.test', { secret: 'shared' })));
      const calls = f.state.calls; await sleep(350);
      const sweeps = f.state.calls - calls;
      assert.ok(sweeps >= 2 && sweeps <= 4, 'RT_RECHECK_DEDUP one call per sweep for 20 sockets sharing a credential: ' + sweeps);
    } finally { await f.close(); }
  });

  it('RT_EXPIRY: no frame is sent past the credential expiry; the next sweep closes the transport, so the stock client reconnects with its renewed token', async function () {
    const f = await fixture({ authorizationRecheckMs: 300 });
    try {
      const exp = Math.floor(Date.now() / 1000) + 1, socket = await f.socket('a.test', { token: jwt(exp) });
      // An engine.io transport: closing it ends every namespace on it as 'transport close', which the stock client reconnects from.
      socket.conn = { writeBuffer: [], close () { socket.transportClosed = true; socket.disconnected = true; socket.disconnectedAt = Date.now(); EventEmitter.prototype.emit.call(socket, 'disconnect', 'transport close'); } };
      assert.equal(socket.frames().length, 1);
      await sleep(exp * 1000 - Date.now() + 2); f.write(A);
      assert.ok(await until(() => socket.disconnected, 2500), 'disconnected after expiry');
      assert.equal(socket.frames().length, 1, 'RT_EXPIRY_NO_FRAME the write after exp is not sent');
      assert.ok(socket.disconnectedAt >= exp * 1000 && socket.disconnectedAt - exp * 1000 < 300, 'RT_EXPIRY_BOUND one sweep after exp: ' + (socket.disconnectedAt - exp * 1000) + ' ms');
      assert.equal(socket.transportClosed, true, 'RT_EXPIRY_RECONNECTS the transport is closed, not the namespace (a namespace DISCONNECT stops the stock client reconnecting)');
      assert.deepEqual(f.protocol.stats().disconnects, { [protocolFactory.CAUSES.CREDENTIAL_EXPIRED]: 1 });
      const renewed = await f.socket('a.test', { token: jwt(Math.floor(Date.now() / 1000) + 60) });
      assert.equal(renewed.frames().length, 1, 'RT_EXPIRY_RENEWED the reconnect with the renewed token is sent the frame');
    } finally { await f.close(); }
  });

  for (const label of ['paused', 'suspended']) it('RT_ACTIVITY: ' + label + ' disconnects the tenant on an addressed control event; B keeps its socket', async function () {
    const f = await fixture({ activity: true, recoveryIntervalMs: 50 });
    try {
      const a = await f.socket(), b = await f.socket('b.test');
      const at = Date.now(); f.state.activity.set(A, label);f.runtime.wake(A);
      assert.ok(await until(() => a.disconnected, 1000));
      assert.ok(a.disconnectedAt - at <= 50 + 40, 'RT_ACTIVITY_BOUND ' + (a.disconnectedAt - at) + ' ms');
      assert.notEqual(b.disconnected, true);
      const late = await f.socket();
      assert.ok(late.disconnected === true || !late.frames().length, 'a new A socket gets no data');
    } finally { await f.close(); }
  });

  it('RT_PRESSURE: 50 simultaneous connects under pool pressure are all primed late, none disconnected', async function () {
    const pool = { capacity: 2 };
    const f = await fixture({ pool });
    try {
      pool.exhaustedUntil = Date.now() + 150;
      const sockets = await Promise.all(Array.from({ length: 50 }, async () => {
        const socket = new Socket('a.test'); await f.protocol.prepare(socket); f.protocol.bind(socket, '/');
        socket.receive('authorize', { secret: 'synthetic' }); return socket;
      }));
      assert.ok(await until(() => sockets.every(s => s.frames().length >= 1), 5000), 'RT_PRESSURE_ALL_PRIMED ' + sockets.filter(s => s.frames().length).length + '/50');
      assert.equal(sockets.filter(s => s.disconnected).length, 0, 'RT_PRESSURE_NONE_DROPPED');
      assert.ok(f.state.refusedWindows > 0, 'the pool refused windows during the connects: ' + f.state.refusedWindows);
      assert.ok(f.state.windows < 25, 'priming is batched per tenant: ' + f.state.windows + ' windows for 50 sockets');
      assert.ok(f.state.calls <= 10, 'one api call per distinct credential per batch: ' + f.state.calls);
    } finally { await f.close(); }
  });

  it('RT_SHUTDOWN (BF-233): close sends no server-side disconnect; the socket server closes the transports', async function () {
    const f = await fixture();
    const sockets = await Promise.all([f.socket(), f.socket('b.test'), f.socket('a.test', { secret: 's' }, '/alarm')]);
    await f.close();
    assert.ok(sockets.every(s => !s.disconnected), 'RT_SHUTDOWN_NO_SERVER_DISCONNECT');
  });


});
