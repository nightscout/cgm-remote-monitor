'use strict';

const collectionIntent = require('../../storage/postgres-collection-intent');
const { port } = require('./storage-unavailable');
const batchChunks = require('../batch-chunks');

// Trusted storage port (lib/storage/ports.js); no schema creation or
// request-selected table. The selected v1 catalogue supports resend-order
// reads inside a write.
module.exports = function treatments ({ connection, table = 'treatments', bus, env = {}, source = 'v3', lean, naturalOrder = false } = {}) {
  if (naturalOrder !== false && (naturalOrder !== true || source !== 'v1/internal')) throw new TypeError('Treatments natural order requires the v1 port');
  const step = collectionIntent({ connection, table, logical: 'treatments', bus, env, source, lean, naturalOrder });
  return port(source === 'v3' ? step : batchChunks.chunked(step, 'treatments'));
};
