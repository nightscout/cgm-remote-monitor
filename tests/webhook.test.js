'use strict';

var should = require('should');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSbx(mgdl, mills) {
  return {
    lastSGVMgdl: function () { return mgdl; },
    lastSGVMills: function () { return mills; }
  };
}

// Create a fresh plugin instance for each test so internal state is isolated.
function makePlugin() {
  // Clear the require cache so each call returns a brand-new closure.
  delete require.cache[require.resolve('../lib/plugins/webhook')];
  return require('../lib/plugins/webhook')();
}

// ---------------------------------------------------------------------------
// Startup behaviour
// ---------------------------------------------------------------------------

describe('webhook – startup behaviour', function () {

  it('does not send a webhook for the SGV that is already present at startup', function () {
    var plugin = makePlugin();
    var sent = 0;
    plugin.sendWebhook = function () { sent++; };

    plugin.checkNotifications(makeSbx(120, 1000));
    sent.should.equal(0);
  });

  it('sends a webhook for the first NEW SGV after startup', function (done) {
    var plugin = makePlugin();

    // First call – existing reading, should be skipped.
    plugin.checkNotifications(makeSbx(120, 1000));

    plugin.sendWebhook = function (payload, onSuccess) {
      payload.mills.should.equal(2000);
      onSuccess();
      done();
    };

    // Second call – new reading.
    plugin.checkNotifications(makeSbx(130, 2000));
  });

});

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

describe('webhook – deduplication', function () {

  it('sends only once for the same SGV timestamp', function () {
    var plugin = makePlugin();
    var sent = 0;

    // Initialise (skip startup SGV).
    plugin.checkNotifications(makeSbx(120, 1000));

    plugin.sendWebhook = function (payload, onSuccess) {
      sent++;
      onSuccess();
    };

    plugin.checkNotifications(makeSbx(130, 2000));
    plugin.checkNotifications(makeSbx(130, 2000));
    plugin.checkNotifications(makeSbx(130, 2000));

    sent.should.equal(1);
  });

  it('does not send a second request while one is still in flight', function () {
    var plugin = makePlugin();
    var sent = 0;

    plugin.checkNotifications(makeSbx(120, 1000));

    // Capture onSuccess but do NOT call it yet – request is in flight.
    var pendingSuccess;
    plugin.sendWebhook = function (payload, onSuccess) {
      sent++;
      pendingSuccess = onSuccess;
    };

    plugin.checkNotifications(makeSbx(130, 2000));
    plugin.checkNotifications(makeSbx(130, 2000)); // should be a no-op

    sent.should.equal(1);

    // Resolve the in-flight request.
    pendingSuccess();
  });

});

// ---------------------------------------------------------------------------
// Retry on failure (at-least-once semantics)
// ---------------------------------------------------------------------------

describe('webhook – retry after failure', function () {

  it('retries the same SGV after a failed request', function () {
    var plugin = makePlugin();
    var attempts = 0;

    plugin.checkNotifications(makeSbx(120, 1000));

    plugin.sendWebhook = function (payload, onSuccess, onFailure) {
      attempts++;
      if (attempts === 1) {
        onFailure(); // Simulate a network error on first attempt.
      } else {
        onSuccess();
      }
    };

    plugin.checkNotifications(makeSbx(130, 2000)); // attempt 1 – fails
    plugin.checkNotifications(makeSbx(130, 2000)); // attempt 2 – succeeds
    plugin.checkNotifications(makeSbx(130, 2000)); // attempt 3 – skipped (already sent)

    attempts.should.equal(2);
  });

  it('does not retry after a successful delivery', function () {
    var plugin = makePlugin();
    var attempts = 0;

    plugin.checkNotifications(makeSbx(120, 1000));

    plugin.sendWebhook = function (payload, onSuccess) {
      attempts++;
      onSuccess();
    };

    plugin.checkNotifications(makeSbx(130, 2000));
    plugin.checkNotifications(makeSbx(130, 2000));

    attempts.should.equal(1);
  });

});

// ---------------------------------------------------------------------------
// Payload shape
// ---------------------------------------------------------------------------

