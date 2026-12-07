'use strict';

async function withTenant (client, tenant, fn) {
  if (typeof tenant !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenant) || typeof fn !== 'function') throw new TypeError('Explicit fixture tenant and operation required');
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.current_tenant_id',$1,true)", [tenant]);
    const result = await fn(); await client.query('COMMIT'); return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
}
module.exports = { withTenant };
