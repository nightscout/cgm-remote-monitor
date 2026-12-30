//'use strict';

const net = require('node:net');
const tls = require('node:tls');

const APNS_DEADLINE_MS = 8000;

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

    const apn = require('@parse/node-apn');
    let notification = new apn.Notification();
    notification.alert = alert;
    notification.topic = loopSettings.bundleIdentifier;
    notification.contentAvailable = 1;
    notification.payload = payload;
    notification.interruptionLevel = "time-sensitive"

    // A remote command can dose insulin. Disable the provider's default retries
    // and retain its socket so a stalled connection can be closed at the deadline.
    let socket;
    let connected;
    let finished = false;
    const provider = new apn.Provider({ ...options, connectionRetryLimit: 0, createConnection: connectOnce });

    function connectOnce (authority, tlsOptions) {
      if (finished || socket) throw new Error('One APNs connection per command');
      const host = authority.hostname;
      connected = false;
      socket = tls.connect(Number(authority.port) || 443, host, {
        ...tlsOptions,
        createConnection: undefined,
        ALPNProtocols: ['h2'],
        ...(tlsOptions.servername || net.isIP(host) ? {} : { servername: host })
      });
      socket.once('secureConnect', () => { connected = true; });
      return socket;
    }

    async function deliver () {
      let timer;
      try {
        const delivery = provider.send(notification, [loopSettings.deviceToken]);
        const deadline = new Promise(resolve => {
          timer = setTimeout(() => resolve(), APNS_DEADLINE_MS);
        });
        const response = await Promise.race([delivery, deadline]);
        if (response && response.sent && response.sent.length > 0) return;

        const failure = response && response.failed && response.failed[0];
        const outcome = outcomeOf(failure, connected);
        console.error(outcome, failure || response || 'APNs delivery deadline elapsed');
        return outcome;
      } catch (error) {
        console.error('Unexpected error during APNs delivery:', error);
        return outcomeOf(undefined, connected);
      } finally {
        finished = true;
        clearTimeout(timer);
        provider.shutdown();
        if (socket) socket.destroy();
      }
    }

    deliver().then(completion);

  };

  return loop();
}

function outcomeOf (failure, connected) {
  const { status, response, error } = failure || {};
  // The SDK reports an expired provider token and an internal server error as
  // errors without a response body. Only a refusal can rule out delivery.
  const reason = response?.reason || (status === 403 && error && 'ExpiredProviderToken');
  if (reason && ((status >= 400 && status < 500) || status === 503)) return 'APNs delivery failed: ' + reason;
  if (connected === false) return 'APNs delivery failed: not connected';
  if (status === 500 && error) return 'APNs delivery unconfirmed: InternalServerError';
  return 'APNs delivery unconfirmed';
}

module.exports = init;
