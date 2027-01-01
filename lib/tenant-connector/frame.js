'use strict';

// One tenant's connector: the existing nightscout-connect Nightscout source
// driver (CONNECT_SOURCE=nightscout) and the existing nightscout-connect
// Nightscout REST output, joined for one frame at a time (decision
// first-preview-no-push-provider). The vcpool runtime owns the schedule: it
// calls run() only for a tenant that is in this member's slice and eligible
// for connector work, so a suspended tenant gets no source request at all.
//
// The output writes through the tenant's own API (the api role, tenant chosen
// by Host) as the tenant-bound connector subject. nightscout-connect sends
// API-SECRET: sha1(credential); the tenant verifier accepts sha1 of a
// subject's access token as that subject, as a single site does
// (lib/secrets/legacy-verifiers.js verifyLegacyCredential). The credential is the
// subject's token, never the tenant's root secret.
//
// options (optional, vendor sources only) are the driver's own options as a
// single site hands them over (environment-source.js: the tenant's stored
// environment); without them a vendor source's options come from the
// definition's endpoint and login (vendor-sources.js).
//
// sourceHost (optional) sets the source requests' Host header, so a source
// reached by its service address answers as the tenant's public name (the
// legacy move's reverse follower reads multitenant this way).
//
// Only the source requests use the member's egress proxy. Each response that
// refuses (HTTP 401, 403, 423, 429, 5xx, or no response) is reported to onRefusal
// with its phase, status and code; nothing else about the request (URL,
// headers, body) leaves this module.
const sources = require('nightscout-connect/lib/sources');
const outputs = require('nightscout-connect/lib/outputs');
const vendor = require('./vendor-sources');

// 423 is the tenant API refusing a read while the tenant is paused: a
// connector built during a pause cannot read its gap until unpause.
const REFUSED = status => [401, 403, 423, 429].includes(status) || (status >= 500 && status <= 599);
const failure = (code, status, cause) => Object.assign(new Error(code), { code, ...(status === undefined ? {} : { status }), ...(cause ? { cause } : {}) });

// The status of an axios error or of nightscout-connect's sanitized write
// error; never the error itself (axios errors carry request headers).
function statusOf (error) {
  if (!error) return null;
  if (Number.isSafeInteger(error.status)) return error.status;
  if (error.response && Number.isSafeInteger(error.response.status)) return error.response.status;
  return null;
}
function codeOf (error) {
  return error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : null;
}

// An axios stand-in whose create() pins the transport options this module
// owns: proxy (or none), no redirects for the source, the tenant Host header
// for the output, and a refusal hook.
function transport (axios, { proxy, headers, maxRedirects, onError, beforeRequest, allowHosts, oneWriteAtATime = false }) {
  return {
    create (options = {}) {
      const instance = axios.create({ ...options, proxy: proxy || false, maxRedirects,
        headers: { ...(options.headers || {}), ...headers }, timeout: 30000 });
      // A vendor driver builds its own URLs (a region redirect, a web origin), so every request
      // is checked against the operator allow-list before it leaves.
      if (allowHosts) instance.interceptors.request.use(request => {
        let host;
        try { host = new URL(request.url || '', request.baseURL).hostname.toLowerCase(); } catch { host = null; }
        if (!allowHosts.includes(host)) throw failure('CONNECTOR_SOURCE_REFUSED');
        return request;
      });
      if (beforeRequest) instance.interceptors.request.use(async request => { await beforeRequest(); return request; });
      instance.interceptors.response.use(response => response, error => {
        try { onError(statusOf(error), codeOf(error)); } catch { /* reporting never changes the outcome */ }
        return Promise.reject(error);
      });
      if (oneWriteAtATime) {
        // nightscout-connect's output sends a frame's entries, treatments,
        // device status and profiles at once. Every history write holds the
        // tenant's write-clock row to COMMIT (C4), so this connector's own
        // one-record profile write, under the api's 1 s interactive deadline,
        // would wait behind its own batch chunks and be refused 503
        // STORAGE_TIMEOUT on a first poll. One write at a time per tenant;
        // each request's own timeout starts when it is sent.
        let tail = Promise.resolve();
        for (const method of ['post', 'put', 'patch', 'delete']) {
          if (typeof instance[method] !== 'function') continue;
          const send = instance[method].bind(instance);
          instance[method] = (...args) => {
            const sent = tail.then(() => send(...args));
            tail = sent.catch(() => {});
            return sent;
          };
        }
      }
      return instance;
    }
  };
}

function logger (tenant, log) {
  // nightscout-connect's own messages are fixed strings; they are passed on
  // with the tenant id and nothing else.
  const line = level => (message) => log(level, tenant, typeof message === 'string' ? message.slice(0, 300) : 'connector message');
  return { debug: () => {}, info: line('info'), warn: line('warn'), error: line('error'), log: () => {} };
}

