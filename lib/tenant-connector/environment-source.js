'use strict';

// A tenant's vendor source, read from its stored environment (roadmap 4.10).
// The connector pool runs what a single site with the same environment runs
// (lib/server/bootevent.js setupConnect): the single-site parse of the
// environment, the same BRIDGE_* and MMCONNECT_* compatibility, then
// nightscout-connect's CONNECT_SOURCE with its own options. There is no
// separate connector definition: the delivery-on step writes these settings
// and delivery-off removes them (lib/tenant-environment/names.js: CONNECT_,
// BRIDGE_ and MMCONNECT_ are delivery), so the pool polls the vendor only while
// multitenant delivers. The vendor kinds the pool admits run
// (vendor-sources.js), and a Nightscout source (decision
// connector-nightscout-source-single-site-parity): CONNECT_SOURCE=nightscout
// with CONNECT_SOURCE_ENDPOINT and CONNECT_SOURCE_API_SECRET (a setting secret
// in the tenant's Vault, decrypted only when the connector is built). As on a
// single site, nightscout-connect's own logic turns that secret into the
// source's reader subject, created once and reused
// (nightscout-connect lib/sources/nightscout.js getOrCreateReaderToken), and
// CONNECT_SOURCE_COLLECTIONS bounds what it reads.
//
// The source writes through the tenant API as the tenant's connector subject
// (reference `connector-writer`, lib/tenant-connector/connector-subject.js), never
// as the root secret (roadmap 4.10, "Rulings after LM-K2"). Values are
// decrypted only when the connector is built, and only the source's own
// references and the writer's token.
const { parse } = require('../server/settings-from-env');
const { applyBridgeToConnectCompatibility } = require('../server/bridge-connect-compat');
const { applyMmconnectToConnectCompatibility } = require('../server/mmconnect-connect-compat');
const vendor = require('./vendor-sources');

const SOURCE_ID = 'environment';
const { WRITE_REF } = require('./connector-subject');
const PREFIXES = Object.freeze(['CONNECT_', 'BRIDGE_', 'MMCONNECT_']);
const COLLECTIONS = Object.freeze(['entries', 'treatments', 'devicestatus', 'profiles']);
const PRESENT = '[secret]';
const refused = () => Object.assign(new Error('CONNECTOR_SOURCE_REFUSED'), { code: 'CONNECTOR_SOURCE_REFUSED' });
const NIGHTSCOUT = 'nightscout';
const isSource = name => PREFIXES.some(prefix => name.startsWith(prefix));

// nightscout-connect's settings as a single site would hand them over, from a
// map of plain values; null when no admitted vendor source runs.
function connectOf (values) {
  let env;
  try { env = parse(values); } catch { return null; }
  const holder = { extendedSettings: env.extendedSettings };
  if (applyBridgeToConnectCompatibility(holder).error || applyMmconnectToConnectCompatibility(holder).error) return null;
  const connect = holder.extendedSettings.connect;
  if (connect && connect.source === NIGHTSCOUT) {
    return typeof connect.sourceEndpoint === 'string' && connect.sourceEndpoint && typeof connect.sourceApiSecret === 'string' && connect.sourceApiSecret ? connect : null;
  }
  return connect && vendor.KINDS.includes(connect.source) ? connect : null;
}

// What a Nightscout source reads: CONNECT_SOURCE_COLLECTIONS, as the driver
// parses it, within the pool's collections; every collection when unset.
function collectionsOf (connect) {
  if (connect.source !== NIGHTSCOUT || connect.sourceCollections === undefined) return COLLECTIONS;
  const listed = String(connect.sourceCollections).split(',').map(name => name.trim()).filter(Boolean);
  return Object.freeze(COLLECTIONS.filter(name => listed.includes(name)));
}

// From a stored document ({ NAME: "value" | { secret: ref } }), without
// decrypting: the vendor source it runs, or null. A secret stands as a marker,
// so its presence counts as it does for a single site.
function sourceOf (document) {
  if (!document || typeof document !== 'object') return null;
  const markers = Object.fromEntries(Object.entries(document).map(([name, value]) => [name, typeof value === 'string' ? value : PRESENT]));
  const connect = connectOf(markers);
  if (!connect) return null;
  // What the connector needs: ENABLE and the source's own names, nothing else.
  const used = Object.fromEntries(Object.entries(document).filter(([name]) => name === 'ENABLE' || isSource(name)));
  const refs = Object.values(used).filter(value => typeof value !== 'string').map(value => value.secret);
  const collections = collectionsOf(connect);
  if (!collections.length) return null;
  return Object.freeze({ sourceKind: connect.source, collections, sourceCredentialKind: connect.source === NIGHTSCOUT ? 'api-secret' : 'login',
    environment: Object.freeze(used), writeCredential: WRITE_REF, refs: Object.freeze([...refs, WRITE_REF]) });
}

// At connector build: the driver's options, with the source's secrets decrypted
// by `read(ref)`. Refused when the decrypted environment no longer runs the
// same vendor kind.
async function optionsOf (connector, read) {
  const values = {};
  for (const [name, value] of Object.entries(connector.environment)) values[name] = typeof value === 'string' ? value : (await read(value.secret)).trim();
  const connect = connectOf(values);
  if (!connect || connect.source !== connector.sourceKind) throw refused();
  return { ...connect };
}

module.exports = { SOURCE_ID, WRITE_REF, PREFIXES, sourceOf, optionsOf, connectOf };
