'use strict';

const express = require('express');
const compression = require('compression');
const { randomBytes } = require('node:crypto');

const path = require('path');
const fs = require('fs');
const ejs = require('ejs');

function resolvePath(filePath) {

  if (fs.existsSync(filePath)) return filePath;
  let p = path.join(__dirname, filePath);
  if (fs.existsSync(p)) return p;
  p = path.join(process.cwd(), filePath);
  if (fs.existsSync(p)) return p;

  return require.resolve(filePath);
}

function getFrameSources (settings) {
  const sources = new Set(["'self'"]);

  for (let i = 1; i <= 8; i++) {
    const value = settings && settings['frameUrl' + i];
    if (typeof value !== 'string') continue;

    const candidate = value.trim();
    if (!candidate || /[\s;,*\\]/.test(candidate)) continue;

    try {
      const frameUrl = new URL(candidate);
      const isHttp = frameUrl.protocol === 'http:' || frameUrl.protocol === 'https:';
      const hasCredentials = frameUrl.username || frameUrl.password;
      if (isHttp && !hasCredentials && frameUrl.origin !== 'null') {
        sources.add(frameUrl.origin);
      }
    } catch {
      // Relative URLs are already covered by 'self'; malformed URLs fail closed.
    }
  }

  return Array.from(sources);
}

// The request handling every listener that serves this app's API starts
// with: request configuration, proxy trust, referrer policy, the credential
// cache, the http-to-https redirect, HSTS, framing, CSP and its report
// endpoint. `single` (create below) and the api role (lib/server/serve/api.js)
// both begin here, so they apply the same settings in the same order.
function front (env) {
  var app = express();
  require('../middleware/configure-request')(app);
  var appInfo = env.name + ' ' + env.version;
  app.set('title', appInfo);
  app.set('trust proxy', require('./client-ip').trustFor(env));
  var insecureUseHttp = env.insecureUseHttp;
  var secureHstsHeader = env.secureHstsHeader;
  var allowUnrestrictedFrameEmbedding = env.allowUnrestrictedFrameEmbedding !== false;
  const helmet = require('helmet');
  const enableCSP = env.secureCsp ? true : false;
  const secureCspReportOnly = enableCSP && env.secureCspReportOnly;

  // Referrer protection is independent of CSP, HSTS and proxy TLS settings.
  app.use(helmet.referrerPolicy({ policy: 'no-referrer' }));
  app.use(require('../middleware/credential-cache'));

  let cspPolicy = false;
  let enforcedCspPolicy = false;

  if (enableCSP) {
    if (secureCspReportOnly) {
      console.info('Enabled SECURE_CSP (Content Security Policy header). Not enforcing. Report only.');
    } else {
      console.info('Enabled SECURE_CSP (Content Security Policy header). Enforcing.');
    }

    const directives = { //TODO make NS work without 'unsafe-inline'
      defaultSrc: ["'self'"]
      , styleSrc: ["'self'", "'unsafe-inline'"]
      , scriptSrc: ["'self'", "'unsafe-inline'"]
      , fontSrc: ["'self'", 'data:']
      , imgSrc: ["'self'", 'data:']
      , objectSrc: ["'none'"] // Restricts <object>, <embed>, and <applet> elements
      , reportUri: '/report-violation'
      , baseUri: ["'none'"] // Restricts use of the <base> tag
      , formAction: ["'self'"] // Restricts where <form> contents may be submitted
      , connectSrc: ["'self'", "ws:", "wss:"]
      , frameSrc: getFrameSources(env.settings)
      , frameAncestors: allowUnrestrictedFrameEmbedding ? null : ["'self'"]
    };

    cspPolicy = {
      useDefaults: false
      , directives: directives
      , reportOnly: secureCspReportOnly
    };

    if (!secureCspReportOnly) {
      enforcedCspPolicy = cspPolicy;
    }
  }

  if (!allowUnrestrictedFrameEmbedding && !enforcedCspPolicy) {
    enforcedCspPolicy = {
      useDefaults: false
      , directives: {
        defaultSrc: helmet.contentSecurityPolicy.dangerouslyDisableDefaultSrc
        , frameAncestors: ["'self'"]
      }
    };
  }

  if (!insecureUseHttp) {
    console.info('Redirecting http traffic to https because INSECURE_USE_HTTP=', insecureUseHttp);
    app.use((req, res, next) => {
      if (req.secure) {
        next();
      } else {
        res.redirect(307, `https://${req.header('host')}${req.url}`);
      }
    });
    if (secureHstsHeader) { // Add HSTS (HTTP Strict Transport Security) header
      console.info('Enabled SECURE_HSTS_HEADER (HTTP Strict Transport Security)');
      var includeSubDomainsValue = env.secureHstsHeaderIncludeSubdomains;
      var preloadValue = env.secureHstsHeaderPreload;
      // Helmet 8: compose the enabled headers explicitly rather than through
      // the umbrella, so no newer cross-origin defaults are inherited. CSP and
      // framing are applied below from Nightscout's embedding/report-only
      // settings, independently of HSTS. Referrer-Policy is applied for every
      // request above, so it is not repeated here.
      app.use(helmet.strictTransportSecurity({
        maxAge: 31536000
        , includeSubDomains: includeSubDomainsValue
        , preload: preloadValue
      }));
      app.use(helmet.xContentTypeOptions());
      app.use(helmet.xDnsPrefetchControl());
      app.use(helmet.xDownloadOptions());
      app.use(helmet.xPermittedCrossDomainPolicies());
      app.use(helmet.xPoweredBy());
      app.use(helmet.xXssProtection());
    }
  } else {
    console.info('Security settings: INSECURE_USE_HTTP=', insecureUseHttp, ', SECURE_HSTS_HEADER=', secureHstsHeader);
  }

  if (!allowUnrestrictedFrameEmbedding) {
    app.use(helmet.frameguard({ action: 'sameorigin' }));
  }
  if (enforcedCspPolicy) {
    app.use(helmet.contentSecurityPolicy(enforcedCspPolicy));
  }

  if (enableCSP) {
    if (secureCspReportOnly) {
      app.use(helmet.contentSecurityPolicy(cspPolicy));
    }
    // Keep the small CSP report parser off the API upload paths.
    app.post('/report-violation', express.json({ type: ['json', 'application/csp-report'] }), (req, res) => {
      if (req.body) {
        console.log('CSP Violation: ', require('./log-privacy').cspReportForLog(req.body));
      } else {
        console.log('CSP Violation: No data received!');
      }
      res.status(204).end();
    })
  }

  return app;
}

