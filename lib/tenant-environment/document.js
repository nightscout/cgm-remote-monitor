'use strict';

// A tenant's stored environment (roadmap section 4.8): one JSON document per
// tenant, `{ NAME: "value" }` for a plain setting and `{ NAME: { secret: ref } }`
// for one whose value is held by the secrets component. Deployment-level and
// root names are never stored. Values and references are never logged.
const { NAME, classOf, isSecret } = require('./names');
const MAX_VALUE_BYTES = 4096;
const MAX_NAMES = 512;
const REF = /^env-[A-Z0-9_]{1,112}-v[1-9][0-9]{0,9}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => Object.assign(new Error('TENANT_ENVIRONMENT_INVALID'), { code: 'TENANT_ENVIRONMENT_INVALID' });

// A stored document read back: refuse any shape this module would not write.
function check (document) {
  if (!object(document) || Object.keys(document).length > MAX_NAMES) throw invalid();
  for (const [name, value] of Object.entries(document)) {
    const kind = classOf(name);
    if (!['clinical', 'delivery'].includes(kind)) throw invalid();
    if (isSecret(name) ? !(object(value) && Object.keys(value).length === 1 && typeof value.secret === 'string' && REF.test(value.secret))
      : typeof value !== 'string' || !value.length || Buffer.byteLength(value) > MAX_VALUE_BYTES) throw invalid();
  }
  return document;
}

// Values supplied for one part (clinical or delivery). Every name must belong
// to that part; plain and secret values alike are non-empty strings.
function values (part, input) {
  if (!['clinical', 'delivery'].includes(part) || !object(input) || Object.keys(input).length > MAX_NAMES) throw invalid();
  for (const [name, value] of Object.entries(input)) {
    if (!NAME.test(name) || classOf(name) !== part || typeof value !== 'string' || !value.length ||
        Buffer.byteLength(value) > MAX_VALUE_BYTES) throw invalid();
  }
  return input;
}

const ref = (name, version) => 'env-' + name + '-v' + version;

// The maps the single-site parser reads (lib/server/settings-from-env.js):
// settings see a marker for a secret, so its presence enables what it enables
// on a single site (PUSHOVER_API_TOKEN enables pushover); plugin extended
// settings see no secret at all. A secret's consumer decrypts it itself.
const PRESENT = '[secret]';
function parserInput (document = {}) {
  const settings = {}, extended = {};
  for (const [name, value] of Object.entries(document)) {
    if (typeof value === 'string') { settings[name] = value; extended[name] = value; }
    else settings[name] = PRESENT;
  }
  return { settings, extended };
}

// Names and kinds only, for receipts and status: never a value.
function names (document = {}) {
  return Object.fromEntries(Object.keys(document).sort().map(name => [name, typeof document[name] === 'string' ? 'plain' : 'secret']));
}

module.exports = { check, values, ref, parserInput, names, REF, MAX_VALUE_BYTES };
