'use strict';

// `nightscout multitenant ui`: presentation-only rendering of the shipped browser
// pages for each tenant host. Each page renders with the requesting tenant's
// display settings (THEME, PALETTE, READINGS), resolved as a single site resolves
// them (BF-262); the unchanged client obtains authority, settings and clinical
// data from the api and realtime roles on the same public origin. Moved from
// nightscout-deploy bindings/compose/multitenant/ui.js. Settings:
//   UI_PUBLIC_CONFIG  the configuration file: version 2 (the registry and each
//                     tenant's stored settings, ./ui-registry.js); any other
//                     version is refused
//   UI_PORT           listener port, default 1340
//   UI_HOSTNAME       listener address, default 0.0.0.0
//   TRUST_PROXY, and the login named by the version 2 config's connectionEnv
// A refusal at start prints one line, UI_STARTUP_REFUSED: <code>, and exits 78.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '../../..');
const PAGES = Object.freeze({
  '/': { file: 'index.html', type: 'index', title: '' },
  '/food': { file: 'foodindex.html', type: 'food', title: 'Food Editor' },
  '/profile': { file: 'profileindex.html', type: 'profile', title: 'Profile Editor' },
  '/report': { file: 'reportindex.html', type: 'report', title: 'Nightscout reporting' }
});
// Version 2 is the only configuration: a refusal is UI_REGISTRY_CONFIG_INVALID.
const parseConfig = value => require('./ui-registry').parse(value);

function createApp({ config, root = ROOT, presentation } = {}) {
  parseConfig(config);
  if (typeof presentation?.resolve !== 'function') throw new Error('UI_REGISTRY_READER_REQUIRED');
  const express = require('express');
  const ejs = require('ejs');
  const app = express();
  const bundleDirectory = path.join(root, 'node_modules/.cache/_ns_cache/public');
  // A deployment must build this checkout's real production browser bundle.
  // Missing artifacts refuse startup rather than serving a fixture/fallback UI.
  for (const name of ['app', 'clock', 'food', 'profile', 'reports']) {
    const filename = path.join(bundleDirectory, 'js/bundle.' + name + '.js');
    if (!fs.statSync(filename).isFile()) throw new Error('UI_PRODUCTION_BUNDLE_REQUIRED');
  }
  const cachebuster = crypto.createHash('sha256').update(fs.readFileSync(path.join(bundleDirectory, 'js/bundle.app.js'))).digest('hex');
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(require('../../middleware/credential-cache'));
  app.use((req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).end();
    next();
  });
  // Private container health probe contains no tenant or credential information.
  app.get('/healthz', (req, res) => res.type('text/plain').send('ok\n'));
  app.use(async (req, res, next) => {
    try {
      req.publicPresentation = await presentation.resolve(req);
      if (!req.publicPresentation) return res.status(421).end();
      next();
    } catch (error) {
      const code = error?.code || '';
      const hostRefusal = /^TENANT_(HOST_|HEADERS_|SELECTOR_|PROXY_|ORIGIN_)/.test(code);
      res.status(hostRefusal ? 421 : 503).end();
    }
  });
  const locals = Object.freeze({ bundle: '/bundle', mode: 'production', cachebuster });
  for (const [route, page] of Object.entries(PAGES)) {
    app.get(route, async (req, res, next) => {
      try {
        const html = await ejs.renderFile(path.join(root, 'views', page.file), {
          ...page, locals, settings: req.publicPresentation
        });
        res.setHeader('Cache-Control', 'no-store');
        res.type('html').send(html);
      } catch (error) { next(error); }
    });
  }
  const worker = fs.readFileSync(path.join(root, 'views/service-worker.js'), 'utf8');
  app.get('/sw.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/javascript').send(ejs.render(worker, { locals }));
  });
  app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  const assets = { dotfiles: 'deny', index: false, redirect: false, maxAge: '7d', fallthrough: true };
  app.use('/bundle', express.static(bundleDirectory, assets));
  app.use('/translations', express.static(path.join(root, 'translations'), assets));
  app.use(express.static(path.join(root, 'static'), assets));
  app.use((req, res) => res.status(404).end());
  // Do not log request URLs (legacy links may carry credentials) or source paths.
  app.use((error, req, res, next) => { // eslint-disable-line no-unused-vars
    if (res.headersSent) return res.destroy();
    res.status(500).type('text/plain').send('UI unavailable\n');
  });
  return app;
}

function readUiConfig (file) {
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.fstatSync(fd).size > 1048576) throw new Error('UI_PUBLIC_CONFIG_TOO_LARGE');
    const bytes = fs.readFileSync(fd);
    if (bytes.length > 1048576) throw new Error('UI_PUBLIC_CONFIG_TOO_LARGE');
    try { return JSON.parse(bytes.toString('utf8')); } catch { throw new Error('UI_PUBLIC_CONFIG_INVALID_JSON'); }
  } finally { fs.closeSync(fd); }
}

function main(env = process.env) {
  if (!env.UI_PUBLIC_CONFIG) throw new Error('UI_PUBLIC_CONFIG_REQUIRED');
  const config = readUiConfig(env.UI_PUBLIC_CONFIG);
  parseConfig(config);
  const port = env.UI_PORT === undefined ? 1340 : Number(env.UI_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('UI_PORT_INVALID');
  function serve(presentation) {
    try {
      const app = createApp({ config, presentation });
      const server = app.listen(port, env.UI_HOSTNAME || '0.0.0.0');
      let closing;
      const close = () => closing || (closing = (async () => {
        await new Promise(resolve => server.close(resolve));
        await presentation?.close();
      })());
      server.once('error', () => { presentation?.close().catch(() => {}); process.exitCode = 78; });
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => close().then(() => process.exit(0), () => process.exit(1)));
      return server;
    } catch (error) { presentation?.close().catch(() => {}); throw error; }
  }
  return require('./ui-registry').open({ config, source: env, display: true }).then(serve);
}
// The refusal line names the stable cause code and, for the bounded reader, its
// message (sizes, limit, errno); never the configuration's contents or path.
function refusal(error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code
    : typeof error?.message === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message) ? error.message : 'UI_STARTUP_FAILED';
  return 'UI_STARTUP_REFUSED: ' + code + '\n';
}
module.exports = { parseConfig, createApp, main, refusal, PAGES };
