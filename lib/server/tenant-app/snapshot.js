'use strict';

const acquisition = require('../../data/private-acquisition');
const scope = require('../../storage/tenant-scope');
const environment = require('./environment');
const { objectAge } = require('../cache');

const METHODS = {
  entries: 'list', treatments: 'list', devicestatus: 'list', activity: 'list',
  profile: 'last', food: 'list'
};

function entriesPage (page, result, headerOnly) {
  if (result === null) return null;
  if (!page.includeHeader) {
    if (headerOnly && result.length && !acquisition.isHeaderSgv(result[0])) return null;
    return { docs: result };
  }
  if (!result.header || acquisition.isHeaderSgv(result.header)) return result;
  // An SGV of zero is a cache entry but cannot set Last-Modified. An all/SGV
  // page may still contain the last usable SGV, or exhaust all candidates.
  if ((page.type === null || page.type === 'sgv') &&
      (result.docs.length < page.count || result.docs.some(acquisition.isHeaderSgv))) return { docs: result.docs };
  return null;
}

// A treatments or device-status page holds the newest rows of the window and
// every exception. Where the storage read has no total order, rows of equal
// age that could decide the page leave it to the whole-window read.
function windowPage (page, result, ctx) {
  if (!result) return null;
  if (result.ordered) return { docs: result.docs };
  const ages = ctx.ddata.processRawDataForRuntime(result.docs).map(objectAge)
    .filter(Number.isFinite).sort((a, b) => b - a);
  for (let i = 1; i < ages.length && i <= page.count; i++) if (ages[i - 1] === ages[i]) return null;
  return { docs: result.docs };
}

module.exports = function snapshot ({ tenant, ports, env, language } = {}) {
  if (typeof tenant !== 'string' || !environment.isSafe(env) || !language) {
    throw new TypeError('Snapshot requires an explicit tenant environment and language');
  }
  for (const [logical, method] of Object.entries(METHODS)) {
    if (!ports || !ports[logical] || ports[logical].tenant !== tenant ||
        typeof ports[logical].store?.[method] !== 'function') {
      throw new TypeError('Snapshot requires a tenant-bound ' + logical + ' port');
    }
  }
  // dbsize is not offered on multitenant: no statistics port, and the loader keeps its empty statistics.
  if (ports.stats !== undefined && (ports.stats === null || ports.stats.tenant !== tenant || typeof ports.stats.read !== 'function')) {
    throw new TypeError('Snapshot requires tenant-local statistics');
  }
  return Object.freeze({
    tenant,
    async loadRaw (logical, { at = Date.now(), follower, entriesHeaderOnly } = {}) {
      if (!['entries', 'treatments', 'devicestatus'].includes(logical) ||
          typeof at !== 'number' || !Number.isFinite(at) ||
          !Number.isFinite(new Date(at).getTime()) || !Number.isFinite(new Date(at - 3 * 86400000).getTime())) {
        throw new TypeError('Raw acquisition requires a supported domain and loadable instant');
      }
      const current = scope.currentTenant();
      if (current && current !== tenant) throw new Error('Snapshot tenant scope mismatch');
      return scope.withTenant(tenant, async () => {
        const ctx = acquisition.createContext({ settings: env.settings, language });
        const port = ports[logical];
        const ddata = await acquisition.loadRaw(env, ctx, logical, at, async query => {
          const page = entriesHeaderOnly ? { type: 'sgv', count: 1 } : follower;
          if (logical === 'entries' && page && port.readFollowerEntries) {
            const range = query.find.date;
            const result = await port.readFollowerEntries({ ...page, from: range.$gte, to: range.$lte });
            const accepted = entriesPage(page, result, entriesHeaderOnly);
            if (accepted) return accepted;
          }
          if (logical !== 'entries' && follower && port.readFollowerWindow) {
            const range = query.find.created_at;
            const result = await port.readFollowerWindow({ count: follower.count, from: range.$gte, to: range.$lte });
            const accepted = windowPage(follower, result, ctx);
            if (accepted) return accepted;
          }
          return new Promise((resolve, reject) => port.store.list(query,
            (error, docs) => error ? reject(error) : resolve({ docs })));
        }, { entriesHeaderOnly });
        return Object.freeze({ tenant, ddata, cache: ctx.cache, bus: ctx.bus });
      });
    },
    async load ({ at = Date.now() } = {}) {
      if (typeof at !== 'number' || !Number.isFinite(at)) throw new TypeError('Snapshot requires an instant in milliseconds');
      const current = scope.currentTenant();
      if (current && current !== tenant) throw new Error('Snapshot tenant scope mismatch');
      return scope.withTenant(tenant, () => new Promise((resolve, reject) => {
        const errors = [];
        const ctx = acquisition.createContext({ settings: env.settings, language });
        for (const [logical, method] of Object.entries(METHODS)) {
          ctx[logical] = {
            [method] (...args) {
              const callback = args.pop();
              try {
                ports[logical].store[method](...args, (error, docs) => {
                  if (!error && !Array.isArray(docs)) error = new TypeError('Snapshot port did not return documents: ' + logical);
                  if (error) errors.push(error);
                  if (!error && ['entries', 'treatments', 'devicestatus'].includes(logical) &&
                      Object.keys(args[0]?.find || {}).length === 1) {
                    ctx.cache.insertDataRef(logical, ctx.ddata.processRawDataForRuntime(docs));
                  }
                  try { callback(error, docs); } catch (failure) { reject(failure); }
                });
              } catch (error) {
                errors.push(error);
                callback(error);
              }
            }
          };
        }
        ctx.store = { db: { async stats () {
          try {
            if (!ports.stats) return null;
            const result = await ports.stats.read();
            return { dataSize: result.dataSize, indexSize: result.indexSize };
          } catch (error) {
            errors.push(error);
            throw error;
          }
        } } };
        acquisition.load(env, ctx, { lastUpdated: at, frame: true }, (error, ddata) => {
          // The shipping loader logs and continues after individual failures.
          // A tenant endpoint must not label a partial snapshot a success.
          if (error || errors.length) return reject(error || errors[0]);
          resolve(Object.freeze({ tenant, ddata, cache: ctx.cache, bus: ctx.bus }));
        });
      }));
    }
  });
};
