'use strict';

// A hand-built single-site context gets what boot gives it beside ctx.store
// (lib/server/bootevent.js): the MongoDB storage ports. Returns the context.
const ports = require('../../lib/storage/ports');

module.exports = function withStoragePorts (ctx, env) {
  ctx.storagePorts = ports.mongo({ ctx, env: env || {} });
  return ctx;
};

// A hand-built API v3 collection stub over `col.storage` becomes a whole
// MongoDB port, as lib/api3/generic/setup.js builds one: the step writes
// through the stub's storage with the operation's env and bus.
module.exports.collection = function collectionPort (col, ctx) {
  const port = ports.mongo({ ctx: ctx || {}, env: {} }).resolve({ logical: col.colName, source: 'v3' });
  return Object.assign(col, {
    intentFactory: options => port.intentFactory(Object.assign({}, options, { storage: col.storage }))
    , validate: port.validate
    , classify: port.classify
  });
};
