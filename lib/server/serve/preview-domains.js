'use strict';

const express = require('express');
const { EventEmitter } = require('node:events');
const scope = require('../../storage/tenant-scope');
const catalogue = require('../tenant-app/domain-catalogue');
const postgresDomains = require('./postgres-domains');
const Collection = require('../../api3/generic/collection');
const purifier = require('../purifier');
const createData = require('../../data/ddata');
const createCache = require('../cache');
const createLegacy = require('../tenant-app/legacy-domains');
const environment = require('../tenant-app/environment');
const statusAuthorization = require('../tenant-app/status-authorization');
const snapshot = require('../tenant-app/snapshot');
const sharedRestContext = require('../tenant-app/shared-rest-context');
const language = require('../../language')();
const sharedLegacyRoutes = require('../tenant-app/shared-legacy-routes');
const application = require('../../../package.json');
const { isUnavailable } = require('../../storage/failures');
const sharedV3Routes = require('../tenant-app/shared-v3-routes');
const { port: storagePort } = require('../tenant-app/storage-unavailable');
const { parseCount } = require('../count');
const { ENTRIES_DEFAULT_COUNT } = require('../../constants');
const { legacyQuery } = require('../../middleware/configure-request');
// Noncacheable raw handlers still read these empty fields before selecting
// storage. This sentinel contains no mutable/request/tenant state.
const EMPTY_RAW = Object.freeze([]);
const EMPTY_RAW_CACHE = Object.freeze({ entries: EMPTY_RAW, treatments: EMPTY_RAW, devicestatus: EMPTY_RAW,
  getDataRef: () => [] });

function followerPage (model, query) {
  let type = model || null;
  if (!model && query.find) {
    if (typeof query.find !== 'object' || Array.isArray(query.find)) return;
    if (Object.hasOwn(query.find, 'type')) {
      const filter = query.find.type;
      type = filter && typeof filter === 'object' && Object.keys(filter).length === 1 ? filter.$eq : filter;
      if (typeof type !== 'string') return;
    }
  }
  if (type !== null && !['sgv', 'mbg', 'cal'].includes(type)) return;
  const count = parseCount(query.count || ENTRIES_DEFAULT_COUNT);
  if (count) return { type, count, includeHeader: !model };
}

// The count the treatments and device-status handlers serve from the cache:
// their default when none is given, else a plain positive whole number. Any
// other spelling keeps the whole-window read and the handler's own reading.
function windowPage (logical, query) {
  const given = query.count;
  if (given === undefined || given === '') return { count: logical === 'treatments' ? 100 : 10 };
  if (typeof given !== 'string' || !/^[1-9][0-9]*$/.test(given)) return;
  const count = parseCount(given);
  if (count) return { count };
}

function snapshotFailure (error) {
  const failure = new Error('Tenant snapshot failed', { cause: error });
  failure.code = 'TENANT_SNAPSHOT_INTERNAL';
  if (isUnavailable(error)) failure.code = 'TENANT_SNAPSHOT_UNAVAILABLE';
  return failure;
}

// Freezes the environment and every plain value under it, in place: a write to
// the process environment throws in place of reaching another tenant's request.
function freeze (value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}
const SOCKET_DOMAINS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profile', 'food', 'activity']);

