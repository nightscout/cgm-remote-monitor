'use strict';

// The legacy move controller as the admin role composes it (roadmap sections 4,
// 4.6 and 4.10; lanes LM-K and LM-K2). Parts:
//   record.js / record-postgres.js  the per-tenant migration record
//   controller.js                   independent steps and their signals (no sequencing)
//   tools.js                        loader, comparator and catch-up as commands
//   lag.js                          the follower-lag signal: newest entry on each side
//   generation.js                   load's generation advance through the restore maintenance window
//   connector-subject.js            the tenant's connector subject (connectors never hold the root)
//   catchup.js                      the catch-up command's body (`nightscout legacy-catchup`)
//   connector.js                    set / clear the tenant's vcpool connector (admin REST)
//   settings.js                     applyClinical / applyDelivery / removeDelivery: lane LM-S
//   credentials.js                  enroll's credential carry (provisioning REST, LM-C import)
//   legacy.js                       the legacy adapter's reference command
//   rest.js                         internal HTTP operations and the route desired state
// No follower runs here: forward follow is the tenant's vcpool connector.
//
// The controller's database identity (NS_MIGRATION_PG) also writes the
// tenant's activity state once, at enroll, carrying the legacy site's state
// over with the existing operator activity store (section 4.7); its grants are
// record-postgres.grants(), tenant-activity/postgres grants({ operator }) on
// the control namespace, and writer-driven grants() on the evaluator's
// pending row (a state change marks the evaluator's work pending).
async function compose (config, { log = event => console.log('admin: ' + JSON.stringify(event)) } = {}) {
  const resources = [];
  try {
    const store = await require('./record-postgres').create({ connectionString: config.connectionString, namespace: config.namespace });
    resources.push(store);
    const activityStore = await require('../tenant-activity/postgres').create({ connectionString: config.connectionString, namespace: config.activity.namespace,
      capability: 'operator', applicationName: 'nightscout-admin-migration-activity',
      pending: { table: config.activity.pending.table, consumer: config.activity.pending.consumer } });
    resources.push(activityStore);
    const actor = tenant => ({ tenant, principal: config.operator.principal, consumer: config.operator.consumer });
    // Enroll only: carry the legacy site's activity state over (section 4.7).
    const activity = {
      async carry (tenant, state) {
        let row = await activityStore.read(tenant);
        if (!row) throw Object.assign(new Error('MIGRATION_ACTIVITY_UNAVAILABLE'), { code: 'MIGRATION_ACTIVITY_UNAVAILABLE', detail: 'not provisioned' });
        if (row.suspended !== (state === 'suspended')) row = await activityStore.transition(actor(tenant), state === 'suspended' ? 'suspend' : 'unsuspend');
        if (state !== 'suspended' && row.paused !== (state === 'paused')) row = await activityStore.transition(actor(tenant), state === 'paused' ? 'pause' : 'unpause');
        return row.state;
      },
      read: tenant => activityStore.read(tenant) };
    // The settings port (lane LM-S): the legacy environment read from one file per
    // tenant in NS_MIGRATION_SETTINGS_DIR, written through this listener's provisioning REST.
    const settings = require('./settings');
    const settingsPort = settings.create({ adminUrl: config.adminUrl, reader: settings.fileReader(config.settingsDir) });
    const rootSecret = require('./credentials').fileSecrets(config.credentialsDir);
    // The control namespace's restore window, on the controller's identity
    // (maintenance-window operatorGrants and a restore authority row per tenant).
    const generation = require('./generation').create({ connectionString: config.connectionString, namespace: config.activity.namespace,
      pending: { namespace: config.activity.pending.namespace, consumer: config.activity.pending.consumer } });
    resources.push(generation);
    const controller = require('./controller').create({
      store, activity, settingsPort,
      tools: require('./tools').create({ loader: config.loader, comparator: config.comparator, ...(config.catchup.length ? { catchup: config.catchup } : {}),
        credentialsDir: config.credentialsDir, outputDir: config.outputDir }),
      connector: require('./connector').create({ adminUrl: config.adminUrl, rootSecret }),
      legacy: require('./legacy').command(config.legacy),
      credentials: require('./credentials').create({ adminUrl: config.adminUrl, rootSecret }),
      lag: require('./lag').create({ multitenantUrl: config.multitenantUrl, rootSecret }),
      generation,
      settings: { multitenantUrl: config.multitenantUrl }
    });
    let closed = false;
    const verbs = require('./rest').create({ controller, admitted: () => !closed, log });
    const rest = withTools(verbs, config, () => closed);
    return Object.freeze({ controller, rest, async close () { closed = true; for (const resource of resources.reverse()) await resource.close(); } });
  } catch (error) {
    for (const resource of resources.reverse()) await resource.close().catch(() => {});
    throw error;
  }
}

// The comparator's internal operations (POST /v1/migration/tools/compare and
// /repair, lib/legacy-move/comparator/http.js) on the controller's listener,
// ahead of the verbs. Repair runs NS_MIGRATION_LOADER; both read the tenant's
// root secret as the controller's tools do (tools.credentialEnv).
const TOOLS = '/v1/migration/tools';
function withTools (verbs, config, isClosed = () => false, env = process.env) {
  const express = require('express');
  const tools = express();
  tools.disable('x-powered-by');
  tools.use(TOOLS, require('./comparator/http').createRouter({
    loader: config.loader.length ? require('./comparator/loader').create({ env: { ...env, NS_LOADER_COMMAND: JSON.stringify(config.loader) } }) : undefined,
    envFor: value => require('./tools').credentialEnv(config.credentialsDir, value && value.tenant, env) }));
  tools.use((req, res) => res.status(404).json({ code: 'ROUTE_NOT_FOUND' }));
  // eslint-disable-next-line no-unused-vars -- express identifies an error handler by its four parameters.
  tools.use((error, req, res, next) => { const client = error.status >= 400 && error.status < 500; res.status(client ? error.status : 500).json({ code: client ? 'MIGRATION_INPUT_INVALID' : 'MIGRATION_TOOL_FAILED' }); });
  const isTools = url => typeof url === 'string' && (url === TOOLS || url.startsWith(TOOLS + '/') || url.startsWith(TOOLS + '?'));
  return Object.freeze({ prefix: verbs.prefix, matches: verbs.matches,
    handle: (req, res) => !isTools(req.url) ? verbs.handle(req, res)
      : isClosed() ? res.writeHead(503, { 'content-type': 'application/json' }).end('{"code":"SERVICE_CLOSED"}') : tools(req, res) });
}

module.exports = { compose, withTools, TOOLS };
