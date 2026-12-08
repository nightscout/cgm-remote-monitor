'use strict';
const assert = require('node:assert/strict');
const privateConfig = require('../lib/server/realtime/private-config');
const ready = 'postgres://ready:synthetic@127.0.0.1/data_a';
const serving = 'postgres://data:synthetic@127.0.0.1/data_a';
describe('realtime alarm datastore binding', function () {
  it('refuses an alarm connection to a different database', function () {
    const value = { maxTenants: 2, maxMessageBytes: 1000,
      operationTimeoutMs: 1000, alarm: { connectionEnv: 'ALARM' } };
    const existing = { registry: true, connections: [serving, ready] };
    for (const url of ['postgres://alarm:synthetic@127.0.0.1/data_b', 'postgres://alarm:synthetic@other.test/data_a',
      'postgres://alarm:synthetic@127.0.0.1:6543/data_a']) {
      assert.throws(() => privateConfig(value, { ALARM: url }, existing), { code: 'SOCKET_PRIVATE_CONFIG_REFUSED' }, 'RT_ALARM_DATASTORE_BINDING cross-database/role writer must refuse');
    }
    assert.equal(privateConfig(value, { ALARM: 'postgres://alarm:distinct@127.0.0.1/data_a' }, existing).alarm.connectionString, 'postgres://alarm:distinct@127.0.0.1/data_a');
  });
});
