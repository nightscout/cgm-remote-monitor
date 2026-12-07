'use strict';

const collectionIntent = require('../../storage/postgres-collection-intent');
const { port } = require('./storage-unavailable');

// API3 settings documents are not tenant-owner configuration or secrets.
module.exports = function settings ({ connection, table, bus, env, source = 'v3' } = {}) {
  if (source !== 'v3') throw new TypeError('Settings documents have only an API3 contract');
  return port(collectionIntent({ connection, table, logical: 'settings', bus, env, source }));
};