// One storage port per collection and source, one APIv3 Collection per
// collection and one legacy wrapper graph, built once for the process. None
// holds a tenant: every storage call takes its tenant from the tenant scope
// (lib/storage/tenant-scope.js) when it runs, and an unbound call is refused
// before any SQL (lib/storage/postgres-connection.js tenantId). What stays per
// tenant is on the tenant's registry record: its label keys (C3(4)) and the
// last display environment its metadata routes used.
module.exports = async function previewDomains ({ config, connection, exchange, displaySettings, servingState, storageHint, currentGeneration }) {
  const data = express.Router();
  const storageCatalogues = postgresDomains.cataloguesFor(config);
  // The storage environment is the same for every tenant: display settings are
  // read per request (presentation-environment) and never written here.
  const env = environment({});
  for (const logical of config.domains) env[logical + '_collection'] = logical;
  freeze(env);
  const tenantOf = req => req.tenantContext?.tenant || scope.requireTenant('API tenant selection');
  const known = tenant => { if (!config.bindings.has(tenant)) throw new Error('Unknown preview tenant'); return tenant; };
  // Label keys are tenant-scoped ids, so they stay with the tenant: on its
  // bounded registry record, for the lifecycle generation the request runs in.
  const labelKeys = currentGeneration && config.tenantRecord ? require('../../storage/lean-label-keys').create({
    generation: () => currentGeneration(scope.requireTenant('lean label keys')),
    home: () => config.tenantRecord(scope.requireTenant('lean label keys'))
  }) : undefined;
  function leanLayout (logical) {
    const selected = storageCatalogues[logical]?.migrations.some(m => m.operation?.kind === 'lean-clinical-v1' && m.operation.domain === logical);
    if (!selected) return undefined;
    if (!config.namespaces.storageKeys) throw new Error('Lean clinical storage requires an installation key namespace');
    return { domain: logical, namespace: config.namespaces[logical], storageKeysNamespace: config.namespaces.storageKeys, ...(labelKeys ? { labelKeys } : {}) };
  }
  const storageVersion = await connection.withTenant('00000000-0000-0000-0000-000000000000', async () =>
    (await connection.query("SELECT current_setting('server_version') AS version")).rows[0].version);
  data.use((req, res, next) => scope.withTenant(req.tenantContext.tenant, next));
  const v3Names = config.domains.filter(name => catalogue.get(name).v3);
  const legacyNames = config.legacyEnabled ? config.domains.filter(name => catalogue.get(name).legacy) : [];
  const legacyRoutes = config.legacyEnabled ? sharedLegacyRoutes({ domains: legacyNames }) : null;
  const metadataRoutes = config.contextEnabled ? sharedRestContext({
    versionInfo: { name: application.name, version: application.version,
      storage: { storage: 'PostgreSQL', version: storageVersion } },
    admitted: { 1: legacyNames, 2: legacyNames, 3: v3Names }, servingState
  }) : null;

  // The APIv3 handlers' post-write `storage-socket-*` events on this bus become
  // realtime hints; the listener reads the tenant from the scope when one fires.
  const bus = new EventEmitter(), ports = new Map();
  if (storageHint) storageHint.attach(bus);
  for (const logical of config.domains) {
    const domain = catalogue.get(logical), { factory } = postgresDomains.get(logical);
    const table = config.namespaces[logical] + '.' + logical;
    const options = source => ({ connection, lean: leanLayout(logical), catalogue: storageCatalogues[logical], table, bus, env, source });
    if (domain.v3) {
      ports.set(logical + ':v3', factory(options('v3')));
    }
    if (config.legacyEnabled && domain.legacy) {
      // The selected treatments catalogue supports single-site fallback order on writes.
      const natural = logical === 'treatments' && !!config.socketForwarding ? { naturalOrder: true } : {};
      ports.set(logical + ':v1/internal', factory({ ...options('v1/internal'), ...natural }));
    }
    if (config.socketForwarding && SOCKET_DOMAINS.includes(logical)) {
      const selected = ['treatments', 'devicestatus', 'profile'].includes(logical)
        ? await require('../tenant-socket-order-port')({
          namespace: config.namespaces[logical], connection, logical, env, bus, lean: leanLayout(logical), catalogue: storageCatalogues[logical] })
        : logical === 'activity' ? require('../../storage/postgres-collection-intent')({ connection, table, logical, bus, env, source: 'socket' })
          : factory(options('socket'));
      // The selected T/D order constructors and activity return committed
      // intent steps; adapt only those known steps to the storage port shape.
      ports.set(logical + ':socket', ['treatments', 'devicestatus', 'activity'].includes(logical)
        ? storagePort(selected) : selected);
    }
  }
  // The process's storage ports (lib/storage/ports.js): the PostgreSQL set.
  const storagePorts = Object.freeze({
    resolve ({ logical, source }) {
      const port = ports.get(logical + ':' + source);
      if (!port) throw new TypeError('Trusted storage port is unavailable: ' + logical + ':' + source);
      return port;
    },
    rules: require('../../storage/postgres-write-rules')
  });

  // Routes, settings and Collections belong to the configured API. A handler's
  // storage call selects its tenant from the scope bound above; pruning is not
  // configured on multitenant, so a Collection keeps no tenant state.
  const v3Context = { bus, purifier: purifier({}, {}) }, collections = {};
  const sharedV3 = sharedV3Routes({ names: v3Names,
    resolve: (req, logical) => ({ ctx: v3Context, env, app: v3Settings, col: collections[logical] }) });
  const v3Settings = sharedV3.settings();
  for (const logical of v3Names) collections[logical] = new Collection({
    ctx: v3Context, env, app: v3Settings, colName: logical, storageColName: logical,
    ...catalogue.get(logical), ...storagePorts.resolve({ logical, source: 'v3' }), rules: storagePorts.rules
  });
  Object.freeze(collections);

  // The legacy wrappers read their frame (bus, ddata, cache) from the shared
  // legacy request that is running. Outside one (snapshot reads) they get an
  // inert frame that retains nothing between calls, and cannot be assigned.
  let legacyGraph;
  if (config.legacyEnabled) {
    const idle = Object.freeze({ purifier: purifier({}, {}), cache: EMPTY_RAW_CACHE,
      get bus () { return new EventEmitter(); }, get ddata () { return createData(); } });
    const frame = () => legacyRoutes.currentContext(scope.currentTenant());
    const facade = { storagePorts };
    for (const field of ['bus', 'purifier', 'ddata', 'cache']) Object.defineProperty(facade, field, {
      enumerable: true, get: () => (frame() || idle)[field],
      set: value => { const current = frame(); if (!current) throw new Error('Legacy frame is not selected'); current[field] = value; }
    });
    legacyGraph = createLegacy({ env, ctx: facade, domains: legacyNames });
  }
  function framesFor (tenant, localEnv) {
    const snapshotPorts = Object.fromEntries(legacyNames.map(logical => [logical,
      { tenant, store: legacyGraph.context[logical] }]));
    if (snapshotPorts.entries) {
      snapshotPorts.entries.readFollowerEntries = options => ports.get('entries:v1/internal').storage.readFollowerEntries(options);
    }
    for (const logical of ['treatments', 'devicestatus']) {
      if (snapshotPorts[logical]) snapshotPorts[logical].readFollowerWindow = options =>
        ports.get(logical + ':v1/internal').storage.readFollowerWindow?.(options) ?? null;
    }
    return snapshot({ tenant, ports: snapshotPorts, env: localEnv, language });
  }
  const contextFor = (tenant, localEnv) => metadataRoutes ? metadataRoutes.forContext({
    tenant, env: localEnv, collections, statusAuthorization: statusAuthorization({ tenant, exchange })
  }) : null;
  // The display environment a tenant's metadata routes last used, kept on its
  // registry record so a status poll does not rebuild it (presentation-environment).
  function presentationState (tenant) {
    const record = config.tenantRecord ? config.tenantRecord(tenant) : undefined;
    return record ? (record.presentation || (record.presentation = {})) : {};
  }
  // Nothing is built for a tenant. A caller that names one outside a resolved
  // request loads its registry record here; a request has already pinned it.
  async function prepareTenant (tenant) {
    if (!config.bindings.has(tenant) && config.prepareRegistryTenant) await config.prepareRegistryTenant(tenant);
    known(tenant);
  }
  data.use((req, res, next) => {
    const tenant = req.tenantContext.tenant;
    if (!config.bindings.has(tenant)) return next();
    return sharedV3.router(req, res, error => {
      if (error || !metadataRoutes) return next(error);
      return contextFor(tenant, env).v3(req, res, next);
    });
  });
  const safeRoutes = config.contextEnabled ? {
    1: ['/status', '/verifyauth'],
    2: ['/status', '/verifyauth', '/authorization/permissions', '/authorization/permissions/trie'],
    3: ['/status', '/version', '/lastModified', '/versions']
  } : {};
  const legacyRouter = config.legacyEnabled || config.contextEnabled ? async (req, res, next) => {
    try {
      const tenant = known(scope.requireTenant('legacy preview route'));
      // Only display/derived READs select current tenant configuration. In
      // particular raw POST/PUT/DELETE and credential exchange retain their
      // storage environment and cannot depend on this reader's availability.
      const metadata = (safeRoutes[req.baseUrl === '/api/v2' ? 2 : 1] || [])
        .includes(req.path.replace(/\.[a-z]+$/i, '').replace(/\/$/, ''));
      const presentation = require('../tenant-app/presentation-environment');
      if (displaySettings && presentation.consumesDisplay(req)) await req.tenantAuthenticate();
      const state = metadata ? presentationState(tenant) : undefined;
      const operationEnv = await presentation.forRequest({ reader: displaySettings, tenant,
        env, request: req, domains: config.domains, metadataState: state });
      // Most raw/derived handlers finish without using metadata fallback.
      // Construct its tenant-bound route closures only if that fallback is reached.
      let operationContext;
      function contextForRequest () {
        if (operationContext !== undefined) return operationContext;
        if (state && state.contextEnv === operationEnv) return (operationContext = state.context);
        operationContext = contextFor(tenant, operationEnv);
        if (state) Object.assign(state, { contextEnv: operationEnv, context: operationContext });
        return operationContext;
      }
      let requestFrames;
      const frames = () => requestFrames || (requestFrames = framesFor(tenant, operationEnv));
      const operationFrames = metadata ? undefined : {loadRaw: (...args) => frames().loadRaw(...args), load: (...args) => frames().load(...args)};
      function contextRoutes (error) {
        if (error) return next(error);
        // Some shipping raw handlers call next after sending their result.
        // They must not enter metadata authorization or try a second reply.
        if (res.headersSent) return;
        const operationContext = contextForRequest();
        if (!operationContext) return next();
        return operationContext.legacy(req, res, error => {
          if (error) return next(error);
          return req.baseUrl === '/api/v2' ? operationContext.v2(req, res, next) : next();
        });
      }
      if (!config.legacyEnabled || metadata) {
        const common = contextForRequest().common;
        return common(req, res, contextRoutes);
      }
      // The raw handlers own their storage queries. Only the three handlers
      // with shipping cache behavior need an acquisition, for their own domain.
      // Keep private mutable context per request, but construct only its routes.
      const rawPath = req.path.replace(/\.(json|svg|csv|txt|png|html|tsv)$/i, '').replace(/\/$/, '');
      const match = /^\/(entries|treatments|devicestatus|profile|profiles|food|activity)(?:\/([^/]+))?$/.exec(rawPath);
      const logical = match && (match[1] === 'profiles' ? 'profile' : match[1]);
      const alias = /^\/(echo|count|slice|times)(?:\/([^/]+))?/.exec(rawPath);
      const rawDomains = logical && legacyNames.includes(logical) ? [logical]
        : alias ? [...new Set(['entries', ...(legacyNames.includes(alias[2]) ? [alias[2]] : [])])] : null;
      const rawEntries = logical === 'entries';
      const read = ['GET', 'HEAD'].includes(req.method);
      const query = legacyQuery(req);
      const otherEntryFilter = query.find && typeof query.find === 'object' &&
        !Array.isArray(query.find) && Object.keys(query.find).some(key => key !== 'type');
      const countOnly = Object.keys(query).every(key => key === 'count');
      const rawCache = read && rawDomains && logical && (
        rawEntries ? !match[2] || (match[2] !== 'current' && !require('../object-id-forms').isHexId(match[2]) && !otherEntryFilter)
          : ['treatments', 'devicestatus'].includes(logical) && !match[2] && countOnly) ? logical : null;
      const follower = rawCache === 'entries' ? (otherEntryFilter ? undefined : followerPage(match[2], query))
        : rawCache ? windowPage(rawCache, query) : undefined;
      // The untyped entries route still needs its Last-Modified header when
      // an explicit filter sends the response body directly to storage.
      const entriesHeaderOnly = rawCache === 'entries' && !match[2] && otherEntryFilter;
      const loadRaw = () => operationFrames.loadRaw(rawCache, { follower, entriesHeaderOnly });
      const ctx = { storagePorts, purifier: purifier({}, {}) };
      if (!rawDomains) {
        ctx.bus = new EventEmitter(); ctx.ddata = createData();
        ctx.cache = createCache(operationEnv, ctx);
      } else if (!rawCache) {
        ctx.bus = new EventEmitter(); ctx.cache = EMPTY_RAW_CACHE;
        // Writes normalize their emitted changes without loading a frame.
        let data;
        Object.defineProperty(ctx, 'ddata', { enumerable: true, get: () => data || (data = createData()) });
      }
      // A raw cache acquisition supplies its one private data/cache/bus set
      // before its handler runs. Other raw handlers never consume a frame.
      // Every request owns its frame. The immutable HTTP graph
      // reads it through the composition's request-local closure adapter.
      const local = { storagePorts };
      for (const field of ['bus', 'purifier', 'ddata', 'cache']) Object.defineProperty(local, field, {
        enumerable: true, get: () => ctx[field], set: value => { ctx[field] = value; }
      });
      const requestGraph = rawDomains ? legacyGraph : createLegacy({ env: operationEnv, ctx: local, domains: legacyNames });
      const requestContext = Object.create(requestGraph.context);
      for (const field of ['bus', 'purifier', 'ddata', 'cache']) {
        Object.defineProperty(requestContext, field, {
          get: () => ctx[field], set: value => { ctx[field] = value; }
        });
      }
      let committedRawFrame;
      if (rawCache) require('../tenant-app/data-access').registerRawRead(req, {
        tenant, connection, logical: rawCache,
        // Joined authorization loads the clinical frame before prepareTenantFrame.
        // Keep its storage failure provenance without relabeling authority or COMMIT.
        load: async () => {
          try { return await loadRaw(); } catch (error) { throw snapshotFailure(error); }
        },
        publish: frame => { committedRawFrame = frame; }
      });
      if (!metadata && (!rawDomains || rawCache)) Object.defineProperty(req, 'prepareTenantFrame', { value: async () => {
        try {
          const frame = committedRawFrame || await (rawDomains ? loadRaw() : operationFrames.load());
          requestContext.ddata = frame.ddata;
          requestContext.cache = frame.cache;
          requestContext.bus = frame.bus;
          if (req.baseUrl === '/api/v2' && /^\/(properties|ddata|summary)(?:[/.]|$)/i.test(req.path)) {
            requestContext.sbx = legacyRoutes.prepare(operationEnv, frame);
          }
        } catch (error) { throw snapshotFailure(error); }
      } });
      return legacyRoutes.dispatch({ tenant, env: operationEnv, ctx: requestContext,
        loadFrame: async options => {
          try { return await operationFrames.load(options); } catch (error) { throw snapshotFailure(error); }
        } }, req, res, contextRoutes);
    } catch (error) { next(error); }
  } : undefined;
  const rootRouter = config.contextEnabled ? (req, res, next) => {
    let context;
    try { context = contextFor(known(tenantOf(req)), env); } catch (error) { return next(error); }
    return context.root(req, res, next);
  } : undefined;
  async function socketContextFor (operation) {
    if (!config.socketForwarding || operation.actor.tenant !== operation.tenant) throw new Error('Socket context refused');
    known(operation.tenant);
    // The canonical executor already awaits this trusted context before calling
    // a handler, inside the operation tenant's scope.
    const ctx = { bus: new EventEmitter(), storagePorts, purifier: purifier({}, {}), ddata: createData() };
    ctx.cache = createCache(env, ctx);
    return { env, ctx, authorizationFor: () => operation.actor.permissions,
      credentialsFor: () => operation.actor.redactions || [], clientId: 'tenant-forwarded' };
  }
  // describeConstruction: the constructed environment and plugin enablement, for the
  // clinical-equivalence control (tests/preview-domains-equivalence.test.js).
  function describeConstruction () {
    const seen = new WeakSet();
    const plain = value => value === undefined ? null : JSON.parse(JSON.stringify(value, (key, x) => {
      if (typeof x === 'function') return '[function ' + (x.name || 'anonymous') + ']';
      if (x && typeof x === 'object') { if (seen.has(x)) return '[circular]'; seen.add(x); }
      return x;
    }));
    const settings = app => app ? Object.fromEntries(Object.entries(app.settings).filter(([, v]) => typeof v !== 'function').map(([k, v]) => [k, plain(v)])) : null;
    return { env: plain(env), v3Settings: settings(v3Settings), collections: Object.keys(collections).sort(), ports: [...ports.keys()].sort(),
      v1Settings: settings(legacyGraph?.v1), v2Settings: settings(legacyGraph?.v2), context: !!metadataRoutes, frames: !!legacyGraph };
  }
  return { data, legacyRouter, rootRouter, safeRoutes, v3Names, legacyNames, socketContextFor, describeConstruction, prepareTenant };
};
