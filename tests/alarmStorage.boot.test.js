'use strict';
require('should');

// Boots the server against a real MongoDB and checks that alarm snooze storage
// is wired in, and that it stays off when another site could share its name.
// Skipped when no connection string is configured.
const safety = require('./lib/production-safety');

describe('alarm snooze storage at boot', function bootStorage () {
  this.timeout(60000);

  const suffix = '_' + process.pid + '_' + Date.now();
  const snoozeName = 'boot_test_alarmsnooze' + suffix;
  const treatmentName = 'boot_test_treatments' + suffix;

  before(function checkEnvironment () {
    if (!require('../lib/server/env')().storageURI) return this.skip();
    safety.preflightCheck();
  });

  async function bootWith (change) {
    var originalSecret = process.env.API_SECRET;
    process.env.API_SECRET = 'alarm storage boot test secret';
    try {
      var env = require('../lib/server/env')();
      env.IMPORT_CONFIG = null;
      env.extendedSettings.connect = {};
      env.extendedSettings.bridge = {};
      env.extendedSettings.mmconnect = {};
      env.alarm_snooze_sharing = true;
      change(env);
      var boot = require('../lib/server/bootevent');
      var ctx = await new Promise(function startServer (resolve) {
        boot(env, require('../lib/language')()).boot(resolve);
      });
      ctx.env = env;
      return ctx;
    } finally {
      if (originalSecret === undefined) delete process.env.API_SECRET;
      else process.env.API_SECRET = originalSecret;
    }
  }

  async function hasTtlIndex (ctx, name) {
    for (var attempt = 0; attempt < 50; attempt++) {
      var indexes = await ctx.store.db.collection(name).indexes().catch(function emptyIndexes () { return []; });
      var ttl = indexes.filter(function expiryIndex (index) { return index.key.expiresAt === 1; });
      if (ttl.length === 1 && ttl[0].expireAfterSeconds === 0) return true;
      await new Promise(function waitForIndex (resolve) { setTimeout(resolve, 100); });
    }
    return false;
  }

  it('binds alarm storage and creates its TTL index in the configured collection', async function configuredName () {
    var ctx = await bootWith(function chooseName (env) { env.alarmsnooze_collection = snoozeName; });
    try {
      (typeof ctx.alarmStorage.getSnoozes).should.equal('function');
      (await hasTtlIndex(ctx, snoozeName)).should.equal(true);
    } finally {
      await ctx.store.db.collection(snoozeName).drop().catch(function ignoreMissing () {});
      ctx.bus.teardown();
    }
  });

  it('leaves sharing off when ALARM_SNOOZE_SHARING is off', async function disabled () {
    var ctx = await bootWith(function turnOff (env) { env.alarm_snooze_sharing = false; });
    try {
      (ctx.alarmStorage === undefined).should.equal(true);
    } finally {
      ctx.bus.teardown();
    }
  });

  it('leaves sharing off when another collection is renamed and the snooze one is not', async function renamed () {
    var ctx = await bootWith(function changeName (env) { env.treatments_collection = treatmentName; });
    try {
      (ctx.alarmStorage === undefined).should.equal(true);
    } finally {
      await ctx.store.db.collection(treatmentName).drop().catch(function ignoreMissing () {});
      ctx.bus.teardown();
    }
  });
});
