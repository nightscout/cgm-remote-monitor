'use strict';

// The lifecycle columns the native selection's serving and readiness checks
// read (native-selection.js servingGrants, recommission-readiness.js). The pool
// authority read, its SQL and grants went with the pool topology
// (legacy-topology-retirement).
const { TABLE } = require('./recommission-candidate');
const READS = Object.freeze(Object.fromEntries(Object.entries({
  tenant_lifecycle_windows: ['tenant_id', 'lock_key', 'phase', 'generation', 'claim_id', 'artifact_digest'],
  tenant_lifecycle_requests: ['tenant_id', 'request_id', 'artifact_digest', 'phase'],
  tenant_lifecycle_ceremony: ['tenant_id', 'request_id', 'phase'],
  [TABLE]: ['tenant_id', 'request_id', 'generation', 'artifact_digest', 'activated']
}).map(([table, columns]) => [table, Object.freeze(columns)])));
module.exports = { READS };
