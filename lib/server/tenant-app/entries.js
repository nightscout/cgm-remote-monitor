'use strict';

const entriesIntent = require('../../storage/postgres-entries-intent');
const collectionIntent = require('../../storage/postgres-collection-intent');
const { port } = require('./storage-unavailable');
const batchChunks = require('../batch-chunks');

// Trusted storage port (lib/storage/ports.js), never selected by a request.
module.exports = function entries ({ connection, bus, env, lean, source = 'v3' } = {}) {
  const step = source === 'v3' ? entriesIntent({ connection, bus, env, lean })
    : batchChunks.chunked(collectionIntent({ connection, bus, env, logical: 'entries', source, lean, naturalOrder: true }), 'entries');
  return port(step);
};
