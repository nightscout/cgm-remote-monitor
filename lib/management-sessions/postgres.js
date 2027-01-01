'use strict';

const { SCHEMA } = require('../migrations/postgres-check');
const connect = require('../storage/postgres-connection');
const scope = require('../storage/tenant-scope');
const phase = require('../tenant-lifecycle/tenant-phase');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const named = value => typeof value === 'string' && NAME.test(value);
const fail = code => Object.assign(new Error(code), { code });

async function createStore ({ connectionString, consumer, actor, maxLifetimeSeconds = 600, now = () => Math.floor(Date.now() / 1000) }) {
  if (scope.getTenancyMode() !== 'multi' || !named(consumer) || !actor || !named(actor.principal) || !named(actor.consumer) ||
      !Number.isSafeInteger(maxLifetimeSeconds) || maxLifetimeSeconds < 1 || maxLifetimeSeconds > 600 || typeof now !== 'function') throw new TypeError('Explicit management-session policy, identity and current clock required');
  const connection = await connect({ connectionString, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 10000,
    application_name: 'nightscout-management-sessions' });
  // The issuing function (migrations/postgres/0006_identity.sql) runs as SECURITY
  // DEFINER under a NOLOGIN owner with its search_path pinned.
  const access = name => SCHEMA + '.' + name, fn = SCHEMA + '.management_session_authority';
  let closed = false;
  return Object.freeze({
    async issue ({ tenant, subjectId, requestId, lifetimeSeconds = maxLifetimeSeconds }, sign) {
      if (closed) throw fail('MANAGEMENT_SESSION_UNAVAILABLE');
      if (!UUID.test(tenant || '') || !UUID.test(requestId || '') || !named(subjectId) || !Number.isSafeInteger(lifetimeSeconds) ||
          lifetimeSeconds < 1 || lifetimeSeconds > maxLifetimeSeconds || typeof sign !== 'function') throw fail('MANAGEMENT_SESSION_INVALID');
      try {
        return await connection.withTenant(tenant, async () => {
          await connection.query("SET LOCAL synchronous_commit='on'");
          if (!(await phase.tenantPhase(connection, { tenant, hold: true })).active) throw fail('MANAGEMENT_SESSION_REFUSED');
          await connection.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", ['management-session', tenant + ':' + requestId]);
          const keys = (await connection.query('SELECT * FROM ' + fn + '($1,$2,$3)', [tenant, subjectId, consumer])).rows;
          let record = (await connection.query('SELECT * FROM ' + access('management_session_requests') + ' WHERE tenant_id=$1 AND request_id=$2', [tenant, requestId])).rows[0];
          const existing = !!record;
          if (existing) {
            if (record.subject_id !== subjectId || record.consumer !== consumer || record.lifetime_seconds !== lifetimeSeconds) throw fail('MANAGEMENT_SESSION_CONFLICT');
            const state = (await connection.query('SELECT c.enabled,c.generation,c.subject_id AS credential_subject,s.generation AS session_generation,s.active,s.expires_at,s.purpose,s.subject_id FROM ' + access('access_credentials') + ' c JOIN ' + access('access_sessions') +
              ' s ON s.tenant_id=c.tenant_id AND s.credential_id=c.credential_id WHERE c.tenant_id=$1 AND c.credential_id=$2 AND s.session_id=$3 FOR SHARE OF c,s', [tenant, record.credential_id, record.session_id])).rows[0];
            if (!state?.enabled || !state.active || state.generation !== record.credential_generation || state.session_generation !== record.credential_generation || state.credential_subject !== subjectId || state.subject_id !== subjectId || state.purpose !== 'management' ||
                Number(state.expires_at) !== Number(record.expires_at)) throw fail('MANAGEMENT_SESSION_REFUSED');
          } else {
            const issued = now();
            if (!Number.isSafeInteger(issued) || issued < 0 || !Number.isSafeInteger(issued + lifetimeSeconds)) throw fail('MANAGEMENT_SESSION_INVALID');
            record = { tenant_id: tenant, request_id: requestId, subject_id: subjectId, consumer, credential_id: 'management_' + requestId.replaceAll('-', ''), session_id: requestId,
              credential_generation: 1, issued_at: issued, expires_at: issued + lifetimeSeconds, lifetime_seconds: lifetimeSeconds };
          }
          if (![Number(record.issued_at), Number(record.expires_at), record.credential_generation].every(Number.isSafeInteger) ||
              record.credential_generation < 1 || Number(record.expires_at) - Number(record.issued_at) !== lifetimeSeconds || Number(record.issued_at) > now() ||
              record.session_id !== requestId || record.credential_id !== 'management_' + requestId.replaceAll('-', '')) throw fail('MANAGEMENT_SESSION_REFUSED');
          if (Number(record.expires_at) <= now()) throw fail('MANAGEMENT_SESSION_EXPIRED');
          const signed = await sign({ record, keys, existing });
          if (!signed || typeof signed.token !== 'string' || !named(signed.kid) || !Number.isSafeInteger(signed.keyVersion) || signed.keyVersion < 1 ||
              existing && (signed.kid !== record.kid || signed.keyVersion !== record.key_version)) throw fail('MANAGEMENT_SESSION_REFUSED');
          if (Number(record.expires_at) <= now()) throw fail('MANAGEMENT_SESSION_EXPIRED');
          if (!(await phase.tenantPhase(connection, { tenant })).active) throw fail('MANAGEMENT_SESSION_REFUSED');
          if (!existing) {
            await connection.query('INSERT INTO ' + access('access_credentials') + '(tenant_id,credential_id,subject_id,generation,enabled) VALUES($1,$2,$3,1,true)', [tenant, record.credential_id, subjectId]);
            await connection.query('INSERT INTO ' + access('access_sessions') + '(tenant_id,session_id,subject_id,credential_id,generation,expires_at,active,purpose) VALUES($1,$2,$3,$4,1,$5,true,\'management\')', [tenant, record.session_id, subjectId, record.credential_id, record.expires_at]);
            await connection.query('INSERT INTO ' + access('management_session_requests') +
              '(tenant_id,request_id,subject_id,consumer,credential_id,session_id,credential_generation,issued_at,expires_at,kid,key_version,lifetime_seconds,operator_principal,operator_consumer) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10,$11,$12,$13)',
            [tenant, requestId, subjectId, consumer, record.credential_id, record.session_id, record.issued_at, record.expires_at, signed.kid, signed.keyVersion, lifetimeSeconds, actor.principal, actor.consumer]);
          }
          return Object.freeze({ token: signed.token, expiresAt: Number(record.expires_at), sessionId: record.session_id, requestId, outcome: existing ? 'existing' : 'created' });
        });
      } catch (error) {
        if (/^MANAGEMENT_SESSION_/.test(error.code || '')) throw error;
        if (error.code === 'P0001') throw fail('MANAGEMENT_SESSION_REFUSED');
        throw fail('MANAGEMENT_SESSION_UNAVAILABLE');
      }
    },
    async close () { closed = true; await connection.end(); }
  });
}
module.exports = { createStore };
