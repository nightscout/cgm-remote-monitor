# APIv3: Socket.IO alarm channel

Serve the sample from the Nightscout origin or add the viewer's origin to
[`SOCKET_ALLOWED_ORIGINS`](../../../docs/runtime-upgrade.md#live-browser-connections).
Replace the example server URL with your own. Subscription permissions still apply.

### Complete sample client code
```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="x-ua-compatible" content="ie=edge" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />

    <title>APIv3 Socket.IO sample for alarms</title>

    <link rel="icon" href="images/favicon.png" />
  </head>

  <body>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/socket.io/2.2.0/socket.io.js"></script>

	<script>
      const socket = io('https://nsapiv3.herokuapp.com/alarm');

      socket.on('connect', function () {
        socket.emit('subscribe', { 
          accessToken: 'testadmin-ad3b1f9d7b3f59d5'
        }, function (data) {
          if (data.success) {
            console.log('subscribed for alarms', data.message);
          }
          else {
            console.error(data.message);
          }
        });
      });

      socket.on('announcement', function (data) {
        console.log(data);
      });

      socket.on('alarm', function (data) {
        console.log(data);
      });

      socket.on('urgent_alarm', function (data) {
        console.log(data);
      });

      socket.on('clear_alarm', function (data) {
        console.log(data);
      });
	</script>
  </body>
</html>
```

### Subscription (authorization)
The client must first subscribe to the channel that is exposed at `alarm` namespace, ie the `/alarm` subadress of the base Nightscout's web address (without `/api/v3` subaddress).
```javascript
const socket = io('https://nsapiv3.herokuapp.com/alarm');
```


Subscription is requested by emitting `subscribe` event to the server, while including document with parameter:
* `accessToken`: required valid accessToken of the security subject, which has been prepared in *Admin Tools* of Nightscout. 

```javascript
socket.on('connect', function () {
  socket.emit('subscribe', { 
    accessToken: 'testadmin-ad3b1f9d7b3f59d5'
  }, ...
```


On the server, the subject is identified and authenticated (by the accessToken). Ne special rights are required. 

If the authentication was successful `success` = `true` is set in the response object and the field `message` contains a text response.
In other case `success` = `false` is set in the response object and the field `message` contains an error message.

```javascript
function (data) {
    if (data.success) {
      console.log('subscribed for alarms', data.message);
    }
    else {
      console.error(data.message);
    }
  });
});
```

### Acking alarms and announcements
If the client is successfully subscribed it can ack alarms and announcements by emitting `ack` message.

```javascript
  // Echo the direction from the received glucose alarm.
  socket.emit('ack', level, group, silenceTimeInMilliseconds, eventName);
  // Other alarms and older clients
  socket.emit('ack', level, group, silenceTimeInMilliseconds);
```

Use the level and group of the current alarm. Acknowledgement requires `notifications:*:ack`.
The duration must be a positive whole number of milliseconds up to the longest snooze
configured on the server for that alarm. Omitting it selects 30 minutes or the configured
maximum, whichever is shorter. An urgent glucose snooze also silences warnings in that direction within the group.
A warning snooze allows escalation. A high snooze leaves low alarms enabled and vice versa.

For glucose alarms, send `high` or `low` as the optional fourth argument, before any callback.
The server checks it against the current alarm and rejects a mismatch without sending a clear.
The direction does not identify an individual alarm episode. Legacy clients omitting it acknowledge
the current alarm of the given level and group, so a delayed legacy request can silence an
opposite alarm of the same level. Directional clear events include the corresponding `eventName`.

An optional final callback receives `{ success: true }` or `{ success: false }` from the acknowledgement handler.
Without a callback, a rejected duration, inactive alarm or missing acknowledgement permission
sends `ack_error` to the sender only. The dashboard keeps the local snooze and warns that other
devices may still sound. Automatic recovery from stale data stops the local alarm without
requesting a shared snooze.

With `ALARM_SNOOZE_SHARING=on`, the sender gets success for a shareable alarm
after MongoDB acknowledges the write. An unconfirmed write gives the same
`success: false` or sender-only `ack_error` feedback. The local snooze still
applies. The equivalent HTTP endpoint returns 503 for an unconfirmed write.
Other processes check for the snooze on their next alarm evaluation.

### Receiving events
After the successful subscription the client can start listening to `announcement`, `alarm` , `urgent_alarm` and/or `clear_alarm` events of the socket.


##### announcement

The received object contains similiar json:

```javascript
      {
        "level":0,
        "title":"Announcement",
        "message":"test",
        "plugin":{"name":"treatmentnotify","label":"Treatment Notifications","pluginType":"notification","enabled":true},
        "group":"Announcement",
        "isAnnouncement":true,
        "key":"9ac46ad9a1dcda79dd87dae418fce0e7955c68da"
      }
```


##### alarm, urgent_alarm

The received object contains similiar json:

```javascript
      {
        "level":1,
        "title":"Warning HIGH",
        "message":"BG Now: 5 -0.2 → mmol\/L\nRaw BG: 4.8 mmol\/L Čistý\nBG 15m: 4.8 mmol\/L\nIOB: -0.02U\nCOB: 0g",
        "eventName":"high",
        "plugin":{"name":"simplealarms","label":"Simple Alarms","pluginType":"notification","enabled":true},
        "pushoverSound":"climb",
        "debug":{"lastSGV":5,"thresholds":{"bgHigh":180,"bgTargetTop":75,"bgTargetBottom":72,"bgLow":70}},
        "group":"default",
        "key":"simplealarms_1"
      }
```


##### clear_alarm

Stop the alarm for the specified group. When `eventName` is `high` or `low`, stop only that direction.
A clear with `superseded: true` retires the previous alarm immediately before its replacement.
Handle it even if the replacement is disabled or snoozed on this page. It does not signal recovery
or start a snooze.

Example of a group acknowledgement

```javascript
      {
        "clear":true,
        "title":"All Clear",
        "message":"default - Urgent was ack'd",
        "group":"default"
      }
```