function cors (app, env) {
  if (env.settings.isEnabled('cors')) {
    var allowOrigin = env?.extendedSettings?.cors?.allowOrigin || '*';
    console.info('Enabled CORS, allow-origin:', allowOrigin);
    app.use(function allowCrossDomain (req, res, next) {
      res.header('Access-Control-Allow-Origin', allowOrigin);
      res.header('Access-Control-Allow-Methods', 'GET,PUT,POST,DELETE,OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Content-Length, X-Requested-With');

      // intercept OPTIONS method
      if ('OPTIONS' === req.method) {
        res.sendStatus(200);
      } else {
        next();
      }
    });
  }
}

function create (env, ctx) {
  var app = front(env);
  app.get('/api/health', require('./readiness')(ctx));
  if (ctx.humanSessions) app.use(ctx.humanSessions.prefix, ctx.humanSessions.router);
  // Pages advertise OIDC only when this server mounted it (views/partials/page-scripts.ejs).
  app.locals.humanSessions = !!ctx.humanSessions;

  app.set('view engine', 'ejs');
  app.engine('html', require('ejs').renderFile);
  app.set("views", resolvePath('/views'));

  let cacheBuster = process.env.NODE_ENV == 'development' ? 'developmentMode': randomBytes(8).toString('hex');
  app.locals.cachebuster = cacheBuster;

  let lastModified = new Date();

  app.get("/robots.txt", (req, res) => {
    res.setHeader('Content-Type', 'text/plain');
    res.send(['User-agent: *','Disallow: /'].join('\n'));
  });

  const swcontent = fs.readFileSync(resolvePath('/views/service-worker.js'), { encoding: 'utf-8' });

  app.get("/sw.js", (req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    if (process.env.NODE_ENV !== 'development') {
      res.setHeader('Last-Modified', lastModified.toUTCString());
    }
    res.send(ejs.render(swcontent, { locals: app.locals} ));
  });

  // Allow static resources to be cached for week
  var maxAge = 7 * 24 * 60 * 60 * 1000;

  if (process.env.NODE_ENV === 'development') {
    maxAge = 1;
    console.log('Development environment detected, setting static file cache age to 1 second');
  }

  var staticFiles = express.static(resolvePath(env.static_files), {
    maxAge
  });

  // serve the static content
  app.use(staticFiles);

  app.use('/translations', express.static(resolvePath('/translations'), {
    maxAge
  }));

  if (ctx.bootErrors && ctx.bootErrors.length > 0) {
    const bootErrorView = require('./booterror')(env, ctx);
    bootErrorView.setLocals(app.locals);
    app.get('/{*path}', bootErrorView);
    app.use(require('./error-handler')());
    return app;
  }

  cors(app, env);

  ///////////////////////////////////////////////////
  // api and json object variables
  ///////////////////////////////////////////////////
  const apiRoot = require('../api/root')(env, ctx);
  var api = require('../api/')(env, ctx);
  var api2 = require('../api2/')(env,ctx, api);
  var api3 = require('../api3/')(env, ctx);

  app.use(compression({
    filter: function shouldCompress (req, res) {
      //TODO: return false here if we find a condition where we don't want to compress
      // fallback to standard filter function
      return compression.filter(req, res);
    }
  }));

  var appPages = {
    "/": {
      file: "index.html"
      , type: "index"
    }
    , "/admin": {
      file: "adminindex.html"
      , title: 'Admin Tools'
      , type: 'admin'
    }
    , "/food": {
      file: "foodindex.html"
      , title: 'Food Editor'
      , type: 'food'
    }
    , "/profile": {
      file: "profileindex.html"
      , title: 'Profile Editor'
      , type: 'profile'
    }
    , "/report": {
      file: "reportindex.html"
      , title: 'Nightscout reporting'
      , type: 'report'
    }
    , "/split": {
      file: "frame.html"
      , title: '8-user view'
      , type: 'index'
    }
  };

  Object.keys(appPages).forEach(function(page) {
    app.get(page, (req, res) => {
      res.render(appPages[page].file, {
        locals: app.locals,
        title: appPages[page].title ? appPages[page].title : '',
        type: appPages[page].type ? appPages[page].type : '',
        settings: env.settings
      });
    });
  });

  const clockviews = require('./clocks.js')(env, ctx);
  clockviews.setLocals(app.locals);

  app.use("/clock", clockviews);

  app.use('/api', apiRoot);
  app.use('/api/v1', api);
  app.use('/api/v2', api2);
  app.use('/api/v3', api3);

  // pebble data
  app.get('/pebble', ctx.pebble);

  const swaggerjson = fs.readFileSync(resolvePath(__dirname + '/swagger.json'), { encoding: 'utf-8' });
  const swaggeryaml = fs.readFileSync(resolvePath(__dirname + '/swagger.yaml'), { encoding: 'utf-8' });

  // expose swagger.json
  app.get('/swagger.json', function(req, res) {
    res.setHeader("Content-Type", 'application/json');
    res.send(swaggerjson);
  });

  // expose swagger.yaml
  app.get('/swagger.yaml', function(req, res) {
    res.setHeader("Content-Type", 'text/vnd.yaml');
    res.send(swaggeryaml);
  });

  // API docs

  require('./api-docs')(app);

  // if this is dev environment, package scripts on the fly
  // if production, rely on postinstall script to run packaging for us

  app.locals.bundle = '/bundle';
  app.locals.mode = 'production';

  if (process.env.NODE_ENV === 'development') {

    console.log('Development mode');

    app.locals.mode = 'development';
    app.locals.bundle = '/devbundle';

    const webpack = require('webpack');
    const webpack_conf = require('../../webpack/webpack.config');
    const middleware = require('webpack-dev-middleware');
    const compiler = webpack(webpack_conf);

    app.use(
      middleware(compiler, {
        // webpack-dev-middleware options
        publicPath: webpack_conf.output.publicPath,
        hot: { heartbeat: 1000 }
      })
    );

  }

  // Production bundling
  const tmpFiles =  express.static(resolvePath('/node_modules/.cache/_ns_cache/public'), {
    maxAge: maxAge
  });

  // serve the static content
  app.use('/bundle', tmpFiles);

  // Final error handler: express's errorhandler (message and stack trace) when
  // NODE_ENV=development; otherwise status and a short message, no stack.
  app.use(require('./error-handler')());
  return app;
}
module.exports = create;
module.exports.front = front;
module.exports.cors = cors;
