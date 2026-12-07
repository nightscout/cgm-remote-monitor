'use strict';

// Native fixture only; consumes an externally supplied disposable PG instance.
// No Docker, default environment URL, listener or provider is started here.
const connect = require('../../lib/storage/postgres-connection');
const baseline = require('../support/postgres-baseline');
const { createReceiver, createCycle } = require('../../lib/tenant-alarms/composition');
const { createReader } = require('../../lib/tenant-alarms/postgres');
const { createForwarder } = require('../../lib/server/tenant-socket-forwarding');
const scope = require('../../lib/storage/tenant-scope');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
module.exports = function alarmLab () {
  // Logins in the baseline's group roles: the ack writer is an api login, the suppression reader an evaluator
  // login, and the realtime login holds no privilege on the table.
  const groups = { writer: 'api', reader: 'evaluator', realtime: 'realtime' };
  const table = 'nightscout.tenant_alarm_suppression';
  const clients = []; let base, admin, mode;
  // The credential authority the ack's in-transaction recheck reads: current fixture state, not a token verifier.
  const authority = new Map();
  const lab = { A, B, table, commits: [],
    async open () {
      mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
      base = await baseline.open(); admin = lab.admin = base.admin;
      lab.roles = {};
      for (const [kind, group] of Object.entries(groups)) {
        const login = await base.login(group);
        lab.roles[kind] = base.roleOf(login);
        const connection = await connect({ connectionString: login, max: 2, statement_timeout: 10000 });
        clients.push(connection); lab[kind] = connection;
      }
      lab.suppressionReader = createReader({ connection: lab.reader, maxRows: 100, maxBytes: 100000 });
    },
    async reset () {
      lab.commits.length = 0;
      await admin.query(`DELETE FROM ${table}`);
      authority.set(A + '/owner-a', true); authority.set(A + '/owner-a2', true); authority.set(B + '/owner-b', true);
    },
    revoke (tenant, credential) { authority.set(tenant + '/' + credential, false); },
    async physical (tenant = A) {
      return (await admin.query(`SELECT tenant_id,alarm_group,alarm_level,acked_at,expires_at FROM ${table} WHERE tenant_id=$1 ORDER BY alarm_group COLLATE "C",alarm_level`, [tenant])).rows;
    },
    async active (tenant, credential) {
      return authority.get(tenant + '/' + credential?.id) === true;
    },
    async waitForWriterLock () {
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        const rows = (await admin.query("SELECT pid,wait_event_type FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'", [lab.roles.writer])).rows;
        if (rows.length) return rows;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('ALARM_NATIVE_CONCURRENT_LOCK_NOT_OBSERVED');
    },
    receiver ({ connection = lab.writer, afterOuterAdmission, afterUpdate, failCommit = false, beforeCommit } = {}) {
      const db = { ...connection,
        async query (text, values) {
          const result = await connection.query(text, values);
          if (text.startsWith('INSERT') && afterUpdate) await afterUpdate(result);
          return result;
        },
        async transaction (fn) {
          let xid;
          try {
            const result = await connection.transaction(async () => {
              xid = (await connection.query('SELECT pg_current_xact_id()::text AS xid')).rows[0].xid;
              const value = await fn();
              if (beforeCommit) await beforeCommit();
              if (failCommit) throw new Error('SYNTHETIC_ACK_TRANSACTION_FAILURE');
              return value;
            });
            const status = (await admin.query('SELECT pg_xact_status($1::xid8) AS status', [xid])).rows[0].status;
            lab.commits.push({ xid, status });
            return result;
          } catch (error) {
            if (xid) lab.commits.push({ xid, status: (await admin.query('SELECT pg_xact_status($1::xid8) AS status', [xid])).rows[0].status });
            throw error;
          }
        } };

      return createReceiver({ connection: db,
        authenticateTransport: async request => request.syntheticTrustedTransport === true,
        resolveTenant: async request => request.tenant,
        async authorizeSocket (operation) {
          if (!await lab.active(operation.tenant, operation.credential)) return null;
          if (afterOuterAdmission) await afterOuterAdmission(operation);
          return { tenant: operation.tenant, subject: operation.credential.id };
        },
        async authorizeAckInTransaction ({ tenant, credential }) {
          // One current fixture authority read at the actual write boundary;
          // not a production token verifier or a claimed deployment adapter.
          return lab.active(tenant, credential);
        },
        executeWrite: async () => { throw new Error('Alarm fixture does not admit DATA writes'); }
      });
    },
    forwarder ({ tenant = A, credential = { id: 'owner-a' }, receiver = lab.receiver(), admitted = true } = {}) {
      return createForwarder({ contextForSocket: async () => ({ tenant, credential }),
        transport: envelope => receiver({ tenant, syntheticTrustedTransport: admitted }, envelope) });
    },
    cycle (current, isCurrent = async () => true) {
      return createCycle({ connection: lab.reader, maxRows: 100, maxBytes: 100000, current, isCurrent });
    },
    async close () {
      try {
        await Promise.all(clients.map(client => client.end()));
      } finally { if (base) await base.close(); if (mode) scope.setTenancyMode(mode); }
    }
  };
  return lab;
};
