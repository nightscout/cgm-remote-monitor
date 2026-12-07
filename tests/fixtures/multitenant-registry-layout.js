'use strict';

// Synthetic registry test-plan layout only: the names of a deployment's logins under a prefix and
// the fixed Vault mount. The schema and its grants are the baseline's (migrations/postgres); a
// suite that needs a database takes one from tests/support/postgres-baseline.js.
// No role documents, static tenant configuration, credentials or IO live here.
const clinical = Object.freeze(['entries','treatments','devicestatus','profile','food','activity']);
const ordered = Object.freeze(['entries','treatments','devicestatus','profile','food']);
const serviceRoles = Object.freeze(['api','realtime','evaluator','tenant-admin']);
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const subject = '000000000000000000000001';
function quote(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(name) || name.startsWith('pg_')) throw new TypeError('Explicit deployment SQL identifier required');
  return '"' + name + '"';
}
function layout(prefix = 'nsdemo') {
  quote(prefix);
  if (prefix.length > 24) throw new TypeError('Deployment prefix too long');
  const names = ['api','readiness','realtime','evaluator','alarm','suppression','outbox','owner_writer','owner_reader','root_writer','operator','ownership_operator',
    ...serviceRoles.map(name=>'lifetime_'+name.replace('-','_'))];
  return {prefix,roles:Object.fromEntries(names.map(name=>[name,prefix+'_'+name])),mount:require('../../lib/server/serve/deployment-settings').MOUNT};
}

module.exports = { A, B, subject, clinical, ordered, serviceRoles, quote, layout };
