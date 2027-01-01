'use strict';

// The write step of an API v3 collection: its storage port's
// (lib/storage/ports.js), with the operation's env and bus.
module.exports = function collectionWriteIntent ({ col, ctx, env }) {
  return col.intentFactory({ env, bus: ctx && ctx.bus });
};
