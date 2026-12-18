-- The ui renders each tenant's pages with that tenant's display settings, as a single site
-- renders them from its environment (BF-262). It reads them as the api does
-- (lib/tenant-settings/effective-postgres.js): one READ ONLY snapshot of the tenant's settings and
-- operator policy rows, with app.current_tenant_id set, so the existing row-level security
-- policies (tenant_settings_tenant, tenant_operator_policy_tenant) limit it to that tenant.
-- Only the columns that read names; no write and no other table.

SET LOCAL search_path TO pg_catalog;

GRANT SELECT (tenant_id, version, "values", environment) ON nightscout.tenant_settings TO nightscout_ui;
GRANT SELECT (tenant_id, generation, policy) ON nightscout.tenant_operator_policy TO nightscout_ui;
