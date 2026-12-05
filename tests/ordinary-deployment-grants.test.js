'use strict';
const assert = require('node:assert/strict');
const canonical = require('../lib/server/ordinary-deployment-grants');
const fixture = require('./fixtures/realtime-preview/bootstrap-grants');
const layoutFixture = require('./fixtures/multitenant-registry-layout');
const layout = () => require('./fixtures/realtime-preview/bootstrap-plan').layout('0123456789abcdef');
// SQL-map projection only: the UPDATE columns realtime holds on its checkpoint table after the grant list.
function realtimeUpdates(sql, l) {
  const columns = new Set(), table = '"' + l.namespaces.rt_checkpoint + '"."tenant_consumer_checkpoint"', who = '"' + l.roles.realtime + '"';
  for (const statement of sql) {
    if (!statement.includes(table) || !statement.endsWith(who)) continue;
    const updates = /UPDATE\(([^)]+)\)/.exec(statement);
    if (updates) for (const column of updates[1].split(',')) {
      if (statement.startsWith('REVOKE ')) columns.delete(column); else columns.add(column);
    }
  }
  return [...columns];
}
describe('ordinary deployment shared grant composition (source protocol)', function () {
  it('shares owner/lifetime helpers and consumes canonical registry/realtime grants', function () {
    assert.equal(layoutFixture.ownerGrants,canonical.ownerGrants);
    assert.equal(layoutFixture.lifetimeGrants,canonical.lifetimeGrants);
    const l=layout(), statements=fixture.grants(l);
    for(const sql of [...canonical.ownerGrants(l),...canonical.lifetimeGrants(l,Object.keys(l.roles)),...canonical.realtimeGrants(l),...canonical.registryGrants(l)])assert(statements.includes(sql),sql);
  });
  it('gives the named serving identities the native lifecycle column reads', function () {
    const l = layout();
    const native = require('../lib/tenant-lifecycle/native-selection');
    const serving = ['owner_reader', 'lifetime_tenant_admin'];
    const sql = canonical.lifetimeGrants(l, serving);
    for (const statement of serving.flatMap(who => native.servingGrants({ namespace: l.namespaces.control, role: l.roles[who] }))) assert.ok(sql.includes(statement), statement);
  });
  it('gives the shared fixture API the current activity reader capability', function () {
    const l = layoutFixture.layout('synthetic_activity'), sql = layoutFixture.grants(l);
    for (const statement of require('../lib/tenant-activity/postgres').grants({ namespace: l.namespaces.control, reader: l.roles.api })) {
      assert(sql.includes(statement), statement);
    }
  });
  it('keeps realtime/evaluator on registry functions and API/owner on row reads', function () {
    const l=layout(), sql=canonical.registryGrants(l).join('\n');
    for(const name of ['api','owner_reader'])assert(sql.includes('tenant_registry_keys TO "'+l.roles[name]+'"'));
    for(const name of ['realtime','evaluator'])assert(!sql.includes('tenant_registry_keys TO "'+l.roles[name]+'"'));
    assert(sql.includes('tenant_registry_lookup(text, text) TO "'+l.roles.realtime+'"'));
    assert(sql.includes('tenant_registry_tenants(uuid, integer) TO "'+l.roles.evaluator+'"'));
    assert.throws(()=>canonical.registryGrants({...l,roles:{api:'invalid-role'}}),/explicit roles/);
  });
  it('repeated base retirement leaves realtime without any update right', async function () {
    const l=layout(), sql=fixture.grants(l);
    assert(!canonical.realtimeGrants(l).some(value=>value.startsWith('GRANT ')&&value.includes('UPDATE')));
    assert.deepEqual(realtimeUpdates(sql,l),[]);
    assert.deepEqual(realtimeUpdates([...sql,...sql],l),[]);
  });
});
