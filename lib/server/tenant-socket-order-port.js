'use strict';

// Explicit trusted socket composition. Never applies migrations or selects
// caller/client-controlled SQL ordering.
const createPort = require('../storage/postgres-collection-intent');

// Treatments are served from the lean layout: the caller passes its label keys.
const DOMAINS = Object.freeze(['treatments', 'devicestatus', 'profile']);

module.exports = async function socketOrderPort ({ connection, logical, env, bus, lean } = {}) {
  if (!DOMAINS.includes(logical)) throw new TypeError('Socket order prototype requires a reviewed DATA domain');
  // Building a disposable request port never opens a readiness connection.
  const factory = logical === 'profile' ? require('./tenant-app/profile') : createPort;
  return factory({ connection, logical, env, bus, lean, source: 'socket', naturalOrder: true });
};
module.exports.DOMAINS = DOMAINS;
