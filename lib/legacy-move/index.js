'use strict';

// The legacy move controller as the admin role composes it (roadmap section 4;
// lane LM-K). Parts:
//   record.js / record-postgres.js  the per-tenant migration record
//   controller.js                   verbs and sequencing
//   tools.js                        the loader and comparator as commands
//   follower.js                     the tenant connector in either direction
//   credentials.js                  enroll's credential carry, by provisioning's REST contract
//   rest.js                         internal HTTP operations and the route desired state
// Single writer: run one admin process with NS_MIGRATION_PG. The followers run
// in that process and restart from the record when it starts.
async function compose (config, { log = event => console.log('admin: ' + JSON.stringify(event)) } = {}) {
  const store = await require('./record-postgres').create({ connectionString: config.connectionString, namespace: config.namespace });
  const credentialFile = require('./follower').fileCredentials(config.credentialsDir);
  const follower = require('./follower').create({ credentials: credentialFile, pollMs: config.followPollSeconds * 1000,
    log: (level, tenant, message) => log({ component: 'migration-follower', level, tenant, message }) });
  const controller = require('./controller').create({
    store, follower,
    tools: require('./tools').create({ loader: config.loader, comparator: config.comparator, outputDir: config.outputDir }),
    credentials: require('./credentials').create({ adminUrl: config.adminUrl, rootSecret: credentialFile }),
    settings: { cleanPeriodMs: config.cleanPeriodSeconds * 1000, drainMs: config.drainSeconds * 1000,
      rollbackWindowMs: config.rollbackWindowHours * 3600000, multitenantUrl: config.multitenantUrl }
  });
  let closed = false;
  try {
    const resumed = await controller.resume();
    log({ operation: 'migration-resume', followers: resumed });
  } catch (error) { await follower.close(); await store.close(); throw error; }
  const rest = require('./rest').create({ controller, admitted: () => !closed, log });
  return Object.freeze({ controller, rest, async close () { closed = true; await follower.close(); await store.close(); } });
}

module.exports = { compose };
