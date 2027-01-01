'use strict';

// lib/human-session/socket.js deliver: the per-socket order and logging every
// human socket delivery shares (data, storage and alarm sockets). The session
// check is a stand-in whose answers arrive in an order the test chooses.
const assert = require('node:assert/strict');
const { deliver } = require('../lib/human-session/socket');

describe('human socket delivery order and logging', function () {
  function setup (delays) {
    let call = 0;
    const ctx = { humanSessions: { authenticate: () => {
      const delay = delays[call++] ?? 0;
      if (delay === 'refuse') return Promise.reject(Object.assign(new Error('HUMAN_SESSION_REFUSED'), { code: 'HUMAN_SESSION_REFUSED' }));
      return new Promise(resolve => setTimeout(() => resolve({ actor: { allows: () => true } }), delay));
    } } };
    const socket = { id: 'synthetic-socket', request: { headers: {}, rawHeaders: [] }, emitted: [] };
    return { ctx, socket, selected: { token: 'synthetic', cookie: true } };
  }

  it('emits in emission order although a later check answers first', async function () {
    const { ctx, socket, selected } = setup([40, 0, 20, 0]);
    const sent = ['urgent_alarm', 'clear_alarm', 'urgent_alarm', 'clear_alarm'].map(event =>
      deliver(ctx, socket, selected, { event, allowed: access => access.read, emit: () => socket.emitted.push(event) }));
    await Promise.all(sent);
    assert.deepEqual(socket.emitted, ['urgent_alarm', 'clear_alarm', 'urgent_alarm', 'clear_alarm']);
  });

  it('logs an event withheld for a refused session or a missing permission, and keeps delivering later ones', async function () {
    const { ctx, socket, selected } = setup(['refuse', 0, 0]);
    const warn = console.warn, lines = [];
    console.warn = (...args) => { lines.push(args.join(' ')); };
    try {
      await deliver(ctx, socket, selected, { event: 'first', allowed: () => true, emit: () => socket.emitted.push('first') });
      await deliver(ctx, socket, selected, { event: 'second', allowed: () => false, emit: () => socket.emitted.push('second') });
      await deliver(ctx, socket, selected, { event: 'third', allowed: () => true, emit: () => socket.emitted.push('third') });
    } finally { console.warn = warn; }
    assert.deepEqual(socket.emitted, ['third']);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /synthetic-socket first HUMAN_SESSION_REFUSED/);
    assert.match(lines[1], /synthetic-socket second not permitted/);
  });
});