describe('webhook – payload', function () {

  it('includes mgdl, mills, iso, and source fields', function (done) {
    var plugin = makePlugin();

    plugin.checkNotifications(makeSbx(120, 1000)); // initialise

    plugin.sendWebhook = function (payload, onSuccess) {
      payload.source.should.equal('nightscout');
      payload.mgdl.should.equal(130);
      payload.mills.should.equal(2000);
      payload.iso.should.equal(new Date(2000).toISOString());
      onSuccess();
      done();
    };

    plugin.checkNotifications(makeSbx(130, 2000));
  });

});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('webhook – edge cases', function () {

  it('does nothing when sbx is null', function () {
    var plugin = makePlugin();
    var sent = 0;
    plugin.sendWebhook = function () { sent++; };
    plugin.checkNotifications(null);
    sent.should.equal(0);
  });

  it('does nothing when mgdl is missing', function () {
    var plugin = makePlugin();
    var sent = 0;
    plugin.sendWebhook = function () { sent++; };
    plugin.checkNotifications(makeSbx(null, 1000));
    sent.should.equal(0);
  });

  it('does nothing when mills is missing', function () {
    var plugin = makePlugin();
    var sent = 0;
    plugin.sendWebhook = function () { sent++; };
    plugin.checkNotifications(makeSbx(120, null));
    sent.should.equal(0);
  });

});

