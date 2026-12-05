'use strict';

const collectionIntent = require('./postgres-collection-intent');
const sendUnavailable = require('../server/tenant-app/storage-unavailable');
const { RESOLVE_CAP } = require('./write-limits');

module.exports = function deviceActivity ({ logical, source, connection, catalogue, table, bus, env }) {
  if (!['devicestatus', 'activity'].includes(logical) ||
      !['v3', 'v1/internal'].includes(source) || (logical === 'activity' && source !== 'v1/internal')) {
    throw new TypeError('Unsupported device/activity collection source');
  }
  const step = collectionIntent({ logical, source, connection, catalogue, table, bus, env });
  const submitted = new WeakSet();
  function validate (method, doc) {
    try {
      step.storage[method](doc);
    } catch (error) {
      if (error.unsupported === true) submitted.add(error);
      throw error;
    }
  }
  function storageError (error, res) {
    // C4(8), F51 (maintainer 2026-11-30): an update or delete by filter over
    // RESOLVE_CAP is a stable 400, not a 500 (cleanstatusdb's "older than N days").
    if (error && error.code === 'WRITE_TARGET_LIMIT') {
      res.status(400).json({ status: 400, message: 'Update or delete reaches more than ' + RESOLVE_CAP + ' records; narrow the query' });
      return true;
    }
    if (submitted.has(error)) {
      res.status(400).json({ status: 400, message: 'Document cannot be represented by this storage' });
      return true;
    }
    return sendUnavailable(error, res);
  }
  return {
    storage: step.storage,
    intentFactory: () => step,
    validateCreate: doc => validate('validateDocument', doc),
    validatePatch: doc => validate('validatePatch', doc),
    createError: storageError,
    storageError
  };
};
