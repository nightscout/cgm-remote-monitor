'use strict';

// The multitenant PostgreSQL human session store (lib/human-session/postgres.js)
// on the baseline catalogue, as the api login uses it: a read takes no row lock
// and writes nothing, data sessions have the single site's limits (idle 7 days,
// absolute 30 days, 32 live sessions per person with the oldest giving way),
// and expired sessions, tokens and logout events past their 300 s window are
// removed through the one function the service role may call. Synthetic only.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const baseline = require('./support/postgres-baseline');
const humanAccessFixture = require('./fixtures/human-access-issuer');
const { createEngine, LIMITS } = require('../lib/human-session/engine');
const { optInSuite } = require('./support/opt-in');

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI, 'disposable NS_TEST_POSTGRES_ADMIN_URI')('multitenant PostgreSQL human session store', function () {
  this.timeout(60000);
  const issuer = 'https://idp.synthetic.invalid', providerSubject = 'synthetic-provider-subject';
  const names = ['HUMAN_SESSION_NATIVE_RESERVED', 'HUMAN_SESSION_PG_ADMIN_URL', 'HUMAN_SESSION_PG_APP_URL'];
  const saved = {};
  let lab, native, engine, profile, tenant, appUrl;
  const now = () => Math.floor(Date.now() / 1000);
  const proof = () => ({ issuer, subject: providerSubject, authenticatedAt: now() });
  const row = async id => (await lab.admin.query('SELECT *,xmax::text AS locker FROM nightscout.human_sessions WHERE tenant_id=$1 AND session_id=$2', [tenant, id])).rows[0];
  const count = async (table, where = 'tenant_id=$1', values = [tenant]) =>
    (await lab.admin.query('SELECT count(*)::int AS n FROM nightscout.' + table + ' WHERE ' + where, values)).rows[0].n;

  before(async function () {
    for (const name of names) saved[name] = process.env[name];
    lab = await baseline.open();
    appUrl = await lab.login('api');
    tenant = randomUUID();
    profile = humanAccessFixture({ tenant });
    Object.assign(process.env, { HUMAN_SESSION_NATIVE_RESERVED: '1', HUMAN_SESSION_PG_ADMIN_URL: lab.url, HUMAN_SESSION_PG_APP_URL: appUrl });
    native = await require('./fixtures/human-native-stores').createNativeStore({ kind: 'postgres', tenant, issuer, providerSubject,
      consumer: 'oidc', acceptedKeys: profile.acceptedKeys });
    engine = createEngine({ store: native.store, access: profile.access });
  });
  after(async function () {
    try { if (native) await native.close(); } finally {
      if (lab) await lab.close();
      for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    }
  });
  beforeEach(async function () {
    await lab.admin.query('DELETE FROM nightscout.human_access_tokens'); await lab.admin.query('DELETE FROM nightscout.human_sessions');
    await lab.admin.query('DELETE FROM nightscout.human_logout_events');
  });

  it('serves 32 parallel reads of one session; a read takes no row lock and writes nothing', async function () {
    const issued = await engine.login({ tenant, identity: proof(), purpose: 'data' });
    const before = await row(issued.session.id);
    const tokens = await count('human_access_tokens');
    const reads = await Promise.allSettled(Array.from({ length: 32 }, () => engine.authenticate({ tenant, token: issued.token, purpose: 'data' })));
    assert.deepEqual(reads.map(read => read.status === 'fulfilled' ? 'ok' : read.reason.code), Array(32).fill('ok'));
    const after = await row(issued.session.id);
    assert.equal(after.locker, before.locker, 'no read locked or wrote the session row');
    assert.equal(await count('human_access_tokens'), tokens);
  });

  it('a read completes while another transaction holds the session row', async function () {
    const issued = await engine.login({ tenant, identity: proof(), purpose: 'data' });
    const holder = new (require('pg').Client)({ connectionString: lab.url });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM nightscout.human_sessions WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE', [tenant, issued.session.id]);
      const started = Date.now();
      assert.equal((await engine.authenticate({ tenant, token: issued.token, purpose: 'data' })).session.id, issued.session.id);
      assert.ok(Date.now() - started < 1500, 'the read did not wait for the row lock');
    } finally { await holder.query('ROLLBACK'); await holder.end(); }
  });

  it('a data session has the single site\'s limits: idle 7 days, absolute 30 days', async function () {
    const issued = await engine.login({ tenant, identity: proof(), purpose: 'data' });
    const stored = await row(issued.session.id);
    const created = Number(stored.created_at);
    assert.deepEqual(LIMITS.data, { idle: 7 * 86400, absolute: 30 * 86400 });
    assert.equal(Number(stored.idle_expires_at), created + LIMITS.data.idle);
    assert.equal(Number(stored.absolute_expires_at), created + LIMITS.data.absolute);
    assert.equal(issued.session.absoluteExpiresAt, created + LIMITS.data.absolute);
  });

  it('signing in 40 times as one person always succeeds; at most 32 of that person\'s sessions stay live, the oldest give way', async function () {
    const ids = [];
    for (let i = 0; i < 40; i++) ids.push((await engine.login({ tenant, identity: proof(), purpose: 'data' })).session.id);
    const rows = (await lab.admin.query('SELECT session_id,created_at::bigint AS created,active FROM nightscout.human_sessions WHERE tenant_id=$1 AND issuer=$2 AND provider_subject=$3',
      [tenant, issuer, providerSubject])).rows;
    const live = rows.filter(value => value.active), ended = rows.filter(value => !value.active);
    assert.equal(live.length, 32);
    assert.equal(ended.length, 8);
    assert.ok(live.some(value => value.session_id === ids[39]), 'the newest session is live');
    // Sessions are dated to the second: none that gave way is newer than a live one.
    assert.ok(Math.max(...ended.map(value => Number(value.created))) <= Math.min(...live.map(value => Number(value.created))), 'the oldest gave way');
  });

  it('removes expired sessions with their tokens, expired tokens and logout events past 300 s, of its own tenant only', async function () {
    const other = randomUUID(), at = now();
    const live = await engine.login({ tenant, identity: proof(), purpose: 'data' });
    // Seeded as the admin: an expired session with a token, an expired token of the live session, events old and young,
    // and another tenant's expired session and old event.
    const seed = async (tenantId, id, created, idle, absolute) => {
      await lab.admin.query('INSERT INTO nightscout.human_identities VALUES ($1,$2,$3,$4,$5,true,1,$6) ON CONFLICT DO NOTHING',
        [tenantId, issuer, providerSubject, 'synthetic_local', 'synthetic_human', ['data']]);
      await lab.admin.query(`INSERT INTO nightscout.human_sessions (tenant_id,session_id,subject_id,purpose,issuer,provider_subject,provider_session,
        authenticated_at,created_at,absolute_expires_at,idle_expires_at,active,authority_generation,credential_generation)
        VALUES ($1,$2,'synthetic_local','data',$3,$4,NULL,$5,$5,$6,$7,true,1,1)`, [tenantId, id, issuer, providerSubject, created, absolute, idle]);
      await lab.admin.query('INSERT INTO nightscout.human_access_tokens VALUES ($1,$2,$3,$4,$5,$6)', [tenantId, 'a'.repeat(63) + id.slice(-1), id, created + 600, 'human-data-v1', created]);
    };
    await seed(tenant, 'expired-idle-1', at - 8 * 86400, at - 86400, at + 22 * 86400);
    await seed(other, 'expired-idle-2', at - 8 * 86400, at - 86400, at + 22 * 86400);
    await lab.admin.query('INSERT INTO nightscout.human_access_tokens VALUES ($1,$2,$3,$4,$5,$6)', [tenant, 'b'.repeat(64), live.session.id, at - 60, 'human-data-v1', at - 700]);
    for (const [tenantId, id, issuedAt] of [[tenant, 'old', at - 400], [tenant, 'young', at - 10], [other, 'old', at - 400]]) {
      await lab.admin.query('INSERT INTO nightscout.human_logout_events VALUES ($1,$2,$3,$4)', [tenantId, issuer, id, issuedAt]);
    }
    // The next sign-in removes what has expired.
    await engine.login({ tenant, identity: proof(), purpose: 'data' });
    assert.equal(await count('human_sessions', 'tenant_id=$1 AND session_id=$2', [tenant, 'expired-idle-1']), 0);
    assert.equal(await count('human_access_tokens', 'tenant_id=$1 AND session_id=$2', [tenant, 'expired-idle-1']), 0);
    assert.equal(await count('human_access_tokens', 'tenant_id=$1 AND token_hash=$2', [tenant, 'b'.repeat(64)]), 0);
    assert.equal(await count('human_access_tokens', 'tenant_id=$1 AND session_id=$2', [tenant, live.session.id]), 1, 'the live token stays');
    assert.equal((await engine.authenticate({ tenant, token: live.token, purpose: 'data' })).session.id, live.session.id);
    // A provider logout removes events past their window.
    await engine.logoutProvider({ tenant, event: { issuer, eventId: 'new', issuedAt: now(), subject: 'nobody-synthetic' } });
    assert.deepEqual((await lab.admin.query('SELECT event_id FROM nightscout.human_logout_events WHERE tenant_id=$1 ORDER BY event_id', [tenant])).rows.map(value => value.event_id),
      ['new', 'young']);
    assert.equal(await count('human_sessions', 'tenant_id=$1', [other]), 1, 'another tenant\'s rows stay');
    assert.equal(await count('human_logout_events', 'tenant_id=$1', [other]), 1);
  });

  it('the service role deletes no human row itself; its one function removes only expired rows of the bound tenant', async function () {
    const { Client } = require('pg');
    const issued = await engine.login({ tenant, identity: proof(), purpose: 'data' });
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    try {
      for (const table of ['human_sessions', 'human_access_tokens', 'human_logout_events']) {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
        await assert.rejects(client.query('DELETE FROM nightscout.' + table + ' WHERE tenant_id=$1', [tenant]), { code: '42501' }, table);
        await client.query('ROLLBACK');
      }
      // Unbound, and bound to the tenant: nothing live is removed.
      await client.query('SELECT nightscout.human_session_expire()');
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
      await client.query('SELECT nightscout.human_session_expire()');
      await client.query('COMMIT');
    } finally { await client.end(); }
    assert.equal(await count('human_sessions'), 1);
    assert.equal(await count('human_access_tokens'), 1);
    assert.equal((await engine.authenticate({ tenant, token: issued.token, purpose: 'data' })).session.id, issued.session.id);
  });
});
