'use strict';

// Explicit trusted socket composition. Never applies migrations or selects
// caller/client-controlled SQL ordering.
const createPort = require('../storage/postgres-collection-intent');
const catalogues = Object.freeze({
  devicestatus: require('../../migrations/candidates/postgres-devicestatus-socket-order-v1.json'),
  profile: require('../../migrations/candidates/postgres-profile-socket-order-v1.json')
});

// Treatments are served from the lean layout: the caller passes its catalogue.
const DOMAINS = Object.freeze(['treatments', 'devicestatus', 'profile']);

module.exports = async function socketOrderPort ({ namespace,
  connection, logical, env, bus, lean, catalogue } = {}) {
  if (!DOMAINS.includes(logical) || (!catalogue && !Object.hasOwn(catalogues, logical))) throw new TypeError('Socket order prototype requires a reviewed DATA domain');
  // Admin verifies this selected catalogue before issuing the role proof.
  // Building a disposable request port never opens a readiness connection.
  const factory = logical === 'profile' ? require('./tenant-app/profile') : createPort;
  return factory({ connection, logical, table: namespace + '.' + logical,
    env, bus, lean, catalogue: catalogue || catalogues[logical], source: 'socket', naturalOrder: true });
};
module.exports.catalogues = catalogues;
module.exports.DOMAINS = DOMAINS;
