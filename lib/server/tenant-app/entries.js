'use strict';

const entriesIntent = require('../../storage/postgres-entries-intent');
const collectionIntent = require('../../storage/postgres-collection-intent');
const { port } = require('./storage-unavailable');
const batchChunks = require('../batch-chunks');

// Trusted storage port (lib/storage/ports.js), never selected by a request.
module.exports = function entries ({ connection, table, bus, env, catalogue, lean, source = 'v3' } = {}) {
  const indexedHistory = catalogue?.migrations?.some(m => m.name === '0106_entries_history_page');
  const step = source === 'v3' ? entriesIntent({ connection, table, bus, env, indexedHistory, lean })
    : batchChunks.chunked(collectionIntent({ connection, table, bus, env, logical: 'entries', source, lean, naturalOrder: true }), 'entries');
  return port(step);
};
