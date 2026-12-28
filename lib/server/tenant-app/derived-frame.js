'use strict';

const sandbox = require('../../sandbox');
const environment = require('./environment');

// Property setters only. The notification/connector phases of the server
// plugin lifecycle are deliberately not part of a derived REST read.
// Keep the factories lazy and in the original evaluation order.
const modules = Object.freeze([
  () => require('../../plugins/bgnow'),
  () => require('../../plugins/rawbg'),
  () => require('../../plugins/direction'),
  () => require('../../plugins/upbat'),
  () => require('../../plugins/ar2'),
  () => require('../../plugins/errorcodes'),
  () => require('../../plugins/iob'),
  () => require('../../plugins/cob'),
  () => require('../../plugins/pump'),
  () => require('../../plugins/openaps'),
  () => require('../../plugins/xdripjs'),
  () => require('../../plugins/loop'),
  () => require('../../plugins/boluswizardpreview'),
  () => require('../../plugins/cannulaage'),
  () => require('../../plugins/sensorage'),
  () => require('../../plugins/insulinage'),
  () => require('../../plugins/batteryage'),
  () => require('../../plugins/basalprofile'),
  () => require('../../plugins/dbsize'),
  () => require('../../plugins/runtimestate')
]);

module.exports = function derivedFrame ({ env, frame, language }) {
  if (!environment.isSafe(env) || !frame?.ddata || !language) {
    throw new TypeError('Derived frame requires a tenant environment and completed snapshot');
  }
  const levels = { ...require('../../levels'), translate: language.translate };
  const ctx = { settings: env.settings, language, levels, moment: require('moment-timezone'),
    ddata: frame.ddata };
  const sbx = sandbox().serverInit(env, ctx);
  for (const load of modules) {
    const plugin = load()(ctx);
    if (env.settings.enable.includes(plugin.name) && typeof plugin.setProperties === 'function') {
      // Unlike the evaluator's logged-and-continued failure, a failed REST
      // computation must not be reported as a successful partial response.
      plugin.setProperties(sbx.withExtendedSettings(plugin));
    }
  }
  return sbx;
};
