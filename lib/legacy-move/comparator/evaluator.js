'use strict';

// Evaluator outputs of one site at one instant, for the comparator (lane LM-D):
// the alarm state (notifications emitted and requested) and the properties
// the main page reads, from the shipping clinical cycle (lib/data/views
// evaluateCycle: sandbox, setProperties, checkNotifications, notifications).
//
// A single site has no read of its current alarm state; its alarms leave by
// socket and push only on a change. So the comparator does not read either
// side's evaluator. It runs the one evaluation both modes ship, at the same
// instant, over what each site serves: the cycle's own bounded reads go to
// that site's API v1 (so each side answers with its own query semantics), and
// its settings are that site's status settings projected as a multitenant
// tenant's environment is (lib/server/tenant-app/environment.js). Two sites
// that serve the same records and settings give the same alarms and
// properties; a difference names what a family would see differently.
//
// Limits (stated in the receipt): server-only plugin settings that a single
// site does not serve (for example CAGE_ENABLE_ALERTS) are not visible over
// HTTP and take their defaults on both sides; dbsize and runtimestate describe
// the storage and the process, not the tenant's data, and are not compared.
const fs = require('node:fs');
const environment = require('../../server/tenant-app/environment');
const createViews = require('../../data/views');

const NOT_COMPARED = Object.freeze(['dbsize', 'runtimestate']);
const UNBOUNDED = 100000;

function stores (site) {
  const read = resource => (q, cb) => {
    const query = typeof q === 'function' ? {} : q;
    const done = typeof q === 'function' ? q : cb;
    site.list(resource, query.find, query.count || UNBOUNDED).then(rows => done(null, rows), done);
  };
  return {
    entries: { list: read('/api/v1/entries.json') },
    treatments: { list: read('/api/v1/treatments.json') },
    devicestatus: { list: read('/api/v1/devicestatus.json') },
    activity: { list: read('/api/v1/activity.json') },
    food: { list: read('/api/v1/food.json') },
    // The newest profile document, as ctx.profile.last answers it.
    profile: { last: cb => site.list('/api/v1/profile.json', {}, 1).then(rows => cb(null, rows.slice(0, 1)), cb) }
  };
}

// The settings a tenant's environment carries, from a status.json body.
function environmentOf (status) {
  if (!status || typeof status !== 'object' || !status.settings || typeof status.settings !== 'object') {
    throw Object.assign(new Error('COMPARE_STATUS_SETTINGS'), { code: 'COMPARE_STATUS_SETTINGS' });
  }
  return environment({ settings: status.settings, extendedSettings: status.extendedSettings || {} });
}

const json = value => JSON.parse(JSON.stringify(value === undefined ? null : value));
// Properties embed records (cob.lastCarbs, for one), and each site stamps its own
// write clock on a record; those clocks are not compared here either.
const SERVER_CLOCKS = Object.freeze(['srvCreated', 'srvModified']);
function withoutServerClocks (value) {
  if (Array.isArray(value)) return value.map(withoutServerClocks);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SERVER_CLOCKS.includes(key)).map(([key, inner]) => [key, withoutServerClocks(inner)]));
}
const alarm = n => ({ level: n.level, group: n.group || null, title: n.title || null, message: n.message || null,
  plugin: (n.plugin && n.plugin.name) || null, isAnnouncement: !!n.isAnnouncement, clear: !!n.clear });
const request = n => ({ kind: n.kind, level: n.level, group: n.group || null, title: n.title || null,
  message: n.message || null, plugin: (n.plugin && n.plugin.name) || null });

async function evaluate (site, status, at) {
  const env = environmentOf(status);
  const language = require('../../language')(fs);
  language.set(env.settings.language);
  const ctx = { settings: env.settings, language, moment: require('moment-timezone'),
    levels: { ...require('../../levels'), translate: language.translate }, ...stores(site) };
  const views = createViews(env, ctx);
  const set = await new Promise((resolve, reject) => views.materialise('properties',
    { now: at, dbstats: { dataSize: 0, indexSize: 0, fileSize: 0 } }, (error, value) => error ? reject(error) : resolve(value)));
  const result = views.evaluateCycle(set);
  const properties = withoutServerClocks(json(result.properties));
  for (const name of NOT_COMPARED) delete properties[name];
  return { alarms: { emitted: result.emitted.map(alarm), requested: result.requested.map(request) }, properties };
}

module.exports = { evaluate, environmentOf, withoutServerClocks, NOT_COMPARED };
