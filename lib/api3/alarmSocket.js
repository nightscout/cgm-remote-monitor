'use strict';

const apiConst = require('./const');
const { clientIPFor } = require('../server/client-ip');
const humanSocket = require('../human-session/socket');
const { logPrefix } = require('../server/log-colors');

/**
 * Socket.IO broadcaster of alarm and annoucements
 */
function AlarmSocket (app, env, ctx) {
  const getRemoteIP = clientIPFor(env);

  const self = this;
  const humanSockets = new Map();
  const humanAckHandlers = new WeakMap();

  var levels = ctx.levels;

  const LOG = logPrefix('ALARM SOCKET: ', 'green')
    , LOG_ERROR = logPrefix('ALARM SOCKET: ', 'magenta')
    , NAMESPACE = '/alarm'
    // Sockets entitled to receive alarms. Notifications go here, not to the
    // whole namespace. Mirrors 'DataReceivers' in lib/server/websocket.js,
    // which gates the main namespace on the same permission.
    , ROOM = 'AlarmReceivers'
    ;


  /**
   * Decide whether this socket may receive alarms, and put it in (or take it
   * out of) the delivery room accordingly.
   *
   * Called once at connection time with the deployment's anonymous default
   * role, and again on every subscribe — so re-subscribing after the client's
   * credentials change, in either direction, is what updates membership.
   *
   * @param {Object} socket
   * @param {Array} shiros resolved permissions for this socket
   * @returns {Boolean} whether the socket may read
   */
  function applyReadEntitlement (socket, shiros) {
    const canRead = ctx.authorization.checkMultiple('api:*:read', shiros);

    if (canRead) {
      socket.join(ROOM);
    } else {
      socket.leave(ROOM);
    }

    return canRead;
  }


  /**
   * The one `ack` listener a socket has. It is registered on the
   * socket's first successful subscribe and never again, and it acts on the
   * credential of the socket's latest subscribe, resolved at the ack
   * (ctx.authorization.recheck), as the HTTP ack resolves at each request:
   * a revoked subject, a stripped role, an expired JWT or a later failed
   * subscribe can no longer silence alarms from a socket that stays open.
   */
  const ackCredentials = new WeakMap();

  function admitAck (socket, credential) {
    const listening = ackCredentials.has(socket);
    ackCredentials.set(socket, credential);
    if (listening) return;
    socket.on('ack', async function onAck (level, group, silenceTime, eventName, reply) {
      if (typeof eventName === 'function') {
        reply = eventName;
        eventName = undefined;
      }
      if (typeof silenceTime === 'function') {
        reply = silenceTime;
        silenceTime = undefined;
      }
      const held = ackCredentials.get(socket);
      const current = held ? ctx.authorization.recheck(held) : null;
      const permitted = !!current && ctx.authorization.checkMultiple('notifications:*:ack', current.shiros);
      if (!permitted) {
        console.log(`${LOG_ERROR} ack refused, subject lacks notifications:*:ack`);
      }
      // Report a local-only snooze to the sender even if permission changed
      // after subscribe. Never touch the alarm state on a permission refusal.
      const success = permitted && (await ctx.notifications.ackFromClient(level, group, silenceTime, eventName)) === true;
      if (typeof reply === 'function') reply({ success });
      else if (!success) socket.emit('ack_error', { success: false });
    });
  }

  // A failed subscribe leaves the listener in place with nothing to act on.
  function refuseAck (socket) {
    if (ackCredentials.has(socket)) ackCredentials.set(socket, null);
  }

  // A subscribed socket stays in the delivery room only while its credential
  // still reads; lib/server/socket-authority.js closes its transport when not.
  function readsAlarms (shiros) {
    return ctx.authorization.checkMultiple('api:*:read', shiros);
  }

  function admitted (socket, credential, shiros) {
    const read = applyReadEntitlement(socket, shiros);
    if (read) {
      self.authority.track(socket, credential, readsAlarms);
    } else {
      self.authority.untrack(socket);
    }
    admitAck(socket, credential);
    return read;
  }


  /**
   * Whether a web `subscribe` message carries any credential. Absent, null and
   * empty values do not count; neither does the string 'null', which
   * `resolve` already treats as no secret. `token` and `accessToken` are
   * counted even though this path does not read them, so that a message
   * carrying one is never answered as anonymous without the wait.
   *
   * @param {Object} message
   * @returns {Boolean}
   */
  function presentsCredential (message) {
    return ['secret', 'jwtToken', 'token', 'accessToken'].some(function carries (field) {
      const value = message[field];
      return Boolean(value) && value !== 'null';
    });
  }


  /**
   * Initialize socket namespace and bind the events
   * @param {Object} io Socket.IO object to multiplex namespaces
   */
  self.init = function init (io, authority) {
    self.io = io;
    self.authority = authority;

    self.namespace = io.of(NAMESPACE);
    self.namespace.on('connection', function onConnected (socket) {

      const remoteIP = getRemoteIP(socket.request);
      console.log(LOG + 'Connection from client ID: ', socket.client.id, ' IP: ', remoteIP);

      // Set by the `subscribe` handler below, and read by the connect-time
      // admission that follows it.
      let hasSubscribed = false;

      socket.on('disconnect', function onDisconnect () {
        humanSockets.delete(socket);
        console.log(LOG + 'Disconnected client ID: ', socket.client.id);
      });

      socket.on('subscribe', function onSubscribe (message, returnCallback) {
        hasSubscribed = true;
        self.subscribe(socket, message, returnCallback);
      });

      /* Admit this socket now if the deployment's anonymous default role
       * already permits reading — the same entitlement `AUTH_DEFAULT_ROLES`
       * grants the REST surface to the same anonymous caller. On the shipped
       * `readable` default that is everyone, so a client that connects and
       * never sends `subscribe` keeps receiving what it has received since
       * 15.0.0. On `AUTH_DEFAULT_ROLES=denied` it is nobody, so the bypass is
       * closed (BF-75). A later `subscribe` re-evaluates with whatever
       * credentials the client offers and can widen or narrow this same
       * decision.
       *
       * The connection carries no credential, so this is answered through
       * `resolveAnonymous`, without the failed-login delay for the address
       * (BF-80): the answer is the same fixed default permissions whatever
       * the delay state, and it neither records nor clears a failure, so an
       * instance cannot throttle itself by accepting connections and a
       * connection cannot wear the delay down. A viewer on an address shared
       * with a misconfigured uploader is therefore admitted at once on a
       * readable site, signed in or not; its credentialed `subscribe` still
       * waits the full delay before the credential is checked, and can only
       * add to what this admission gave.
       *
       * The answer is synchronous, so it lands before any message from the
       * socket can. `hasSubscribed` keeps that safe without depending on it —
       * an explicit `subscribe` is the more specific answer and the anonymous
       * default must never overwrite it, which in this namespace would mean
       * quietly evicting an authorized viewer from the delivery room and
       * dropping their alarms.
       */
      ctx.authorization.resolveAnonymous(function resolvedDefault (err, auth) {
        if (err || !auth || hasSubscribed) { return; }
        if (ctx.humanSessions) {
          try {
            if (humanSocket.select(ctx, socket, {}, ['secret', 'jwtToken', 'accessToken'])) return;
          } catch { return; }
        }
        applyReadEntitlement(socket, auth.shiros);
      });

    });

    // Turns all notifications on the event bus back into events to be
    // broadcast to clients.
    ctx.bus.on('notification', self.emitNotification);
  };


  /**
   * Authorize Socket.IO client and subscribe him to authorized rooms
   *
   * Support webclient authorization with api_secret is added
   *
   * @param {Object} socket
   * @param {Object} message input message from the client
   * @param {Function} returnCallback function for returning a value back to the client
   */
  self.subscribe = function subscribe (socket, message, returnCallback) {
    const shouldCallBack = typeof(returnCallback) === 'function';
    if (ctx.humanSessions) {
      let selected;
      try { selected = humanSocket.select(ctx, socket, message || {}, ['secret', 'jwtToken', 'accessToken']); }
      catch { if (shouldCallBack) returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN }); return; }
      if (selected) {
        humanSockets.delete(socket);
        socket.leave(ROOM);
        // Replacing an explicit subscription must not leave earlier legacy ACK
        // closures usable after a human's local session was revoked. The
        // legacy credential's listener and delivery tracking go with it, so a
        // later legacy subscribe registers its one listener again.
        socket.removeAllListeners('ack');
        ackCredentials.delete(socket);
        if (self.authority) self.authority.untrack(socket);
        // The same ACK decision and reply as the legacy listener (admitAck):
        // an active alarm, its direction when given, a bounded duration.
        const onAck = (level, group, silenceTime, eventName, reply) => {
          if (typeof eventName === 'function') {
            reply = eventName;
            eventName = undefined;
          }
          if (typeof silenceTime === 'function') {
            reply = silenceTime;
            silenceTime = undefined;
          }
          return humanSocket.current(ctx, socket, selected).then(async access => {
            const success = !!access.ack && (await ctx.notifications.ackFromClient(level, group, silenceTime, eventName)) === true;
            if (typeof reply === 'function') reply({ success });
            else if (!success) socket.emit('ack_error', { success: false });
          }, error => {
            console.warn(LOG + 'human session ACK refused for socket', socket.id, error?.code || error?.message || error);
            if (typeof reply === 'function') reply({ success: false });
            else socket.emit('ack_error', { success: false });
          });
        };
        humanAckHandlers.set(socket, onAck);
        socket.on('ack', onAck);
        return humanSocket.current(ctx, socket, selected).then(access => {
          if (access.read) humanSockets.set(socket, selected);
          const result = { success: true, message: 'Subscribed for alarms', read: access.read, ack: access.ack };
          if (shouldCallBack) returnCallback(result);
          return result;
        }, () => {
          socket.removeListener('ack', onAck);
          if (shouldCallBack) returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN });
        });
      }
      humanSockets.delete(socket);
      const previous = humanAckHandlers.get(socket);
      if (previous) { socket.removeListener('ack', previous); humanAckHandlers.delete(socket); }
    }

    // Native client
    if (message && message.accessToken) {
      return ctx.authorization.resolveAccessToken(message.accessToken, function resolveFinishForToken (err, auth) {
        if (err) {
          console.log(`${LOG_ERROR} Authorization failed for access token`);
          refuseAck(socket);

          if (shouldCallBack) {
            returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN });
          }
          return err;
        } else {
          // Client sends ack, which sends a notification through our internal bus
          admitted(socket, { accessToken: message.accessToken }, auth.shiros);

          var okResponse = { success: true, message: 'Subscribed for alarms' }
          if (shouldCallBack) {
            returnCallback(okResponse);
          }
          return okResponse;
        }
      });
    }

    if (!message) { message = {}; }
    // Web client (jwt access token or api_hash)
    /*
    * On the web: a client may have saved a secret or using a jwtToken, or may have none.
    * Some pages will automatically prompt for authorization, when needed.
    * To make the main homepage require authorization as well, set
    * AUTHENTICATION_PROMPT_ON_LOAD=true.
    *
    * If there is missing authorization when authorization is required,
    * rejecting the attempt in order to trigger a prompt on the client.
    * If there is no authorization required, or there are available
    * credentials, attempt to resolve the available permissions.
    * When processing ACK messages that dismiss alarms, Authorization should be
    * required.
    */
    var shouldTry = true;
    if (env.settings.authenticationPromptOnLoad) {
      if (!message.jwtToken && !message.secret) {
        shouldTry = false;
      }
    }

    /* A subscriber presenting no credential at all -- the web page before
     * anyone signs in sends `{ secret: null }` -- gets the deployment's
     * anonymous default permissions without waiting on the failed-login delay
     * for its address (BF-80). It has nothing to guess with, so the delay
     * would protect nothing, and holding it would keep an alarm from a viewer
     * on an address shared with a misconfigured uploader. Any value in any
     * credential field still goes through `resolve` and its sign-in delays.
     */
    const resolveFor = presentsCredential(message)
      ? callback => ctx.authorization.resolve({
        api_secret: message.secret, token: message.jwtToken, authSource: 'socket'
        , ip: getRemoteIP(socket.request), peer: socket.handshake?.address
      }, callback)
      : callback => ctx.authorization.resolveAnonymous(callback);

    if (message && shouldTry) {
      return resolveFor(function resolveFinish (err, auth) {

        if (err) {
          console.log(`${LOG_ERROR} Authorization failed for web credentials`);
          refuseAck(socket);

          if (shouldCallBack) {
            returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN });
          }
          return err;
        } else {
          var perms = {
            read: admitted(socket, { api_secret: message.secret, token: message.jwtToken }, auth.shiros)
          , ack: ctx.authorization.checkMultiple('notifications:*:ack', auth.shiros)
          };

          var okResponse = { success: true, message: 'Subscribed for alarms', ...perms };
          if (shouldCallBack) {
            returnCallback(okResponse);
          }
          return okResponse;
        }
      });
    }

    console.log(`${LOG_ERROR} Authorization failed: missing credentials`);
    refuseAck(socket);
    if (shouldCallBack) {
      returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN});
    }
  };


  /**
   * Emit alarm to subscribed clients
   * @param {Object} notofication to emit
   */

  self.emitNotification = function emitNotification (notify) {
    const event = notify.clear ? 'clear_alarm' : notify.level === levels.WARN ? 'alarm'
      : notify.level === levels.URGENT ? 'urgent_alarm' : notify.isAnnouncement ? 'announcement' : 'notification';
    for (const [socket, selected] of humanSockets) {
      humanSocket.deliver(ctx, socket, selected, { event, log: LOG,
        allowed: access => access.read, emit: () => socket.emit(event, notify) });
    }
    if (notify.clear) {
      self.namespace.to(ROOM).emit('clear_alarm', notify);
      console.info(LOG + 'emitted clear_alarm to subscribed clients');
    } else if (notify.level === levels.WARN) {
      self.namespace.to(ROOM).emit('alarm', notify);
      console.info(LOG + 'emitted alarm to subscribed clients');
    } else if (notify.level === levels.URGENT) {
      self.namespace.to(ROOM).emit('urgent_alarm', notify);
      console.info(LOG + 'emitted urgent_alarm to subscribed clients');
    } else if (notify.isAnnouncement) {
      self.namespace.to(ROOM).emit('announcement', notify);
      console.info(LOG + 'emitted announcement to subscribed clients');
    } else {
      self.namespace.to(ROOM).emit('notification', notify);
      console.info(LOG + 'emitted notification to subscribed clients');
    }
  };
}

module.exports = AlarmSocket;
