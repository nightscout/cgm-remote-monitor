'use strict';

// `nightscout multitenant <role>[,<role>...]` is PLAT-SERVE (D21, D5, D16): run the
// selected roles, with separate HTTP listeners where declared (lib/server/serve/).
//
//   exit 64 (EX_USAGE)   no role list, an unknown role, a role named twice, or
//                        a role that cannot be served yet ("not yet available")
//   exit 78 (EX_CONFIG)  listener settings that would share a listener or put
//                        an internal-plane role on the consumer's address, or
//                        serve.internal settings that are refused
//                        (lib/server/internal-api/listener-config.js), or a
//                        role setting that is refused
//                        (lib/server/serve/deployment-settings.js)
//   exit 1               start-up failed (a listener could not be opened)
//
// ui and socket-edge are edge processes (roles.js `standalone`): each runs alone
// in its process, with its own listener and settings (lib/server/serve/ui.js,
// lib/server/serve/socket-edge.js). Named with another role: exit 64. A refused
// start: ui exits 78 (UI_STARTUP_REFUSED: <code>), socket-edge exits 1.
//
// While PostgreSQL does not answer, start-up waits (not ready, retrying) rather
// than exiting (lib/server/serve/datastore-wait.js); SIGTERM ends the wait, exit 0.
//
// SIGTERM and SIGINT close listeners and the selected runtime's storage; the process
// then exits 0 by running out of work. Every listener stops accepting at once:
// requests and internal calls in flight answer for up to
// NS_SERVE_INTERNAL_SHUTDOWN_TIMEOUT_MS, which must leave CLOSE_MARGIN_MS
// before SHUTDOWN_BOUND_MS to close storage. If anything is still holding it
// open after SHUTDOWN_BOUND_MS it exits 1 and names what was left.

const EX_USAGE = 64;
const EX_CONFIG = 78;
const SHUTDOWN_BOUND_MS = 10000;
// Pools, contexts and hint senders close after the drain (hint senders wait up to 1 s).
const CLOSE_MARGIN_MS = 2000;

