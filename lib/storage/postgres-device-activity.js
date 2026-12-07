'use strict';

const collectionIntent = require('./postgres-collection-intent');
const { port } = require('../server/tenant-app/storage-unavailable');
const { RESOLVE_CAP } = require('./write-limits');

module.exports = function deviceActivity ({ logical, source, connection, catalogue, table, bus, env }) {
  if (!['devicestatus', 'activity'].includes(logical) ||
      !['v3', 'v1/internal'].includes(source) || (logical === 'activity' && source !== 'v1/internal')) {
    throw new TypeError('Unsupported device/activity collection source');
  }
  const step = collectionIntent({ logical, source, connection, catalogue, table, bus, env });
  return port(step, {
    // C4(8), F51 (maintainer 2026-11-30): an update or delete by filter over
    // RESOLVE_CAP is a stable 400, not a 500 (cleanstatusdb's "older than N days").
    first: error => error && error.code === 'WRITE_TARGET_LIMIT'
      ? { status: 400, body: { status: 400, message: 'Update or delete reaches more than ' + RESOLVE_CAP + ' records; narrow the query' } } : null
  });
};
