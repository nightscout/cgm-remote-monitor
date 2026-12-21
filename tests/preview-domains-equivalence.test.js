'use strict';

// covers: lib/server/serve/preview-domains.js, lib/server/tenant-app/environment.js

// Clinical equivalence of the api's domain construction. The api builds one
// environment, one set of storage ports, one set of v3 Collections and one
// legacy wrapper graph for the process (STATELESS-API-PORTS); a tenant's display
// settings are read per request and never enter this construction. The
// constructed environment, v1/v2/v3 app settings (feature enablement),
// collections and storage ports must equal the golden fingerprint of the
// per-tenant construction at 540d3998 for a tenant with no settings of its own
// (tests/fixtures/preview-domains-equivalence.golden.json). The four golden rows
// for tenants with settings in a static tenant list were removed with that
// list: a configuration naming tenants is refused (decision tenant-registry).
// The unset display theme follows the single-site default (immersive since
// dev #8986; earlier the Modern default, bfe46155b), and the environment carries predictionsMaxSize 288, the
// single-site default cap (tests/predictions-max-size-parity.test.js), and
// trustProxy and trustProxyClientHeader, the deployment's TRUST_PROXY and
// TRUST_PROXY_CLIENT_HEADER (unset here), through which client addresses resolve
// (decision deployment-ingress-peer-list-trust).
// BF-275 adds v1LocalizedTimestampDigits, the deployment-wide write setting
// that defaults to true.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
const { fingerprint } = require('./fixtures/preview-domains-equivalence');
const golden = require('./fixtures/preview-domains-equivalence.golden.json');

function loadMutated (mutate) {
  const file = path.resolve(__dirname, '../lib/server/serve/preview-domains.js'), output = { exports: {} };
  const source = fs.readFileSync(file, 'utf8'), changed = mutate(source);
  assert.notEqual(changed, source, 'the mutation applies');
  vm.runInThisContext('(function(require,module,exports){' + changed + '\n})', { filename: file })(createRequire(file), output, output.exports);
  return output.exports;
}
const quiet = async fn => {
  const info = console.info, log = console.log; console.info = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.info = info; console.log = log; }
};

describe('the api domain construction is clinically equivalent (decision readiness-serve-then-warm)', function () {
  it('builds the process environment and feature enablement exactly as before', async function () {
    assert.deepEqual(await quiet(() => fingerprint(require('../lib/server/serve/preview-domains'))), golden);
  });
  it('control: a construction from other settings is caught', async function () {
    const mutated = loadMutated(s => s.replace('const env = environment({});', "const env = environment({ settings: { units: 'mmol' } });"));
    assert.notDeepEqual(await quiet(() => fingerprint(mutated)), golden);
    assert.deepEqual(await quiet(() => fingerprint(require('../lib/server/serve/preview-domains'))), golden, 'the restored construction matches every fingerprint field');
  });
  it('control: a construction that drops the per-domain collection names is caught', async function () {
    const mutated = loadMutated(s => s.replace("env[logical + '_collection'] = logical;", ''));
    await assert.rejects(quiet(() => fingerprint(mutated)).then(actual => assert.deepEqual(actual, golden)));
  });
});
