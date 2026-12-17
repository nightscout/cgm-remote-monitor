'use strict';

const deviceActivity = require('../../storage/postgres-device-activity');

// Trusted constructor options; no router admission or schema writes.
module.exports = function devicestatus ({ connection, bus, env, source = 'v3' } = {}) {
  return deviceActivity({ logical: 'devicestatus', source, connection, bus, env });
};