describe('webhook – HTTP delivery', function () {
  it('reports an invalid destination through the failure callback', function () {
    const plugin = require('../lib/plugins/webhook')({
      webhook: { WEBHOOK_PROTOCOL: 'http', WEBHOOK_HOST: 'localhost',
        WEBHOOK_PORT: 'not-a-port', WEBHOOK_PATH: '/notify' }
    });
    let failed = false;
    plugin.sendWebhook({}, () => { throw new Error('unexpected delivery'); }, () => { failed = true; });
    failed.should.be.true();
  });

  it('posts JSON to the configured port with the encoded path and repeated query values', async function () {
    const http = require('node:http');
    const { once } = require('node:events');
    const target = '/notify%2Fsgv?tag=a+b&tag=%2B';
    let received;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        received = { method: req.method, url: req.url, body };
        res.writeHead(204).end();
      });
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const plugin = require('../lib/plugins/webhook')({
        webhook: { WEBHOOK_PROTOCOL: 'http', WEBHOOK_HOST: '127.0.0.1',
          WEBHOOK_PORT: server.address().port, WEBHOOK_PATH: target + '#fragment' }
      });
      const payload = { mgdl: 123 };
      await new Promise((resolve, reject) => plugin.sendWebhook(payload, resolve, reject));
      received.should.eql({ method: 'POST', url: target, body: JSON.stringify(payload) });
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Configuration (BF-48): read by lib/server/env.js, same names and defaults
// ---------------------------------------------------------------------------

describe('webhook – configuration', function () {
  var NAMES = ['WEBHOOK_PROTOCOL', 'WEBHOOK_HOST', 'WEBHOOK_PORT', 'WEBHOOK_PATH'];
  var KEYS = [];
  NAMES.forEach(function (name) {
    KEYS.push(name, name.toLowerCase(), 'CUSTOMCONNSTR_' + name);
  });
  var saved;

  beforeEach(function () {
    saved = {};
    KEYS.forEach(function (key) { saved[key] = process.env[key]; delete process.env[key]; });
  });

  afterEach(function () {
    KEYS.forEach(function (key) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  });

  it('defaults to http://localhost:3000/nightscout', function () {
    var env = require('../lib/server/env')();
    env.webhook.should.eql({
      WEBHOOK_PROTOCOL: 'http', WEBHOOK_HOST: 'localhost', WEBHOOK_PORT: '3000', WEBHOOK_PATH: '/nightscout'
    });
    makePlugin().url.should.equal('http://localhost:3000/nightscout');
  });

  it('reads exactly the four upper-case names, and an empty value takes the default', function () {
    process.env.WEBHOOK_PROTOCOL = 'https';
    process.env.WEBHOOK_HOST = '192.0.2.5';
    process.env.WEBHOOK_PORT = '';
    process.env.webhook_path = '/ignored';
    process.env.CUSTOMCONNSTR_WEBHOOK_PATH = '/ignored-too';
    var env = require('../lib/server/env')();
    env.webhook.should.eql({
      WEBHOOK_PROTOCOL: 'https', WEBHOOK_HOST: '192.0.2.5', WEBHOOK_PORT: '3000', WEBHOOK_PATH: '/nightscout'
    });
  });

  it('takes its address from the plugin context that boot passes', function () {
    process.env.WEBHOOK_HOST = 'not-this-one';
    delete require.cache[require.resolve('../lib/plugins/webhook')];
    var plugin = require('../lib/plugins/webhook')({
      webhook: { WEBHOOK_PROTOCOL: 'https', WEBHOOK_HOST: 'display.local', WEBHOOK_PORT: '443', WEBHOOK_PATH: '/bg' }
    });
    plugin.url.should.equal('https://display.local:443/bg');
  });

  it('is wired from env through boot into the plugin', function () {
    var source = require('fs').readFileSync(require.resolve('../lib/server/bootevent'), 'utf8');
    source.should.match(/webhook: env\.webhook/);
    require('fs').readFileSync(require.resolve('../lib/plugins/webhook'), 'utf8').should.not.match(/process\.env/);
  });
});

describe('webhook – overlapping readings regression', function () {
  const assert = require('node:assert/strict');

  it('serializes different timestamps and never resends the newer successful reading', function () {
    const plugin = makePlugin();
    const sent = [];
    plugin.sendWebhook = (payload, success, failure) => sent.push({ payload, success, failure });
    plugin.checkNotifications(makeSbx(120, 1000));
    plugin.checkNotifications(makeSbx(130, 2000));
    plugin.checkNotifications(makeSbx(140, 3000));
    // Prior code started a second request, allowing the responses to race.
    assert.deepEqual(sent.map(x => x.payload.mills), [2000]);
    sent[0].success();
    plugin.checkNotifications(makeSbx(140, 3000));
    assert.deepEqual(sent.map(x => x.payload.mills), [2000, 3000]);
    sent[1].success();
    plugin.checkNotifications(makeSbx(140, 3000));
    assert.equal(sent.length, 2);
  });

  it('ignores a stale completion from a failed attempt while a retry is pending', function () {
    const plugin = makePlugin();
    const sent = [];
    plugin.sendWebhook = (payload, success, failure) => sent.push({ payload, success, failure });
    plugin.checkNotifications(makeSbx(120, 1000));
    plugin.checkNotifications(makeSbx(130, 2000));
    sent[0].failure();
    plugin.checkNotifications(makeSbx(130, 2000));
    sent[0].failure(); // duplicate error callback from the previous request
    plugin.checkNotifications(makeSbx(130, 2000));
    assert.equal(sent.length, 2);
    sent[1].success();
    plugin.checkNotifications(makeSbx(130, 2000));
    assert.equal(sent.length, 2);
  });

  it('releases the pending request if the transport throws synchronously', function () {
    const plugin = makePlugin();
    let count = 0;
    plugin.sendWebhook = (payload, success) => {
      if (++count === 1) throw new Error('test transport error');
      success();
    };
    plugin.checkNotifications(makeSbx(120, 1000));
    assert.doesNotThrow(() => plugin.checkNotifications(makeSbx(130, 2000)));
    plugin.checkNotifications(makeSbx(130, 2000));
    assert.equal(count, 2);
  });

  it('enforces a wall-clock deadline, even when socket destruction emits no error', function () {
    const http = require('node:http');
    const { EventEmitter } = require('node:events');
    const oldRequest = http.request;
    const oldSetTimeout = global.setTimeout;
    const oldClearTimeout = global.clearTimeout;
    const previous = process.env.WEBHOOK_PROTOCOL;
    process.env.WEBHOOK_PROTOCOL = 'http';
    const plugin = makePlugin();
    if (previous === undefined) delete process.env.WEBHOOK_PROTOCOL;
    else process.env.WEBHOOK_PROTOCOL = previous;
    let deadline, destroyed = 0, failed = 0, cleared = 0;
    const timer = {};
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => {};
    req.destroy = () => destroyed++;
    http.request = () => req;
    global.setTimeout = (callback, delay) => {
      assert.equal(delay, 5000);
      deadline = callback;
      return timer;
    };
    global.clearTimeout = handle => {
      assert.equal(handle, timer);
      cleared++;
    };
    try {
      plugin.sendWebhook({}, () => assert.fail('unexpected success'), () => failed++);
      assert.equal(typeof deadline, 'function');
      deadline();
      req.emit('timeout');
      assert.equal(failed, 1);
      assert.equal(destroyed, 1);
      assert.equal(cleared, 1);
    } finally {
      http.request = oldRequest;
      global.setTimeout = oldSetTimeout;
      global.clearTimeout = oldClearTimeout;
    }
  });

  it('releases the request once when an HTTP response is aborted', function () {
    const http = require('node:http');
    const { EventEmitter } = require('node:events');
    const request = http.request;
    let response, req;
    const previous = process.env.WEBHOOK_PROTOCOL;
    process.env.WEBHOOK_PROTOCOL = 'http';
    const plugin = makePlugin();
    if (previous === undefined) delete process.env.WEBHOOK_PROTOCOL;
    else process.env.WEBHOOK_PROTOCOL = previous;
    let successes = 0, failures = 0;
    http.request = (options, callback) => {
      req = new EventEmitter();
      req.write = () => {};
      req.end = () => {
        response = new EventEmitter();
        callback(response);
      };
      req.destroy = () => {};
      return req;
    };
    try {
      plugin.sendWebhook({}, () => successes++, () => failures++);
      response.emit('aborted');
      req.emit('error', new Error('test connection reset'));
      response.statusCode = 200;
      response.emit('end');
      assert.equal(failures, 1);
      assert.equal(successes, 0);
    } finally {
      http.request = request;
    }
  });
});
