'use strict';

// The actual engine and MongoDB store against the MongoDB test database: one
// authority document (keys, bindings, recent provider logout events) and one
// document per session. The clock is the test's; keys and identities are
// synthetic. Race cases run a hook inside the store's conditional replace.
const assert = require('node:assert/strict');
const { createEngine, tokenHash, LIMITS } = require('../lib/human-session/engine');
const { createMongoStore, prepareSessions, authorityId, principalId, MAX_SUBJECT_SESSIONS, LOGOUT_WINDOW } = require('../lib/human-session/mongo');
const humanAccessFixture = require('./fixtures/human-access-issuer');
const { createHumanAccess } = require('../lib/human-session/access');
const safety = require('./lib/production-safety');
const tenant = 'single';
const issuer = 'https://synthetic-provider.invalid';

describe('human-session lifecycle (actual engine and MongoDB store)', function () {
  this.timeout(30000);
  let client, db, names = [];

  before(async function () {
    const env = require('../lib/server/env')();
    if (!env.storageURI) return this.skip();
    safety.preflightCheck();
    client = await require('mongodb').MongoClient.connect(env.storageURI);
    db = client.db();
    // No entry-count check here: this file writes only collections it names
    // and drops; the tier's first file checks the shared database once.
  });
  afterEach(async function () {
    for (const name of names) await db.collection(name).drop().catch(() => {});
    names = [];
  });
  after(async function () { if (client) await client.close(); });

  // A collection whose conditional replace can run a hook first, and which
  // fails every call while `unavailable` is set.
  function hooked (name) {
    names.push(name);
    const real = db.collection(name);
    const control = { beforeReplace: null, unavailable: false };
    const wrapped = new Proxy(real, {
      get (target, property) {
        if (property === 'control') return control;
        const value = target[property];
        if (typeof value !== 'function') return value;
        return function (...args) {
          if (control.unavailable) return Promise.reject(new Error('synthetic store disconnected'));
          if (property === 'findOneAndReplace' && control.beforeReplace) {
            const hook = control.beforeReplace; control.beforeReplace = null;
            return Promise.resolve(hook()).then(() => value.apply(target, args));
          }
          return value.apply(target, args);
        };
      }
    });
    return wrapped;
  }

  async function fixture () {
    let clock = 1000;
    const suffix = process.pid + '_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    const crypto = humanAccessFixture({ tenant, now: () => clock });
    const authority = hooked('human_lifecycle_authority_' + suffix);
    const sessions = hooked('human_lifecycle_sessions_' + suffix);
    await prepareSessions(sessions);
    // The engine runs on a synthetic clock near 1970, so every session's
    // expireAt is long past on the wall clock that MongoDB's TTL monitor reads
    // (once a minute): it would remove sessions in the middle of a test. The
    // engine checks expiry itself; the site test checks the index is created.
    await db.collection(sessions.collectionName).dropIndex('human_session_expiry');
    await authority.insertOne({ _id: authorityId(tenant), tenant, revision: 1, keys: crypto.acceptedKeys,
      principals: [{ id: principalId(tenant, issuer, 'human-a'), issuer, providerSubject: 'human-a',
        subject: 'local_a', consumer: 'oidc', enabled: true, generation: 1, credentialGeneration: 1,
        purposes: ['data', 'management'] }], logoutEvents: [] });
    // Local authorization subjects and their current roles live outside the
    // authority document, as the subjects collection does when serving.
    const subjects = { local_a: [['api:status:read']] };
    const roles = { forSubject: async id => Object.hasOwn(subjects, id) ? subjects[id] : null, fallback: null };
    const storeFor = () => createMongoStore({ collection: authority, sessions, tenant, consumer: 'oidc', roles });
    const engine = createEngine({ store: storeFor(), access: crypto.access, now: () => clock });
    const workerB = createEngine({ store: storeFor(), access: crypto.access, now: () => clock });
    const proof = (subject = 'human-a') => ({ issuer, subject, authenticatedAt: clock, providerSession: 'provider-session-a' });
    const login = (purpose = 'management') => engine.login({ tenant, identity: proof(), purpose });
    const auth = (token, extra = {}) => engine.authenticate({ tenant, token, purpose: 'management', ...extra });
    // Edits the stored authority or the one stored session, as an operator or
    // another process would.
    const edit = async change => {
      const document = await authority.findOne({});
      change(document); document.revision++;
      await db.collection(authority.collectionName).replaceOne({ _id: document._id }, document);
    };
    const editSession = async change => {
      const document = await sessions.findOne({});
      change(document);
      await db.collection(sessions.collectionName).replaceOne({ _id: document._id }, document);
    };
    const snapshot = async () => ({ authority: await authority.findOne({}), sessions: await sessions.find({}).sort({ _id: 1 }).toArray() });
    return { engine, workerB, authority, sessions, subjects, roles, crypto, storeFor, now: () => clock, proof, login, auth,
      edit, editSession, snapshot, session: () => sessions.findOne({}), setTime: time => { clock = time; } };
  }

  it('serving Mongo authority refuses UUID bindings rather than simulating multitenant storage', async function () {
    const f = await fixture();
    assert.throws(() => createMongoStore({ collection: f.authority, sessions: f.sessions, tenant: '00000000-0000-0000-0000-000000000001', consumer: 'oidc', roles: f.roles }),
      /fixed private single binding/);
  });

  it('maps explicit local authority and keeps access credentials one-way', async function () {
    const f = await fixture(), issued = await f.login();
    assert.match(issued.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const claims = f.crypto.access.verify({ tenant, token: issued.token });
    assert.equal(claims.cv, 1);
    assert.equal(claims.sid, issued.session.id);
    assert.equal(JSON.parse(Buffer.from(issued.token.split('.')[0], 'base64url')).typ, 'ns-access+jwt');
    assert.equal(issued.expiresAt, 1600);
    assert.equal(issued.session.subject, 'local_a');
    assert.equal(issued.session.absoluteExpiresAt, 44200);
    assert.equal(issued.session.idleExpiresAt, 2800);
    assert.equal(JSON.stringify(await f.snapshot()).includes(issued.token), false);
    const current = await f.auth(issued.token);
    assert.equal(current.actor.allows('api:status:read'), true);
    assert.equal(current.actor.allows('admin:root:write'), false);
  });

  it('a read-only operation writes nothing, so 32 parallel reads of one session all succeed', async function () {
    const f = await fixture(), issued = await f.login('data');
    const before = await f.snapshot();
    const results = await Promise.allSettled(Array.from({ length: 32 }, () =>
      f.engine.authenticate({ tenant, token: issued.token, purpose: 'data' })));
    assert.deepEqual(results.map(result => result.status), Array(32).fill('fulfilled'));
    assert.deepEqual(await f.snapshot(), before);
  });

  it('parallel qualified management activity on one session all succeeds and only raises the idle limit', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(1100);
    const results = await Promise.allSettled(Array.from({ length: 16 }, () => f.auth(issued.token, { activity: true })));
    assert.deepEqual(results.map(result => result.status), Array(16).fill('fulfilled'));
    assert.equal((await f.session()).idleExpiresAt, 2900);
    assert.equal((await f.session()).expireAt.getTime(), 2900 * 1000);
  });

  it('provider identity alone grants neither local data nor management access', async function () {
    const f = await fixture();
    await assert.rejects(f.engine.login({ tenant, identity: f.proof('unmapped'), purpose: 'management' }), { code: 'HUMAN_AUTHORITY_REFUSED' });
    await f.edit(document => { document.principals[0].purposes = ['data']; });
    await assert.rejects(f.login(), { code: 'HUMAN_AUTHORITY_REFUSED' });
    assert.equal((await f.login('data')).session.purpose, 'data');
  });

  it('reads current grants and refuses disabled or generation-changed authority at the next operation', async function () {
    const f = await fixture(), issued = await f.login();
    f.subjects.local_a = [['api:entries:read']];
    const current = await f.auth(issued.token);
    assert.equal(current.actor.allows('api:status:read'), false);
    assert.equal(current.actor.allows('api:entries:read'), true);
    await f.edit(document => { document.principals[0].enabled = false; });
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_AUTHORITY_REFUSED' });
    await f.edit(document => { document.principals[0].enabled = true; document.principals[0].generation++; });
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_AUTHORITY_REFUSED' });
  });

  it('single-site access cannot be replayed against another configured issuer and public keys', async function () {
    const f = await fixture(), issued = await f.login();
    const foreign = humanAccessFixture({ tenant, issuer: 'other-synthetic-site', now: f.now });
    const otherSite = createEngine({ store: f.storeFor(), access: foreign.access, now: f.now });
    await assert.rejects(otherSite.authenticate({ tenant, token: issued.token, purpose: 'management' }), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('durable logout refuses replay and renewal through a second worker', async function () {
    const f = await fixture(), issued = await f.login();
    await f.engine.logout({ tenant, token: issued.token });
    await assert.rejects(f.workerB.authenticate({ tenant, token: issued.token, purpose: 'management' }), { code: 'HUMAN_SESSION_REFUSED' });
    assert.equal((await f.session()).active, false);
    await assert.rejects(f.workerB.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_SESSION_REFUSED' });
    assert.deepEqual(await f.engine.logout({ tenant, token: issued.token }), { revoked: true });
  });

  it('logout only invalidates its own human session', async function () {
    const f = await fixture(), first = await f.login(), second = await f.login();
    await f.engine.logout({ tenant, token: first.token });
    assert.equal((await f.auth(second.token)).session.id, second.session.id);
  });

  it('access expiry refuses exactly, while provider proof may renew within live idle', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(1599);
    await f.auth(issued.token);
    f.setTime(1600);
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_SESSION_REFUSED' });
    const renewed = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    assert.equal(renewed.session.id, issued.session.id);
    assert.equal(renewed.session.authenticatedAt, 1000);
    assert.equal(renewed.session.idleExpiresAt, 2800);
    assert.equal(renewed.session.absoluteExpiresAt, 44200);
    await f.auth(renewed.token);
  });

  it('management: renewal and unattended traffic never move idle; exact idle deadline refuses', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(2799);
    const renewed = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    await f.auth(renewed.token);
    assert.equal((await f.session()).idleExpiresAt, 2800);
    f.setTime(2800);
    await assert.rejects(f.auth(renewed.token), { code: 'HUMAN_SESSION_REFUSED' });
    await assert.rejects(f.engine.renew({ tenant, token: renewed.token, identity: f.proof() }), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('qualified management activity moves idle but never freshness or absolute lifetime', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(1299);
    const touched = await f.auth(issued.token, { activity: true, sensitive: true });
    assert.equal(touched.session.idleExpiresAt, 3099);
    assert.equal((await f.session()).idleExpiresAt, 3099);
    assert.equal((await f.session()).authenticatedAt, 1000);
    assert.equal((await f.session()).absoluteExpiresAt, 44200);
    f.setTime(1300);
    await assert.rejects(f.auth(issued.token, { sensitive: true }), { code: 'HUMAN_REAUTH_REQUIRED' });
  });

  it('absolute lifetime refuses at its boundary after valid periodic management activity', async function () {
    const f = await fixture();
    let issued = await f.login();
    for (let at = 2700; at < 44200; at += 1700) {
      f.setTime(at);
      issued = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
      await f.auth(issued.token, { activity: true });
    }
    f.setTime(44199);
    issued = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    assert.equal(issued.expiresAt, 44200);
    f.setTime(44200);
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_SESSION_REFUSED' });
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('data: renewal moves the idle limit; the session ends after idle without renewal and at its absolute limit', async function () {
    const { idle, absolute } = LIMITS.data;
    const data = token => (f.engine.authenticate({ tenant, token, purpose: 'data' }));
    let f = await fixture(), issued = await f.login('data');
    assert.equal(issued.session.idleExpiresAt, 1000 + idle);
    assert.equal(issued.session.absoluteExpiresAt, 1000 + absolute);
    assert.equal((await f.session()).expireAt.getTime(), (1000 + idle) * 1000);
    // Renewed within idle: the idle limit moves, the absolute limit does not.
    f.setTime(1000 + idle - 1);
    issued = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    assert.equal(issued.session.idleExpiresAt, 1000 + 2 * idle - 1);
    assert.equal((await f.session()).expireAt.getTime(), (1000 + 2 * idle - 1) * 1000);
    // Renewed every 8 hours up to the absolute limit; access never passes it.
    for (let at = 1000 + idle + 28800; at < 1000 + absolute; at += 28800 * 20) {
      f.setTime(at);
      issued = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    }
    f.setTime(1000 + absolute - 1);
    issued = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    assert.equal(issued.expiresAt, 1000 + absolute);
    await data(issued.token);
    f.setTime(1000 + absolute);
    await assert.rejects(data(issued.token), { code: 'HUMAN_SESSION_REFUSED' });
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_SESSION_REFUSED' });
    // Not renewed within idle: refused although its token family is known.
    f = await fixture();
    issued = await f.login('data');
    f.setTime(1000 + idle);
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('renewal prunes the session\'s expired tokens', async function () {
    const f = await fixture();
    let issued = await f.login('data');
    for (let at = 1000; at < 1000 + 10 * 28800; at += 28800) {
      f.setTime(at + 28800);
      issued = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() });
    }
    assert.deepEqual((await f.session()).tokens.map(token => token.issuedAt), [1000 + 10 * 28800]);
  });

  it('at the per-person limit the person\'s oldest session gives way; sign-in is never refused for capacity', async function () {
    const f = await fixture(), issued = [];
    for (let i = 0; i < MAX_SUBJECT_SESSIONS + 2; i++) {
      f.setTime(1000 + i);
      issued.push(await f.login('data'));
    }
    assert.equal(await f.sessions.countDocuments({}), MAX_SUBJECT_SESSIONS);
    const data = token => f.engine.authenticate({ tenant, token, purpose: 'data' });
    await assert.rejects(data(issued[0].token), { code: 'HUMAN_SESSION_REFUSED' });
    await assert.rejects(data(issued[1].token), { code: 'HUMAN_SESSION_REFUSED' });
    await data(issued[2].token);
    await data(issued.at(-1).token);
  });

  it('renewal binds verified provider identity and preserves concurrent token validity', async function () {
    const f = await fixture(), issued = await f.login();
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: f.proof('foreign') }), { code: 'HUMAN_SESSION_REFUSED' });
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: { ...f.proof(), issuer: 'https://other.invalid' } }), { code: 'HUMAN_SESSION_REFUSED' });
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: { ...f.proof(), providerSession: 'different-provider-session' } }), { code: 'HUMAN_SESSION_REFUSED' });
    const renewed = await Promise.all(Array.from({ length: 4 }, () => f.engine.renew({ tenant, token: issued.token, identity: f.proof() })));
    assert.equal(new Set(renewed.map(value => value.session.id)).size, 1);
    for (const value of renewed) await f.auth(value.token);
    assert.equal(await f.sessions.countDocuments({}), 1);
  });

  it('a renewal racing committed logout cannot resurrect the session', async function () {
    const f = await fixture(), issued = await f.login();
    // A later second, so the renewal signs a new token and must store it.
    f.setTime(1001);
    f.sessions.control.beforeReplace = () => f.workerB.logout({ tenant, token: issued.token });
    let renewed;
    try { renewed = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() }); }
    catch (error) {
      assert.equal(f.sessions.control.beforeReplace, null, 'the logout ran inside the renewal');
      assert.equal(error.code, 'HUMAN_SESSION_REFUSED');
      assert.equal((await f.session()).active, false);
      assert.equal((await f.session()).tokens.length, 1);
      return;
    }
    assert.equal(f.sessions.control.beforeReplace, null, 'the logout ran inside the renewal');
    const accepted = await f.auth(renewed.token).catch(() => null);
    assert.equal(Boolean(accepted), false, 'revocation-racing renewal returned a token accepted by the next protected operation');
  });

  it('a removed local subject grants nothing at the next operation', async function () {
    const f = await fixture(), issued = await f.login();
    delete f.subjects.local_a;
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_AUTHORITY_REFUSED' });
  });

  it('current-store outage refuses access, renewal and unconfirmed local logout', async function () {
    const f = await fixture(), issued = await f.login();
    f.authority.control.unavailable = true;
    f.sessions.control.unavailable = true;
    for (const operation of [() => f.auth(issued.token),
      () => f.engine.renew({ tenant, token: issued.token, identity: f.proof() }),
      () => f.engine.logout({ tenant, token: issued.token })]) {
      await assert.rejects(operation(), { code: 'HUMAN_SESSION_UNAVAILABLE' });
    }
  });

  it('verified provider logout is issuer/session bound, durable and replay idempotent', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(1001);
    const event = { issuer, eventId: 'synthetic-event-a', issuedAt: 1001, providerSession: 'provider-session-a' };
    assert.deepEqual(await f.engine.logoutProvider({ tenant, event: { ...event, issuer: 'https://foreign.invalid' } }), { revoked: 0, replayed: false });
    await f.auth(issued.token);
    assert.deepEqual(await f.engine.logoutProvider({ tenant, event }), { revoked: 1, replayed: false });
    await assert.rejects(f.workerB.authenticate({ tenant, token: issued.token, purpose: 'management' }), { code: 'HUMAN_SESSION_REFUSED' });
    const fresh = await f.login();
    assert.deepEqual(await f.engine.logoutProvider({ tenant, event }), { revoked: 0, replayed: true });
    await f.auth(fresh.token);
  });

  it('remembers provider logout events only within the acceptance window, and no count refuses a valid one', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(2000);
    for (let i = 0; i < 1100; i++) {
      assert.deepEqual(await f.engine.logoutProvider({ tenant, event: { issuer, eventId: 'unrelated-' + i, issuedAt: 2000, providerSession: 'unrelated-' + i } }),
        { revoked: 0, replayed: false });
    }
    assert.equal((await f.authority.findOne({})).logoutEvents.length, 1100);
    f.setTime(2000 + LOGOUT_WINDOW);
    assert.deepEqual(await f.engine.logoutProvider({ tenant, event: { issuer, eventId: 'live', issuedAt: 2000 + LOGOUT_WINDOW, providerSession: 'provider-session-a' } }),
      { revoked: 1, replayed: false });
    assert.deepEqual((await f.authority.findOne({})).logoutEvents.map(event => event.eventId), ['live']);
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('delayed subject logout does not invalidate a later explicitly authenticated session', async function () {
    const f = await fixture();
    f.setTime(1002);
    const issued = await f.login();
    assert.deepEqual(await f.engine.logoutProvider({ tenant, event: { issuer, eventId: 'earlier-event', issuedAt: 1001, subject: 'human-a' } }), { revoked: 0, replayed: false });
    await f.auth(issued.token);
    await assert.rejects(f.engine.logoutProvider({ tenant, event: { issuer, eventId: 'future-event', issuedAt: 1003, subject: 'human-a' } }), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('corrupt stored lifetime values refuse rather than exploiting NaN comparisons', async function () {
    const f = await fixture(), issued = await f.login();
    await f.editSession(document => { delete document.idleExpiresAt; });
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('rejects a bad signature and any persisted kid, expiry or issuance-time mismatch', async function () {
    const f = await fixture(), issued = await f.login();
    const parts = issued.token.split('.');
    const signature = Buffer.from(parts[2], 'base64url'); signature[0] ^= 1;
    await assert.rejects(f.auth(parts[0] + '.' + parts[1] + '.' + signature.toString('base64url')), { code: 'HUMAN_SESSION_REFUSED' });
    const original = { ...(await f.session()).tokens[0] };
    for (const [name, value] of [['kid', 'different-key'], ['expiresAt', 1601], ['issuedAt', 999]]) {
      await f.editSession(document => { document.tokens[0][name] = value; });
      await assert.rejects(f.auth(issued.token), { code: 'HUMAN_SESSION_REFUSED' });
      await f.editSession(document => { document.tokens[0] = { ...original }; });
    }
  });

  it('current key retirement refuses access and renewal but permits known-session logout', async function () {
    const f = await fixture(), issued = await f.login();
    await f.edit(document => { document.keys.find(key => key.purpose === 'management').active = false; });
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_AUTHORITY_REFUSED' });
    await assert.rejects(f.engine.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_AUTHORITY_REFUSED' });
    await f.engine.logout({ tenant, token: issued.token });
    assert.equal((await f.session()).active, false);
  });

  it('renewal requires both the old accepted key and newly selected issuer key', async function () {
    const f = await fixture(), issued = await f.login();
    const next = humanAccessFixture({ tenant, now: f.now }).keys.find(key => key.purpose === 'management');
    next.kid = 'human-management-v2';
    const keys = f.crypto.keys.map(key => ({ ...key, current: key.purpose !== 'management' })).concat(next);
    const rotated = createHumanAccess({ issuer: f.crypto.issuer, audiences: f.crypto.audiences, keys, mode: 'single', now: f.now });
    const engine = createEngine({ store: f.storeFor(), access: rotated, now: f.now });
    await f.edit(document => { document.keys.push({ kid: next.kid, purpose: 'management', active: false }); });
    await assert.rejects(engine.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_AUTHORITY_REFUSED' });
    await f.edit(document => { document.keys.find(key => key.kid === next.kid).active = true; });
    const renewed = await engine.renew({ tenant, token: issued.token, identity: f.proof() });
    assert.equal(rotated.verify({ tenant, token: renewed.token }).kid, next.kid);
    await f.edit(document => { document.keys.find(key => key.kid !== next.kid && key.purpose === 'management').active = false; });
    await assert.rejects(engine.renew({ tenant, token: issued.token, identity: f.proof() }), { code: 'HUMAN_AUTHORITY_REFUSED' });
    await engine.authenticate({ tenant, token: renewed.token, purpose: 'management' });
  });

  it('a key retired while a renewal is being stored leaves no usable access', async function () {
    const f = await fixture(), issued = await f.login();
    f.setTime(1001);
    f.sessions.control.beforeReplace = () => f.edit(document => { document.keys.find(key => key.purpose === 'management').active = false; });
    const renewed = await f.engine.renew({ tenant, token: issued.token, identity: f.proof() }).catch(error => error);
    assert.equal(f.sessions.control.beforeReplace, null, 'the retirement ran inside the renewal');
    if (renewed.token) await assert.rejects(f.auth(renewed.token), { code: 'HUMAN_AUTHORITY_REFUSED' });
    else assert.equal(renewed.code, 'HUMAN_AUTHORITY_REFUSED');
    await assert.rejects(f.auth(issued.token), { code: 'HUMAN_AUTHORITY_REFUSED' });
  });

  it('same-second signed renewal is idempotent in persisted issuance binding', async function () {
    const f = await fixture(), issued = await f.login();
    const renewed = await Promise.all(Array.from({ length: 4 }, () => f.engine.renew({ tenant, token: issued.token, identity: f.proof() })));
    assert.equal(new Set(renewed.map(result => result.token)).size, 1);
    assert.equal((await f.session()).tokens.length, 1);
    for (const result of renewed) await f.auth(result.token);
  });

  it('signature validation refuses even if a stored secondary hash binding is corrupted', async function () {
    const f = await fixture(), issued = await f.login();
    const parts = issued.token.split('.');
    const signature = Buffer.from(parts[2], 'base64url'); signature[0] ^= 1;
    const corrupt = parts[0] + '.' + parts[1] + '.' + signature.toString('base64url');
    // This synthetic corruption deliberately neutralizes the independent
    // issuance-hash guard so this assertion measures the signature guard itself.
    await f.editSession(document => { document.tokens[0].hash = tokenHash(corrupt); });
    await assert.rejects(f.auth(corrupt), { code: 'HUMAN_SESSION_REFUSED' });
  });

  it('a valid signer result discarded after a failed conditional replace cannot authorize and is never returned', async function () {
    const f = await fixture(), issued = await f.login(), signed = [];
    const access = { ...f.crypto.access, async issue (request) {
      const token = await f.crypto.access.issue(request);
      signed.push(token);
      return token;
    } };
    const engine = createEngine({ store: f.storeFor(), access, now: f.now });
    f.setTime(1001);
    f.sessions.control.beforeReplace = async () => {
      await db.collection(f.sessions.collectionName).updateOne({}, { $inc: { revision: 1 } });
      f.setTime(1002);
    };
    const renewed = await engine.renew({ tenant, token: issued.token, identity: f.proof() });
    assert.equal(signed.length, 2);
    assert.notEqual(signed[0], signed[1]);
    assert.equal(f.crypto.access.verify({ tenant, token: signed[0] }).iat, 1001);
    assert.equal(renewed.token, signed[1]);
    assert.equal((await f.session()).tokens.some(token => token.hash === tokenHash(signed[0])), false);
    await assert.rejects(f.auth(signed[0]), { code: 'HUMAN_SESSION_REFUSED' });
    await f.auth(renewed.token);
  });
});
