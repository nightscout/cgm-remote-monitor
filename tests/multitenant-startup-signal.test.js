'use strict';

// Round 3, O6: the multitenant command installs its SIGTERM/SIGINT handlers
// before any role boots or any listener announces readiness. A signal that
// arrives while the roles start is held and closes listeners and storage once
// start settles; before, it arrived with no handler (the process died by the
// signal with storage open: the intermittent owner-preview shutdown failure).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load (relative, overrides) {
  const file = path.resolve(__dirname, relative), output = { exports: {} };
  const original = require('node:module').createRequire(file);
  // The shutdown watchdog would end the test process; give it a bound no test reaches.
  const source = fs.readFileSync(file, 'utf8').replace('const SHUTDOWN_BOUND_MS = 10000;', 'const SHUTDOWN_BOUND_MS = 2147483647;');
  vm.runInThisContext('(function(require,module,exports){' + source + '\n})', { filename: file })(
    name => Object.hasOwn(overrides, name) ? overrides[name] : original(name), output, output.exports);
  return output.exports;
}

describe('multitenant startup signal handling (O6)', function () {
  const added = signal => { const before = process.listeners(signal).slice(); return () => process.listeners(signal).filter(l => !before.includes(l)); };
  let cleanup = [];
  afterEach(function () { for (const [signal, listener] of cleanup) process.removeListener(signal, listener); cleanup = []; });

  function lab () {
    let resolveStart, rejectStart;
    const stopped = [];
    const cli = load('../lib/cli/commands/multitenant.js', {
      '../../server/serve': { ...require('../lib/server/serve'), start: () => new Promise((resolve, reject) => { resolveStart = resolve; rejectStart = reject; }) },
      '../../server/runtime-policy': () => {}, '../../server/env': () => ({ settings: { language: 'en' } }),
      '../../language': () => ({ set () {}, loadLocalization () {} })
    });
    return { cli, stopped, start: () => resolveStart({ stop: async () => { stopped.push('stop'); } }), fail: error => rejectStart(error) };
  }

  it('a SIGTERM during role startup is handled and stops the roles once they have started', async function () {
    const exitCode = process.exitCode;
    const term = added('SIGTERM'), int = added('SIGINT');
    const f = lab();
    const done = f.cli.runRoles(['api'], { env: {}, stderr: { write () {} } }, 'synthetic', false);
    const during = term();
    for (const l of during) cleanup.push(['SIGTERM', l]);
    for (const l of int()) cleanup.push(['SIGINT', l]);
    assert.equal(during.length, 1, 'a SIGTERM handler is installed before start settles');
    during[0]('SIGTERM');
    f.start();
    await done;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.stopped, ['stop'], 'the held signal stops the roles');
    assert.deepEqual(term(), [], 'handlers removed after a clean stop');
    process.exitCode = exitCode;
  });

  it('a start that fails removes the handlers and answers as before', async function () {
    const term = added('SIGTERM');
    const f = lab();
    const done = f.cli.runRoles(['api'], { env: {}, stderr: { write () {} } }, 'synthetic', false);
    for (const l of term()) cleanup.push(['SIGTERM', l]);
    f.fail(new Error('synthetic start failure'));
    assert.equal(await done, 1);
    assert.deepEqual(term(), []);
    assert.deepEqual(f.stopped, []);
  });
});
