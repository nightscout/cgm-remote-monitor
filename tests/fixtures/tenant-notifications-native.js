'use strict';

const scope = require('../../lib/storage/tenant-scope');
const connect = require('../../lib/storage/postgres-connection');
const baseline = require('../support/postgres-baseline');
const createStore = require('../../lib/tenant-notifications/postgres');
const createComponent = require('../../lib/tenant-notifications/component');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const notification = () => ({ title: 'Synthetic native alarm', message: 'Synthetic native details', level: 1, group: 'default', plugin: { name: 'synthetic' } });
module.exports = function nativeLab () {
  // The outbox login is an evaluator login (the baseline grants the notification tables to that group).
  const lab = { A, B, current: null, now: 2000000, components: [] };
  lab.cycle = (emitted = [notification()], tenant = A, identity = 'native-config') => {
    lab.current = { tenant, identity, runtimeId: 'native-runtime', outputRevision: (lab.current?.outputRevision || 0) + 1,
      inputCheckpoint: 0, eligible: true, result: { tenant, now: lab.now, emitted, requested: [] } };
    return lab.current;
  };
  lab.open = async () => {
    lab.mode = scope.getTenancyMode(); scope.setTenancyMode('multi');
    lab.base = await baseline.open(); lab.admin = lab.base.admin; lab.login = lab.base.login;
    const url = await lab.base.login('evaluator');
    lab.role = lab.base.roleOf(url);
    lab.childConfig = { connectionString: url, tenant: A, at: lab.now };
    lab.connection = await connect({ connectionString: url, max: 2, statement_timeout: 5000 });
    lab.now = Number((await lab.admin.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now')).rows[0].now);
    lab.childConfig.at = lab.now;
    lab.store = createStore({ connection: lab.connection, maxRows: 10, maxBytes: 65536 });
  };
  lab.component = overrides => {
    const value = createComponent({ store: lab.store, adapter: { id: 'synthetic', send (row, callback) { callback(null, { accepted: true }); } },
      selectCycle: async () => lab.current, isCurrent: async (tenant, identity) => lab.current?.tenant === tenant && lab.current.identity === identity,
      allows: async () => !lab.suppressed, now: () => lab.now, maxRows: 10, maxPayloadBytes: 10000, maxInflight: 1,
      attemptTimeoutMs: 1000, retryDelayMs: 1, ...overrides });
    lab.components.push(value); return value;
  };
  lab.rows = async (tenant = A) => (await lab.admin.query(`SELECT * FROM nightscout.tenant_notification_requests WHERE tenant_id=$1 ORDER BY created_at,request_id`, [tenant])).rows;
  lab.heads = async (tenant = A) => (await lab.admin.query(`SELECT * FROM nightscout.tenant_notification_heads WHERE tenant_id=$1 ORDER BY consumer,dedup_key`, [tenant])).rows;
  lab.trace = (phase, value) => { console.log('TENANT_NOTIFICATION_OBSERVATION ' + JSON.stringify({ phase, ...value })); return value; };
  lab.reset = async () => {
    await Promise.all(lab.components.map(value => value.close())); lab.components = [];
    await lab.admin.query(`TRUNCATE nightscout.tenant_notification_requests,nightscout.tenant_notification_heads,nightscout.tenant_notification_state,nightscout.tenant_alarm_suppression`);
    lab.now = Number((await lab.admin.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now')).rows[0].now);
    lab.childConfig.at = lab.now; lab.suppressed = false; lab.current = null;
  };
  lab.close = async () => {
    try {
      await Promise.all(lab.components.map(value => value.close()));
      if (lab.connection) await lab.connection.end();
      if (lab.base) await lab.base.close();
    } finally { if (lab.mode) scope.setTenancyMode(lab.mode); }
  };
  return lab;
};
module.exports.notification = notification;
