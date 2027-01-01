'use strict';

// The socket-edge's route map (C5(6)): one upstream origin per realtime slice, in
// ordinal order, and the tenant's slice is core's own bucket (lib/pool-membership/slice).
// The deployment renders the map; this module only reads it. Moved from
// nightscout-deploy bindings/compose/multitenant/static-ownership.js (its reader;
// the Compose planner stays there). Settings:
//   NS_REALTIME_STATIC_ROUTE_MAP  JSON { version: 1, rule, count, upstreams: [origin, ...] }
//   NS_REALTIME_STATIC_COUNT      the realtime slice count K; must equal the map's count
// K follows the input (C5(6), 2026-12-04): any K core's slice function takes
// (slice.js shape(), MAX_MEMBERS), with no bound of its own.
const { bucket, shape, RULE } = require('../../pool-membership/slice');
const MAP = 'NS_REALTIME_STATIC_ROUTE_MAP';
const COUNT = 'NS_REALTIME_STATIC_COUNT';
const refused = () => new TypeError('STATIC_REALTIME_ROUTE_MAP');

function within (value) {
  try { shape(value, 0); return true; } catch { return false; }
}

function compile (value, expectedCount) {
  if (!within(expectedCount)) throw refused();
  if (!value || Object.keys(value).sort().join(',') !== 'count,rule,upstreams,version' ||
      value.version !== 1 || value.rule !== RULE || value.count !== expectedCount ||
      !Array.isArray(value.upstreams) || value.upstreams.length !== expectedCount ||
      new Set(value.upstreams).size !== expectedCount) throw refused();
  const upstreams = value.upstreams.map(origin => {
    if (typeof origin !== 'string') throw refused();
    let url; try { url = new URL(origin); } catch { throw refused(); }
    if (url.href !== origin || url.protocol !== 'http:' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash || Number(url.port) < 1024) throw refused();
    return origin;
  });
  return Object.freeze({
    route (tenant) { return { consumerOrigin: upstreams[bucket(tenant, expectedCount)] }; }
  });
}

function load (source) {
  const raw = source[MAP];
  const k = source[COUNT];
  if (typeof raw !== 'string' || typeof k !== 'string' || !/^[1-9][0-9]*$/.test(k) || !within(Number(k))) throw refused();
  let value; try { value = JSON.parse(raw); } catch { throw refused(); }
  return compile(value, Number(k));
}

module.exports = { MAP, COUNT, compile, load };
