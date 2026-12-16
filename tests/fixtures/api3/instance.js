'use strict';

var fs = require('fs')
  , path = require('path')
  , language = require('../../../lib/language')()
  , api = require('../../../lib/api3/')
  , http = require('http')
  , https = require('https')
  , request = require('supertest')
  , websocket = require('../../../lib/server/websocket')
  , io = require('socket.io-client')
  , CacheMonitor = require('./cacheMonitor')
  , role = require('./role')
  ;

// API3_TEST_TARGET=headless boots each instance as the headless test server
// (scripts/headless-test-server.js) does (lib/server/serve/api.js: bootevent's api profile and the role's app)
// instead of the full chain with API v3 mounted on a bare app, so the API v3
// suites can be run against the api role. There is no websocket in that
// role, so an instance that asks for a storage socket cannot connect.
const ROLE = role.current();
const HEADLESS = ROLE === 'headless';

// API v1's storage modules for a suite that seeds or checks records the way
// v1 stores them. `single` has its own (ctx.treatments, ...). the headless
// server has none, so they are built on the instance's database as a `single` process
// writing to the same database would have them, with their own bus: their
// events do not reach the role, as another process's would not.
function v1Storage (env, ctx) {
  if (!HEADLESS) return ctx;
  const v1 = Object.create(ctx);
  v1.bus = new (require('events'))();
  v1.ddata = require('../../../lib/data/ddata')();
  v1.entries = require('../../../lib/server/entries')(env, v1);
  v1.treatments = require('../../../lib/server/treatments')(env, v1);
  v1.devicestatus = require('../../../lib/server/devicestatus')(env, v1);
  v1.profile = require('../../../lib/server/profile')(env.profile_collection, v1, env);
  return v1;
}

function configure () {
  const self = { };

  self.prepareEnv = function prepareEnv({ apiSecret, useHttps, authDefaultRoles, enable, authFailDelay = 0 }) {

    if (useHttps) {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    }
    else {
      process.env.INSECURE_USE_HTTP = true;
    }
    process.env.API_SECRET = apiSecret;

    process.env.HOSTNAME = 'localhost';
    const env = require('../../../lib/server/env')();

    if (useHttps) {
      env.ssl = {
        key: fs.readFileSync(path.join(__dirname, '../localhost.key')),
        cert: fs.readFileSync(path.join(__dirname, '../localhost.crt'))
      };
    }

    env.settings.authDefaultRoles = authDefaultRoles;
    env.settings.enable = enable;
    env.settings.authFailDelay = authFailDelay;

    return env;
  };


  function addJwt (req, jwt) {
    return jwt
      ? req.set('Authorization', `Bearer ${jwt}`)
      : req;
  }


  self.addSecuredOperations = function addSecuredOperations (instance) {

    instance.get = (url, jwt) => addJwt(request(instance.baseUrl).get(url), jwt);

    instance.post = (url, jwt) => addJwt(request(instance.baseUrl).post(url), jwt);

    instance.put = (url, jwt) => addJwt(request(instance.baseUrl).put(url), jwt);

    instance.patch = (url, jwt) => addJwt(request(instance.baseUrl).patch(url), jwt);

    instance.delete = (url, jwt) => addJwt(request(instance.baseUrl).delete(url), jwt);
  };



  self.bindSocket = function bindSocket (storageSocket, instance) {

    return new Promise(function (resolve, reject) {
      if (!storageSocket) {
        resolve();
      }
      else {
        let socket = io(`${instance.baseUrl}/storage`, {
          origins:"*",
          transports: ['websocket', 'flashsocket', 'polling'],
          rejectUnauthorized: false
        });

        socket.on('connect', function () {
          resolve(socket);
        });
        socket.on('connect_error', function (error) {
          console.error(error);
          reject(error);
        });
      }
    });
  };


  self.unbindSocket = function unbindSocket (instance) {
    if (instance.clientSocket.connected) {
      instance.clientSocket.disconnect();
    }
  };

  /*
   * Create new web server instance for testing purposes
   */
  self.create = function createHttpServer ({
    apiSecret = 'this is my long pass phrase',
    disableSecurity = false,
    useHttps = true,
    authDefaultRoles = '',
    enable = ['careportal', 'api'],
    entriesCollection,
    treatmentsCollection,
    storageSocket = null,
    authFailDelay = 0
    }) {

    return new Promise(function (resolve, reject) {

      try {
        let instance = { role: ROLE },
          hasBooted = false
          ;

        instance.env = self.prepareEnv({ apiSecret, useHttps, authDefaultRoles, enable, authFailDelay });
        if (entriesCollection) instance.env.entries_collection = entriesCollection;
        if (treatmentsCollection) instance.env.treatments_collection = treatmentsCollection;

        self.wares = require('../../../lib/middleware/')(instance.env);
        instance.app = require('express')();
        require('../../../lib/middleware/configure-request')(instance.app);
        instance.app.enable('api');
        // As lib/server/app.js does, so the mounted v3 app's req.ip and
        // req.secure see the same proxy trust as in production.
        instance.app.set('trust proxy', require('../../../lib/server/client-ip').trustFor(instance.env));

        function booted (ctx) {
          instance.ctx = ctx;
          if (HEADLESS) {
            const role = require('../../../lib/server/serve/api').createApp(instance.env, ctx);
            instance.app = role.app;
            instance.ctx.apiApp = role.api3;
          } else {
            instance.ctx.ddata = require('../../../lib/data/ddata')();
            instance.ctx.apiApp = api(instance.env, ctx);
          }

          if (disableSecurity) {
            instance.ctx.apiApp.set('API3_SECURITY_ENABLE', false);
          }

          if (!HEADLESS) {
            instance.app.use('/api/v3', instance.ctx.apiApp);
            instance.app.use('/api/v2/authorization', instance.ctx.authorization.endpoints);
          }

          const transport = useHttps ? https : http;

          instance.server = transport.createServer(instance.env.ssl || { }, instance.app).listen(0);
          instance.env.PORT = instance.server.address().port;

          const loopback = instance.server.address().family === 'IPv6' ? '[::1]' : '127.0.0.1';
          instance.baseUrl = `${useHttps ? 'https' : 'http'}://${loopback}:${instance.env.PORT}`;

          self.addSecuredOperations(instance);
          instance.v1 = v1Storage(instance.env, instance.ctx);
          instance.cacheMonitor = new CacheMonitor(instance).listen();

          if (!HEADLESS) {
            websocket(instance.env, instance.ctx, instance.server);
          }

          self.bindSocket(storageSocket, instance)
            .then((socket) => {
              instance.clientSocket = socket;

              console.log(`Started ${useHttps ? 'SSL' : 'HTTP'} instance on ${instance.baseUrl}`);
              hasBooted = true;
              resolve(instance);
            })
            .catch((reason) => {
              console.error(reason);
              reject(reason);
            });
        }

        if (HEADLESS) {
          require('../../../lib/server/serve/api').boot(instance.env, language).then(booted, reject);
        } else {
          require('../../../lib/server/bootevent')(instance.env, language).boot(booted);
        }

        setTimeout(function watchDog() {
          if (!hasBooted)
            reject('timeout');
        }, 30000);

      } catch (err) {
        reject(err);
      }
    });
  };

  self.role = ROLE;

  return self;
}

module.exports = configure();
