'use strict';

// covers: lib/server/internal-api/transport.js, lib/server/serve/internal-listener.js
// The internal transport marks "not ready" only what a restarting api answers
// (no listener, the listener up before the api role has bound, TENANT_WARMING);
// realtime's api client retries those once for authorizeSocket. A refusal is
// unmarked. Actual UDS and loopback HTTP listeners; synthetic tenants only.
// (Realtime's per-tenant startup warm against the api was removed, C5(6).)
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const transport = require('../lib/server/internal-api/transport');
const contracts = require('../lib/server/internal-api/contracts');

const tenantId = i => '7e570000-0000-4000-8000-' + String(i).padStart(12, '0');
const host = tenant => 'tenant-' + tenant.slice(-4) + '.synthetic.example.test';
const body = tenant => ({ host: host(tenant), tenant, namespace: '/', credential: {} });

async function unusedPort () {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function endpoint (kind) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-retry-'));
  fs.chmodSync(directory, 0o700);
  const base = kind === 'uds' ? { socketPath: path.join(directory, 'api.sock') } : { url: 'http://127.0.0.1:' + await unusedPort(), trust: 'network' };
  return { options: { ...base, maxBytes: 4096, timeoutMs: 1000 }, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}
describe('internal transport not-ready marking for a restarting api', function () {
  this.timeout(20000);

  for (const kind of ['uds', 'http']) {
    it('marks not ready only a missing listener, an unbound role and TENANT_WARMING over ' + kind, async function () {
      const e = await endpoint(kind);
      let listener;
      try {
        const client = transport.client(e.options, contracts.socketAuthority);
        await assert.rejects(client.authorizeSocket(body(tenantId(1))), error => error.message === 'SOCKET_IPC_UNAVAILABLE' && error.notReady === true, 'no listener');
        let mode = 'unbound';
        listener = await transport.compose(e.options, [{ service: contracts.socketAuthority, create: () => ({
          async authorizeSocket () {
            if (mode === 'unbound') throw Object.assign(new Error('SOCKET_IPC_NOT_READY'), { code: 'SOCKET_IPC_NOT_READY' });
            if (mode === 'warming') throw Object.assign(new Error('TENANT_WARMING'), { code: 'TENANT_WARMING', retryAfter: 5 });
            if (mode === 'refused') throw Object.assign(new Error('SOCKET_PRIVATE_TENANT_REFUSED'), { code: 'SOCKET_PRIVATE_TENANT_REFUSED' });
            if (mode === 'unavailable') throw Object.assign(new Error('TENANT_UNAVAILABLE'), { code: 'TENANT_UNAVAILABLE' });
            return { denied: true };
          }, async executeSocketMutation () { return { replyArgs: [] }; } }) }]);
        for (const [state, notReady] of [['unbound', true], ['warming', true], ['refused', false], ['unavailable', false]]) {
          mode = state;
          await assert.rejects(client.authorizeSocket(body(tenantId(1))), error => error.message === 'SOCKET_IPC_UNAVAILABLE' && (error.notReady === true) === notReady, state);
        }
        mode = 'ok';
        assert.deepEqual(await client.authorizeSocket(body(tenantId(1))), { denied: true });
      } finally { if (listener) await listener.close(); e.cleanup(); }
    });
  }

  it('answers SOCKET_IPC_NOT_READY from the process listener until the api role binds', async function () {
    const e = await endpoint('uds');
    const internalListener = require('../lib/server/serve/internal-listener');
    let opened;
    try {
      opened = await internalListener.open({ listen: e.options, shutdownTimeoutMs: 1000 },
        [{ id: 'socket-authority', roles: ['api'], tenantScoped: false, bounds: { maxBytes: 4096, timeoutMs: 1000 } }]);
      const client = transport.client(e.options, contracts.socketAuthority);
      await assert.rejects(client.authorizeSocket(body(tenantId(1))), error => error.notReady === true, 'unbound role is not ready');
      opened.bind('api', { 'socket-authority': { create: () => ({ async authorizeSocket () { return { denied: true }; }, async executeSocketMutation () { return { replyArgs: [] }; } }) } });
      assert.deepEqual(await client.authorizeSocket(body(tenantId(1))), { denied: true });
    } finally { if (opened) await opened.close(); e.cleanup(); }
  });

});