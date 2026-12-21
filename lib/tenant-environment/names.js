'use strict';

// Which part of a tenant's environment a legacy setting belongs to (roadmap
// section 4.8; the lane LM-S map, groups A-H; the census groups of
// tools/migration/settings-census.js):
//   clinical    stored at enroll: display, alarms, thresholds, features,
//               plugin extended settings, frames and every other per-site value
//   delivery    stored at the flip, removed at a rollback: settings that act
//               outside Nightscout (Pushover, IFTTT/Maker, webhook, Loop APNs)
//               and data sources (Connect, Bridge, MMConnect), which must not
//               run on both sides at once
//   access      carried into the tenant's anonymous roles, within the D22 floor
//   deployment  the role's environment (D22): one value for every tenant, never
//               stored per tenant
//   root        the root secret, carried by the credential import
const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const DEPLOYMENT = new Set([
  'PORT', 'TRUST_PROXY', 'TRUST_PROXY_CLIENT_HEADER', 'JWT_SIGNING_KEY_FILE', 'SSL_KEY', 'SSL_CERT', 'SSL_CA', 'INSECURE_USE_HTTP', 'SECURE_HSTS_HEADER',
  'SECURE_HSTS_HEADER_INCLUDESUBDOMAINS', 'SECURE_HSTS_HEADER_INCLUDE_SUBDOMAINS', 'SECURE_HSTS_HEADER_PRELOAD',
  'SECURE_CSP', 'SECURE_CSP_REPORT_ONLY', 'ALLOW_UNRESTRICTED_FRAME_EMBEDDING',
  'STORAGE_URI', 'STORAGE_NAMESPACE', 'MONGO', 'MONGO_CONNECTION', 'MONGODB_URI', 'MONGOLAB_URI', 'MONGO_POOL_SIZE',
  'MONGO_MIN_POOL_SIZE', 'MONGO_MAX_IDLE_TIME_MS', 'MONGO_POOL_DEBUG', 'ENTRIES_COLLECTION', 'MONGO_COLLECTION',
  'MONGO_TREATMENTS_COLLECTION', 'MONGO_PROFILE_COLLECTION', 'MONGO_SETTINGS_COLLECTION', 'MONGO_DEVICESTATUS_COLLECTION',
  'MONGO_FOOD_COLLECTION', 'MONGO_ACTIVITY_COLLECTION', 'MONGO_AUTHENTICATION_COLLECTIONS_PREFIX', 'PREDICTIONS_MAX_SIZE',
  'NIGHTSCOUT_STATIC_FILES', 'NIGHTSCOUT_HOSTNAME', 'HOSTNAME', 'DEBUG_MINIFY', 'DEBUG_LOGGING', 'CONNECT_DEBUG',
  'IMPORT_CONFIG', 'UUID_HANDLING', 'API_V1_COUNT_LEADING_NUMBER', 'API_V1_COUNT_ZERO_WINDOW',
  'V1_LOCALIZED_TIMESTAMP_DIGITS', 'WRITE_VALIDATION',
  'WRITE_IDENTIFIER', 'WRITE_DELETED_EDIT', 'WRITE_RESEND', 'WRITE_DELETED_RESEND', 'WRITE_IDENTIFIER_INDEX',
  'API_V3_DATA_WARNINGS', 'UPLOAD_BODY_LIMIT', 'API3_SECURITY_ENABLE', 'API3_SETTINGS_STRICT_READ_ENABLED',
  'API3_MAX_LIMIT', 'API3_DEDUP_FALLBACK_ENABLED', 'API3_CREATED_AT_FALLBACK_ENABLED', 'BASE_URL',
  'NODE_ENV', 'CI', 'WEBSITE_NODE_DEFAULT_VERSION', 'SCM_COMMAND_IDLE_TIMEOUT', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'
]);
const DEPLOYMENT_PREFIXES = ['DBSIZE_', 'TENANT_', 'TENANCY_', 'NS_', 'API3_AUTOPRUNE_'];
const ROOT = new Set(['API_SECRET', 'API_SECRET_FILE']);
const ACCESS = new Set(['AUTH_DEFAULT_ROLES', 'TREATMENTS_AUTH']);
const DELIVERY_PREFIXES = ['PUSHOVER_', 'MAKER_', 'WEBHOOK_', 'LOOP_APNS_', 'CONNECT_', 'BRIDGE_', 'MMCONNECT_'];
const DELIVERY = new Set(['LOOP_DEVELOPER_TEAM_ID', 'LOOP_PUSH_SERVER_ENVIRONMENT']);
// Stored in the secrets component, never in the document: credentials,
// keys and identifiers of a person at a vendor.
const SECRET = /(^|_)(KEY|KEYS|TOKEN|SECRET|PASSWORD|USER_NAME|USERNAME|EMAIL|ACCOUNT_NAME|PATIENT_ID|PATIENT_USERNAME|SERIAL_NUMBER|DEVICE_ID|KEY_ID|TEAM_ID)$/;

function classOf (name) {
  if (typeof name !== 'string' || !NAME.test(name)) return 'invalid';
  if (ROOT.has(name)) return 'root';
  if (DEPLOYMENT.has(name) || DEPLOYMENT_PREFIXES.some(prefix => name.startsWith(prefix))) return 'deployment';
  if (ACCESS.has(name)) return 'access';
  if (DELIVERY.has(name) || DELIVERY_PREFIXES.some(prefix => name.startsWith(prefix))) return 'delivery';
  return 'clinical';
}
const isSecret = name => SECRET.test(name);

// A legacy environment map as a single site reads it (lib/utils/env-value.js):
// names trimmed, CUSTOMCONNSTR_ taken first, a lower-case alias after the
// upper-case name. Values are trimmed strings.
function normalize (input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('A legacy environment map is required');
  const result = {}, rank = {};
  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim();
    const azure = /^CUSTOMCONNSTR_/i.test(key);
    const bare = azure ? key.slice('CUSTOMCONNSTR_'.length) : key;
    const name = bare.toUpperCase();
    // A single site reads only the upper-case name and its lower-case alias.
    if (bare !== name && bare !== name.toLowerCase()) continue;
    // envValue precedence: CUSTOMCONNSTR_ name, then the name, then lower case.
    const order = (azure ? 0 : 2) + (bare === name ? 0 : 1);
    if (rank[name] !== undefined && rank[name] <= order) continue;
    const value = rawValue.trim();
    if (!value) continue;
    rank[name] = order; result[name] = value;
  }
  return result;
}

// AUTH_DEFAULT_ROLES and TREATMENTS_AUTH within the D22 floor: anonymous
// roles are only denied, readable and status-only. A single site defaults to
// readable. Anything else is reported by name, never carried.
const FLOOR = ['denied', 'readable', 'status-only'];
function anonymousRoles (env) {
  const review = [];
  const given = typeof env.AUTH_DEFAULT_ROLES === 'string' ? env.AUTH_DEFAULT_ROLES.split(/\s+/).filter(Boolean) : ['readable'];
  const roles = [...new Set(given.filter(role => FLOOR.includes(role)))];
  if (given.some(role => !FLOOR.includes(role))) review.push('AUTH_DEFAULT_ROLES');
  if (typeof env.TREATMENTS_AUTH === 'string' && ['off', 'false'].includes(env.TREATMENTS_AUTH.toLowerCase())) review.push('TREATMENTS_AUTH');
  return { roles: roles.length ? roles : ['denied'], review };
}

module.exports = { NAME, FLOOR, classOf, isSecret, normalize, anonymousRoles };
