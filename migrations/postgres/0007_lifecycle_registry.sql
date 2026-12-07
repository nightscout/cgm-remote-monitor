-- Tenant activity and lifecycle, the tenant registry, and the legacy-move record (C6(4)-(6)).
-- Squashed baseline (C3(7), 2026-12-07): one transaction, applied once by lib/migrations/postgres.js.

SET LOCAL search_path TO pg_catalog;
SET LOCAL ROLE nightscout_owner;

CREATE FUNCTION nightscout.tenant_lifecycle_backend_birth() RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$SELECT backend_start FROM pg_catalog.pg_stat_activity WHERE pid = pg_catalog.pg_backend_pid()$$;

CREATE FUNCTION nightscout.tenant_registry_alias(selected uuid) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$BEGIN IF selected IS DISTINCT FROM nullif(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'TENANT_REGISTRY_ALIAS_BINDING_REFUSED' USING ERRCODE = '42501'; END IF; RETURN (SELECT h.host FROM tenant_registry_hosts h JOIN tenant_registry t ON t.tenant_id=h.tenant_id WHERE h.tenant_id=selected AND h.kind='alias' AND t.state='active' ORDER BY h.host LIMIT 1); END$$;

CREATE FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) RETURNS TABLE(tenant_id uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$ BEGIN IF after_revision IS NULL OR candidates IS NULL THEN RAISE EXCEPTION 'TENANT_REGISTRY_CHANGES_REFUSED'; END IF; RETURN QUERY WITH since AS MATERIALIZED (SELECT c.tenant_id FROM tenant_registry_changes c WHERE c.revision > after_revision) SELECT s.tenant_id FROM since s WHERE s.tenant_id = ANY(candidates) OR s.tenant_id = '00000000-0000-0000-0000-000000000000'::uuid; END $$;

-- The two registry readers bind each tenant they look at and put the caller's binding back before they return
-- (a function SET clause for a custom setting would need a superuser to create).
CREATE FUNCTION nightscout.tenant_registry_lookup(lookup_host text, lookup_kind text) RETURNS TABLE(tenant_id uuid, state text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$ DECLARE t uuid; caller text := coalesce(current_setting('app.current_tenant_id', true), ''); BEGIN IF lookup_host IS NULL OR lookup_kind IS NULL OR length(lookup_host) > 259 THEN RAISE EXCEPTION 'TENANT_REGISTRY_LOOKUP_REFUSED'; END IF; SELECT h.tenant_id INTO t FROM tenant_registry_hosts h WHERE h.host = lookup_host AND h.kind = lookup_kind; IF t IS NULL THEN RETURN; END IF; PERFORM set_config('app.current_tenant_id', t::text, true); RETURN QUERY SELECT r.tenant_id, r.state FROM tenant_registry r WHERE r.tenant_id = t; PERFORM set_config('app.current_tenant_id', caller, true); END $$;

CREATE FUNCTION nightscout.tenant_registry_revision() RETURNS bigint
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$ BEGIN RETURN (SELECT c.revision FROM tenant_registry_clock c WHERE c.singleton); END $$;

CREATE FUNCTION nightscout.tenant_registry_stamp() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$ DECLARE r bigint; BEGIN SELECT c.revision + 1 INTO r FROM tenant_registry_clock c WHERE c.singleton FOR UPDATE; IF r IS NULL THEN RETURN NULL; END IF; IF TG_OP = 'TRUNCATE' THEN INSERT INTO tenant_registry_changes (tenant_id, revision) VALUES ('00000000-0000-0000-0000-000000000000'::uuid, r) ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision; RETURN NULL; END IF; IF TG_OP <> 'INSERT' THEN INSERT INTO tenant_registry_changes (tenant_id, revision) VALUES (OLD.tenant_id, r) ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision; END IF; IF TG_OP <> 'DELETE' THEN INSERT INTO tenant_registry_changes (tenant_id, revision) VALUES (NEW.tenant_id, r) ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision; END IF; RETURN NULL; END $$;

CREATE FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) RETURNS TABLE(tenant_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$ DECLARE t uuid; n integer := 0; caller text := coalesce(current_setting('app.current_tenant_id', true), ''); BEGIN IF page_size IS NULL OR page_size < 1 OR page_size > 10000 THEN RAISE EXCEPTION 'TENANT_REGISTRY_PAGE_REFUSED'; END IF; FOR t IN SELECT DISTINCT h.tenant_id FROM tenant_registry_hosts h WHERE after_tenant IS NULL OR h.tenant_id > after_tenant ORDER BY 1 LOOP PERFORM set_config('app.current_tenant_id', t::text, true); IF EXISTS (SELECT 1 FROM tenant_registry r WHERE r.tenant_id = t AND r.state = 'active') THEN tenant_id := t; RETURN NEXT; n := n + 1; EXIT WHEN n >= page_size; END IF; END LOOP; PERFORM set_config('app.current_tenant_id', caller, true); RETURN; END $$;

CREATE FUNCTION nightscout.tenant_registry_touch() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$ BEGIN UPDATE tenant_registry_clock SET revision = revision + 1; RETURN NULL; END $$;

CREATE TABLE nightscout.tenant_registry (
    tenant_id uuid NOT NULL,
    state text NOT NULL,
    signing_version integer NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT tenant_registry_signing_version_check CHECK ((signing_version >= 1)),
    CONSTRAINT tenant_registry_state_check CHECK ((state = ANY (ARRAY['active'::text, 'removed'::text]))),
    CONSTRAINT tenant_registry_tenant_id_check CHECK ((tenant_id <> '00000000-0000-0000-0000-000000000000'::uuid)),
    CONSTRAINT tenant_registry_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_registry FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_registry_keys (
    tenant_id uuid NOT NULL,
    purpose text NOT NULL,
    kid text NOT NULL,
    public_key text NOT NULL,
    CONSTRAINT tenant_registry_keys_purpose_check CHECK ((purpose = ANY (ARRAY['access'::text, 'management'::text, 'human-data'::text, 'human-management'::text]))),
    CONSTRAINT tenant_registry_keys_pkey PRIMARY KEY (tenant_id, purpose, kid),
    CONSTRAINT tenant_registry_keys_public_key_key UNIQUE (public_key),
    CONSTRAINT tenant_registry_keys_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_registry(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_registry_keys FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_registry_hosts (
    host text NOT NULL,
    tenant_id uuid NOT NULL,
    kind text NOT NULL,
    CONSTRAINT tenant_registry_hosts_kind_check CHECK ((kind = ANY (ARRAY['alias'::text, 'internal'::text]))),
    CONSTRAINT tenant_registry_hosts_pkey PRIMARY KEY (host),
    CONSTRAINT tenant_registry_hosts_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_registry(tenant_id)
);

CREATE TABLE nightscout.tenant_registry_clock (
    singleton boolean DEFAULT true NOT NULL,
    revision bigint NOT NULL,
    CONSTRAINT tenant_registry_clock_revision_check CHECK ((revision >= 0)),
    CONSTRAINT tenant_registry_clock_singleton_check CHECK (singleton),
    CONSTRAINT tenant_registry_clock_pkey PRIMARY KEY (singleton)
);

CREATE TABLE nightscout.tenant_registry_changes (
    tenant_id uuid NOT NULL,
    revision bigint NOT NULL,
    CONSTRAINT tenant_registry_changes_revision_check CHECK ((revision >= 0)),
    CONSTRAINT tenant_registry_changes_pkey PRIMARY KEY (tenant_id)
);

CREATE TABLE nightscout.tenant_lifecycle_windows (
    tenant_id uuid NOT NULL,
    lock_key bigint NOT NULL,
    phase text NOT NULL,
    generation bigint NOT NULL,
    claim_id uuid,
    artifact_digest text,
    CONSTRAINT tenant_lifecycle_complete_generation CHECK (('4611686018427387902'::bigint >= generation)),
    CONSTRAINT tenant_lifecycle_windows_check CHECK (((phase = 'suspended'::text) = (claim_id IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_windows_generation_check CHECK ((generation > 0)),
    CONSTRAINT tenant_lifecycle_windows_lock_key_check CHECK ((lock_key > 0)),
    CONSTRAINT tenant_lifecycle_windows_phase_check CHECK ((phase = ANY (ARRAY['active'::text, 'suspended'::text]))),
    CONSTRAINT tenant_lifecycle_windows_tenant_id_check CHECK ((tenant_id <> '00000000-0000-0000-0000-000000000000'::uuid)),
    CONSTRAINT tenant_restore_window_digest CHECK (((phase = 'suspended'::text) = (artifact_digest IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_windows_lock_key_key UNIQUE (lock_key),
    CONSTRAINT tenant_lifecycle_windows_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_windows FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_activity (
    tenant_id uuid NOT NULL,
    version bigint NOT NULL,
    paused boolean DEFAULT false NOT NULL,
    suspended boolean DEFAULT false NOT NULL,
    deletion_request_id uuid,
    paused_before_deletion boolean,
    CONSTRAINT tenant_activity_check CHECK (((deletion_request_id IS NULL) = (paused_before_deletion IS NULL))),
    CONSTRAINT tenant_activity_version_check CHECK ((version > 0)),
    CONSTRAINT tenant_activity_pkey PRIMARY KEY (tenant_id),
    CONSTRAINT tenant_activity_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_lifecycle_windows(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_activity FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_activity_audit (
    tenant_id uuid NOT NULL,
    version bigint NOT NULL,
    verb text NOT NULL,
    authority text NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    paused boolean NOT NULL,
    suspended boolean NOT NULL,
    event_time timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT tenant_activity_audit_authority_check CHECK ((authority = ANY (ARRAY['owner'::text, 'operator'::text]))),
    CONSTRAINT tenant_activity_audit_check CHECK (((authority = 'operator'::text) OR (verb = ANY (ARRAY['pause'::text, 'unpause'::text, 'deletion-request'::text, 'deletion-cancel'::text])))),
    CONSTRAINT tenant_activity_audit_verb_check CHECK ((verb = ANY (ARRAY['provision'::text, 'pause'::text, 'unpause'::text, 'suspend'::text, 'unsuspend'::text, 'deletion-request'::text, 'deletion-cancel'::text, 'deletion-execute'::text]))),
    CONSTRAINT tenant_activity_audit_version_check CHECK ((version > 0)),
    CONSTRAINT tenant_activity_audit_pkey PRIMARY KEY (tenant_id, version),
    CONSTRAINT tenant_activity_audit_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_activity(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_activity_audit FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_requests (
    request_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    artifact_digest text NOT NULL,
    phase text NOT NULL,
    requested_at bigint NOT NULL,
    executed_at bigint,
    CONSTRAINT tenant_lifecycle_requests_check CHECK (((phase = 'executed'::text) = (executed_at IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_requests_phase_check CHECK ((phase = ANY (ARRAY['requested'::text, 'executed'::text]))),
    CONSTRAINT tenant_lifecycle_requests_pkey PRIMARY KEY (request_id),
    CONSTRAINT tenant_lifecycle_requests_request_tenant_unique UNIQUE (request_id, tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_requests FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_ceremony (
    request_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    phase text NOT NULL,
    requested_by text,
    requested_consumer text,
    confirmed_by text,
    confirmed_consumer text,
    confirmed_at bigint,
    cancelled_by text,
    cancelled_consumer text,
    cancelled_at bigint,
    claim_id uuid,
    started_by text,
    started_consumer text,
    started_at bigint,
    executed_by text,
    executed_consumer text,
    executed_at bigint,
    CONSTRAINT tenant_lifecycle_ceremony_check CHECK (((requested_by IS NULL) = (requested_consumer IS NULL))),
    CONSTRAINT tenant_lifecycle_ceremony_check1 CHECK ((((confirmed_at IS NULL) = (confirmed_by IS NULL)) AND ((confirmed_at IS NULL) = (confirmed_consumer IS NULL)))),
    CONSTRAINT tenant_lifecycle_ceremony_check2 CHECK (((phase <> ALL (ARRAY['confirmed'::text, 'executing'::text, 'executed'::text])) OR (confirmed_at IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_ceremony_check3 CHECK ((((phase = 'cancelled'::text) = (cancelled_at IS NOT NULL)) AND ((cancelled_at IS NULL) = (cancelled_by IS NULL)) AND ((cancelled_at IS NULL) = (cancelled_consumer IS NULL)))),
    CONSTRAINT tenant_lifecycle_ceremony_check4 CHECK ((((phase = ANY (ARRAY['executing'::text, 'executed'::text])) = (started_at IS NOT NULL)) AND ((started_at IS NULL) = (claim_id IS NULL)) AND ((started_at IS NULL) = (started_by IS NULL)) AND ((started_at IS NULL) = (started_consumer IS NULL)))),
    CONSTRAINT tenant_lifecycle_ceremony_check5 CHECK ((((phase = 'executed'::text) = (executed_at IS NOT NULL)) AND ((executed_at IS NULL) = (executed_by IS NULL)) AND ((executed_at IS NULL) = (executed_consumer IS NULL)))),
    CONSTRAINT tenant_lifecycle_ceremony_check6 CHECK (((started_at IS NULL) OR (started_at >= confirmed_at))),
    CONSTRAINT tenant_lifecycle_ceremony_check7 CHECK (((executed_at IS NULL) OR (executed_at >= started_at))),
    CONSTRAINT tenant_lifecycle_ceremony_phase_check CHECK ((phase = ANY (ARRAY['requested'::text, 'confirmed'::text, 'cancelled'::text, 'executing'::text, 'executed'::text]))),
    CONSTRAINT tenant_lifecycle_ceremony_pkey PRIMARY KEY (request_id),
    CONSTRAINT tenant_lifecycle_ceremony_request_id_tenant_id_fkey FOREIGN KEY (request_id, tenant_id) REFERENCES nightscout.tenant_lifecycle_requests(request_id, tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_ceremony FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_key_retention (
    request_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    artifact_digest text NOT NULL,
    key_names jsonb NOT NULL,
    key_references integer NOT NULL,
    phase text NOT NULL,
    retained_at bigint NOT NULL,
    retain_until bigint NOT NULL,
    restored_at bigint,
    destroy_started_by text,
    destroy_started_consumer text,
    destroy_started_at bigint,
    destroyed_by text,
    destroyed_consumer text,
    destroyed_at bigint,
    artifact_removal text,
    artifact_removal_code text,
    CONSTRAINT tenant_lifecycle_key_retention_artifact_removal CHECK ((((phase = 'destroyed'::text) = (artifact_removal IS NOT NULL)) AND ((artifact_removal IS NULL) OR (artifact_removal = ANY (ARRAY['removed'::text, 'absent'::text, 'failed'::text]))) AND (COALESCE((artifact_removal = 'failed'::text), false) = (artifact_removal_code IS NOT NULL)) AND ((artifact_removal_code IS NULL) OR (artifact_removal_code ~ '^[A-Z][A-Z0-9_]{0,63}$'::text)))),
    CONSTRAINT tenant_lifecycle_key_retention_check CHECK ((retain_until > retained_at)),
    CONSTRAINT tenant_lifecycle_key_retention_check1 CHECK (((phase = 'restored'::text) = (restored_at IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_key_retention_check2 CHECK (((restored_at IS NULL) OR ((restored_at >= retained_at) AND (restored_at < retain_until)))),
    CONSTRAINT tenant_lifecycle_key_retention_check3 CHECK ((((phase = ANY (ARRAY['destroying'::text, 'destroyed'::text])) = (destroy_started_at IS NOT NULL)) AND ((destroy_started_at IS NULL) = (destroy_started_by IS NULL)) AND ((destroy_started_at IS NULL) = (destroy_started_consumer IS NULL)))),
    CONSTRAINT tenant_lifecycle_key_retention_check4 CHECK ((((phase = 'destroyed'::text) = (destroyed_at IS NOT NULL)) AND ((destroyed_at IS NULL) = (destroyed_by IS NULL)) AND ((destroyed_at IS NULL) = (destroyed_consumer IS NULL)))),
    CONSTRAINT tenant_lifecycle_key_retention_check5 CHECK (((destroy_started_at IS NULL) OR (destroy_started_at >= retain_until))),
    CONSTRAINT tenant_lifecycle_key_retention_check6 CHECK (((destroyed_at IS NULL) OR (destroyed_at >= destroy_started_at))),
    CONSTRAINT tenant_lifecycle_key_retention_key_references_check CHECK ((key_references >= 0)),
    CONSTRAINT tenant_lifecycle_key_retention_phase_check CHECK ((phase = ANY (ARRAY['retained'::text, 'restored'::text, 'destroying'::text, 'destroyed'::text]))),
    CONSTRAINT tenant_lifecycle_key_retention_pkey PRIMARY KEY (request_id),
    CONSTRAINT tenant_lifecycle_key_retention_request_id_tenant_id_fkey FOREIGN KEY (request_id, tenant_id) REFERENCES nightscout.tenant_lifecycle_requests(request_id, tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_key_retention FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_restore_authority (
    tenant_id uuid NOT NULL,
    role_oid oid NOT NULL,
    active boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_lifecycle_restore_authority_pkey PRIMARY KEY (tenant_id, role_oid),
    CONSTRAINT tenant_lifecycle_restore_authority_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_lifecycle_windows(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_restore_authority FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_restore_audit (
    tenant_id uuid NOT NULL,
    claim_id uuid NOT NULL,
    generation bigint NOT NULL,
    artifact_digest text NOT NULL,
    role_oid oid DEFAULT ((CURRENT_USER)::regrole)::oid NOT NULL,
    owner_pid integer DEFAULT pg_backend_pid() NOT NULL,
    owner_birth timestamp with time zone DEFAULT nightscout.tenant_lifecycle_backend_birth() NOT NULL,
    state text DEFAULT 'suspended'::text NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    restored_at timestamp with time zone,
    activated_at timestamp with time zone,
    CONSTRAINT tenant_lifecycle_restore_audit_check CHECK (((state = ANY (ARRAY['restored'::text, 'activated'::text])) = (restored_at IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_restore_audit_check1 CHECK (((state = 'activated'::text) = (activated_at IS NOT NULL))),
    CONSTRAINT tenant_lifecycle_restore_audit_check2 CHECK (((activated_at IS NULL) OR (activated_at >= restored_at))),
    CONSTRAINT tenant_lifecycle_restore_audit_generation_check CHECK ((generation > 0)),
    CONSTRAINT tenant_lifecycle_restore_audit_state_check CHECK ((state = ANY (ARRAY['suspended'::text, 'restored'::text, 'activated'::text]))),
    CONSTRAINT tenant_lifecycle_restore_audit_pkey PRIMARY KEY (claim_id),
    CONSTRAINT tenant_lifecycle_restore_audit_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_lifecycle_windows(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_restore_audit FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_restore_resume (
    tenant_id uuid NOT NULL,
    resume_id uuid NOT NULL,
    claim_id uuid NOT NULL,
    generation bigint NOT NULL,
    artifact_digest text NOT NULL,
    interrupted text NOT NULL,
    role_oid oid DEFAULT ((CURRENT_USER)::regrole)::oid NOT NULL,
    owner_pid integer DEFAULT pg_backend_pid() NOT NULL,
    owner_birth timestamp with time zone DEFAULT nightscout.tenant_lifecycle_backend_birth() NOT NULL,
    resumed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT tenant_lifecycle_restore_resume_generation_check CHECK ((generation > 0)),
    CONSTRAINT tenant_lifecycle_restore_resume_interrupted_check CHECK ((interrupted = ANY (ARRAY['before-data'::text, 'data-replaced'::text]))),
    CONSTRAINT tenant_lifecycle_restore_resume_claim_id_key UNIQUE (claim_id),
    CONSTRAINT tenant_lifecycle_restore_resume_pkey PRIMARY KEY (resume_id),
    CONSTRAINT tenant_lifecycle_restore_resume_claim_id_fkey FOREIGN KEY (claim_id) REFERENCES nightscout.tenant_lifecycle_restore_audit(claim_id),
    CONSTRAINT tenant_lifecycle_restore_resume_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_lifecycle_windows(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_restore_resume FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_lifecycle_recommission (
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    claim_id uuid NOT NULL,
    generation bigint NOT NULL,
    artifact_digest text NOT NULL,
    activated boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_lifecycle_recommission_generation_check CHECK ((generation > 0)),
    CONSTRAINT tenant_lifecycle_recommission_claim_id_key UNIQUE (claim_id),
    CONSTRAINT tenant_lifecycle_recommission_pkey PRIMARY KEY (request_id),
    CONSTRAINT tenant_lifecycle_recommission_claim_id_fkey FOREIGN KEY (claim_id) REFERENCES nightscout.tenant_lifecycle_restore_audit(claim_id),
    CONSTRAINT tenant_lifecycle_recommission_request_id_fkey FOREIGN KEY (request_id) REFERENCES nightscout.tenant_lifecycle_requests(request_id),
    CONSTRAINT tenant_lifecycle_recommission_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_lifecycle_windows(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_lifecycle_recommission FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.legacy_moves (
    tenant_id uuid NOT NULL,
    hostname text NOT NULL,
    legacy_upstream text NOT NULL,
    cohort text,
    source text,
    active text NOT NULL,
    connector_since timestamp with time zone,
    compared_at timestamp with time zone,
    compare_ok boolean,
    compare_receipt jsonb,
    load_receipt jsonb,
    catchup_receipt jsonb,
    retired_at timestamp with time zone,
    enrolled_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    revision bigint NOT NULL,
    legacy_active boolean NOT NULL,
    delivery boolean NOT NULL,
    routed_at timestamp with time zone NOT NULL,
    last_step text,
    last_ok boolean,
    CONSTRAINT legacy_moves_active_check CHECK ((active = ANY (ARRAY['legacy'::text, 'multitenant'::text]))),
    CONSTRAINT legacy_moves_check CHECK (((retired_at IS NULL) OR (NOT legacy_active))),
    CONSTRAINT legacy_moves_check1 CHECK (((compared_at IS NULL) = (compare_ok IS NULL))),
    CONSTRAINT legacy_moves_check4 CHECK (((last_step IS NULL) = (last_ok IS NULL))),
    CONSTRAINT legacy_moves_revision_check CHECK ((revision > 0)),
    CONSTRAINT legacy_moves_hostname_key UNIQUE (hostname),
    CONSTRAINT legacy_moves_pkey PRIMARY KEY (tenant_id)
);

CREATE TABLE nightscout.legacy_move_route_clock (
    singleton boolean DEFAULT true NOT NULL,
    generation bigint NOT NULL,
    CONSTRAINT legacy_move_route_clock_generation_check CHECK ((generation >= 0)),
    CONSTRAINT legacy_move_route_clock_singleton_check CHECK (singleton),
    CONSTRAINT legacy_move_route_clock_pkey PRIMARY KEY (singleton)
);

CREATE INDEX tenant_lifecycle_key_retention_tenant ON nightscout.tenant_lifecycle_key_retention USING btree (tenant_id, retained_at);

CREATE INDEX tenant_lifecycle_recommission_tenant ON nightscout.tenant_lifecycle_recommission USING btree (tenant_id) WHERE activated;

CREATE INDEX tenant_lifecycle_requests_tenant ON nightscout.tenant_lifecycle_requests USING btree (tenant_id, requested_at);

CREATE INDEX tenant_registry_changes_revision ON nightscout.tenant_registry_changes USING btree (revision);

CREATE INDEX tenant_registry_hosts_tenant ON nightscout.tenant_registry_hosts USING btree (tenant_id);

CREATE TRIGGER tenant_registry_changes AFTER INSERT OR DELETE OR UPDATE ON nightscout.tenant_registry FOR EACH ROW EXECUTE FUNCTION nightscout.tenant_registry_stamp();

CREATE TRIGGER tenant_registry_changes_reset AFTER TRUNCATE ON nightscout.tenant_registry FOR EACH STATEMENT EXECUTE FUNCTION nightscout.tenant_registry_stamp();

CREATE TRIGGER tenant_registry_hosts_changes AFTER INSERT OR DELETE OR UPDATE ON nightscout.tenant_registry_hosts FOR EACH ROW EXECUTE FUNCTION nightscout.tenant_registry_stamp();

CREATE TRIGGER tenant_registry_hosts_changes_reset AFTER TRUNCATE ON nightscout.tenant_registry_hosts FOR EACH STATEMENT EXECUTE FUNCTION nightscout.tenant_registry_stamp();

CREATE TRIGGER tenant_registry_hosts_revision AFTER INSERT OR DELETE OR UPDATE OR TRUNCATE ON nightscout.tenant_registry_hosts FOR EACH STATEMENT EXECUTE FUNCTION nightscout.tenant_registry_touch();

CREATE TRIGGER tenant_registry_keys_changes AFTER INSERT OR DELETE OR UPDATE ON nightscout.tenant_registry_keys FOR EACH ROW EXECUTE FUNCTION nightscout.tenant_registry_stamp();

CREATE TRIGGER tenant_registry_keys_changes_reset AFTER TRUNCATE ON nightscout.tenant_registry_keys FOR EACH STATEMENT EXECUTE FUNCTION nightscout.tenant_registry_stamp();

CREATE TRIGGER tenant_registry_keys_revision AFTER INSERT OR DELETE OR UPDATE OR TRUNCATE ON nightscout.tenant_registry_keys FOR EACH STATEMENT EXECUTE FUNCTION nightscout.tenant_registry_touch();

CREATE TRIGGER tenant_registry_revision AFTER INSERT OR DELETE OR UPDATE OR TRUNCATE ON nightscout.tenant_registry FOR EACH STATEMENT EXECUTE FUNCTION nightscout.tenant_registry_touch();

ALTER TABLE nightscout.tenant_activity ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_activity_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_activity_audit_tenant ON nightscout.tenant_activity_audit USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_activity_tenant ON nightscout.tenant_activity USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_lifecycle_ceremony ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_lifecycle_ceremony_tenant ON nightscout.tenant_lifecycle_ceremony USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_lifecycle_key_retention ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_lifecycle_key_retention_tenant ON nightscout.tenant_lifecycle_key_retention USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_lifecycle_recommission ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_lifecycle_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_lifecycle_requests_tenant ON nightscout.tenant_lifecycle_requests USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_lifecycle_restore_audit ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_lifecycle_restore_authority ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_lifecycle_restore_resume ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_lifecycle_windows ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_lifecycle_windows_provision ON nightscout.tenant_lifecycle_windows FOR INSERT WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (phase = 'active'::text) AND (generation = 1) AND (claim_id IS NULL) AND (artifact_digest IS NULL)));

CREATE POLICY tenant_lifecycle_windows_read ON nightscout.tenant_lifecycle_windows FOR SELECT USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_recommission_activate ON nightscout.tenant_lifecycle_recommission FOR UPDATE USING (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (activated = false) AND (NOT (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_authority a
  WHERE ((a.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (a.role_oid = ((CURRENT_USER)::regrole)::oid) AND (NOT a.active))))))) WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (activated = true) AND (NOT (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_authority a
  WHERE ((a.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (a.role_oid = ((CURRENT_USER)::regrole)::oid) AND (NOT a.active))))) AND (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_windows w
  WHERE ((w.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (w.phase = 'active'::text) AND (w.generation = tenant_lifecycle_recommission.generation)))) AND (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_audit r
  WHERE ((r.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (r.claim_id = tenant_lifecycle_recommission.claim_id) AND (r.generation = tenant_lifecycle_recommission.generation) AND (r.artifact_digest = tenant_lifecycle_recommission.artifact_digest) AND (r.role_oid = ((CURRENT_USER)::regrole)::oid) AND (((r.state = 'activated'::text) AND (r.owner_pid = pg_backend_pid()) AND (r.owner_birth = nightscout.tenant_lifecycle_backend_birth())) OR ((r.state = 'restored'::text) AND (EXISTS ( SELECT 1
           FROM nightscout.tenant_lifecycle_restore_resume s
          WHERE ((s.tenant_id = r.tenant_id) AND (s.claim_id = r.claim_id) AND (s.generation = r.generation) AND (s.artifact_digest = r.artifact_digest) AND (s.interrupted = 'data-replaced'::text) AND (s.role_oid = ((CURRENT_USER)::regrole)::oid) AND (s.owner_pid = pg_backend_pid()) AND (s.owner_birth = nightscout.tenant_lifecycle_backend_birth())))))))))));

CREATE POLICY tenant_recommission_insert ON nightscout.tenant_lifecycle_recommission FOR INSERT WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (activated = false) AND (NOT (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_authority a
  WHERE ((a.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (a.role_oid = ((CURRENT_USER)::regrole)::oid) AND (NOT a.active))))) AND (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_requests d
  WHERE ((d.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (d.request_id = tenant_lifecycle_recommission.request_id) AND (d.artifact_digest = tenant_lifecycle_recommission.artifact_digest) AND (d.phase = 'executed'::text) AND (EXISTS ( SELECT 1
           FROM nightscout.tenant_lifecycle_key_retention k
          WHERE ((k.tenant_id = d.tenant_id) AND (k.request_id = d.request_id) AND (k.artifact_digest = d.artifact_digest) AND (k.phase = 'retained'::text))))))) AND (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_audit r
  WHERE ((r.tenant_id = tenant_lifecycle_recommission.tenant_id) AND (r.claim_id = tenant_lifecycle_recommission.claim_id) AND (r.generation = tenant_lifecycle_recommission.generation) AND (r.artifact_digest = tenant_lifecycle_recommission.artifact_digest) AND (r.role_oid = ((CURRENT_USER)::regrole)::oid) AND (r.state = 'suspended'::text) AND (r.owner_pid = pg_backend_pid()) AND (r.owner_birth = nightscout.tenant_lifecycle_backend_birth()))))));

CREATE POLICY tenant_recommission_read ON nightscout.tenant_lifecycle_recommission FOR SELECT USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_registry ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_registry_keys ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_registry_keys_tenant ON nightscout.tenant_registry_keys USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_registry_tenant ON nightscout.tenant_registry USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_restore_audit_insert ON nightscout.tenant_lifecycle_restore_audit FOR INSERT WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid) AND (owner_pid = pg_backend_pid()) AND (owner_birth = nightscout.tenant_lifecycle_backend_birth()) AND (state = 'suspended'::text)));

CREATE POLICY tenant_restore_audit_read ON nightscout.tenant_lifecycle_restore_audit FOR SELECT USING (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid)));

CREATE POLICY tenant_restore_audit_update ON nightscout.tenant_lifecycle_restore_audit FOR UPDATE USING (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid) AND (owner_pid = pg_backend_pid()) AND (owner_birth = nightscout.tenant_lifecycle_backend_birth()))) WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid) AND (owner_pid = pg_backend_pid()) AND (owner_birth = nightscout.tenant_lifecycle_backend_birth())));

CREATE POLICY tenant_restore_authority_read ON nightscout.tenant_lifecycle_restore_authority FOR SELECT USING (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid)));

CREATE POLICY tenant_restore_resume_insert ON nightscout.tenant_lifecycle_restore_resume FOR INSERT WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid) AND (owner_pid = pg_backend_pid()) AND (owner_birth = nightscout.tenant_lifecycle_backend_birth()) AND (NOT (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_authority a
  WHERE ((a.tenant_id = tenant_lifecycle_restore_resume.tenant_id) AND (a.role_oid = ((CURRENT_USER)::regrole)::oid) AND (NOT a.active))))) AND (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_audit r
  WHERE ((r.claim_id = tenant_lifecycle_restore_resume.claim_id) AND (r.tenant_id = tenant_lifecycle_restore_resume.tenant_id) AND (r.generation = tenant_lifecycle_restore_resume.generation) AND (r.artifact_digest = tenant_lifecycle_restore_resume.artifact_digest) AND (((r.state = 'suspended'::text) AND (tenant_lifecycle_restore_resume.interrupted = 'before-data'::text)) OR ((r.state = 'restored'::text) AND (tenant_lifecycle_restore_resume.interrupted = 'data-replaced'::text))))))));

CREATE POLICY tenant_restore_resume_read ON nightscout.tenant_lifecycle_restore_resume FOR SELECT USING (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (role_oid = ((CURRENT_USER)::regrole)::oid)));

CREATE POLICY tenant_restore_windows_update ON nightscout.tenant_lifecycle_windows FOR UPDATE USING (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (NOT (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_authority a
  WHERE ((a.tenant_id = tenant_lifecycle_windows.tenant_id) AND (a.role_oid = ((CURRENT_USER)::regrole)::oid) AND (NOT a.active))))))) WITH CHECK (((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (NOT (EXISTS ( SELECT 1
   FROM nightscout.tenant_lifecycle_restore_authority a
  WHERE ((a.tenant_id = tenant_lifecycle_windows.tenant_id) AND (a.role_oid = ((CURRENT_USER)::regrole)::oid) AND (NOT a.active)))))));

-- The two clocks are one row each; their readers treat a missing row as unavailable.
INSERT INTO nightscout.tenant_registry_clock (singleton, revision) VALUES (true, 0);
INSERT INTO nightscout.legacy_move_route_clock (singleton, generation) VALUES (true, 0);
