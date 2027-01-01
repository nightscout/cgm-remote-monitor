'use strict';
// The actual api domain composition (lib/server/serve/preview-domains.js) with
// its one process environment built by the test. On multitenant that
// environment is environment({}) for every tenant, and a tenant's settings
// reach only display reads, per request. A test that needs other settings on
// the storage path (the single-site parser's values, for a differential
// against a single site) supplies them here; nothing in the product does.
//   build(environment): returns the environment, from the product's builder.
//   mutate(source): optional source change, for a control.
const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
const assert = require('node:assert/strict');

module.exports = function previewDomainsWith (build, mutate) {
  const file = require.resolve('../../lib/server/serve/preview-domains'), local = createRequire(file), out = { exports: {} };
  const actual = local('../tenant-app/environment');
  const imports = name => name === '../tenant-app/environment' ? Object.assign(() => build(actual), actual) : local(name);
  const source = fs.readFileSync(file, 'utf8'), changed = mutate ? mutate(source) : source;
  if (mutate) assert.notEqual(changed, source, 'the mutation applies');
  assert(source.includes("require('../tenant-app/environment')"), 'the composition builds its environment from tenant-app/environment');
  vm.runInThisContext('(function(require,module,exports){' + changed + '\n})', { filename: file })(imports, out, out.exports);
  return out.exports;
};
