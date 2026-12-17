'use strict';

// Red control of the shared copies (tests/evaluator-adopted-mechanisms.test.js),
// run as its own process: views/index.js privatise broken, so every read the
// loader keeps shares the retained source's frozen children. The loader's
// write into a newest-of-a-kind treatment (dataloader normalizeTreatments)
// then throws in a callback, outside any promise: the process ends on it.
// usage: NODE_ENV=test node copies-control.js [intact]
const path = require('node:path');
const brokenModule = require('../clinical-working-set/control');
let make;
if (process.argv[2] !== 'intact') {
  const views = require.resolve('../../../lib/data/views');
  require(views);
  const real = require.cache[views].exports;
  require.cache[views].exports = brokenModule('../lib/data/views', 'function privatise (docs) {\n  if (!Array.isArray(docs)) return docs;', 'function privatise (docs) {\n  return docs;');
  try { make = brokenModule('../lib/data/tenant-projection-evaluator', "const viewsFactory = require('./views');", "const viewsFactory = require('./views');"); } finally { require.cache[views].exports = real; }
}
require(path.join(__dirname, 'scenarios'))({ make }).loopingDay('loop').then(cycles => {
  // The plugins also log to stdout: the hashes are the line marked.
  process.stdout.write('\ncycles ' + JSON.stringify(cycles.map(cycle => require('node:crypto').createHash('sha256').update(cycle.text).digest('hex'))) + '\n');
});
