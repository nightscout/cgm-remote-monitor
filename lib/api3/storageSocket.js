'use strict';

const apiConst = require('./const');
const { clientIPFor } = require('../server/client-ip');
const humanSocket = require('../human-session/socket');

/**
 * Socket.IO broadcaster of any storage change
 */
function StorageSocket (app, env, ctx) {
  const getRemoteIP = clientIPFor(env);

  const self = this;
  const humanSockets = new Map();

  const LOG_GREEN = '\x1B[32m'
    , LOG_MAGENTA = '\x1B[35m'
    , LOG_RESET = '\x1B[0m'
    , LOG = LOG_GREEN + 'STORAGE SOCKET: ' + LOG_RESET
    , LOG_ERROR = LOG_MAGENTA + 'STORAGE SOCKET: ' + LOG_RESET
    , NAMESPACE = '/storage'
    ;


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

      socket.on('disconnect', function onDisconnect () {
        humanSockets.delete(socket);
        console.log(LOG + 'Disconnected client ID: ', socket.client.id);
      });

      socket.on('subscribe', function onSubscribe (message, returnCallback) {
        self.subscribe(socket, message, returnCallback);
      });
    });

    ctx.bus.on('storage-socket-create', self.emitCreate);
    ctx.bus.on('storage-socket-update', self.emitUpdate);
    ctx.bus.on('storage-socket-delete', self.emitDelete);
  };


  /**
   * Authorize Socket.IO client and subscribe him to authorized rooms
   * @param {Object} socket
   * @param {Object} message input message from the client
   * @param {Function} returnCallback function for returning a value back to the client
   */
  self.subscribe = function subscribe (socket, message, returnCallback) {
    const shouldCallBack = typeof(returnCallback) === 'function';
    if (ctx.humanSessions) {
      let selected;
      try { selected = humanSocket.select(ctx, socket, message || {}, ['accessToken']); }
      catch { if (shouldCallBack) returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN }); return; }
      if (selected) {
        humanSockets.delete(socket);
        const enabled = app.get('enabledCollections');
        for (const col of enabled) socket.leave(col);
        // A human session is re-read at each event; the token tracking of an
        // earlier subscribe (lib/server/socket-authority.js) no longer applies.
        if (self.authority) self.authority.untrack(socket);
        return humanSocket.current(ctx, socket, selected).then(access => {
          const requested = Array.isArray(message?.collections) ? message.collections : enabled;
          const collections = requested.filter(col => enabled.includes(col) &&
            access.actor.allows('api:' + col + (col === 'settings' ? ':admin' : ':read')));
          if (collections.length) humanSockets.set(socket, { selected, collections });
          const result = collections.length ? { success: true, collections }
            : { success: false, message: apiConst.MSG.SOCKET_UNAUTHORIZED_TO_ANY };
          if (shouldCallBack) returnCallback(result);
          return result;
        }, () => { if (shouldCallBack) returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN }); });
      }
      humanSockets.delete(socket);
    }

    if (message && message.accessToken) {
      return ctx.authorization.resolveAccessToken(message.accessToken, function resolveFinish (err, auth) {
        if (err) {
          console.log(`${LOG_ERROR} Authorization failed for access token`);

          if (shouldCallBack) {
            returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN });
          }
          return err;
        }
        else {
          const doc = self.subscribeAuthorized(socket, message, auth, returnCallback);
          // Collection events keep reaching this socket only while its token
          // still reads every collection room it is in;
          // lib/server/socket-authority.js closes its transport when not.
          if (doc.success) {
            self.authority.track(socket, { accessToken: message.accessToken }, readsJoined);
          }
          return doc;
        }
      });
    }

    console.log(`${LOG_ERROR} Authorization failed: missing credentials`);
    if (shouldCallBack) {
      returnCallback({ success: false, message: apiConst.MSG.SOCKET_MISSING_OR_BAD_ACCESS_TOKEN});
    }
  };


  function permissionFor (col) {
    return (col === 'settings') ? `api:${col}:admin` : `api:${col}:read`;
  }

  function readsJoined (shiros, socket) {
    const enabledCols = app.get('enabledCollections');
    return [...socket.rooms].filter(room => enabledCols.includes(room))
      .every(col => ctx.authorization.checkMultiple(permissionFor(col), shiros));
  }


  /**
   * Subscribe already authorized Socket.IO client to his rooms
   * @param {Object} socket
   * @param {Object} message input message from the client
   * @param {Object} auth authorization of the client
   * @param {Function} returnCallback function for returning a value back to the client
   */
  self.subscribeAuthorized = function subscribeAuthorized (socket, message, auth, returnCallback) {
    const shouldCallBack = typeof(returnCallback) === 'function';
    const enabledCols = app.get('enabledCollections');
    const cols = Array.isArray(message.collections) ? message.collections : enabledCols;
    const subscribed = [];

    for (const col of cols) {
      if (enabledCols.includes(col)) {
        if (ctx.authorization.checkMultiple(permissionFor(col), auth.shiros)) {
          socket.join(col);
          subscribed.push(col);
        }
      }
    }

    const doc = subscribed.length > 0
      ? { success: true, collections: subscribed }
      : { success: false, message: apiConst.MSG.SOCKET_UNAUTHORIZED_TO_ANY };
    if (shouldCallBack) {
      returnCallback(doc);
    }
    return doc;
  };


  /**
   * Emit create event to the subscribers (of the collection's room)
   * @param {Object} event
   */
  self.emitCreate = function emitCreate (event) {
    self.namespace.to(event.colName)
      .emit('create', event);
    emitHuman('create', event);
  };


  /**
   * Emit update event to the subscribers (of the collection's room)
   * @param {Object} event
   */
  self.emitUpdate = function emitUpdate (event) {
    self.namespace.to(event.colName)
      .emit('update', event);
    emitHuman('update', event);
  };


  /**
   * Emit delete event to the subscribers (of the collection's room)
   * @param {Object} event
   */
  self.emitDelete = function emitDelete (event) {
    self.namespace.to(event.colName)
      .emit('delete', event);
    emitHuman('delete', event);
  }

  function emitHuman (name, event) {
    for (const [socket, { selected, collections }] of humanSockets) {
      if (!collections.includes(event.colName)) continue;
      humanSocket.deliver(ctx, socket, selected, { event: name, log: LOG,
        allowed: access => access.actor.allows('api:' + event.colName + (event.colName === 'settings' ? ':admin' : ':read')),
        emit: () => socket.emit(name, event) });
    }
  }
}

module.exports = StorageSocket;
