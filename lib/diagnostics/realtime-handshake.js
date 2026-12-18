'use strict';

// Engine.IO returns the same public 403 for these distinct admission failures.
// Keep the existing private counters useful without logging arbitrary error
// codes, request fields, tenant identities or credentials.
const CODES = Object.freeze(['REALTIME_ORIGIN_REFUSED', 'SOCKET_ADMISSION_REFUSED',
  'SOCKET_ADMISSION_UNAVAILABLE', 'PLATFORM_VERIFICATION_REQUIRED',
  'REALTIME_OWNER_UNAVAILABLE', 'REALTIME_WRONG_OWNER',
  'REALTIME_HANDSHAKE_REFUSED', 'REALTIME_NOT_READY', 'UNCLASSIFIED']);
// A namespace-stage refusal keeps its cause when the cause is one of these
// fixed codes: REFUSED ended the client, RETRY closed the transport.
const NAMESPACE = Object.freeze(['REALTIME_HANDSHAKE_REFUSED', 'REALTIME_HANDSHAKE_RETRY']);
const CAUSES = new Set([...CODES, 'REALTIME_OUTPUT_TENANT_UNAVAILABLE', 'TENANT_REGISTRY_ADMISSION_STALE',
  'TENANT_REGISTRY_CLOSED', 'TENANT_REGISTRY_OVER_BOUND', 'UNSPECIFIED']);
const known = new Set(CODES);
function categoryOf (code) {
  if (known.has(code)) return code;
  for (const stage of NAMESPACE) {
    if (!code.startsWith(stage + ':')) continue;
    const cause = code.slice(stage.length + 1);
    return CAUSES.has(cause) ? code : stage;
  }
  return 'UNCLASSIFIED';
}
function counts (raw) {
  const result = {};
  for (const [code, count] of Object.entries(raw || {})) {
    if (!Number.isSafeInteger(count) || count < 1) continue;
    const category = categoryOf(code);
    result[category] = Math.min(Number.MAX_SAFE_INTEGER, (result[category] || 0) + count);
  }
  return result;
}
module.exports = { counts, CODES };