// The first diagnostic from a crash-looping Pod: the typed code and the message,
// with anything shaped like a connection string or a credential removed, one line.
function startupFailure (err) {
  const code = err && typeof err.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(err.code) ? err.code : null;
  const message = String(err && err.message !== undefined ? err.message : '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\b(password|passwd|pwd|token|secret|apikey|api_key|authorization)\b\s*[=:]\s*\S+/gi, '$1=<redacted>')
    .replace(/\s+/g, ' ').trim().slice(0, 300);
  return 'preview startup failed' + (code ? ': ' + code : '') + (message && message !== code ? ': ' + message : '');
}

function run (args, io) {
  const serve = require('../../server/serve');
  let names;
  try {
    names = serve.parseRoles(args);
  } catch (err) {
    if (!(err instanceof serve.RoleError)) throw err;
    io.stderr.write('nightscout multitenant: ' + err.message + '\n');
    return EX_USAGE;
  }
  const { ROLES } = require('../../server/serve/roles');
  const alone = names.filter(name => ROLES[name].standalone);
  if (alone.length && names.length > 1) {
    io.stderr.write('nightscout multitenant: ' + alone[0] + ' runs alone in its process; name it by itself\n');
    return EX_USAGE;
  }
  require('../../server/runtime-policy')();
  if (alone.length) return runStandalone(alone[0], io);
  return runRoles(names, io, 'nightscout multitenant', true);
}

// An edge process: the role module's main(env) opens its own listener and
// installs its own SIGTERM/SIGINT handling.
function runStandalone (name, io) {
  const role = require('../../server/serve/roles').ROLES[name].start();
  return Promise.resolve().then(() => role.main(io.env)).then(() => undefined, error => {
    if (name === 'ui') { io.stderr.write(role.refusal(error)); return EX_CONFIG; }
    io.stderr.write('Socket edge unavailable\n');
    return 1;
  });
}

// The configuration phase: every selected role's loader, the operation lease
// and serve.internal, from the environment, before any listener or connection
// is opened. Returns the loaded configurations. A refusal closes what was
// acquired and throws.
function closePlacements (loaded) {
  const failures = [];
  for (const placement of [loaded?.realtimePreview?.ownership, loaded?.evaluatorPreview?.consumers?.realtime?.slicePeers]) {
    try { placement?.close?.(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}
function configure (names, source) {
  require('../../server/serve').refuseRetiredRoles(names);
  const loaded = {};
  try {
    // serve.internal belongs to the roles that call each other (api, realtime,
    // evaluator, tenant-admin) and to vcpool's inspection read. The admin role
    // serves the operator plane on its own listener (ADMIN_HOSTNAME/ADMIN_PORT)
    // and has no serve.internal.
    const listenerConfig = require('../../server/internal-api/listener-config');
    const internalNames = names.filter(name => listenerConfig.ROLES.includes(name));
    if (internalNames.length) loaded.internal = listenerConfig.resolve(internalNames, source);
    if (loaded.internal && loaded.internal.shutdownTimeoutMs > SHUTDOWN_BOUND_MS - CLOSE_MARGIN_MS) {
      throw new Error('serve.internal: NS_SERVE_INTERNAL_SHUTDOWN_TIMEOUT_MS must be at most ' + (SHUTDOWN_BOUND_MS - CLOSE_MARGIN_MS) +
        ' ms: the drain and closing storage must end before the ' + SHUTDOWN_BOUND_MS + ' ms shutdown bound');
    }
    loaded.operationConfig = require('../../server/serve/operation-cohort-config').load(source);
    if (names.includes('api')) loaded.preview = require('../../server/serve/preview-config').load(source);
    if (names.includes('realtime')) loaded.realtimePreview = require('../../server/realtime/config').load(source, loaded.internal);
    if (names.includes('evaluator')) loaded.evaluatorPreview = require('../../server/serve/evaluator-config').load(source, loaded.internal);
    if (names.includes('tenant-admin')) loaded.ownerPreview = require('../../server/serve/owner-preview-config').load(source);
    if (names.includes('admin')) loaded.adminPreview = require('../../server/serve/admin-config').load(source);
    if (names.includes('vcpool')) loaded.vcpoolPreview = require('../../tenant-connector/config').load(source);
    return loaded;
  } catch (error) {
    closePlacements(loaded);
    throw error;
  }
}

// Boot the named roles, open their listeners and stop them on SIGTERM or
// SIGINT. Shared with scripts/headless-test-server.js, which runs the api
// role without the multitenant check.
function runRoles (names, io, label, multitenant = false) {
  const serve = require('../../server/serve');
  try { serve.refuseRetiredRoles(names); } catch (error) {
    if (!(error instanceof serve.RoleError)) throw error;
    io.stderr.write(label + ': ' + error.message + '\n');return EX_USAGE;
  }
  const { PreviewConfigError } = require('../../server/serve/preview-config');
  const { ListenerError, readRaw } = require('../../server/serve/listeners');
  let env, language, preview, ownerPreview, evaluatorPreview, realtimePreview, adminPreview, vcpoolPreview, operationConfig, internal;

  if (multitenant) {
    try {
      const loaded = configure(names, io.env);
      ({ preview, ownerPreview, evaluatorPreview, realtimePreview, adminPreview, vcpoolPreview, operationConfig, internal } = loaded);
      // No single-tenant secrets, Mongo boot, localization or process env mutation.
      env = { HOSTNAME: readRaw(io.env, 'HOSTNAME') || '127.0.0.1', PORT: readRaw(io.env, 'PORT') || 1337 };
    } catch (error) {
      closePlacements({ operationConfig, realtimePreview, evaluatorPreview });
      io.stderr.write(label + ': ' + error.message + '\n');
      return EX_CONFIG;
    }
  } else {
    // Preserve the single-tenant headless profile.
    require('../../server/runtime-policy')();
    env = require('../../server/env')();
    language = require('../../language')();
    language.set(env.settings.language);
    language.loadLocalization(require('fs'));
  }

  // The signal handlers are installed before any role boots or any listener
  // announces readiness (round 3, O6): a SIGTERM that arrives while the roles
  // start is held, and the process closes its listeners and storage as soon
  // as start settles, instead of dying by the signal with storage open.
  let running = null, received = null, stopping = false, watchdog = null;
  // Ends a boot that is waiting for its datastore (lib/server/serve/datastore-wait.js).
  const startup = new AbortController();
  function arm (signal) {
    if (watchdog) return;
    watchdog = setTimeout(() => {
      const left = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];
      console.error(label + ': still open ' + SHUTDOWN_BOUND_MS + ' ms after ' + signal + ': ' + left.join(', '));
      process.exit(1);
    }, SHUTDOWN_BOUND_MS);
    watchdog.unref();
  }
  function release () {
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
  }
  function shutdown (signal) {
    if (stopping) return;
    if (!running) {
      if (received) return;
      received = signal;
      console.log(label + ': ' + signal + ' during startup, closing once the roles have started');
      arm(signal);
      startup.abort();
      return;
    }
    stopping = true;
    console.log(label + ': ' + signal + ', closing listeners and storage');
    arm(signal);
    running.stop().then(() => {
      release();
      process.exitCode = 0;
    }, err => {
      console.error(label + ': shutdown failed: ' + (err && err.message));
      process.exit(1);
    });
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return serve.start(names, env, language, io.env, { preview, ownerPreview, evaluatorPreview, realtimePreview, adminPreview, vcpoolPreview, operationConfig, internal, signal: startup.signal }).then(started => {
    running = started;
    if (received) shutdown(received);
    return undefined;
  }, err => {
    release();
    if (watchdog) clearTimeout(watchdog);
    closePlacements({ operationConfig, realtimePreview, evaluatorPreview });
    // A signal while the boot waited for the datastore: stopped as asked.
    if (received && err?.code === 'STARTUP_CANCELLED') return 0;
    if (err instanceof ListenerError || err instanceof PreviewConfigError) {
      io.stderr.write(label + ': ' + err.message + '\n');
      return EX_CONFIG;
    }
    io.stderr.write(label + ': could not start: ' +
      (multitenant ? startupFailure(err) : (err && err.message ? err.message : err)) + '\n');
    return 1;
  });
}

module.exports = { startupFailure, run, runRoles, runStandalone, configure, closePlacements, SHUTDOWN_BOUND_MS };
