'use strict';

// The standalone pool member a worker kind ("vcpool") composes: one member
// owns every configured tenant, nothing is read or written, and inspection
// reports standalone mode without a lease. Partitioned membership (the
// leased membership table, its operator and catalogue) is retired: evaluator
// and realtime ownership is the static slice (slice.js, C2(1)).
//
//   const member = await membership.member({ kind, partitioned: false });
//   await member.register(); const slice = await member.slice(); await member.close();
const KIND = /^[a-z][a-z0-9]{0,31}$/;
const slice = require('./slice');

const all = Object.freeze(() => true);

function standalone (kind) {
  if (typeof kind !== 'string' || !KIND.test(kind)) throw new TypeError('Pool kind required');
  const configured = Object.freeze({ mode: 'standalone', ordinal: 0, rule: null });
  let closed = false;
  return Object.freeze({
    kind, capability: 'member', configured,
    register: async () => ({ registered: !closed, memberId: null }),
    heartbeat: async () => (closed ? { renewed: false, reason: 'POOL_CLOSED' } : { renewed: true }),
    slice: async () => Object.freeze(closed ? { eligible: false, reason: 'POOL_CLOSED', conflicts: [] }
      : { eligible: true, includes: all, members: 1, ordinal: 0, rule: null, desiredMembers: null, revision: null, switching: false, outside: false, missingOrdinals: [] }),
    inspect: async () => Object.freeze({ kind, configured, observed: null }),
    close: async () => { closed = true; }
  });
}

// `selected`: { kind, partitioned: false }. Partitioned membership refuses.
async function member (selected, options = {}) {
  if (!selected || typeof selected !== 'object') throw new TypeError('Pool configuration required');
  if (options && Object.hasOwn(options, 'poolProfile')) throw new TypeError('POOL_MEMBER_PROFILE_RETIRED');
  if (selected.partitioned) throw new TypeError('POOL_MEMBERSHIP_PARTITION_RETIRED');
  return standalone(selected.kind);
}

module.exports = { member, standalone, slice };
