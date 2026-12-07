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
  const { CODEC, GENERATION_DOMAIN } = require('../pgstream/intake-profile');
  // The contract digest of the evaluator's completed-work row ("<consumer>-completed").
  const contractDigest = createHash('sha256').update(canonical(['evaluator-work-v2', binding.consumer, CODEC, GENERATION_DOMAIN])).digest('hex');
  const selection = Object.freeze({ binding, contractDigest });
  genuine.add(selection); return selection;
}
function validate (selection) {
  if (!genuine.has(selection)) throw refuse('LIFECYCLE_NATIVE_SELECTION_REQUIRED');
  return selection;
}
// The notification outbox consumers whose rows a deletion erases under exclusion.
function notificationBindings (values, selection) {
  validate(selection);
  if (!Array.isArray(values) || values.length > 32) throw refuse('LIFECYCLE_NATIVE_SELECTION_INVALID');
  const rows = values.map(value => {
    if (!value || Object.keys(value).join(',') !== 'consumer' || typeof value.consumer !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.consumer)) throw refuse('LIFECYCLE_NATIVE_SELECTION_INVALID');
    return Object.freeze({ consumer: value.consumer });
  });
  if (new Set(rows.map(value => value.consumer)).size !== rows.length) throw refuse('LIFECYCLE_NATIVE_SELECTION_INVALID');
  return Object.freeze(rows);
}
function isNative (value) { return genuine.has(value); }
module.exports = { create, validate, isNative, notificationBindings };