function create ({ tenant, api, host, endpoint, sourceHost, sourceKind = 'nightscout', allowHosts, credential, credentialKind, writeCredential, collections, proxy,
  options, onRefusal = () => {}, log = () => {}, beforeRequest, axios = require('axios'), now = Date.now }) {
  const fromOptions = options !== undefined && sourceKind !== 'nightscout';
  if (!fromOptions && !(endpoint instanceof URL)) throw new TypeError('A checked source endpoint is required');
  if ((!fromOptions && (typeof credential !== 'string' || !credential)) || typeof writeCredential !== 'string' || !writeCredential) {
    throw new TypeError('Source and write credentials are required');
  }
  const report = phase => (status, code) => { if (status === null || REFUSED(status)) onRefusal({ phase, status, code }); };
  const isVendor = sourceKind !== 'nightscout';
  if (isVendor && !vendor.KINDS.includes(sourceKind)) throw failure('CONNECTOR_SOURCE_KIND_REFUSED');
  if (isVendor && (!Array.isArray(allowHosts) || credentialKind !== 'login')) throw failure('CONNECTOR_SOURCE_REFUSED');
  // CareLink keeps its session in a cookie jar bound to the vendor origin (axios-cookiejar-support
  // agents); behind an axios proxy the jar stays empty and the login fails as if the password were wrong.
  if (sourceKind === 'minimedcarelink' && proxy) throw failure('CONNECTOR_SOURCE_PROXY_UNSUPPORTED');
  const connectLog = logger(tenant, log);
  let impl, wiring = null;
  if (isVendor) {
    const driverOf = require('nightscout-connect/lib/sources').kinds[sourceKind];
    const validated = driverOf.validate(fromOptions ? options : vendor.optionsOf(sourceKind, endpoint, vendor.credentialOf(sourceKind, credential)));
    if (!validated.ok) throw failure('CONNECTOR_SOURCE_REFUSED');
    impl = driverOf(validated.config, transport(axios, { proxy, headers: {}, maxRedirects: 0, onError: report('source'), beforeRequest, allowHosts }), connectLog);
    wiring = vendor.wiringOf(impl);
  } else {
    const source = new URL(endpoint.href);
    let apiSecret = '';
    if (credentialKind === 'token') source.searchParams.set('token', credential);
    else apiSecret = credential;
    const driverOf = sources({ kind: 'nightscout' });
    const validated = driverOf.validate({ sourceEndpoint: source.href, sourceApiSecret: apiSecret, sourceCollections: [...collections] });
    if (!validated.ok) throw failure('CONNECTOR_SOURCE_REFUSED');
    impl = driverOf(validated.config, transport(axios, { proxy, headers: sourceHost ? { Host: sourceHost } : {}, maxRedirects: 0, onError: report('source'), beforeRequest }), connectLog);
  }
  const output = outputs({ name: 'nightscout' })({ name: 'nightscout', url: api, apiSecret: writeCredential, logger: connectLog },
    transport(axios, { proxy: null, headers: { Host: host }, maxRedirects: 0, onError: report('write'), beforeRequest, oneWriteAtATime: true }));
  let session = null, sessionUntil = 0;

  // One frame: gap from the tenant (its newest stored rows), source session,
  // fetch after the gap, write the batch. Resolves with the counts written.
  async function run () {
    let lastKnown;
    try { lastKnown = await output.gap_for(); } catch (error) { throw failure('CONNECTOR_GAP_FAILED', statusOf(error)); }
    if (!session || now() >= sessionUntil) {
      try {
        if (wiring) {
          // The driver's own session wiring: authenticate, authorize, and the renewal delay it declares.
          session = await wiring.session.authorize(await wiring.session.authenticate());
          const delay = wiring.session.delays && wiring.session.delays.REFRESH_AFTER_SESSSION_DELAY;
          sessionUntil = now() + (Number.isFinite(delay) && delay > 1000 ? delay : 300000);
        } else {
          session = await impl.sessionFromAuth(await impl.authFromCredentials());
          const ttl = Number.isFinite(session && session.ttl) && session.ttl > 0 ? session.ttl : 3600000;
          // Renew a minute before the source's own expiry, and at most every 8 h as the driver does.
          sessionUntil = now() + Math.max(1000, Math.min(ttl, 28800000) - 60000);
        }
      } catch (error) {
        session = null;
        throw failure('CONNECTOR_SOURCE_AUTH_FAILED', statusOf(error), codeOf(error));
      }
    }
    let batch;
    try {
      batch = wiring ? await wiring.frame.transform(await wiring.frame.impl(session, lastKnown), lastKnown)
        : impl.transformGlucose(await impl.dataFromSesssion(session, lastKnown));
      // The definition's collections bound what this tenant stores (a vendor driver returns all it reads).
      if (wiring) for (const kind of ['entries', 'treatments', 'devicestatus', 'profiles']) if (!collections.includes(kind)) delete batch[kind];
    } catch (error) {
      const status = statusOf(error);
      if (status === 401 || status === 403) session = null;
      throw failure('CONNECTOR_SOURCE_FETCH_FAILED', status, codeOf(error));
    }
    let bookmark;
    try { bookmark = await output(batch); } catch (error) { throw failure('CONNECTOR_WRITE_FAILED', statusOf(error)); }
    const counts = Object.fromEntries(['entries', 'treatments', 'devicestatus', 'profiles'].map(kind => [kind, (batch[kind] || []).length]));
    let alignTo;
    try { alignTo = (wiring ? wiring.frame.align_schedule : impl.align_to_glucose)(bookmark); } catch { alignTo = null; }
    return Object.freeze({ counts: Object.freeze(counts), alignTo: Number.isFinite(alignTo) ? alignTo : null });
  }
  // The tenant's newest stored glucose reading (ms), from the same gap read run() starts
  // with; the output keeps that read, so the run that follows does not repeat it. null when
  // the tenant holds no reading or the read fails (the caller then keeps its own schedule).
  async function newestReading () {
    let lastKnown;
    try { lastKnown = await output.gap_for(); } catch { return null; }
    const newest = lastKnown && lastKnown.entries;
    return newest instanceof Date && Number.isFinite(newest.getTime()) ? newest.getTime() : null;
  }
  return Object.freeze({ tenant, run, newestReading });
}

module.exports = { create, statusOf, REFUSED };
