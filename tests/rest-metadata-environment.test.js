'use strict';
const assert = require('node:assert/strict');
const environment = require('../lib/server/tenant-app/environment');
const { forRequest } = require('../lib/server/tenant-app/presentation-environment');
describe('metadata configuration reuse', function () {
  it('reads settings afresh, shares only unchanged metadata configuration and propagates failure', async function () {
    let units = 'mg/dl', calls = 0, failed = false;
    const reader = { async read () { calls++; if (failed) throw Error('reader unavailable'); return { effective: { DISPLAY_UNITS: { value: units } } }; } };
    const env = environment(), metadataState = {};
    const options = { reader, env, tenant: 'a', domains: ['entries'], request: { method: 'GET', path: '/status' }, metadataState };
    const first = await forRequest(options);
    assert.equal(await forRequest(options), first);
    units = 'mmol';
    const next = await forRequest(options);
    assert.notEqual(next, first);
    assert.equal(next.settings.units, 'mmol');
    assert.notEqual(await forRequest({ ...options, metadataState: {} }), next, 'another tenant service has separate configuration');
    assert.notEqual(await forRequest({ ...options, metadataState: undefined }), next, 'derived contexts remain private');
    failed = true;
    await assert.rejects(forRequest(options), /reader unavailable/);
    assert.equal(calls, 6);
  });
});

// A tenant resolves client addresses with the deployment's TRUST_PROXY and
// TRUST_PROXY_CLIENT_HEADER, as a single site does with its own.
describe('tenant environment: deployment client-address settings', function () {
  const saved = { proxy: process.env.TRUST_PROXY, header: process.env.TRUST_PROXY_CLIENT_HEADER };
  after(function () {
    for (const [name, value] of [['TRUST_PROXY', saved.proxy], ['TRUST_PROXY_CLIENT_HEADER', saved.header]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  it('carries TRUST_PROXY and TRUST_PROXY_CLIENT_HEADER into both constructors', function () {
    process.env.TRUST_PROXY = 'private';
    process.env.TRUST_PROXY_CLIENT_HEADER = 'fly-client-ip';
    for (const env of [environment(), environment.fromDocument({})]) {
      assert.strictEqual(env.trustProxy, 'private');
      assert.strictEqual(env.trustProxyClientHeader, 'fly-client-ip');
      const resolve = require('../lib/server/client-ip').clientIPFor(env);
      assert.strictEqual(resolve({ socket: { remoteAddress: '10.0.0.2' }, headers: { 'fly-client-ip': '198.51.100.4' } }), '198.51.100.4');
    }
  });
});
