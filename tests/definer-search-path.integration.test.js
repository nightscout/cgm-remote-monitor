'use strict';

// covers: migrations/postgres/0011_definer_search_path.sql

// Every SECURITY DEFINER function searches only pg_catalog and pg_temp (last) and names each nightscout object by
// its schema, so nothing a role holding CREATE on the schema (the device-status owner and its seal login, C6(3))
// creates there is ever chosen by a definer, whatever its signature, and a caller's temporary table never shadows a
// catalogue table. Disposable PostgreSQL, synthetic objects only.
const assert = require('node:assert/strict');
const { Client } = require('pg');
const baseline = require('./support/postgres-baseline');
const { optInSuite } = require('./support/opt-in');

const T = '33333333-3333-4333-8333-333333333333';

optInSuite(!!process.env.NS_TEST_POSTGRES_ADMIN_URI,
  'disposable NS_TEST_POSTGRES_ADMIN_URI')('definer functions search only pg_catalog and pg_temp (disposable PostgreSQL)', function () {
  this.timeout(60000);
  let lab, admin;
  before(async function () { lab = await baseline.open(); admin = lab.admin; });
  after(async function () { if (lab) await lab.close(); });

  async function as (groups, fn) {
    const client = new Client({ connectionString: await lab.login(groups) });
    await client.connect();
    try { return await fn(client); } finally { await client.end(); }
  }

  it('every SECURITY DEFINER function, of every owner, pins search_path to pg_catalog then pg_temp and nothing else', async function () {
    const { rows } = await admin.query(`SELECT p.oid::regprocedure::text AS name, p.proconfig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'nightscout' AND p.prosecdef ORDER BY 1`);
    assert.equal(rows.length, 10, 'the ten definers of the baseline are found');
    assert.ok(rows.some(row => row.name.startsWith('nightscout.management_session_authority(')), 'the management-session definer is among them');
    for (const row of rows) {
      assert.deepEqual((row.proconfig || []).filter(setting => setting.startsWith('search_path=')), ['search_path=pg_catalog, pg_temp'], row.name);
    }
  });

  it('keeps the owner of each definer and the signature, volatility and grants it had', async function () {
    const { rows } = await admin.query(`SELECT p.proname, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'nightscout' AND p.prosecdef ORDER BY 1`);
    for (const row of rows) assert.equal(row.owner, row.proname === 'management_session_authority' ? 'nightscout_management_authority' : 'nightscout_owner', row.proname);
    const grants = await admin.query(`SELECT has_function_privilege('nightscout_api', 'nightscout.tenant_notification_mark_ack(uuid,text)', 'EXECUTE') AS api,
      has_function_privilege('nightscout_admin', 'nightscout.management_session_authority(uuid,text,text)', 'EXECUTE') AS admin`);
    assert.deepEqual(grants.rows[0], { api: true, admin: true });
    const { rows: created } = await admin.query(`SELECT has_schema_privilege('nightscout_management_authority', 'nightscout', 'CREATE') AS create_right`);
    assert.equal(created[0].create_right, false, 'the temporary CREATE right on the schema is gone');
  });

  it('an overload created in the schema by the seal owner is not called (the notification acknowledgement)', async function () {
    await admin.query(`INSERT INTO nightscout.tenant_notification_state (tenant_id, consumer, revision, config_identity, producer) VALUES ($1, 'route', 1, 'x', '{}'::jsonb)`, [T]);
    const created = await as(['seal_owner'], async seal => {
      // The shape that outranks the built-in jsonb_set(jsonb, text[], jsonb, boolean) for an untyped path literal.
      await seal.query(`CREATE FUNCTION nightscout.jsonb_set(jsonb, text, jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'OVERLOAD_RAN_AS_%', current_user; END $$`);
      return true;
    });
    assert.ok(created, 'the seal owner can create in the schema, which is the capability under test');
    try {
      await as(['api'], async api => {
        await api.query('BEGIN');
        await api.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T]);
        await api.query(`SELECT nightscout.tenant_notification_mark_ack($1, 'route')`, [T]);
        await api.query('COMMIT');
      });
      const { rows } = await admin.query(`SELECT producer FROM nightscout.tenant_notification_state WHERE tenant_id = $1`, [T]);
      assert.deepEqual(rows[0].producer, { ackPending: true }, 'the built-in did the work');
    } finally {
      await admin.query('DROP FUNCTION nightscout.jsonb_set(jsonb, text, jsonb)');
    }
  });

  it('a look-alike of a built-in in the schema is not chosen by the registry lookup', async function () {
    await admin.query(`CREATE FUNCTION nightscout.length(text) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LOOK_ALIKE_RAN'; END $$`);
    try {
      const { rows } = await admin.query(`SELECT * FROM nightscout.tenant_registry_lookup('unknown.example')`);
      assert.deepEqual(rows, []);
    } finally { await admin.query('DROP FUNCTION nightscout.length(text)'); }
  });

  it('a caller\'s temporary table does not shadow a catalogue table inside a definer', async function () {
    // The registry clock: the definer reads the catalogue's revision, not the caller's table of the same name.
    const real = (await admin.query('SELECT nightscout.tenant_registry_revision() AS revision')).rows[0].revision;
    await admin.query('CREATE TEMP TABLE tenant_registry_clock (revision bigint, singleton boolean)');
    try {
      await admin.query('INSERT INTO pg_temp.tenant_registry_clock VALUES (987654, true)');
      assert.equal((await admin.query('SELECT nightscout.tenant_registry_revision() AS revision')).rows[0].revision, real);
    } finally { await admin.query('DROP TABLE pg_temp.tenant_registry_clock'); }
    // The management-session definer, called by the admin role that may execute it: it refuses on the catalogue's
    // empty lifecycle windows, and a temp table of that name with the wrong columns does not change the answer.
    await as(['admin'], async client => {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [T]);
      await client.query('CREATE TEMP TABLE tenant_lifecycle_windows (tenant_id uuid)');
      await assert.rejects(client.query(`SELECT * FROM nightscout.management_session_authority($1, 'subject', 'consumer')`, [T]), /MANAGEMENT_SESSION_REFUSED/);
      await client.query('ROLLBACK');
    });
  });
});
