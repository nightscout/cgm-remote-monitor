//'use strict';

function init (env, ctx) {

  function loop () {
    return loop;
  }

  loop.sendNotification = function sendNotification (data, remoteAddress, completion) {

    // console.info("JAP");
    // console.info(data);

    if (env.extendedSettings.loop.apnsKey === undefined || env.extendedSettings.loop.apnsKey.length == 0) {
      completion("Loop notification failed: LOOP_APNS_KEY not set.");
      return;
    }

    if (env.extendedSettings.loop.apnsKeyId === undefined || env.extendedSettings.loop.apnsKeyId.length == 0) {
      completion("Loop notification failed: LOOP_APNS_KEY_ID not set.");
      return;
    }

    if (env.extendedSettings.loop.developerTeamId === undefined || env.extendedSettings.loop.developerTeamId.length != 10) {
      completion("Loop notification failed: LOOP_DEVELOPER_TEAM_ID not set.");
      return;
    }

    if (ctx.ddata.profiles === undefined || ctx.ddata.profiles.length < 1 || ctx.ddata.profiles[0].loopSettings === undefined) {
      completion("Loop notification failed: Could not find loopSettings in profile.");
      return;
    }

    let profile = ctx.ddata.profiles[0];
    let loopSettings = profile.loopSettings;

    if (loopSettings.deviceToken === undefined) {
      completion("Loop notification failed: Could not find deviceToken in loopSettings.");
      return;
    }

    if (loopSettings.bundleIdentifier === undefined) {
      completion("Loop notification failed: Could not find bundleIdentifier in loopSettings.");
      return;
    }

    var options = {
      token: {
        key: env.extendedSettings.loop.apnsKey
        , keyId: env.extendedSettings.loop.apnsKeyId
        , teamId: env.extendedSettings.loop.developerTeamId
      },
      // Profile's isAPNSProduction is the source of truth; env var is the fallback.
      production: profile.isAPNSProduction !== undefined
        ? profile.isAPNSProduction
        : env.extendedSettings.loop.pushServerEnvironment === "production"
    };

    var payload = {
      'remote-address': remoteAddress,
      'notes': data.notes,
      'entered-by': data.enteredBy
    };
    var alert;
    if (data.eventType === 'Temporary Override Cancel') {
      payload["cancel-temporary-override"] = "true";
      alert = "Cancel Temporary Override";
    } else if (data.eventType === 'Temporary Override') {
      payload["override-name"] = data.reason;
      if (data.duration !== undefined && parseInt(data.duration) > 0) {
        payload["override-duration-minutes"] = parseInt(data.duration);
      }
      alert = data.reasonDisplay + " Temporary Override";
    } else if (data.eventType === 'Remote Carbs Entry') {
      payload["carbs-entry"] = parseFloat(data.remoteCarbs);
      if(payload["carbs-entry"] > 0.0 ) {
         payload["absorption-time"] = 3.0;
         if (data.remoteAbsorption !== undefined && parseFloat(data.remoteAbsorption) > 0.0) {
           payload["absorption-time"] = parseFloat(data.remoteAbsorption);
         }
         if (data.otp !== undefined && data.otp.length > 0) {
            payload["otp"] = ""+data.otp
         }
        if (data.created_at !== undefined) {
          payload['start-time'] = data.created_at;
        }
         alert  = "Remote Carbs Entry: "+payload["carbs-entry"]+" grams\n";
         alert += "Absorption Time: "+payload["absorption-time"]+" hours";
      } else {
         completion("Loop remote carbs failed. Incorrect carbs entry: ", data.remoteCarbs);
         return;
      }

   } else if (data.eventType === 'Remote Bolus Entry') {
      payload["bolus-entry"] = parseFloat(data.remoteBolus);
      if(payload["bolus-entry"] > 0.0 ) {
         alert  = "Remote Bolus Entry: "+payload["bolus-entry"]+" U\n";
         if (data.otp !== undefined && data.otp.length > 0) {
            payload["otp"] = ""+data.otp
         }
      } else {
         completion("Loop remote bolus failed. Incorrect bolus entry: ", data.remoteBolus);
         return;
      }
    } else {
      completion("Loop notification failed: Unhandled event type:", data.eventType);
      return;
    }

    if (data.notes !== undefined && data.notes.length > 0) {
      alert += " - " + data.notes
    }

    if (data.enteredBy !== undefined && data.enteredBy.length > 0) {
      alert += " - " + data.enteredBy
    }

    // Track time notification was sent
    let now = new Date()
    payload['sent-at'] = now.toISOString();

    // Expire after 5 minutes.
    let expiration = new Date(now.getTime() + 5 * 60 * 1000)
    payload['expiration'] = expiration.toISOString();

    // Load and open the provider only for a validated notification.
    const apn = require('@parse/node-apn');
    const net = require('node:net');
    const tls = require('node:tls');
    let notification = new apn.Notification();
    notification.alert = alert;
    notification.topic = loopSettings.bundleIdentifier;
    notification.contentAvailable = 1;
    notification.payload = payload;
    notification.interruptionLevel = "time-sensitive"

    // A provider holds its own HTTP/2 connection to APNs, kept open with a
    // heartbeat until shutdown() is called, so close it once this one send settles.
    // A remote command can dose insulin, so it is sent once: the library would
    // send it again after a transient APNs error.
    let socket, connected, timer;
    const provider = new apn.Provider({ ...options, connectionRetryLimit: 0, createConnection: connectOnce });
    // As node:http2 connects by default, but with the socket in hand: until its TLS
    // handshake completes, no part of the command has left this process.
    function connectOnce (authority, given) {
      if (socket) throw new Error('One APNs connection per command');
      const host = authority.hostname;
      connected = false;
      socket = tls.connect(Number(authority.port) || 443, host, { ...given, createConnection: undefined, ALPNProtocols: ['h2'],
        ...(given.servername || net.isIP(host) ? {} : { servername: host }) });
      socket.once('secureConnect', () => { connected = true; });
      socket.on('error', () => {});
      return socket;
    }
    let delivery;
    try {
      delivery = provider.send(notification, [loopSettings.deviceToken]);
    } catch (error) {
      provider.shutdown();
      throw error;
    }
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ failed: [{ error: new Error('No APNs outcome in ' + DEADLINE_MS + ' ms') }] }), DEADLINE_MS);
    });
    Promise.race([delivery, deadline]).then((response) => {
      if (response.sent && response.sent.length > 0) {
        completion();
      } else {
        console.log("APNs delivery failed:", response.failed);

        // Check if response.failed and response.failed[0] are defined
        if (response.failed && response.failed.length > 0) {
          const failedResponse = response.failed[0];

          // Provide detailed debugging information
          const errorMessage = outcomeOf(failedResponse, connected);
          console.error(errorMessage, failedResponse);
          completion(errorMessage);
        } else {
          // Handle the case where response.failed is undefined or empty
          const errorMessage = 'APNs delivery unconfirmed';
          console.error(errorMessage, response);
          completion(errorMessage);
        }
      }
    }).catch((error) => {
      // Catch any other unexpected errors
      console.error('Unexpected error during APNs delivery:', error);
      completion(`APNs delivery failed: ${error.message || 'Unknown error'}`);
    }).finally(() => {
      clearTimeout(timer);
      provider.shutdown();
      // shutdown() waits for APNs to close; nothing may be sent after the answer.
      if (socket) socket.destroy();
    });

  };

  return loop();
}

// Bounds the whole exchange with APNs. The library gives up after 5 s without
// data, but can wait without a limit for a connection to close. The clients wait
// far longer, so the caregiver reads this answer and not a client's timeout.
const DEADLINE_MS = 8000;

// What is known about a command APNs did not accept. "Failed" invites the
// caregiver to send it again, so it is said only when Loop cannot have received
// it: APNs refused it (4xx or 503, with a reason), or no secure connection to
// APNs was completed. The library reports an expired provider token and an
// internal server error as an error without a response.
// lib/api2/loop-notification-errors.js holds the text a caregiver reads.
function outcomeOf ({ status, response, error }, connected) {
  const reason = status === 403 && error ? 'ExpiredProviderToken' : response && response.reason;
  if (reason && ((status >= 400 && status < 500) || status === 503)) return 'APNs delivery failed: ' + reason;
  if (connected === false) return 'APNs delivery failed: not connected';
  return 'APNs delivery unconfirmed' + (status === 500 && error ? ': InternalServerError' : '');
}

module.exports = init;
