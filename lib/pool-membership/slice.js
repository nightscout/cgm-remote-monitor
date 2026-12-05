'use strict';

// The slice function shared by the evaluator, realtime, the api's hint sender
// and the edge route map (contract C2(1), C3 Open round 6): a tenant belongs to
// the ordinal whose range of the hash space holds the unsigned 64-bit
// big-endian prefix p of sha256(canonical tenant id). Ordinal i of K owns
// [lo(i), lo(i+1)) with lo(i) = ceil(i * 2^64 / K), so bucket = floor(p*K/2^64)
// (a multiply-shift range reduction). In PostgreSQL the same prefix is the
// expression substr(sha256(tenant_id::text::bytea),1,8), which an index can
// serve as a range; bounds are computed here and passed as parameters.
// A change of rule is a new RULE name adopted at a planned restart, never an
// edit of this one.
const { createHash } = require('node:crypto');

const RULE = 'sha256-range-v1';
// Every rule ever run has a small fixed id. Owner markers pack it beside K, so
// a process refuses a running owner of a different rule at the same K, as it
// refuses a different K (contract C3 Open, round 6: the rule changes only at a
// planned restart, and a role refuses to run against a different running
// rule). Id 0 is the modulo rule: markers packed before ids existed decode as
// it. Ids are never reused.
const RULE_IDS = Object.freeze({ 'sha256-modulo-v1': 0, 'sha256-range-v1': 1 });
const RULE_ID = RULE_IDS[RULE];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_MEMBERS = 1024;

function shape (members, ordinal) {
  if (!Number.isSafeInteger(members) || members < 1 || members > MAX_MEMBERS ||
      !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= members) {
    throw new TypeError('Pool slice requires 1 <= members <= ' + MAX_MEMBERS + ' and 0 <= ordinal < members');
  }
}

// Canonical tenant ids are lower-case UUIDs; anything else is refused rather
// than hashed under a second spelling.
function bucket (tenant, members) {
  if (typeof tenant !== 'string' || !UUID.test(tenant)) throw new TypeError('Canonical tenant id required');
  shape(members, 0);
  return ordinalOf(createHash('sha256').update(tenant, 'utf8').digest().readBigUInt64BE(0), members);
}
// The ordinal owning an unsigned 64-bit prefix: floor(p * K / 2^64).
function ordinalOf (prefix, members) {
  shape(members, 0);
  if (typeof prefix !== 'bigint' || prefix < 0n || prefix >= (1n << 64n)) throw new TypeError('Unsigned 64-bit prefix required');
  return Number((prefix * BigInt(members)) >> 64n);
}

// lo(i) = ceil(i * 2^64 / K), an 8-byte big-endian bound; lo(0) and lo(K) are
// the ends of the space and are never encoded.
function lower (members, ordinal) {
  const k = BigInt(members);
  return (BigInt(ordinal) * (1n << 64n) + k - 1n) / k;
}
function encode (value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}
// The ordinal's range: null for an idle ordinal; lo null for the first
// ordinal and hi null for the last (K = 1 has neither).
function bounds (members, ordinal) {
  if (idle(members, ordinal)) return null;
  return Object.freeze({ lo: ordinal === 0 ? null : encode(lower(members, ordinal)),
    hi: ordinal === members - 1 ? null : encode(lower(members, ordinal + 1)) });
}

// An ordinal at or above the member count owns nothing (decision
// statefulset-ordinal-scaling): no tenant hashes to it, and it is not refused.
function idle (members, ordinal) {
  shape(members, 0);
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= MAX_MEMBERS) shape(members, ordinal);
  return ordinal >= members;
}

function predicate (members, ordinal) {
  if (idle(members, ordinal)) return Object.freeze(() => false);
  return Object.freeze(tenant => bucket(tenant, members) === ordinal);
}

// The same prefix in PostgreSQL. tenant_id::text::bytea is immutable and
// hashes the canonical text bytes (a UUID has no backslash), so an expression
// index can hold it. Trusted workers read under a role-scoped USING (true)
// policy (C6(3)); under a tenant policy the planner would keep it as a filter.
const COLUMNS = ['tenant_id', 'r.tenant_id', 'p.tenant_id'];
function expression (column = 'tenant_id') {
  if (!COLUMNS.includes(column)) throw new TypeError('Fixed tenant column required');
  return 'substr(sha256(' + column + '::text::bytea),1,8)';
}
// The ordinal's range as SQL with bound parameters, numbered from `first`:
// FALSE for an idle ordinal, TRUE for K = 1.
function sqlRange (members, ordinal, column = 'tenant_id', first = 1) {
  const key = expression(column);
  if (!Number.isSafeInteger(first) || first < 1) throw new TypeError('Parameter position required');
  const range = bounds(members, ordinal);
  if (!range) return Object.freeze({ sql: 'FALSE', values: [] });
  const parts = [], values = [];
  if (range.lo) { values.push(range.lo); parts.push(key + '>=$' + (first + values.length - 1) + '::bytea'); }
  if (range.hi) { values.push(range.hi); parts.push(key + '<$' + (first + values.length - 1) + '::bytea'); }
  return Object.freeze({ sql: parts.length ? parts.join(' AND ') : 'TRUE', values });
}

// A process's slice from its environment (decision statefulset-ordinal-scaling,
// the hashmod shard pattern): NS_SLICE_ORDINAL is the StatefulSet pod index or
// the Compose service index; NS_SLICE_COUNT is K, rendered from the one value
// that also sets the replica count. Neither set is {count: 1, ordinal: 0}. An
// ordinal at or above K is not refused: no tenant hashes to it, so it owns
// nothing. Keeping replicas equal to K is the platform's job.
const DECIMAL = /^(?:0|[1-9][0-9]{0,3})$/;
// The rule and K of an owner marker: ruleId * MAX_MEMBERS + count, below 2^22,
// so a marker with an ordinal packed below it stays below 2^32 (one oid).
function layout (members) {
  shape(members, 0);
  return RULE_ID * MAX_MEMBERS + members;
}
function sameLayout (packed, members) {
  return Number(packed) === layout(members);
}

function fromEnvironment (source = process.env) {
  const ordinal = source.NS_SLICE_ORDINAL ?? '0', count = source.NS_SLICE_COUNT ?? '1';
  if (!DECIMAL.test(ordinal) || !DECIMAL.test(count)) throw new TypeError('NS_SLICE_ORDINAL and NS_SLICE_COUNT must be decimal integers');
  shape(Number(count), 0);
  return Object.freeze({ count: Number(count), ordinal: Number(ordinal) });
}

module.exports = { RULE, RULE_ID, RULE_IDS, MAX_MEMBERS, layout, sameLayout, bucket, ordinalOf, bounds, idle, predicate, expression, sqlRange, shape, fromEnvironment };
