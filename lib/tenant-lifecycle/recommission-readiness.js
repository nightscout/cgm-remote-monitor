'use strict';

const definition = require('./recommission-candidate');
const { TABLE } = definition;
const INSERT = Object.freeze(['tenant_id', 'request_id', 'claim_id', 'generation', 'artifact_digest']);
// The policies as forward migration 0013 leaves them (restore-authority.js):
// 0011 created them with an active authority row required; the native
// catalogue always carries 0013, so only the revocation form is rendered.
function policies () {
  const authority = require('./restore-authority').predicate(TABLE, true);
  return [
    { command: 'r', using: definition.tenant, check: null },
    { command: 'a', using: null, check: definition.tenant + ' AND activated = false AND ' + authority + ' AND ' + definition.insertRecord + ' AND EXISTS (SELECT 1 FROM tenant_lifecycle_restore_audit r WHERE ' + definition.auditMatch + " AND r.state = 'suspended' AND " + definition.owner + ')' },
    { command: 'w', using: definition.tenant + ' AND activated = false AND ' + authority, check: definition.tenant + ' AND activated = true AND ' + authority + ' AND ' + definition.activation }
  ];
}
function operatorGrants ({ namespace, role }) {
  const who = '"' + role + '"', table = '"' + namespace + '".' + TABLE;
  if (![namespace, role].every(value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(value)) || namespace === 'public' || namespace.startsWith('pg_') || namespace === 'information_schema') throw new TypeError('LIFECYCLE_RECOMMISSION_GRANTS');
  return Object.freeze([
    'GRANT SELECT ON ' + table + ' TO ' + who,
    'GRANT INSERT (' + INSERT.join(',') + '), UPDATE (activated) ON ' + table + ' TO ' + who,
    'GRANT SELECT (artifact_digest) ON "' + namespace + '".tenant_lifecycle_key_retention TO ' + who
  ]);
}
module.exports = { TABLE, INSERT, policies, operatorGrants };
