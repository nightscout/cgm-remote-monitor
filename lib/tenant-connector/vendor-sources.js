'use strict';

// The nightscout-connect vendor sources the connector pool admits per tenant
// (queue LMOVE-VENDOR-SOURCES). The drivers are used as published; this module
// only maps a tenant's stored secrets onto each driver's documented options.
//
// A vendor definition keeps the three-reference shape of the Nightscout source:
//   sourceEndpoint    the vendor server origin (https, no path), checked against the operator allow-list;
//   sourceCredential  a JSON object of that vendor's login fields (the keys below), a secret;
//   writeCredential   the tenant connector subject's token, as for the Nightscout source.
// `sourceCredentialKind` is `login` for every vendor source.
//
// Names are nightscout-connect's own CONNECT_SOURCE values. The driver index
// answers an unknown name with its test driver, so admission is decided here
// from this table and never by asking the driver index.
const KINDS = Object.freeze({
  dexcomshare: Object.freeze({ required: ['accountName', 'password'], optional: [],
    options: (c, host) => ({ shareAccountName: c.accountName, sharePassword: c.password, shareServer: host }) }),
  linkup: Object.freeze({ required: ['username', 'password'], optional: ['patientId'],
    options: (c, host) => ({ linkUpUsername: c.username, linkUpPassword: c.password, linkUpPatientId: c.patientId, linkUpServer: host }) }),
  glooko: Object.freeze({ required: ['email', 'password'], optional: ['timezone'],
    options: (c, host) => ({ glookoEmail: c.email, glookoPassword: c.password, glookoTimezone: c.timezone, glookoServer: host }) }),
  minimedcarelink: Object.freeze({ required: ['username', 'password', 'countryCode'], optional: ['patientUsername', 'languageCode'],
    options: (c, host) => ({ carelinkUsername: c.username, carelinkPassword: c.password, countryCode: c.countryCode,
      carelinkPatientUsername: c.patientUsername, languageCode: c.languageCode, carelinkServer: host }) })
});
const refused = code => Object.assign(new Error(code), { code });

// The decrypted login object, with exactly the keys the vendor takes.
function credentialOf (kind, text) {
  const spec = KINDS[kind];
  let value;
  try { value = JSON.parse(text); } catch { throw refused('CONNECTOR_SOURCE_REFUSED'); }
  if (!spec || !value || typeof value !== 'object' || Array.isArray(value) ||
      spec.required.some(key => typeof value[key] !== 'string' || !value[key]) ||
      Object.keys(value).some(key => !spec.required.includes(key) && !spec.optional.includes(key) || typeof value[key] !== 'string')) {
    throw refused('CONNECTOR_SOURCE_REFUSED');
  }
  return value;
}

// The driver's own input options for one tenant. The endpoint is the checked
// source endpoint URL; a vendor server is an https origin.
function optionsOf (kind, endpoint, credential) {
  if (!KINDS[kind] || endpoint.protocol !== 'https:' || endpoint.pathname !== '/' || endpoint.search) throw refused('CONNECTOR_SOURCE_REFUSED');
  const options = KINDS[kind].options(credential, endpoint.host);
  for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];
  return options;
}

// The loop wiring the driver declares for a single site (support_session and
// register_loop), read from the driver itself so no per-vendor call names live here.
function wiringOf (impl) {
  const wiring = {};
  const builder = { support_session: details => { wiring.session = details; return builder; },
    register_loop: (name, config) => { wiring.frame = config.frame; return builder; } };
  impl.generate_driver(builder);
  if (!wiring.session || !wiring.frame) throw refused('CONNECTOR_SOURCE_REFUSED');
  return Object.freeze(wiring);
}

module.exports = { KINDS: Object.freeze(Object.keys(KINDS)), credentialOf, optionsOf, wiringOf };
