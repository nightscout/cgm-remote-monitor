'use strict';

// Pool membership primitive: the slice function and the standalone member,
// without a database. Synthetic tenant ids only. Partitioned membership and
// its agreement rule are retired (round 6, C7(5)).
// covers: lib/pool-membership/slice.js, lib/pool-membership/index.js, lib/server/serve/evaluator-config.js
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const membership = require('../lib/pool-membership');
const { RULE, bucket, predicate } = membership.slice;

const tenants = Array.from({ length: 2000 }, () => randomUUID());

describe('pool membership primitive', function () {
  describe('slice function', function () {
    it('is a stable partition: every tenant is selected by exactly one member for N=1..5', function () {
      for (let members = 1; members <= 5; members++) {
        const slices = Array.from({ length: members }, (_, ordinal) => predicate(members, ordinal));
        const sizes = new Array(members).fill(0);
        for (const tenant of tenants) {
          const owners = slices.map((includes, ordinal) => includes(tenant) ? ordinal : -1).filter(ordinal => ordinal >= 0);
          assert.equal(owners.length, 1, 'N=' + members + ' tenant ' + tenant + ' owners ' + JSON.stringify(owners));
          sizes[owners[0]]++;
          // Stable: a second evaluation, and a fresh predicate, agree.
          assert.equal(predicate(members, owners[0])(tenant), true);
          assert.equal(bucket(tenant, members), owners[0]);
        }
        // Not a vacuous partition: with 2000 tenants every member gets some.
        assert.ok(sizes.every(size => size > 0), 'N=' + members + ' sizes ' + sizes);
      }
    });
    it('pins the rule to sha256-range-v1 on a known synthetic id', function () {
      const id = '11111111-1111-4111-8111-111111111111';
      // sha256 prefix of the id as an unsigned 64-bit integer, independently computed.
      const prefix = require('node:crypto').createHash('sha256').update(id).digest('hex').slice(0, 16);
      for (let members = 1; members <= 5; members++) assert.equal(bucket(id, members), Number((BigInt('0x' + prefix) * BigInt(members)) >> 64n));
    });
    it('refuses non-canonical ids and impossible shapes', function () {
      assert.throws(() => bucket('11111111-1111-4111-8111-11111111111A', 2), /Canonical tenant/);
      assert.throws(() => bucket('not-a-tenant', 2), /Canonical tenant/);
      for (const [members, ordinal] of [[0, 0], [2, -1], [1.5, 0], [1025, 0], [2, 1024]]) assert.throws(() => predicate(members, ordinal), /Pool slice/);
      // An ordinal at or above the count owns nothing and is not refused (statefulset-ordinal-scaling).
      assert.equal(predicate(2, 2)('11111111-1111-4111-8111-111111111111'), false);
    });
  });

  describe('standalone (flag off)', function () {
    it('selects every tenant and inspects without a lease', async function () {
      const member = await membership.member({ kind: 'evaluator', partitioned: false });
      await member.register();
      assert.deepEqual(await member.heartbeat(), { renewed: true });
      const slice = await member.slice();
      assert.equal(slice.eligible, true);
      assert.deepEqual(tenants.filter(slice.includes), tenants);
      assert.deepEqual(await member.inspect(), { kind: 'evaluator', configured: { mode: 'standalone', ordinal: 0, rule: null }, observed: null });
      await member.close();
      assert.equal((await member.slice()).eligible, false);
      await assert.rejects(membership.member({ kind: 'evaluator', partitioned: true }), /POOL_MEMBERSHIP_PARTITION_RETIRED/);
    });
    it('serves the evaluator inspection read only with serve.internal configured explicitly', function () {
      const { inspectionFor } = require('../lib/server/serve/evaluator-config');
      assert.equal(inspectionFor({}), false);
      assert.equal(inspectionFor({ XDG_RUNTIME_DIR: '/run/user/1000' }), false);
      assert.equal(inspectionFor({ NS_SERVE_INTERNAL_SOCKET: '/run/ns-ipc/evaluator.sock' }), true);
      assert.equal(inspectionFor({ NS_SERVE_INTERNAL_HOST: '127.0.0.1', NS_SERVE_INTERNAL_PORT: '7001' }), true);
    });
  });
});
