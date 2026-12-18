'use strict';

const { createHandlers, isDocument, onceReply } = require('./socket-write-handlers');

var calcData = require('../data/calcdelta');
const { clientIPFor } = require('./client-ip');
const { logPrefix } = require('./log-colors');
const clientSettings = require('./client-settings');

function init (env, ctx, server) {
  const getRemoteIP = clientIPFor(env);

  function websocket () {
    return websocket;
  }

  var LOG_WS = logPrefix('WS: ', 'green');

  var io;
  var authority;
  var watchers = 0;
  var lastData = {};
  var lastProfileSwitch = null;

  // The rest of this builder is a copy of /api/v1/status; the two settings fields come from the shared
  // client-settings helper so the socket cannot send what REST filters out.
  function status () {
    var versionNum = 0;
    const vString = '' + env.version;
    const verParse = vString.split('.');
    if (verParse) {
      versionNum = 10000 * Number(verParse[0]) + 100 * Number(verParse[1]) + 1 * Number(verParse[2]);
    }

    var apiEnabled = env.enclave.isApiKeySet();

    var activeProfile = ctx.ddata.lastProfileFromSwitch;

    var shown = clientSettings(env.settings
      , ctx.plugins && ctx.plugins.extendedClientSettings ? ctx.plugins.extendedClientSettings(env.extendedSettings) : {});

    var info = {
      status: 'ok'
      , name: env.name
      , version: env.version
      , versionNum: versionNum
      , serverTime: new Date().toISOString()
      , apiEnabled: apiEnabled
      , careportalEnabled: apiEnabled && env.settings.enable.indexOf('careportal') > -1
      , boluscalcEnabled: apiEnabled && env.settings.enable.indexOf('boluscalc') > -1
      , settings: shown.settings
      , extendedSettings: shown.extendedSettings
    };

    if (activeProfile) {
      info.activeProfile = activeProfile;
    }
    return info;
  }

  function start () {
    const origins = require('./socket-origin')(env);
    io = require('socket.io')({
      'log level': 0
    }).listen(server, {
      //these only effect the socket.io.js file that is sent to the client, but better than nothing
      // compat with v2 client
      allowEIO3: true
      , cors: origins.cors
      , 'browser client minification': true
      , 'browser client etag': true
      , 'browser client gzip': false
      , 'perMessageDeflate': {
        threshold: 512
      }
      , transports: ["polling", "websocket"]
      , httpCompression: {
        threshold: 512
      }
    });

    // Engine middleware covers every namespace and request, including later
    // polling requests and upgrades of a session that already has a sid.
    io.engine.use(origins.check);

    ctx.bus.on('teardown', function serverTeardown () {
      Object.keys(io.sockets.sockets).forEach(function(s) {
        io.sockets.sockets[s].disconnect(true);
      });
      io.close();
    });

    ctx.bus.on('data-processed', function() {
      update();
    });

  }

  function verifyAuthorization (message, ip, peer, callback) {

    if (!message) message = {};

    ctx.authorization.resolve({ api_secret: message.secret, token: message.token, ip, peer }, function resolved (err, result) {

      if (err) {
        return callback(err, {
          read: false
          , write: false
          , write_treatment: false
          , error: true
        });
      }

      return callback(null, permissionsOf(result.shiros));
    });
  }

  function permissionsOf (shiros) {
    return {
      read: ctx.authorization.checkMultiple('api:*:read', shiros)
      , write: ctx.authorization.checkMultiple('api:*:create,update,delete', shiros)
      , write_treatment: ctx.authorization.checkMultiple('api:treatments:create,update,delete', shiros)
    };
  }

  // A socket stays in DataReceivers only while its credential still reads.
  function readsData (shiros) {
    return ctx.authorization.checkMultiple('api:*:read', shiros);
  }

  function emitData (delta) {
    if (lastData.cals) {
      // console.log(LOG_WS + 'running websocket.emitData', ctx.ddata.lastUpdated);
      if (lastProfileSwitch !== ctx.ddata.lastProfileFromSwitch) {
        // console.log(LOG_WS + 'profile switch detected OLD: ' + lastProfileSwitch + ' NEW: ' + ctx.ddata.lastProfileFromSwitch);
        delta.status = status(ctx.ddata.profiles);
        lastProfileSwitch = ctx.ddata.lastProfileFromSwitch;
      }
      io.to('DataReceivers').compress(true).emit('dataUpdate', delta);
    }
  }

  function listeners () {
    io.sockets.on('connection', function onConnection (socket) {
      // The socket's permissions as of its latest command, re-resolved at
      // each one from what it authorized with (socketCredential), never the
      // answer captured at `authorize`. null: not authorized, or
      // the credential no longer resolves.
      var socketAuthorization = null;
      var socketCredential = null;
      // What this socket authorized with, redacted from refusal payloads.
      var socketCredentials = [];

      function currentAuthorization () {
        if (!socketCredential) return null;
        var current = authority.current(socketCredential);
        socketAuthorization = current ? permissionsOf(current.shiros) : null;
        return socketAuthorization;
      }

      const remoteIP = getRemoteIP(socket.request);
      console.log(LOG_WS + 'Connection from client ID: ', socket.client.id, ' IP: ', remoteIP);

      io.emit('clients', ++watchers);
      socket.on('disconnect', function onDisconnect () {
        io.emit('clients', --watchers);
        console.log(LOG_WS + 'Disconnected client ID: ', socket.client.id);
      });

      /* Resolve read access for a socket that may never have sent `authorize`.
       *
       * An authorized socket already carries the decision the `authorize`
       * handler made. An anonymous one carries nothing, and asking
       * verifyAuthorization with an empty message resolves exactly the default
       * permissions `authorize` would have resolved for it - the same
       * AUTH_DEFAULT_ROLES shiros the REST surface answers with. So an instance
       * left on the documented `readable` default keeps serving anonymous
       * clients, and one on `denied` refuses them here as it does everywhere
       * else.
       */
      function resolveReadAccess (next) {
        if (socketCredential) {
          var current = currentAuthorization();
          return next(Boolean(current && current.read));
        }

        verifyAuthorization({}, remoteIP, socket.handshake?.address, function resolved (err, authorization) {
          next(!err && Boolean(authorization && authorization.read));
        });
      }

      socket.on('loadRetro', function loadRetro (opts, callback) {
        var reply = onceReply(callback);

        resolveReadAccess(function withReadAccess (permitted) {
          if (!permitted) {
            console.log(LOG_WS + 'loadRetro: ', 'Not permitted');
            if (reply) reply({ result: 'Not permitted' });
            return;
          }

          if (reply) reply({ result: 'success' });
          //TODO: use opts to only send delta for retro data
          socket.compress(true).emit('retroUpdate', { devicestatus: lastData.devicestatus });
          console.info('sent retroUpdate', opts);
        });
      });

      const writeHandlers = createHandlers({ env, ctx,
        authorizationFor: () => socketAuthorization,
        credentialsFor: () => socketCredentials,
        // Each write acts on the credential's current permission: the socket
        // re-resolves what it authorized with (currentAuthorization).
        beforeWrite: currentAuthorization,
        clientId: socket.client.id, logPrefix: LOG_WS });
      for (const [event, handler] of Object.entries(writeHandlers)) socket.on(event, handler);

      // Authorization message
      // {
      //  client: 'web' | 'phone' | 'pump'
      //  , secret: 'secret_hash'
      //  [, history : history_in_hours ]
      //  [, status : true ]
      // }
      socket.on('authorize', function authorize (message, callback) {
        var authMessage = isDocument(message) ? message : {};
        socketCredentials = [authMessage.secret, authMessage.token];
        var reply = onceReply(callback);
        const remoteIP = getRemoteIP(socket.request);
        verifyAuthorization(authMessage, remoteIP, socket.handshake?.address, function verified (err, authorization) {

          if (err) {
            console.log('Websocket authorization failed:', err);
            socket.disconnect();
            return;
          }

          socket.emit('connected');

          socketAuthorization = authorization;
          socketCredential = { api_secret: authMessage.secret, token: authMessage.token };
          // track() closes at once a credential that is already past exp.
          if (socketAuthorization.read && authority.track(socket, socketCredential, readsData)) {
            socket.join('DataReceivers');

            if (lastData && lastData.dataWithRecentStatuses) {
              let data = lastData.dataWithRecentStatuses();

              if (authMessage.status) {
                data.status = status(data.profiles);
              }

              socket.emit('dataUpdate', data);
            }
          } else if (!socketAuthorization.read) {
            // A later authorize that no longer reads leaves the delivery room.
            socket.leave('DataReceivers');
            authority.untrack(socket);
          }
          if (reply) reply(authorization);
        });
      });
    });
  }

  function update () {
    // console.log(LOG_WS + 'running websocket.update');
    if (lastData.sgvs) {
      var delta = calcData(lastData, ctx.ddata);
      if (delta.delta) {
        // console.log('lastData full size', JSON.stringify(lastData).length,'bytes');
        // if (delta.sgvs) { console.log('patientData update size', JSON.stringify(delta).length,'bytes'); }
        emitData(delta);
      } // else { console.log('delta calculation indicates no new data is present'); }
    }
    lastData = ctx.ddata.clone();
  }

  start();
  authority = websocket.authority = require('./socket-authority')(ctx);
  listeners();

  if (ctx.storageSocket) {
    ctx.storageSocket.init(io, authority);
  }

  if (ctx.alarmSocket) {
    ctx.alarmSocket.init(io, authority);
  }

  return websocket();
}

module.exports = init;
