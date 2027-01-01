-- The legacy move controller no longer writes a tenant's activity state (maintainer 2026-12-18:
-- enroll takes no activity state; every enrolled tenant starts active, as any provisioned tenant
-- does, and the operator suspends a stopped site before routing to it). Its status step still
-- reads the state with the reader activity store (lib/tenant-activity/postgres.js, capability
-- reader: SELECT tenant_activity only), so nightscout_migration keeps SELECT on tenant_activity
-- and loses the write and the audit that only the removed enroll carry used.

SET LOCAL search_path TO pg_catalog;

REVOKE INSERT, UPDATE ON nightscout.tenant_activity FROM nightscout_migration;
REVOKE UPDATE (version, paused, suspended) ON nightscout.tenant_activity FROM nightscout_migration;
REVOKE ALL ON nightscout.tenant_activity_audit FROM nightscout_migration;
