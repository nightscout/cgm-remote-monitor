'use strict';

const crypto = require('node:crypto');
const NotificationCache = require('../utils/notification-cache');

const times = require('../times');
const alarmDirection = require('../alarm-direction');

// A Pushover emergency receipt is a bearer token for the unauthenticated ack
// callback, so logs carry only a short one-way fingerprint, never the receipt.
function receiptId (receipt) {
  return crypto.createHash('sha256').update(String(receipt)).digest('hex').slice(0, 8);
}

function init (env, ctx) {

  function pushnotify () {
    return pushnotify;
  }
  var levels = ctx.levels;
  // Expire owned notification state; do not evict live receipts or dedup markers.
  var receipts = new NotificationCache({ stdTTL: times.hour().secs, checkperiod: times.mins(5).secs });
  var recentlySent = new NotificationCache({ stdTTL: times.mins(15).secs, checkperiod: 20 });

  var closed = false;

  function close () {
    if (closed) return;
    closed = true;
    // Clear retained state and cancel each cache's owned housekeeping timer.
    receipts.flushAll();
    receipts.close();
    recentlySent.flushAll();
    recentlySent.close();
    if (ctx.bus) {
      ctx.bus.removeListener('notification', pushnotify.emitNotification);
      ctx.bus.removeListener('teardown', close);
    }
  }
  if (ctx.bus) ctx.bus.once('teardown', close);

  pushnotify.emitNotification = function emitNotification (notify) {
    if (closed) return;
    if (notify.clear) {
      cancelPushoverNotifications(notify);
      sendMakerAllClear(notify);
      return;
    }

    var key = notify.notifyhash || false;

    if (!key) {
      if (notify.isAnnouncement) {
        //Announcement notifications are sent if they are different from whats been recently sent
        key = notifyToHash(notify);
      } else if (levels.isAlarm(notify.level)) {
        //Alarms can be snoozed
        //for WARN and higher use the plugin name and notification level so that louder alarms aren't triggered too often
        const direction = alarmDirection(notify.eventName);
        key = notify.plugin.name + '_' + notify.level;
        if (direction) key += '_' + direction;
      } else {
        //INFO and lower notifications should be sent as long as they are different from whats been recently sent
        key = notifyToHash(notify);
      }
    }

    notify.key = key;

    if (recentlySent.get(key)) {
      console.info('notify: ' + key + ' has ALREADY been sent');
      return;
    } else if (!env.settings.isAlarmEventEnabled(notify)) {
      console.info('notify: ' + key + ' will NOT be sent, it\'s been disabled');
      return;
    }

    // Deduplication only needs presence; do not clone and retain the full payload.
    recentlySent.set(key, true, 30);

    sendPushoverNotifications(notify, key);
    sendMakerEvent(notify, key);

  };

  pushnotify.pushoverAck = function pushoverAck (response) {
    if (closed) return false;
    if (!response.receipt) { return false; }

    var notify = receipts.get(response.receipt);
    if (notify) {
      console.info('push ack, receipt: ', receiptId(response.receipt), ', notify: ', notify);
      var snoozeMins = env.settings.snoozeFirstMinsForAlarmEvent(notify);
      receipts.del(response.receipt);
      const duration = times.mins(snoozeMins).msecs;
      if (alarmDirection(notify.eventName)) {
        // The receipt may arrive after a change in direction or recovery.
        return ctx.notifications.ackFromClient(notify.level, notify.group, duration, notify.eventName);
      }
      ctx.notifications.ack(notify.level, notify.group, duration, true);
    } else {
      console.info('unable to find notify for pushover ack, receipt: ', receiptId(response.receipt), ', live receipts: ', (receipts.keys() || []).length);
    }

    return !!notify;
  };

  function cancelPushoverNotifications (clear) {
    if (ctx.pushover) {
      var receiptKeys = receipts.keys();

      receiptKeys?.forEach(function eachKey (receipt) {
        const pending = receipts.get(receipt);
        if (!pending || (clear.group && clear.group !== pending.group)) return;
        if (alarmDirection(clear.eventName) && clear.eventName !== pending.eventName) return;
        ctx.pushover.cancelWithReceipt(receipt, function cancelCallback (err) {
          if (closed) return;
          if (err) {
            console.error('error canceling receipt: ' + receiptId(receipt) + ', err: ', err);
          } else {
            console.info('got a receipt cancel response for: ' + receiptId(receipt) + ', removing from cache');
            receipts.del(receipt);
          }
        });
      });
    }
  }

  function sendPushoverNotifications (notify, key) {
    if (ctx.pushover) {
      // Snapshot acknowledgement fields before asynchronous provider responses.
      // The caller may reuse or mutate the notification while a send is pending.
      var receiptNotify = {
        level: notify.level, group: notify.group, eventName: notify.eventName
      };
      ctx.pushover.send(notify, function pushoverCallback (err, result) {
        if (closed) return;
        if (err) {
          console.warn('Unable to send pushover', notify, err);
        } else {
          //result comes back as a string here, so fix it
          result = JSON.parse(result);
          //after successfully sent, increase the TTL
          recentlySent.ttl(key, times.mins(15).secs);

          if (result.receipt) {
            //if this was an emergency alarm, also hold on to the receipt/notify mapping, for later acking
            console.info('storing pushover receipt', receiptId(result.receipt), notify);
            // Acknowledgement/snooze selection needs only these fields. Avoid
            // cloning and retaining message data and the entire plugin graph.
            receipts.set(result.receipt, receiptNotify);
          }
        }
      });
    }
  }

  function sendMakerAllClear (notify) {
    if (ctx.maker) {
      ctx.maker.sendAllClear(notify, function makerCallback (err, result) {
        if (closed) return;
        if (err) {
          console.error('unable to send maker allclear', notify, err);
        } else if (result && result.sent) {
          console.info('sent maker allclear', notify);
        }
      });
    }
  }

  function sendMakerEvent (notify, key) {
    if (!ctx.maker) {
      return;
    }

    var event = {
      name: notify.eventName || notify.plugin.name
      // untranslated level key, so event names (ns-warning, ns-urgent-<name>)
      // are the same whatever the site's LANGUAGE (BF-125)
      , level: levels.toKey(notify.level)
      , value1: notify.title
      , value2: notify.message && '\n' + notify.message
      , isAnnouncement: notify.isAnnouncement
    };
    ctx.maker.sendEvent(event, function makerCallback (err) {
      if (closed) return;
      if (err) {
        console.error('unable to send maker event', event, err);
      } else {
        console.info('sent maker event: ', event);
        recentlySent.ttl(key, times.mins(15).secs);
      }
    });
  }
  function notifyToHash (notify) {
    var hash = crypto.createHash('sha1');
    var info = JSON.stringify({
      title: notify.title,
      message: notify.message
    });
    hash.update(info);
    return hash.digest('hex');
  }

  return pushnotify();
}

module.exports = init;
