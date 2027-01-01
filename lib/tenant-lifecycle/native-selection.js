'use strict';

// The native lifecycle selection: the evaluator consumer the lifecycle control
// tables serve. Built by the role from its settings
// (lib/server/serve/deployment-settings.js); tenant artifacts cannot select it.
// It names no database identity: the stream state each tenant records in
// PostgreSQL is the only source identity (decision stream-source-identity-in-data).
const { createHash } = require('node:crypto');
const { canonical } = require('../server/serve/evaluator-runtime');
const { refuse } = require('./artifact');
const genuine = new WeakSet();
function create (options) {
  if (!options || Object.keys(options).join(',') !== 'consumer' ||
      typeof options.consumer !== 'string' || !/^evaluator-[A-Za-z0-9_-]{1,100}$/.test(options.consumer)) throw refuse('LIFECYCLE_NATIVE_SELECTION_INVALID');
  const binding = Object.freeze({ consumer: options.consumer });
  const { CODEC, GENERATION_DOMAIN } = require('../pgstream/work-state-constants');
  // The contract digest of the evaluator's completed-work row ("<consumer>-completed").
  const contractDigest = createHash('sha256').update(canonical(['evaluator-work-v2', binding.consumer, CODEC, GENERATION_DOMAIN])).digest('hex');
  const selection = Object.freeze({ binding, contractDigest });
  genuine.add(selection); return selection;
}
function validate (selection) {
  if (!genuine.has(selection)) throw refuse('LIFECYCLE_NATIVE_SELECTION_REQUIRED');
  return selection;
}
function isNative (value) { return genuine.has(value); }
module.exports = { create, validate, isNative };
