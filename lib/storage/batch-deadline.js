'use strict';

// batch-partial-commit (maintainer, 2026-11-28): a chunk of an API v1 entries
// or treatments array is one transaction under a per-transaction deadline, in
// place of the api's per-statement 1 s client deadline. The chunk writer
// (lib/server/batch-chunks.js) runs the write inside run(); a transaction that
// lib/storage/postgres-connection.js opens inside it gives every statement the
// time left to its deadline. Interactive writes keep the connection's own
// per-statement deadline.
const { AsyncLocalStorage } = require('node:async_hooks');

const scope = new AsyncLocalStorage();

function run (deadlineMs, fn) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1) throw new TypeError('Batch transaction deadline must be a positive integer');
  return scope.run(Object.freeze({ deadlineMs }), fn);
}

/** The deadline in ms of the batch write running now, or undefined. */
function current () {
  const bound = scope.getStore();
  return bound === undefined ? undefined : bound.deadlineMs;
}

module.exports = { run, current };
