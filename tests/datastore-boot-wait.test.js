'use strict';
// covers: lib/server/serve/datastore-wait.js, lib/server/serve/index.js, lib/cli/commands/multitenant.js
// A role's boot waits for PostgreSQL (maintainer ruling 2026-12-02 (2)): while
// the datastore does not answer, the process stays up and not ready, retrying;
// once it answers, the ordinary start continues. A typed refusal still ends the
// start. The actual serve/index start() with stand-in role boots and the actual
// serve.internal listener.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const wait = require('../lib/server/serve/datastore-wait');

function load (relative, overrides) {
  const file = path.resolve(__dirname, relative), output = { exports: {} };
  const original = Module.createRequire(file);
  vm.runInThisContext('(function(require,module,exports){' + fs.readFileSync(file, 'utf8') + '\n})', { filename: file })(
    name => Object.hasOwn(overrides, name) ? overrides[name] : original(name), output, output.exports);
  return output.exports;
}
async function freePort () {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
const get = (port, pathname) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: pathname }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
const fast = { baseDelayMs: 5, maxDelayMs: 20, log: () => {} };

describe('boot waits for PostgreSQL (ruling 2026-12-02 (2))', function () {
  describe('until', function () {
    it('retries an outage (refused, untyped connect timeout, starting up) and resolves once the datastore answers', async function () {
      const failures = [refused(), new Error('timeout expired'), Object.assign(new Error('starting up'), { code: '57P03', severity: 'FATAL' })];
      const lines = [];
      let calls = 0;
      await wait.until(async () => { calls++; if (failures.length) throw failures.shift(); }, { ...fast, log: (...args) => lines.push(args.join(' ')) });
      assert.equal(calls, 4);
      assert.match(lines.at(-1), /^Datastore answered after \d+ ms, 3 failed attempt\(s\); starting roles$/);
      assert.ok(lines.some(line => /Datastore unreachable at start \(ECONNREFUSED\); not ready, retrying/.test(line)));
    });
    it('a refusal the server types (a password) or a role refusal ends the wait at once', async function () {
      for (const error of [Object.assign(new Error('password'), { code: '28P01', severity: 'FATAL' }),
        Object.assign(new Error('unsafe'), { code: 'PLATFORM_SERVING_IDENTITY_UNSAFE' }), Object.assign(new Error('grant'), { code: '42501', severity: 'ERROR' })]) {
        let calls = 0;
        await assert.rejects(wait.until(async () => { calls++; throw error; }, fast), error);
        assert.equal(calls, 1, error.code);
      }
    });
    it('an abort ends the wait with STARTUP_CANCELLED', async function () {
      const controller = new AbortController();
      const pending = wait.until(async () => { throw refused(); }, { ...fast, baseDelayMs: 1000, maxDelayMs: 1000, signal: controller.signal });
      await delay(20); controller.abort();
      await assert.rejects(pending, { code: 'STARTUP_CANCELLED' });
    });
    it('names the first login of vcpool and admin, which the serving probe does not cover', function () {
      assert.deepEqual(wait.logins(['api', 'evaluator'], {}), []);
      assert.deepEqual(wait.logins(['vcpool', 'admin'], { vcpoolPreview: { secretsConnectionString: 'postgres://v' },
        adminPreview: { provisioning: { connectionString: 'postgres://a' }, migration: { connectionString: 'postgres://a' } } }), ['postgres://v', 'postgres://a']);
    });
  });

  describe('serve start', function () {
    function serve (booted) {
      const standIn = () => { booted.push(Date.now()); return { health: () => ({ storageReady: true, ready: true }), ready: () => true, close: async () => {} }; };
      return load('../lib/server/serve/index.js', {
        './listeners': { resolve: () => [], close: async () => {} },
        './preview-api': { boot: standIn }, './evaluator-preview': { boot: standIn }
      });
    }
    async function begin (probe, extra = {}) {
      const port = await freePort(), booted = [];
      const source = { NS_SERVE_INTERNAL_HOST: '127.0.0.1', NS_SERVE_INTERNAL_PORT: String(port) };
      const starting = serve(booted).start(['api', 'evaluator'], {}, null, source,
        { preview: { writeClock: true }, evaluatorPreview: { namespaces: { checkpoint: 'e' } }, datastoreProbe: probe,
          datastoreWait: fast, ...extra });
      return { port, booted, starting };
    }
    function probe () {
      let admitted = null;
      return { calls: 0, failing: true, get admitted () { return admitted; },
        async probe () { this.calls++; if (this.failing) throw refused(); admitted = { pid: 1 }; },
        async readmit () { return { current: admitted, restarted: false }; }, adopt (current) { admitted = current; } };
    }

    it('stays up and not ready while PostgreSQL is unreachable, then boots the roles once it answers', async function () {
      const p = probe();
      const { port, booted, starting } = await begin(p);
      for (let i = 0; i < 100 && p.calls < 5; i++) await delay(10);
      assert.ok(p.calls >= 5, 'retrying');
      assert.equal(await get(port, '/healthz/live'), 200, 'live while waiting: liveness never restarts it');
      assert.equal(await get(port, '/healthz/ready'), 503, 'not ready while waiting');
      assert.deepEqual(booted, [], 'no role boots before the datastore answers');
      p.failing = false; // PostgreSQL returns
      const started = await starting;
      try {
        assert.equal(booted.length, 2);
        assert.equal(await get(port, '/healthz/ready'), 200);
      } finally { await started.stop(); }
    });

    it('a typed refusal at the probe still ends the start', async function () {
      const typed = { admitted: null, async probe () { throw Object.assign(new Error('password'), { code: '28P01', severity: 'FATAL' }); } };
      const { booted, starting } = await begin(typed);
      await assert.rejects(starting, { code: '28P01' });
      assert.deepEqual(booted, []);
    });

    it('a signal while waiting ends the start with STARTUP_CANCELLED', async function () {
      const controller = new AbortController();
      const { booted, starting } = await begin(probe(), { signal: controller.signal });
      await delay(30); controller.abort();
      await assert.rejects(starting, { code: 'STARTUP_CANCELLED' });
      assert.deepEqual(booted, []);
    });
  });
});
