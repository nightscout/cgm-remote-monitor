'use strict';

// Pushover emergency receipts are bearer tokens for the unauthenticated ack
// callback, so they must not reach server logs.
const should = require('should');
const util = require('util');
const levels = require('../lib/levels');

describe('pushover log redaction', function () {
  const RECEIPT = 'rcpt-SECRET-0123456789abcdef';
  const USER = 'userkey-SECRET-abcdef';
  let logs, saved;

  beforeEach(function () {
    logs = [];
    saved = {log: console.log, info: console.info, warn: console.warn, error: console.error};
    const capture = (...a) => logs.push(util.format(...a));
    console.log = console.info = console.warn = console.error = capture;
  });
  afterEach(function () { Object.assign(console, saved); });

  function setup (pushoverApi) {
    const env = {
      settings: { baseURL: 'https://nightscout.test'
        , isAlarmEventEnabled: () => true
        , snoozeFirstMinsForAlarmEvent: () => 5 }
      , extendedSettings: { pushover: { userKey: USER, apiToken: 'tok' } }
      , levels
    };
    const acked = [];
    const ctx = {
      levels
      , notifications: { currentAlarmId () { return 1; }, ackFromClient (...args) { acked.push(args); return true; } }
      , pushover: pushoverApi
    };
    return { env, ctx, acked };
  }

  it('does not log the receipt on store, ack, unknown ack or cancel', async function receiptLogs () {
    const s = setup({
      PRIORITY_NORMAL: 0, PRIORITY_EMERGENCY: 2
      , send: (n, cb) => cb(null, JSON.stringify({ receipt: RECEIPT }))
      , cancelWithReceipt: (r, cb) => { cb(null); }
    });
    const pn = require('../lib/server/pushnotify')(s.env, s.ctx);
    pn.emitNotification({ title: 'Urgent', level: levels.URGENT, group: 'default', eventName: 'x', plugin: { name: 't' } });
    (await pn.pushoverAck({ receipt: 'other-SECRET-receipt-zzz' })).should.equal(false);
    pn.emitNotification({ clear: true });
    await pn.pushoverAck({ receipt: RECEIPT });
    const text = logs.join('\n');
    text.should.not.containEql(RECEIPT);
    text.should.not.containEql('other-SECRET-receipt-zzz');
    text.should.containEql('storing pushover receipt');
    pn.close && pn.close();
  });

  it('does not log the provider result or recipient key', function (done) {
    const env = { settings: { baseURL: 'https://nightscout.test' }
      , extendedSettings: { pushover: { userKey: USER, apiToken: 'tok' } }, levels };
    const Pushover = require('../lib/server/pushover-client');
    const origSend = Pushover.prototype.send;
    Pushover.prototype.send = function (msg, cb) { cb(null, JSON.stringify({ receipt: RECEIPT })); };
    const pushover = require('../lib/plugins/pushover')(env, { levels });
    pushover.sendAPIRequest({ title: 't', user: USER }, function () {
      Pushover.prototype.send = origSend;
      const text = logs.join('\n');
      text.should.not.containEql(RECEIPT);
      text.should.not.containEql(USER);
      text.should.containEql('sent pushover notification');
      done();
    });
  });
});
