'use strict';

const path = require('node:path');
const fs = require('node:fs');
const {reporters} = require('mocha');
const {isBackendPending} = require('../tests/support/backends');
const {isOptInPending} = require('../tests/support/opt-in');
const root = path.resolve(__dirname, '..');
const support = new Set(['tests/00_production-safety.test.js', 'tests/XX_clean.test.js']);

// Mocha's --fail-zero counts pending tests and support tests. Track completed
// test bodies per selected file, including events relayed from parallel workers.
// This complements, rather than replaces, the reporter's normal failure count.
class ExecutionReporter extends reporters.Spec {
  constructor(runner, options) {
    super(runner, options);
    const primary = process.env.NS_TEST_ISOLATED_FILE && path.resolve(root, process.env.NS_TEST_ISOLATED_FILE);
    const result = {passes: 0, failures: 0, pending: 0, failingTests: [], supportFailures: []};
    const selected = test => !primary || (test.file && path.resolve(test.file) === primary);
    const expected = new Set((options.files || []).map(file => path.resolve(file)));
    const executed = new Set();
    runner.on('pass', test => { if (selected(test)) result.passes++; if (test.file) executed.add(path.resolve(test.file)); });
    runner.on('fail', (test, error) => {
      if (selected(test)) result.failures++;
      if (test.type === 'test' && test.file) executed.add(path.resolve(test.file));
      const failure = {name: test.fullTitle(), message: error && error.message};
      (selected(test) ? result.failingTests : result.supportFailures).push(failure);
    });
    // Backend exclusions and disabled opt-in labs report registered tests as
    // pending with their reason. Ordinary skipped tests still fail accounting.
    runner.on('pending', test => {
      if (selected(test)) result.pending++;
      if (test.file && (isBackendPending(test) || isOptInPending(test))) executed.add(path.resolve(test.file));
    });
    this.done = (failures, done) => {
      let missing = 0, intended = 0;
      for (const file of expected) {
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (support.has(relative)) continue;
        // This probe uses POSIX signals and intentionally skips Windows.
        if (process.platform === 'win32' && relative === 'tests/development-watch.test.js') {
          console.error('TEST_EXECUTION: unsupported on Windows: ' + relative);
          continue;
        }
        intended++;
        if (!executed.has(file)) {
          console.error('TEST_EXECUTION: no test body completed in ' + relative);
          missing++;
        }
      }
      if (!intended) {
        console.error('TEST_EXECUTION: no intended test files (support tests do not count)');
        missing++;
      }
      if (process.env.NS_TEST_EXECUTION_JSON) {
        result.executionFailures = missing;
        fs.writeFileSync(process.env.NS_TEST_EXECUTION_JSON, JSON.stringify(result) + '\n');
      }
      done(failures + missing);
    };
  }
}
module.exports = ExecutionReporter;
