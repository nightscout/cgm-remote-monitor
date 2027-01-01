-- Group roles and the one schema (C3(7), C6(3), amended 2026-12-07).
-- Squashed baseline: one transaction, applied once by lib/migrations/postgres.js as the installer, which has
-- already created schema nightscout and its ledger. Roles are cluster-wide: a role that exists is kept, so a
-- second database in the same cluster installs the same baseline (by the same installer).
--
-- The installer needs no superuser. It needs CREATEROLE, CREATE on the database, BYPASSRLS (PostgreSQL lets
-- only a BYPASSRLS role create one) and the ADMIN option on pg_use_reserved_connections and pg_read_all_stats.
--
-- Every grant goes to one NOLOGIN group role per process. The deploy creates the logins and grants each the
-- group of its process; it grants nothing else. Owners own and never log in.
--   nightscout_owner                 owns every object except device status and the management definer
--   nightscout_devicestatus_owner    owns device status; the seal job creates and drops its day partitions (C1)
--   nightscout_management_authority  owns the management-session definer function (C6(4))
--   nightscout_api                   api process: REST reads and writes, alarm acks, readiness, root administration
--   nightscout_realtime              realtime process: reads only, through nightscout_realtime_window (C2(5))
--   nightscout_realtime_window       the realtime display window: inherited, never SET
--   nightscout_evaluator             evaluator process: checkpoint, outbox, suppression, activity reads
--   nightscout_tenant_admin          tenant-admin process: owner subjects, credentials and settings
--   nightscout_admin                 admin process: provisioning, ownership, connector sources, management sessions
--   nightscout_ui                    ui process: host to tenant lookup
--   nightscout_vcpool                connector pool: definitions, secrets, activity reads
--   nightscout_operator              operator CLI and restore controller
--   nightscout_migration             legacy-move controller and cohort load
--   nightscout_seal_operator         device-status seal job, tenant-bound folding
--   nightscout_seal_owner            device-status seal job, partition DDL and cross-tenant reads (BYPASSRLS, C6(3));
--                                    BYPASSRLS is not inherited: the job's login sets this role

SET LOCAL search_path TO pg_catalog;
-- An installer that is not a superuser is granted the roles it creates, so it can create objects as their
-- owners and read the schema it hands over. A superuser needs neither and is granted nothing.
SET LOCAL createrole_self_grant TO 'set, inherit';

DO $roles$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['nightscout_owner', 'nightscout_devicestatus_owner', 'nightscout_management_authority',
      'nightscout_api', 'nightscout_realtime', 'nightscout_realtime_window', 'nightscout_evaluator',
      'nightscout_tenant_admin', 'nightscout_admin', 'nightscout_ui', 'nightscout_vcpool', 'nightscout_operator',
      'nightscout_migration', 'nightscout_seal_operator'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION', r);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'nightscout_seal_owner') THEN
    CREATE ROLE nightscout_seal_owner NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$roles$;

-- Clinical output producers may use PostgreSQL's reserved_connections slots; REST-serving roles may not.
GRANT pg_use_reserved_connections TO nightscout_realtime, nightscout_evaluator;
-- The restore controller reads other backends' start times (restore claims; session advisory locks are deferred, C6(5)).
GRANT pg_read_all_stats TO nightscout_operator;
GRANT nightscout_realtime_window TO nightscout_realtime WITH INHERIT TRUE, SET FALSE;
GRANT nightscout_devicestatus_owner TO nightscout_seal_owner WITH INHERIT TRUE, SET TRUE;
-- A confirmed tenant deletion runs as the operator role restore uses (decision tenant-deletion-irreversible, C6(5));
-- the admin role may SET ROLE to it and inherits none of its privileges.
GRANT nightscout_operator TO nightscout_admin WITH INHERIT FALSE, SET TRUE;

ALTER SCHEMA nightscout OWNER TO nightscout_owner;
-- The device-status owner creates its day partitions in the schema.
GRANT ALL ON SCHEMA nightscout TO nightscout_devicestatus_owner;
GRANT USAGE ON SCHEMA nightscout TO nightscout_management_authority, nightscout_api, nightscout_realtime,
  nightscout_realtime_window, nightscout_evaluator, nightscout_tenant_admin, nightscout_admin, nightscout_ui,
  nightscout_vcpool, nightscout_operator, nightscout_migration, nightscout_seal_operator;
