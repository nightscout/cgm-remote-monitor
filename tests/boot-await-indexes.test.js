'use strict';

const assert = require('node:assert/strict');
const { awaitIndexes, INDEX_WAIT_MS } = require('../lib/server/bootevent');

describe('Boot waits for index setup, within a limit', function () {
  const label = 'boot-await-indexes fixture';
  let warnings;
  let originalWarn;

  beforeEach(function () {
    warnings = [];
    originalWarn = console.warn;
    // Other suites can still log while the timeout is pending.
    console.warn = (...args) => {
      if (String(args[0]).startsWith('Index setup for ' + label + ' ')) {
        warnings.push(args[0]);
      } else {
        originalWarn(...args);
      }
    };
  });

  afterEach(function () {
    console.warn = originalWarn;
  });

  it('waits up to 20 seconds by default', function () {
    assert.equal(INDEX_WAIT_MS, 20000);
  });

  it('resolves true once every request has settled', async function () {
    let settled = false;
    const slow = new Promise(resolve => setTimeout(() => { settled = true; resolve(); }, 30));
    const done = await awaitIndexes([slow, Promise.resolve(), undefined], label, 1000);
    assert.equal(done, true);
    assert.equal(settled, true);
    assert.deepEqual(warnings, []);
  });

  it('stops waiting after the limit, with a warning, and does not reject', async function () {
    const never = new Promise(() => { });
    const started = Date.now();
    const done = await awaitIndexes([Promise.resolve(), never], label, 50);
    assert.equal(done, false);
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(warnings, [
      'Index setup for ' + label + ' is still running after 50 ms; continuing start-up while it finishes.'
    ]);
  });
});
