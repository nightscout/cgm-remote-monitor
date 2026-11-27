'use strict';

// The legacy move controller as the admin role composes it (roadmap sections 4
// and 4.6; lane LM-K). Parts:
//   record.js / record-postgres.js  the per-tenant migration record
//   controller.js                   verbs and sequencing
//   tools.js                        loader, comparator and rollback catch-up as commands
//   catchup.js                      the catch-up command's body (`nightscout legacy-catchup`)
//   connector.js                    set / clear the tenant's vcpool connector (admin REST)
//   settings (port)                 applyClinical / applyDelivery / removeDelivery: lane LM-S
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
    // The settings import is lane LM-S's; until it is composed every call refuses.
    const unavailable = async () => { throw Object.assign(new Error('MIGRATION_SETTINGS_UNAVAILABLE'), { code: 'MIGRATION_SETTINGS_UNAVAILABLE', detail: 'settings import not composed (lane LM-S)' }); };
    const settingsPort = { applyClinical: unavailable, applyDelivery: unavailable, removeDelivery: unavailable };
    const rootSecret = require('./credentials').fileSecrets(config.credentialsDir);
    const controller = require('./controller').create({
      store, activity, settingsPort,
      tools: require('./tools').create({ loader: config.loader, comparator: config.comparator, ...(config.catchup.length ? { catchup: config.catchup } : {}),
        credentialsDir: config.credentialsDir, outputDir: config.outputDir }),
      connector: require('./connector').create({ adminUrl: config.adminUrl, rootSecret }),
      legacy: require('./legacy').command(config.legacy),
      credentials: require('./credentials').create({ adminUrl: config.adminUrl, rootSecret }),
      settings: { cleanPeriodMs: config.cleanPeriodSeconds * 1000, drainMs: config.drainSeconds * 1000,
        rollbackWindowMs: config.rollbackWindowHours * 3600000, multitenantUrl: config.multitenantUrl }
    });
    let closed = false;
    const rest = require('./rest').create({ controller, admitted: () => !closed, log });
    return Object.freeze({ controller, rest, async close () { closed = true; for (const resource of resources.reverse()) await resource.close(); } });
  } catch (error) {
    for (const resource of resources.reverse()) await resource.close().catch(() => {});
    throw error;
  }
}

module.exports = { compose };
