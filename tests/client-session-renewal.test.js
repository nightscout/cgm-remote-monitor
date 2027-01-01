'use strict';

const assert = require('node:assert/strict');
const createRenewal = require('../lib/client/session-renewal');

describe('browser session renewal', function () {
  const session = { token: 'old.signed.session', lat: 1000000, iat: 1000, exp: 29800 };
  const renewed = { token: 'new.signed.session', iat: 29000, exp: 57800, permissionGroups: [[]] };
  let client, requests, prompts, updates, renewal;

  function setup (link) {
    requests = [];
    updates = prompts = 0;
    client = {
      now: 29000000, authorized: session,
      hashauth: {
        tokenauthenticated: true, isAdmin: true, hasWritePermission: true,
        requestAuthentication () { prompts++; }
      }
    };
    renewal = createRenewal(client, link, options => requests.push(options), value => {
      client.authorized = value;
      updates++;
    });
  }

  it('renews once near expiry even with overlapping clock ticks and a JWT in the link', function () {
    setup('another.link.session');
    client.now -= 300000;
    renewal.tick();
    assert.equal(requests.length, 0);
    client.now += 300000;
    renewal.tick();
    renewal.tick();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/api/v2/authorization/request/' + session.token);
    requests[0].success(renewed);
    assert.equal(client.authorized, renewed);
    assert.equal(updates, 1);
    assert.equal(prompts, 0);
  });

  it('drops a rejected session, clears stale permissions and prompts just once without a renewable link', function () {
    for (const link of [undefined, session.token, 'other.signed.token']) {
      setup(link);
      renewal.tick();
      requests[0].error({ status: 401 });
      for (let i = 0; i < 100; i++) {
        client.now += 15000;
        renewal.tick();
      }
      assert.equal(requests.length, 1);
      assert.equal(client.authorized, null);
      assert.equal(client.hashauth.tokenauthenticated, false);
      assert.equal(client.hashauth.hasWritePermission, false);
      assert.equal(client.hashauth.isAdmin, false);
      assert.equal(prompts, 1);
    }
  });

  it('recovers via the original opaque link once and never reuses the refused JWT', function () {
    setup('subject/key');
    renewal.tick();
    requests[0].error({ status: 401 });
    assert.equal(client.authorized, null);
    renewal.tick();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, '/api/v2/authorization/request/subject%2Fkey');
    assert.equal(requests[1].headers['X-NS-Session-Recovery'], '1');
    requests[1].success(renewed);
    assert.equal(client.authorized, renewed);
    assert.equal(client.hashauth.tokenauthenticated, true);
    assert.equal(prompts, 0);
  });

  it('coalesces socket refusals and stops if the link is revoked', function () {
    setup('revoked-link');
    client.now = session.lat;
    renewal.refused(session);
    renewal.refused(session);
    assert.equal(requests.length, 1);
    requests[0].error({ status: 403 });
    client.now = session.exp * 1000;
    renewal.tick();
    assert.equal(requests.length, 1);
    assert.equal(prompts, 1);
  });

  it('ignores a late renewal after socket refusal and avoids a rapid recovery loop', function () {
    setup('subject');
    renewal.tick();
    renewal.refused(session);
    requests[0].success(renewed);
    assert.equal(client.authorized, null);
    requests[1].success(renewed);
    renewal.refused(renewed);
    assert.equal(requests.length, 2);
    assert.equal(prompts, 1);
    assert.equal(client.authorized, null);
  });

  it('backs off transient failures with a bounded delay and accepts a later success', function () {
    setup('subject');
    for (const [i, status] of [0, 503, 429, 502, 500, 0].entries()) {
      renewal.tick();
      assert.equal(requests.length, i + 1);
      assert.ok(requests[i].timeout > 0);
      requests[i].error({ status });
      client.now += Math.min(30000 * 2 ** i, 300000) - 1;
      renewal.tick();
      assert.equal(requests.length, i + 1);
      client.now++;
    }
    renewal.tick();
    requests.at(-1).success(renewed);
    assert.equal(client.authorized, renewed);
    assert.equal(prompts, 0);
  });

  it('ignores stale results and leaves an active human session alone', function () {
    setup('subject');
    renewal.tick();
    client.authorized = renewed;
    requests[0].error({ status: 401 });
    renewal.refused(session);
    assert.equal(client.authorized, renewed);
    assert.equal(requests.length, 1);
    setup('subject');
    renewal.tick();
    client.humanSession = { suppressesLegacy: () => true };
    requests[0].success(renewed);
    renewal.tick();
    renewal.refused(session);
    assert.equal(updates, 0);
    assert.equal(requests.length, 1);
    assert.equal(prompts, 0);
  });
});
