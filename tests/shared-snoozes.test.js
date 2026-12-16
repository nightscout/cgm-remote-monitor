'use strict';

const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const levels = require('../lib/levels');
const create = require('../lib/notifications');

describe('Shared client snoozes', function sharedSnoozes () {
  function service (storage) {
    const bus = new EventEmitter();
    const events = [];
    const ctx = {bus, levels, alarmStorage: storage, ddata: {}};
    const settings = {snoozeMinsForAlarmEvent: e => e.level === 2 ? [5, 15] : [5]};
    const n = create({settings, alarm_refresh_timeout_ms: 30}, ctx);
    bus.on('notification', e => events.push(e.clear ? 'clear' : e.eventName || 'other'));
    function run (...alarms) {
      ctx.ddata.lastUpdated = Date.now();
      n.initRequests();
      for (const alarm of alarms) n.requestNotify({
        level: 2, group: 'default', title: 'Fixture', message: 'test', plugin: {name: 'test'}, ...alarm
      });
      return n.process();
    }
    return {bus, events, n, run};
  }
  const high = {eventName: 'high'};
  const low = {eventName: 'low'};
  let storage, a, b, docs, reads;
  beforeEach(function setup () {
    docs = [];
    reads = 0;
    storage = {
      async getSnoozes () { reads++; return docs; }
      , async setSnooze ({record}) { docs.push(record); }
    };
    a = service(storage);
    b = service(storage);
  });

  it('rechecks a warm process after another process acknowledges and clears the active alarm once', async function warmPeer () {
    await a.run(high);
    await b.run(high);
    assert.equal(await a.n.ackFromClient(2, 'default', 60000, 'high'), true);
    await b.run(high);
    await b.run(high);
    assert.deepEqual(b.events, ['high', 'clear']);
    assert.equal(await b.n.ackFromClient(2, 'default', 60000, 'high'), false);
    assert.equal(reads, 3);
    const fresh = service(storage);
    await fresh.run(high);
    assert.deepEqual(fresh.events, []);
  });

  for (const [from, to] of [[high, low], [low, high]]) {
    it('keeps a snoozed ' + from.eventName + ' from hiding ' + to.eventName + ' on a different process', async function oppositeDirection () {
      await a.run(from);
      assert.equal(await a.n.ackFromClient(2, 'default', 60000, to.eventName), false);
      assert.equal(await a.n.ackFromClient(2, 'default', 900001), false);
      assert.equal(docs.length, 0);
      assert.equal(await a.n.ackFromClient(2, 'default', 600000), true);
      await b.run(from, {...to, level: 1});
      assert.deepEqual(b.events, [to.eventName]);
      assert.equal(reads, 2);
    });
  }

  it('covers lower severity only in the same direction and group, and never hides escalation', async function escalation () {
    await a.run(high);
    await a.n.ackFromClient(2, 'default', 600000);
    await b.run({...high, level: 1}, {...high, group: 'other'});
    assert.deepEqual(b.events, ['high']);
    assert.equal(b.n.currentAlarmId({...high, group: 'default'}), undefined);
    await b.run({...low, level: 1});
    await b.n.ackFromClient(1, 'default', 60000);
    await a.run(low);
    assert.deepEqual(a.events, ['high', 'clear', 'low']);
  });

  it('ignores unknown, inconsistent, expired and over-limit rows', async function invalidRows () {
    const now = Date.now();
    const row = {_id: '[2,"default","low"]', snoozeVersion: 1, level: 2, group: 'default', lastAckTime: now, silenceTime: 60000
      , expiresAt: new Date(now + 60000), direction: 'low'};
    docs.push(null, {...row, group: 'other'}, {...row, direction: 'high'},
      {...row, direction: null}, {...row, lastAckTime: now + 10},
      {...row, lastAckTime: now - 70000, expiresAt: new Date(now - 10000)},
      {...row, silenceTime: 900001, expiresAt: new Date(now + 900001)},
      {...row, lastAckTime: now + 70000, expiresAt: new Date(now + 130000)});
    await a.run(low);
    assert.deepEqual(a.events, ['low']);
  });

  it('does no I/O for idle cycles, announcements, recovery clears or automatic snoozes', async function noIO () {
    await a.run();
    await a.run({level: 0, isAnnouncement: true, group: 'Announcement'});
    await a.run();
    assert.equal(reads, 0);
    await a.run(high);
    await a.run();
    assert.equal(reads, 1);
    a.n.initRequests();
    a.n.requestNotify({...low, level: 2, title: 'test', message: 'test', plugin: {}});
    a.n.requestSnooze({level: 2, title: 'test', message: 'test', lengthMills: 60000});
    await a.n.process();
    assert.equal(reads, 1);
    assert.equal(docs.length, 0);
  });

  for (const [name, next] of [
    ['direction change', high]
    , ['severity change', {...low, level: 1}]
    , ['recovery while another group sounds', {...high, group: 'other'}]
  ]) {
    it('rejects obsolete acknowledgements during a pending ' + name, async function obsolete () {
      await a.run(low);
      const read = storage.getSnoozes;
      let finish;
      storage.getSnoozes = () => new Promise(resolve => { finish = resolve; });
      const pending = a.run(next);
      const directed = await a.n.ackFromClient(2, 'default', 60000, 'low');
      const legacy = await a.n.ackFromClient(2, 'default', 60000);
      finish([]);
      await pending;
      storage.getSnoozes = read;
      await b.run(low);
      assert.deepEqual([directed, legacy, docs.length, b.events], [false, false, 0, ['low']]);
    });
  }

  it('keeps an announcement live while another group checks MongoDB', async function announcement () {
    let finish;
    storage.getSnoozes = () => new Promise(resolve => { finish = resolve; });
    const pending = a.run(low, {isAnnouncement: true, group: 'Announcement', level: 0});
    assert.deepEqual(a.events, ['other']);
    finish([]);
    await pending;
    assert.deepEqual(a.events, ['other', 'low']);
    assert.equal(await a.n.ackFromClient(0, 'Announcement', 60000), true);
    assert.equal(docs.length, 0);
  });

  it('gives a new direction its own timeout after an overlapping read', async function newDirection () {
    await a.run(low);
    await a.n.ackFromClient(2, 'default', 60000);
    const now = Date.now;
    let done;
    storage.getSnoozes = () => new Promise(resolve => { done = resolve; });
    try {
      const previous = b.run(high);
      Date.now = () => now() + 31;
      storage.getSnoozes = async () => docs;
      await b.run(low);
      done([]);
      await previous;
      assert.deepEqual(b.events, []);
    } finally {
      Date.now = now;
    }
  });

  it('reads a newly committed snooze even if an older read used its budget', async function overlap () {
    await a.run(low);
    const now = Date.now;
    const read = storage.getSnoozes;
    const old = Promise.withResolvers();
    storage.getSnoozes = () => old.promise;
    try {
      const first = b.run(low);
      Date.now = () => now() + 31;
      await a.n.ackFromClient(2, 'default', 60000);
      storage.getSnoozes = read;
      const second = b.run(low);
      old.resolve([]);
      await Promise.all([first, second]);
      assert.deepEqual(b.events, []);
    } finally {
      Date.now = now;
    }
  });

  it('keeps an overlapping confirmed snooze if the later lookup stalls', async function confirmedHit () {
    await a.run(low);
    await a.n.ackFromClient(2, 'default', 60000);
    const old = Promise.withResolvers();
    storage.getSnoozes = () => old.promise;
    const first = b.run(low);
    storage.getSnoozes = () => new Promise(() => {});
    const second = b.run(low);
    old.resolve(docs);
    await Promise.all([first, second]);
    assert.deepEqual(b.events, []);
  });

  it('discards a stale read after a direction change, recovery or teardown', async function superseded () {
    const pending = [];
    storage.getSnoozes = () => new Promise(resolve => pending.push(resolve));
    const old = a.run(high);
    const latest = a.run(low);
    pending[1]([]);
    await latest;
    pending[0]([]);
    await old;
    assert.deepEqual(a.events, ['low']);
    const next = a.run(low);
    await a.run();
    pending[2]([]);
    await next;
    const last = a.run(high);
    a.bus.emit('teardown');
    pending[3]([]);
    await last;
    assert.deepEqual(a.events, ['low', 'clear']);
  });

  it('checks again when the previous evaluation began before a peer committed', async function freshRead () {
    await a.run(high);
    let finish;
    const read = storage.getSnoozes;
    storage.getSnoozes = () => new Promise(resolve => { finish = resolve; });
    const old = b.run(high);
    await a.n.ackFromClient(2, 'default', 60000);
    storage.getSnoozes = read;
    const next = b.run(high);
    finish([]);
    await Promise.all([old, next]);
    assert.deepEqual(b.events, []);
  });

  it('does not emit after a local acknowledgement during a read', async function localAck () {
    await a.run(high);
    let finish;
    storage.getSnoozes = () => new Promise(resolve => { finish = resolve; });
    const pending = a.run(high);
    await a.n.ackFromClient(2, 'default', 60000);
    finish([]);
    await pending;
    assert.deepEqual(a.events, ['high', 'clear']);
  });

  it('keeps untagged plugin snoozes separate from directional glucose alarms', async function untagged () {
    await a.run({eventName: 'battery'});
    await a.n.ackFromClient(2, 'default', 60000);
    await b.run({eventName: 'battery'});
    await b.run(low);
    assert.deepEqual(b.events, ['low']);
  });

  it('delivers on failure or timeout and ignores late completion', async function failOpen () {
    let finish;
    storage.getSnoozes = () => new Promise(resolve => { finish = resolve; });
    await a.run(high);
    assert.deepEqual(a.events, ['high']);
    finish([]);
    await Promise.resolve();
    assert.deepEqual(a.events, ['high']);
    storage.getSnoozes = async () => { throw new Error('offline'); };
    await b.run(low);
    assert.deepEqual(b.events, ['low']);
  });

  it('waits for the write before reporting success and retains a local snooze on failure', async function persistence () {
    await a.run(high);
    let rejectWrite;
    storage.setSnooze = () => new Promise((resolve, reject) => { rejectWrite = reject; });
    const ack = a.n.ackFromClient(2, 'default', 60000);
    assert.equal(typeof ack.then, 'function');
    rejectWrite(new Error('offline'));
    assert.equal(await ack, null);
    await a.run(high);
    assert.deepEqual(a.events, ['high', 'clear']);
  });
});
