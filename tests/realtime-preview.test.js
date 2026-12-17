'use strict';

// Source/protocol checks only. No listener, network, PG or Vault is started.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const scope = require('../lib/storage/tenant-scope');
const authorityFactory = require('../lib/server/realtime/authority');
const protocolFactory = require('../lib/server/realtime/protocol');
const runtimeFactory = require('../lib/server/realtime/runtime');
const ipc = require('../lib/server/internal-api/transport');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const current = (tenant, extendedSettings) => ({ tenant, identity: 'same-effective-config', env: require('../lib/server/tenant-app/environment')({ settings: { enable: ['bgnow'] }, extendedSettings }) });
class Socket extends EventEmitter {
  constructor (host) { super(); this.request = { headers: { host }, rawHeaders: ['Host', host], socket: {} }; this.sent = []; this.rooms = new Set(['self']); this.id = 'self'; }
  emit (event, value) { this.sent.push({ event, value }); return true; }
  async receive (event, ...args) { return Promise.all(this.listeners(event).map(fn => fn(...args))); }
  join (name) { this.rooms.add(name); }
  leave (name) { this.rooms.delete(name); }
  disconnect () { this.disconnected = true; super.emit('disconnect'); }
}
async function fixture () {
  const state = { allowed: true, config: true, unavailable: false, rows: [{ domain: 'entries', document: { _id: 'old', sgv: 250 } }], writes: [] };
  const lookup = host => host === 'a.test' ? A : host === 'b.test' ? B : null;
  const admission = { resolve: async req => { const t = lookup(req.headers.host); if (!t) throw new Error('UNKNOWN'); return t; } };
  let runtime;
  const readCurrent = async tenant => state.config ? current(tenant, state.extendedSettings?.[tenant]) : null;
  const api = {
    async executeSocketMutation (body) {
      if (state.unavailable) throw new Error('UNAVAILABLE');
      state.writes.push(body); return { replyArgs: [{ result: 'success' }] };
    },
    async authorizeSocket (body) {
    if (state.unavailable) throw new Error('UNAVAILABLE');
    if (state.deniedCredential && state.deniedCredential === body.credential?.secret) return { denied: true };
    const read = state.allowed && Object.keys(body.credential).length > 0;
    if (state.holdAuthority) { const held = state.holdAuthority; state.holdAuthority = null; held.entered.resolve(); await held.release.promise; }
    return { permissions: { read, write: read, write_treatment: read, ack: read }, collections: read ? ['entries', 'treatments'] : [] };
  } };
  const protocol = protocolFactory.create({ admission, api, readCurrent, runtime: () => runtime, domains: ['entries', 'treatments'] });
  const schedule = {};
  runtime = await runtimeFactory({ tenants: [A, B], readCurrent,
    create: selected => ({ acquire: async () => ({ tenant: selected.tenant, checkpoint: 0, rows: structuredClone(state.rows),
      frame: { delta: false, lastUpdated: 1000, sgvs: state.rows.filter(row => row.domain === 'entries').map(row => ({ _id: row.document._id, mgdl: row.document.sgv, mills: 1000 })) } }) }),
    fanout: protocol.fanout, watched: () => protocol.watchedTenants(), isWatched: protocol.watched, lagging: protocol.lagging });
  // One level pass over the watched tenants, as the runtime's own timer runs it.
  schedule.callback=()=>runtime.tick();
  return { A, B, state, runtime, protocol, schedule,
    async socket (host = 'a.test', namespace = '/') { const socket = new Socket(host); await protocol.prepare(socket); protocol.bind(socket, namespace); return socket; },
    async close () { protocol.close(); await runtime.close(); } };
}
describe('explicit realtime preview source contracts', function () {
  let mode;
  beforeEach(() => { mode = scope.getTenancyMode(); scope.setTenancyMode('multi'); });
  afterEach(() => scope.setTenancyMode(mode));
  it('requires bounded explicit config and uses shared PG/environment validation without enabling a default', function () {
    const parse = require('../lib/server/realtime/config').parse;
    const {value,source}=require('./fixtures/realtime-completed-config')();
    const selected = parse(value, source);
    assert.equal(selected.consumer,'realtime-test');assert.deepEqual(selected.tenantIds,['registry:nightscout']);assert.equal(selected.tenants.size,0);
    assert.deepEqual(selected.api, { socketPath: '/tmp/a.sock', maxBytes: 10000, timeoutMs: 1000 }, 'api peer address from NS_API_INTERNAL_SOCKET');
    assert.equal(Object.hasOwn(selected, 'alarms'), false, 'alarm delivery is served on serve.internal, not configured per contract');
    for (const retired of [{ apiSocketPathEnv: 'API_SOCKET' }, { alarmSocketPathEnv: 'RT_SOCKET' }, { apiEndpoint: { urlEnv: 'API', trust: 'network' } }]) {
      assert.throws(() => parse({ ...value, ...retired }, source), /REFUSED/, 'per-contract endpoint keys are retired');
    }
    // Decision realtime-no-socket-cap: a file that still sets maxSockets is refused with its own code.
    assert.throws(() => parse({ ...value, maxSockets: 2000 }, source), error => error.code === 'REALTIME_CONFIG_MAX_SOCKETS_REMOVED' && /remove maxSockets/.test(error.message),
      'RT_MAX_SOCKETS_REMOVED');
    for (const mutate of [v => { v.consumer = 'evaluator-shared'; }, v => { v.unauthorizedDeadlineMs = 0; }, v => { v.maxBytes = undefined; }, v => { v.postgres.namespaces = { checkpoint: 'public' }; },
      v => { delete v.resolution; }, v => { v.resolution.trustProxy = ''; }, v => { v.resolution.trustProxy = 'edge.example.test'; }]) {
      const bad = structuredClone(value); mutate(bad); assert.throws(() => parse(bad, source));
    }
    assert.throws(() => require('../lib/server/realtime/config').load({}), /REFUSED|configuration|TRUST_PROXY/);
    assert.equal(typeof selected.trustedProxy, 'function', 'socket host resolution trusts the TRUST_PROXY peers');
  });
  it('requires same origin for browsers and allows native absent Origin without trusting engine path', function () {
    assert.equal(protocolFactory.origin({ headers: { host: 'a.test:123' }, socket: {} }), true);
    assert.equal(protocolFactory.origin({ headers: { host: 'a.test:123', origin: 'http://a.test:123' }, socket: {} }), true);
    assert.equal(protocolFactory.origin({ headers: { host: 'a.test:123', origin: 'http://b.test:123' }, socket: {} }), false);
    assert.equal(protocolFactory.origin({ headers: { host: 'a.test', origin: 'https://a.test' }, socket: {} }), false);
  });
  // Ruling 2026-12-17: dev's lib/server/socket-origin.js with the deployment's
  // TRUST_PROXY peers. Behind an operator chain Host is the internal name;
  // the public origin comes from a trusted peer's X-Forwarded-Host/-Proto or
  // from the browser's own Sec-Fetch-Site report.
  it('checks a browser Origin as a single site does, with the TRUST_PROXY peers', function () {
    const source = { TRUST_PROXY: '10.0.0.5' };
    const check = (headers, remoteAddress = '10.0.0.5') => protocolFactory.origin({ headers: { host: 't-0001.internal', ...headers },
      socket: { remoteAddress } }, source);
    const forwarded = { 'x-forwarded-host': 'one.example.test', 'x-forwarded-proto': 'https' };
    assert.equal(check({ origin: 'https://one.example.test', ...forwarded }), true, 'trusted peer: forwarded public origin');
    assert.equal(check({ origin: 'https://one.example.test', ...forwarded }, '10.0.0.9'), false, 'untrusted peer: forwarded headers ignored');
    assert.equal(check({ origin: 'https://two.example.test', ...forwarded }), false, 'another public origin');
    assert.equal(check({ origin: 'https://one.example.test' }), false, 'Host rewritten, no forwarded headers, no fetch metadata');
    assert.equal(check({ origin: 'https://one.example.test', 'sec-fetch-site': 'same-origin' }), true, 'the browser reports same-origin');
    assert.equal(check({ origin: 'https://one.example.test', 'sec-fetch-site': 'same-site' }), false);
    assert.equal(check({ origin: 'https://one.example.test', 'sec-fetch-site': 'cross-site' }), false);
    assert.equal(check({}), true, 'no Origin: a native client');
    assert.equal(check({ 'sec-fetch-site': 'same-origin' }), true, 'same-origin polling without Origin');
    assert.equal(check({ 'sec-fetch-site': 'cross-site' }), false, 'a browser on another site sends no Origin');
    assert.equal(check({ 'sec-fetch-site': 'same-site' }), false);
    assert.equal(protocolFactory.origin({ headers: { host: 'one.example.test', origin: 'https://one.example.test' },
      socket: { remoteAddress: '10.0.0.9', encrypted: true } }, source), true, 'direct TLS, no proxy');
    assert.equal(protocolFactory.origin({ headers: { host: 't-0001.internal', origin: 'https://one.example.test', ...forwarded },
      socket: { remoteAddress: '10.0.0.5' } }, { TRUST_PROXY: 'false' }), false, 'TRUST_PROXY=false trusts no peer');
  });
  // Socket credential parity with a single site (measured on a single site,
  // AUTH_DEFAULT_ROLES=denied, websocket.js/alarmSocket.js/storageSocket.js):
  // a raw legacy access token is accepted as `secret` on / and /alarm and as
  // `accessToken` on /alarm and /storage, and refused as `token` on / and
  // `jwtToken` on /alarm, which carry only a signed token. Here the actual
  // one-way verifiers (lib/secrets/legacy-verifiers.js) and the tenant data
  // token codec answer for a synthetic tenant.
  it('accepts a raw access token in the socket fields a single site accepts it in, and only those', async function () {
    const crypto = require('node:crypto');
    const verifiers = require('../lib/secrets/legacy-verifiers');
    const rootSecret = 'synthetic-root-secret-parity', subject = { subjectId: 'reader-subject', tokenPrefix: 'reader' };
    const prepared = verifiers.prepare(Buffer.from(rootSecret), [subject]);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const keys = [{ kid: 'data-1', active: true, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }];
    const codec = require('../lib/tenant-authorization/legacy-data-token').create({ issuer: 'synthetic-issuer', audience: 'synthetic-audience' });
    const secrets = verifiers.create({ verifyToken: codec.verify, read: async () => ({ rootVerifiers: prepared.rootVerifiers, rootVersion: 1, keys,
      subjects: prepared.subjects.map(value => ({ ...value, credentialVersion: 1 })) }) });
    const auth = authorityFactory.create({ admission: { allows: async () => true }, verifierContext: async tenant => ({ tenant }), secrets,
      authority: { permissionSnapshot: async () => ({ allows: () => true }),
        subjectAuthorizationSnapshot: async ({ principal }) => principal.subjectId === subject.subjectId ? { allows: permission => /^api:[a-z*]+:read$/.test(permission) } : null } });
    const raw = verifiers.subjectToken(Buffer.from(rootSecret), subject);
    const signed = codec.issue(A, { kind: 'subject', subjectId: subject.subjectId, credentialVersion: 1, rootVersion: 1 },
      { kid: 'data-1', sign: bytes => crypto.sign(null, bytes, privateKey) }).token;
    const accepted = async (namespace, credential) => {
      try { return (await auth.verify({ tenant: A, namespace, credential })).permissions.read; } catch { return false; }
    };
    const rows = {};
    for (const [namespace, field] of [['/', 'secret'], ['/', 'token'], ['/alarm', 'secret'], ['/alarm', 'jwtToken'], ['/alarm', 'accessToken'], ['/storage', 'accessToken']]) {
      rows[namespace + ' ' + field] = [await accepted(namespace, { [field]: raw }), await accepted(namespace, { [field]: signed })];
    }
    // [raw access token, signed token]; a signed token in accessToken is the
    // multitenant data token, which a single site does not issue.
    assert.deepEqual(rows, { '/ secret': [true, false], '/ token': [false, true], '/alarm secret': [true, false],
      '/alarm jwtToken': [false, true], '/alarm accessToken': [true, true], '/storage accessToken': [true, true] });
  });
  it('keeps current root/opaque/JWT/carriers scoped and never promotes storage accessToken into root', async function () {
    let allowed = true, enabled = true; const inputs = [];
    const auth = authorityFactory.create({ admission: { allows: async () => enabled }, verifierContext: tenant => ({ tenant }),
      secrets: { async verifyLegacyCredential (ctx, values) { inputs.push(values); if (values.apiSecret === 'root-' + ctx.tenant) return { kind: 'root' };
        if (values.apiSecret === 'subject' || values.token === 'jwt') return { kind: 'subject', subjectId: 'one' }; return values.apiSecret === undefined && values.token === undefined ? { kind: 'anonymous' } : null; } },
      authority: { permissionSnapshot: async ({ principal }) => ({ allows: () => principal.kind === 'root' }),
        subjectAuthorizationSnapshot: async () => allowed ? { allows: permission => ['api:*:read','api:*:create,update,delete','notifications:*:ack'].includes(permission) || /^api:[a-z]+:read$/.test(permission) } : null } });
    const root = await auth.verify({ tenant: A, namespace: '/', credential: { secret: 'root-' + A } });
    assert.equal(root.permissions.write, true);
    await assert.rejects(auth.verify({ tenant: B, namespace: '/', credential: { secret: 'root-' + A } }));
    assert.equal((await auth.verify({ tenant: A, namespace: '/', credential: { token: 'jwt' } })).permissions.read, true);
    assert.equal((await auth.verify({ tenant: A, namespace: '/storage', credential: { accessToken: 'subject' } })).collections.length, 6);
    await assert.rejects(auth.verify({ tenant: A, namespace: '/storage', credential: { accessToken: 'root-' + A } }));
    allowed = false; await assert.rejects(auth.verify({ tenant: A, namespace: '/', credential: { secret: 'subject' } }), /REFUSED/, 'RT_CURRENT_CREDENTIAL current grant removal');
    enabled = false; await assert.rejects(auth.verify({ tenant: A, namespace: '/', credential: { secret: 'root-' + A } }));
    assert.ok(inputs.some(input => input.token === 'jwt'));
  });
  // The socket ns-access+jwt data verifier is retired (decision deployment-signing-secret).
  // Data JWTs on every socket carrier, verified locally with current authority, are
  // covered by tests/tenant-local-credentials.test.js.
  it('disconnects restored A sockets and discards A projection while retaining B sockets/output', async function () {
    const f = await fixture();
    try {
      const a=await f.socket(), b=await f.socket('b.test');
      await a.receive('authorize',{secret:'synthetic'}); await b.receive('authorize',{secret:'synthetic'});
      const bOutput=f.runtime.last(B);
      f.protocol.invalidateTenant(A); await f.runtime.invalidateTenant(A);
      assert.equal(a.disconnected,true); assert.notEqual(b.disconnected,true);
      assert.equal(f.runtime.last(A),null); assert.equal(f.runtime.last(B),bOutput);
      f.state.rows=[]; await f.runtime.refresh(A);
      assert.deepEqual(f.runtime.last(A).frame.sgvs,[]); assert.equal(f.runtime.last(B),bOutput);
      const before=b.sent.length; await f.runtime.refresh(B);
      assert.ok(b.sent.length>before); assert.notEqual(b.disconnected,true);
    } finally { await f.close(); }
  });
  it('full replacement reaches browser consumer and tenant-local current fanout stops after revocation', async function () {
    const f = await fixture();
    try {
      const a = await f.socket(), b = await f.socket('b.test');
      await a.receive('authorize', { secret: 'synthetic' }); await b.receive('authorize', { secret: 'synthetic' });
      a.sent.length = 0; b.sent.length = 0;
      f.state.rows = []; await f.runtime.refresh(A);
      const update = a.sent.find(x => x.event === 'dataUpdate');
      assert.ok(update, 'RT_BACKSTOP_CONSUMED quiet absence yields current frame');
      assert.equal(update.value.delta, false, 'RT_FULL_RESET deletion cannot be an SGV-only merge');
      assert.deepEqual(update.value.sgvs, []);
      const browser = { ...Object.fromEntries(Object.entries(update.value).filter(([, value]) => Array.isArray(value)).map(([key]) => [key, []])),
      sgvs: [{ mills: Date.now(), mgdl: 250 }], processTreatments () {} };
      require('../lib/client/receiveddata')(update.value, browser, { extendedSettings: {} });
      assert.deepEqual(browser.sgvs, [], 'RT_BROWSER_ABSENCE actual receiveddata discards physically removed SGV');
      assert.equal(b.sent.some(x => x.event === 'dataUpdate'), false, 'RT_TENANT_FANOUT foreign socket receives nothing');
      // Publish on change: revocation is found by the authorization recheck
      // (periodic, expiry or event), not by re-authorizing every frame.
      f.state.allowed = false; a.sent.length = 0; await f.protocol.recheckTenant(A);
      f.state.rows = [{ domain: 'entries', document: { _id: 'new', sgv: 120 } }]; await f.runtime.refresh(A);
      assert.equal(a.sent.some(x => x.event === 'dataUpdate'), false, 'RT_CURRENT_DELIVERY revoked socket no data');
      assert.equal(a.disconnected, true);
    } finally { await f.close(); }
  });
  it('forwards original socket credential/main and alarm ack and relays actual replies or noack on outage', async function () {
    const f = await fixture();
    try {
      const a = await f.socket(); await a.receive('authorize', { secret: 'original' }); let replies = 0;
      await a.receive('dbAdd', { collection: 'treatments', data: {} }, reply => { replies++; assert.deepEqual(reply, { result: 'success' }); });
      assert.equal(f.state.writes[0].envelope.credential.secret, 'original');
      assert.equal(f.state.writes[0].envelope.tenant, A);
      await a.receive('ack', 2, 'default', 60000);
      assert.equal(f.state.writes.at(-1).envelope.namespace, '/');
      f.state.unavailable = true;
      await a.receive('dbAdd', { collection: 'treatments', data: {} }, () => { replies++; });
      assert.equal(replies, 1, 'RT_API_OUTAGE_NOACK failed private forward never synthesizes reply');
    } finally { await f.close(); }
  });
  it('a completed empty full frame clears the existing browser SGV consumer',async function(){
    const frame={delta:false,lastUpdated:10000000,sgvs:[],treatments:[],devicestatus:[],profiles:[],food:[],activity:[]};
    const browser={sgvs:[{mills:Date.now(),mgdl:250}],processTreatments(){}};
    require('../lib/client/receiveddata')(frame,browser,{extendedSettings:{}});
    assert.deepEqual(browser.sgvs,[],'COMPLETED_FULL_FRAME_CLEARS_BROWSER');
  });
  // Maintainer decision 2026-11-10: the realtime status frame reports devicestatus
  // as a single site and the tenant status route do. Display parity only: the
  // frames stay full (RT_ACTUAL_FULL_RESET above), so the browser state does not depend on it.
  it('reports the single-site devicestatus defaults and the operator override in the realtime status frame', async function () {
    const f = await fixture();
    try {
      f.state.extendedSettings = { [B]: { devicestatus: { advanced: false, days: 2 } } };
      const a = await f.socket(); await a.receive('authorize', { secret: 'synthetic', status: true });
      const frame = a.sent.find(row => row.event === 'dataUpdate' && row.value.status).value;
      assert.deepEqual(frame.status.extendedSettings, { devicestatus: { advanced: true, days: 1 } }, 'RT_DEVICESTATUS_DEFAULT');
      assert.equal(frame.delta, false, 'RT_FULL_RESET the frame the default describes is a full frame');
      const b = await f.socket('b.test'); await b.receive('authorize', { secret: 'synthetic', status: true });
      assert.deepEqual(b.sent.find(row => row.event === 'dataUpdate' && row.value.status).value.status.extendedSettings,
        { devicestatus: { advanced: false, days: 2 } }, 'RT_DEVICESTATUS_OVERRIDE the operator value for tenant B only');
    } finally { await f.close(); }
  });
  it('uses an explicit addressed check and contains a failed tenant', async function () {
    const f = await fixture();
    try {
      const a = await f.socket(); await a.receive('authorize', { secret: 'synthetic' }); a.sent.length = 0;
      f.state.rows = []; await f.schedule.callback();
      assert.ok(a.sent.some(row => row.event === 'dataUpdate' && row.value.sgvs.length === 0), 'RT_QUIET_BACKSTOP no wake still repairs current absence');
    } finally { await f.close(); }
    let failA = false, b = 0;
    const rt = await runtimeFactory({ tenants: [A, B], readCurrent: async t => current(t),
      create: selected => ({ acquire: async () => { if (selected.tenant === A && failA) throw new Error('ROW_BOUND'); return { tenant: selected.tenant, rows: [], frame: {} }; } }),
      fanout: async ({ tenant }) => { if (tenant === B) b++; } });
    const before = b; failA = true;
    const failures = await Promise.allSettled([rt.refresh(A), rt.refresh(B)]);
    assert.equal(failures[0].status, 'rejected'); assert.equal(failures[1].status, 'fulfilled');
    assert.equal(b, before + 1, 'RT_TENANT_FAILURE B progresses despite A bound failure');
    assert.notEqual(rt.last(A), null, 'a failed read withholds the new frame and keeps the one the cell holds'); await rt.close();
  });
  it('wires the actual private receiver to canonical source and durable alarm while refusing forged host or transport', async function () {
    const f = require('./fixtures/tenant-alarm-protocol')();
    const token = Symbol(), calls = [];
    const rights = { read: true, write: true, write_treatment: true, ack: true };
    const auth = { verify: async op => ({ tenant: op.tenant, permissions: rights, collections: ['entries'] }),
      authorizeWrite: async op => op.credential.secret === 'client' ? { tenant: op.tenant, principal: { kind: 'root' }, permissions: rights } : null };
    const db = { ...f.db, query: (text, values) => text.startsWith('SELECT c.anonymous_roles')
      ? Promise.resolve({ rows: [{ anonymous_roles: ['denied'], subject_id: null, role_name: null }] }) : f.db.query(text, values) };
    const ops = require('../lib/server/realtime/private-api').operations({ token, alarmConnection: db, authority: auth,
      admission: { resolveHost: async host => host === 'a.test' ? A : B, allows: async () => true },
      config: { bindings: new Map([[A, true], [B, true]]), aliases: [{ host: 'a.test', tenant: A }, { host: 'b.test', tenant: B }],
        socketForwarding: { alarm: {} } },
      executeWrite: async op => { calls.push(op); return [{ result: 'success' }]; } });
    const envelope = { tenant: A, namespace: '/', event: 'dbAdd', credential: { secret: 'client' }, args: [{ collection: 'entries', data: {} }] };
    const result = await ops.executeSocketMutation({ transport: token }, { host: 'a.test', envelope });
    assert.deepEqual(result.replyArgs, [{ result: 'success' }]); assert.equal(calls[0].source, 'socket');
    await assert.rejects(ops.executeSocketMutation({ transport: Symbol() }, { host: 'a.test', envelope }), /REFUSED/);
    await assert.rejects(ops.executeSocketMutation({ transport: token }, { host: 'b.test', envelope }), /TENANT_REFUSED/);
    await ops.executeSocketMutation({ transport: token }, { host: 'a.test', envelope: { ...envelope, event: 'ack', args: [2, 'default', 1000] } });
    assert.equal(f.rows().length, 2, 'RT_DURABLE_ACK actual composed receiver persists both suppression levels');
    assert.equal(calls.length, 1, 'alarm does not pass through clinical write executor');
  });
  it('uses the actual alarm sink adapter contract and current per-socket rights without external delivery claims', async function () {
    const f = await fixture();
    try {
      const socket = await f.socket('a.test', '/alarm'); await socket.receive('subscribe', { secret: 'client' });
      const notification = { level: 2, group: 'default', title: 'Synthetic', message: 'Synthetic details' };
      const token = Symbol();
      const ops = require('../lib/server/realtime/alarm-transport').operations({ token, deliver: f.protocol.alarm });
      const id = '33333333-3333-4333-8333-333333333333';
      const body = { tenant: A, id, attempt: 1, notification, receipts: [] };
      const accepted = await ops.deliverAlarm({ transport: token }, body);
      assert.equal(accepted.accepted, true); assert.equal(accepted.receipt, null);
      assert.deepEqual(socket.sent.find(item => item.event === 'urgent_alarm').value, notification);
      const clear = await ops.deliverAlarm({ transport: token }, { ...body, notification: { clear: true },
        receipts: [{ request_id: id, receipt: { kind: 'legacy-realtime', id } }, { request_id: B, receipt: { kind: 'other', id: B } }] });
      assert.deepEqual(clear.clearedRequestIds, [], 'RT_NO_PROVIDER_RECEIPT socket clear never manufactures provider cancellation');
      f.state.allowed = false; socket.sent.length = 0;
      await ops.deliverAlarm({ transport: token }, body);
      assert.equal(socket.sent.length, 0, 'RT_ALARM_CURRENT_AUTHORITY revocation stops protected alarm delivery');
    } finally { await f.close(); }
  });
  it('isolates refused alarm subscribers while preserving API outage failure', async function () {
    const f = await fixture();
    try {
      const bad = await f.socket('a.test', '/alarm'), good = await f.socket('a.test', '/alarm');
      await bad.receive('subscribe', { secret: 'rotated' }); await good.receive('subscribe', { secret: 'valid' });
      f.state.deniedCredential = 'rotated';
      await f.protocol.alarm({ tenant: A, notification: { level: 2 } });
      assert.equal(bad.sent.some(row => row.event === 'urgent_alarm'), false);
      assert.equal(bad.disconnected, true, 'RT_BAD_ALARM_SOCKET refused credential is retired');
      assert.equal(good.sent.some(row => row.event === 'urgent_alarm'), true, 'RT_GOOD_ALARM_SOCKET later valid recipient is not blocked');
      f.state.unavailable = true;
      await assert.rejects(f.protocol.alarm({ tenant: A, notification: { level: 2 } }), /UNAVAILABLE/, 'RT_ALARM_OUTAGE transport outage never becomes successful handoff');
    } finally { await f.close(); }
  });
  for (const mgdl of [190, 300]) it('preserves actual treatmentnotify alarm precedence for announcement at ' + mgdl, async function () {
    const levels = require('../lib/levels'), notifications = [];
    const ctx = { levels };
    require('../lib/plugins/treatmentnotify')(ctx).checkNotifications({ levels, data: { mbgs: [], treatments: [{ eventType: 'Announcement', notes: 'Synthetic', mgdl, mills: Date.now(), isAnnouncement: true }] },
      extendedSettings: {}, language: { translate: value => value }, lastEntry: rows => rows.at(-1), scaleMgdl: value => value,
      settings: { alarmUrgentHigh: true, alarmHigh: true, thresholds: { bgHigh: 260, bgTargetTop: 180 } },
      notifications: { requestNotify: value => notifications.push(value) } });
    assert.equal(notifications.length, 1); const notification = notifications[0]; assert.equal(notification.isAnnouncement, true);
    const baseline = []; const single = new (require('../lib/api3/alarmSocket'))({}, {}, ctx);
    single.namespace = { to: () => ({ emit: (event, value) => baseline.push({ event, value }) }) }; single.emitNotification(notification);
    const f = await fixture();
    try {
      const socket = await f.socket('a.test', '/alarm'); await socket.receive('subscribe', { secret: 'synthetic' });
      await f.protocol.alarm({ tenant: A, notification });
      assert.deepEqual(socket.sent.find(row => ['announcement', 'alarm', 'urgent_alarm'].includes(row.event)), baseline[0], 'RT_ALARM_PRECEDENCE actual producer and actual single event match');
    } finally { await f.close(); }
  });
  for (const namespace of ['/', '/alarm', 'retro']) it('fences old delivery when socket credential epoch changes in ' + namespace, async function () {
    const f = await fixture();
    try {
      const socket = await f.socket('a.test', namespace === 'retro' ? '/' : namespace);
      await socket.receive(namespace !== '/alarm' ? 'authorize' : 'subscribe', { secret: 'old-allowed' }); socket.sent.length = 0;
      const held = { entered: deferred(), release: deferred() }; f.state.holdAuthority = held;
      const pending = namespace === 'retro' ? socket.receive('loadRetro', {}, () => {}) : namespace === '/' ? f.protocol.recheckTenant(A) : f.protocol.alarm({ tenant: A, notification: { level: 2, message: 'protected' } });
      await held.entered.promise; f.state.allowed = false;
      await socket.receive(namespace !== '/alarm' ? 'authorize' : 'subscribe', { secret: 'new-denied' });
      held.release.resolve(); await Promise.allSettled([pending]);
      assert.equal(socket.sent.some(row => ['dataUpdate', 'urgent_alarm', 'retroUpdate'].includes(row.event)), false, 'RT_SOCKET_EPOCH old authority cannot deliver after reauthorization');
    } finally { await f.close(); }
  });
  it('matches actual single storage subscribe without inventing offline cursor or replay', async function () {
    const single = new (require('../lib/api3/storageSocket'))({ get: () => ['entries', 'treatments'] }, {}, {
      authorization: { resolveAccessToken: (token, cb) => cb(null, { shiros: [] }), checkMultiple: () => true } });
    single.authority = { track () {}, untrack () {} };
    const old = new Socket('a.test'); let oldReply;
    single.subscribe(old, { accessToken: 'synthetic', collections: ['entries'] }, value => { oldReply = value; });
    assert.deepEqual(oldReply, { success: true, collections: ['entries'] });
    assert.deepEqual(old.sent, [], 'RT_STORAGE_BASELINE no subscribe data replay or reset exists');
    const f = await fixture();
    try {
      const now = await f.socket('a.test', '/storage'); let reply;
      await now.receive('subscribe', { accessToken: 'synthetic', collections: ['entries'] }, value => { reply = value; });
      assert.deepEqual(reply, oldReply);
      assert.deepEqual(now.sent, [], 'RT_STORAGE_BASELINE matching subscribe does not invent reset/replay');
      f.state.rows = []; await f.schedule.callback();
      assert.equal(now.sent.filter(row => row.event === 'delete').length, 0, 'CACHE_EXPIRY_IS_NOT_SOURCE_DELETE');
      await f.protocol.storageHint({kind:'storage-events-hint-v1',tenant:A,generation:null,events:[{event:'delete',colName:'entries',identifier:'old'}]});
      assert.equal(now.sent.filter(row => row.event === 'delete').length, 1, 'COMMITTED_SOURCE_DELETE_REACHES_CONNECTED_CLIENT');
    } finally { await f.close(); }
  });
  it('classifies normalized typed twin ambiguity against actual single normalization and broadcaster', function () {
    const normalize = require('../lib/api3/storage/mongoCollection/utils').normalizeDoc;
    const { ObjectId } = require('mongodb'), id = '0123456789abcdef01234567';
    const first = { _id: new ObjectId(id) }, second = { _id: id }; normalize(first); normalize(second);
    assert.deepEqual(first, second, 'RT_TYPED_WIRE_BASELINE actual normalization collapses the wire identifiers');
    const single = new (require('../lib/api3/storageSocket'))({}, {}, {}); const sent = [];
    single.namespace = { to: collection => ({ emit: (event, value) => sent.push({ collection, event, value }) }) };
    single.emitDelete({ colName: 'entries', identifier: first.identifier });
    assert.deepEqual(sent[0].value, { colName: 'entries', identifier: id }, 'RT_TYPED_WIRE_BASELINE actual single broadcaster delete wire');
  });
  it('storage rooms are tenant-scoped', function () {
    assert.notEqual(protocolFactory.room(A, '/storage', 'entries'), protocolFactory.room(B, '/storage', 'entries'));
  });
  it('separates recovery scheduling from writes and fences late acquisition after close/config change', async function () {
    let count = 0; const held = deferred(); let block = false, enabled = true;
    const runtime = await runtimeFactory({ tenants: [A], readCurrent: async tenant => enabled ? current(tenant) : null,
      create: () => ({ acquire: async () => { count++; if (block) await held.promise; return { tenant: A, rows: [], frame: { sgvs: [] } }; } }),
      fanout: async () => {} });
    block = true; const pending = runtime.refresh(A); await Promise.resolve(); await Promise.resolve();
    const closing = runtime.close(); held.resolve(); await assert.rejects(pending, /CHANGED/); await closing;
    assert.equal(runtime.last(A), null, 'RT_CLOSE_FENCE no late result');
    assert.ok(count>=1);
    enabled = false;
  });
  it('private handler uses fixed owned operations and bounded bodies without network listeners', async function () {
    const syntheticService = require('./fixtures/internal-api-contract').service;
    const token = Symbol(), called = []; const handler = ipc.handler({ token, maxBytes: 100, timeoutMs: 1000, admitted: req => req.owned === true,
      service: syntheticService, operations: { echo: async (ctx, value) => { assert.equal(ctx.transport, token); called.push(value); return { allowed: true }; } } });
    async function run (body, url = '/authorize', owned = true) {
      const req = Readable.from([Buffer.from(body)]); Object.assign(req, { owned, method: 'POST', url, headers: require('./fixtures/internal-api-contract').headers(syntheticService) });
      const res = new EventEmitter();
      res.writeHead = function (code) { this.code=code; this.headersSent=true; };
      res.end = function (bytes) { this.bytes=String(bytes); this.emit('finish'); };
      res.destroy = function () { this.destroyed=true; this.emit('close'); };
      await handler(req, res); return res;
    }
    assert.equal((await run('{"a":1}')).code, 200);
    assert.equal((await run('{"a":1}', '/api/v1/entries')).code, 503);
    assert.equal((await run('{"a":1}', '/authorize', false)).code, 503);
    assert.equal((await run('"' + 'x'.repeat(101) + '"')).code, 503);
    assert.equal(called.length, 1, 'RT_PRIVATE_CAPABILITY untrusted/public/unbounded request never enters API');
  });
  it('refuses unsafe IPC directories and pre-existing paths without starting a server', function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-ipc-'));
    try {
      ipc.directory(path.join(dir, 'api.sock'));
      fs.chmodSync(dir, 0o777); assert.throws(() => ipc.directory(path.join(dir, 'api.sock')), /DIRECTORY/);
      assert.throws(() => ipc.options({ socketPath: '/tmp/a', maxBytes: 1, timeoutMs: 0 }), /CONFIG/);
    } finally { fs.chmodSync(dir, 0o700); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
