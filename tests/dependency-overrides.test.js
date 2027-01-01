'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRequire } = require('module');
const semver = require('semver');
const lock = require('../package-lock.json');
const root = path.resolve(__dirname, '..');

// package.json `overrides` win over every declared range, so an override
// value inside an advisory range is invisible to `npm audit fix` (BF-147).
// These pin the resolved copies, not the override text, so a lockfile that
// drifts back below the fix fails here.
function resolvedFrom (parent, name) {
  const parentRequire = createRequire(require.resolve(parent + '/package.json'));
  return parentRequire(name + '/package.json').version;
}

describe('overridden dependency versions', function () {
  // NYC's test-exclude uses both glob and minimatch. A successful coverage
  // command alone cannot tell us whether the right files were instrumented.
  it('keeps NYC file selection consistent for sync and async discovery', async function checkCoverageFiles () {
    const fromNyc = createRequire(require.resolve('nyc/package.json'));
    const TestExclude = fromNyc('test-exclude');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nightscout-coverage-'));
    try {
      for (const file of ['lib/main.js', 'lib/sub/extra.js', 'lib/sub/data.json', 'lib/node_modules/pkg/index.js', 'tests/test.js']) {
        const target = path.join(cwd, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '');
      }
      const selector = new TestExclude({ ...require('../.nycrc.json'), cwd });
      const expected = ['lib/main.js', 'lib/sub/extra.js'];
      assert.deepStrictEqual(selector.globSync().sort(), expected);
      assert.deepStrictEqual((await selector.glob()).sort(), expected);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  const ajvConsumers = ['har-validator', 'style-loader/node_modules/schema-utils', 'eslint'];

  ajvConsumers.forEach(function (parent) {
    it('resolves ajv 6 at or above 6.14.0 for ' + parent, function () {
      let version;
      try {
        version = resolvedFrom(parent, 'ajv');
      } catch (err) {
        if (err.code === 'MODULE_NOT_FOUND') this.skip();
        throw err;
      }
      if (semver.major(version) !== 6) this.skip();
      assert.ok(semver.gte(version, '6.14.0'), parent + ' resolves ajv ' + version);
    });
  });

  // request (with its form-data) and minimed-connect-to-nightscout came in only through
  // the legacy Dexcom and MiniMed bridges, which this release removes. The form-data
  // override guarded request's copy; with request gone there is nothing left to pin.
  ['request', 'share2nightscout-bridge', 'minimed-connect-to-nightscout'].forEach(function (name) {
    it('locks no copy of ' + name + ' (the legacy bridges are removed)', function () {
      const copies = Object.keys(lock.packages)
        .filter(packagePath => packagePath === 'node_modules/' + name || packagePath.endsWith('/node_modules/' + name));
      assert.deepStrictEqual(copies, []);
    });
  });
});

// Floors for the advisories published after 2026-09-27 (BF-153). Each locked
// copy is read from the installed tree; a major with no floor is a separate
// line (nightscout-connect's axios 1.x) and is not checked here.
describe('advisory floors in the installed tree', function () {
  const floors = {
    'ip-address': { 10: '10.7.5' },
    'fast-uri': { 3: '3.1.9' },
    // EXPECTATION CHANGED at the cut 5 merge: the modernization branch moves
    // axios to 1.x and Express 5 brings body-parser 2.x, so the 0.x and 1.x
    // copies these floors named are gone. axios 1.x is floored at 1.23.0, the
    // version the nightscout-connect override holds; body-parser 2.x at
    // 2.4.0, the first 2.x that survives tests/fixtures/http-middleware-probe.js
    // (2.3.0 crashes it, as 1.20.8 did).
    'axios': { 1: '1.23.0' },
    'domutils': { 4: '4.1.0' },
    'dompurify': { 3: '3.5.0' },
    'mongodb': { 7: '7.9.0' },
    'engine.io': { 6: '6.6.13' },
    'socket.io-adapter': { 2: '2.5.9' },
    'ws': { 8: '8.23.4' },
    'node-forge': { 1: '1.5.0' },
    'terser': { 5: '5.51.4' },
    'cross-spawn': { 7: '7.1.2' },
    'glob': { 14: '14.0.6' },
    'minimatch': { 11: '11.0.8' },
    'webpack-dev-middleware': { 8: '8.3.0' },
    'body-parser': { 2: '2.4.0' },
    'compression': { 1: '1.8.2' },
    'sanitize-html': { 2: '2.19.0' },
    'moment': { 2: '2.31.0' },
    'follow-redirects': { 1: '1.16.3' },
    'qs': { 6: '6.17.2' },
    'source-map-js': { 1: '1.2.2' },
    'serialize-javascript': { 7: '7.1.4' },
    'csv-parse': { 7: '7.0.3' }
    // EXPECTATION CHANGED at the cut 5 merge: uuid 11.x came in only through
    // istanbul-lib-processinfo 3.0.0. The modernization branch's transitive
    // refresh takes 3.0.1, which no longer depends on uuid, so no uuid copy is
    // locked and there is nothing left to floor.
  };

  Object.keys(floors).forEach(function (name) {
    const copies = Object.entries(lock.packages)
      .filter(([packagePath]) => packagePath === 'node_modules/' + name || packagePath.endsWith('/node_modules/' + name));

    it('finds a locked ' + name + ' copy on every floored major', function () {
      const majors = copies.map(([, entry]) => String(semver.major(entry.version)));
      Object.keys(floors[name]).forEach(major => assert.ok(majors.includes(major), name + ' ' + major + '.x not locked'));
    });

    copies.forEach(function ([packagePath, entry]) {
      it('installs ' + packagePath + ' at or above its floor', function () {
        // Read the file directly: some of these packages do not export package.json.
        // The path comes only from the committed lockfile.
        // eslint-disable-next-line security/detect-non-literal-fs-filename
        const installed = JSON.parse(fs.readFileSync(path.join(root, packagePath, 'package.json'), 'utf8'));
        assert.strictEqual(installed.version, entry.version, packagePath + ' does not match the lockfile');
        const floor = floors[name][semver.major(installed.version)];
        // Nested tool dependencies must not reintroduce the old matching libraries.
        if (name === 'glob' || name === 'minimatch') {
          assert.ok(floor && entry.dev, packagePath + ' must be a reviewed development-only major');
        }
        if (!floor) this.skip();
        assert.ok(semver.gte(installed.version, floor), packagePath + ' installs ' + installed.version + ', below ' + floor);
      });
    });
  });

  describe('ip-address as loaded by the MongoDB driver\'s SOCKS client', function () {
    const socksRequire = createRequire(createRequire(require.resolve('mongodb')).resolve('socks'));
    const { Address4, Address6 } = socksRequire('ip-address');

    it('does not place an address inside a subnet of the other family', function () {
      assert.strictEqual(new Address6('::1').isInSubnet(new Address4('0.0.0.0/0')), false);
      assert.strictEqual(new Address4('192.0.2.1').isInSubnet(new Address6('::/0')), false);
      assert.strictEqual(new Address4('192.0.2.1').isInSubnet(new Address4('192.0.2.0/24')), true);
    });

    it('bounds the parse diagnostic for a long invalid IPv6 string', function () {
      let error;
      try {
        new Address6('1:'.repeat(20000) + 'x');
      } catch (err) {
        error = err;
      }
      assert.ok(error, 'long invalid input was accepted');
      assert.ok(String(error.parseMessage || error.message).length < 1000,
        'diagnostic is ' + String(error.parseMessage || error.message).length + ' characters');
    });
  });

  // IMPORT_CONFIG (lib/server/bootevent.js) loads axios 0.x.
  [['the server', require.resolve('../lib/server/bootevent')]]
    .forEach(function ([label, from]) {
      it('keeps the request method when Object.prototype.method is set, for axios loaded by ' + label, async function () {
        const axios = createRequire(from)('axios');
        const adapter = config => Promise.resolve({ data: null, status: 200, statusText: 'OK', headers: {}, config, request: {} });
        Object.prototype.method = 'delete'; // eslint-disable-line no-extend-native
        try {
          const response = await axios({ url: 'http://127.0.0.1:9/settings', adapter });
          assert.strictEqual(response.config.method, 'get');
        } finally {
          delete Object.prototype.method;
        }
      });
    });
});
