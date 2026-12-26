-- Every SECURITY DEFINER function runs with search_path = pg_catalog, pg_temp and names each nightscout object
-- with its schema (C6(3), C6(4); PostgreSQL documentation, "Writing SECURITY DEFINER Functions Safely").
-- The device-status owner holds CREATE on the schema for its day partitions, and its seal login inherits that
-- grant, so the schema is not a place a definer may search: a function, operator or overload created there would
-- be chosen over a built-in and run with the definer's rights. The schema is no longer on the path at all, so
-- nothing created in it is found by an unqualified name. pg_temp is listed last, so a session's temporary tables
-- never shadow a catalogue table. Each function is recreated with the same signature, owner, volatility and
-- grants; only the search_path setting and the schema qualification of table names change.
-- Covers all ten definers of 0005, 0006 and 0007 (nightscout_owner owns nine, nightscout_management_authority one).

SET LOCAL search_path TO pg_catalog;
SET LOCAL ROLE nightscout_owner;

CREATE OR REPLACE FUNCTION nightscout.tenant_notification_mark_ack(subject uuid, route text) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  UPDATE nightscout.tenant_notification_state
    SET producer=pg_catalog.jsonb_set(producer,'{ackPending}'::text[],'true'::jsonb)
    WHERE subject=nullif(current_setting('app.current_tenant_id',true),'')::uuid
      AND tenant_id=subject AND consumer=route AND NOT (producer @> '{"ackPending":true}'::jsonb)
$$;

CREATE OR REPLACE FUNCTION nightscout.human_session_expire() RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  WITH bound AS (SELECT nullif(current_setting('app.current_tenant_id',true),'')::uuid AS tenant,
      floor(extract(epoch FROM clock_timestamp()))::bigint AS at),
    ended AS (SELECT s.tenant_id,s.session_id FROM nightscout.human_sessions s, bound b
      WHERE s.tenant_id=b.tenant AND (s.idle_expires_at<=b.at OR s.absolute_expires_at<=b.at) LIMIT 64),
    tokens AS (DELETE FROM nightscout.human_access_tokens t USING bound b WHERE t.tenant_id=b.tenant AND
      (t.token_hash IN (SELECT x.token_hash FROM nightscout.human_access_tokens x WHERE x.tenant_id=b.tenant AND x.expires_at<=b.at LIMIT 64)
       OR t.session_id IN (SELECT e.session_id FROM ended e)) RETURNING 1),
    sessions AS (DELETE FROM nightscout.human_sessions s USING ended e WHERE s.tenant_id=e.tenant_id AND s.session_id=e.session_id RETURNING 1),
    events AS (DELETE FROM nightscout.human_logout_events v USING bound b WHERE v.tenant_id=b.tenant AND (v.issuer,v.event_id) IN
      (SELECT x.issuer,x.event_id FROM nightscout.human_logout_events x WHERE x.tenant_id=b.tenant AND x.issued_at<=b.at-300 LIMIT 64) RETURNING 1)
  SELECT ((SELECT count(*) FROM tokens)+(SELECT count(*) FROM sessions)+(SELECT count(*) FROM events))::integer
$$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_alias(selected uuid) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$BEGIN IF selected IS DISTINCT FROM nullif(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'TENANT_REGISTRY_ALIAS_BINDING_REFUSED' USING ERRCODE = '42501'; END IF; RETURN (SELECT h.host FROM nightscout.tenant_registry_hosts h JOIN nightscout.tenant_registry t ON t.tenant_id=h.tenant_id WHERE h.tenant_id=selected AND h.kind='alias' AND t.state='active' ORDER BY h.host LIMIT 1); END$$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) RETURNS TABLE(tenant_id uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN IF after_revision IS NULL OR candidates IS NULL THEN RAISE EXCEPTION 'TENANT_REGISTRY_CHANGES_REFUSED'; END IF; RETURN QUERY WITH since AS MATERIALIZED (SELECT c.tenant_id FROM nightscout.tenant_registry_changes c WHERE c.revision > after_revision) SELECT s.tenant_id FROM since s WHERE s.tenant_id = ANY(candidates) OR s.tenant_id = '00000000-0000-0000-0000-000000000000'::uuid; END $$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_lookup(lookup_host text) RETURNS TABLE(tenant_id uuid, state text, kind text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ DECLARE t uuid; k text; caller text := coalesce(current_setting('app.current_tenant_id', true), ''); BEGIN IF lookup_host IS NULL OR length(lookup_host) > 259 THEN RAISE EXCEPTION 'TENANT_REGISTRY_LOOKUP_REFUSED'; END IF; SELECT h.tenant_id, h.kind INTO t, k FROM nightscout.tenant_registry_hosts h WHERE h.host = lookup_host; IF t IS NULL THEN RETURN; END IF; PERFORM set_config('app.current_tenant_id', t::text, true); RETURN QUERY SELECT r.tenant_id, r.state, k FROM nightscout.tenant_registry r WHERE r.tenant_id = t; PERFORM set_config('app.current_tenant_id', caller, true); END $$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_revision() RETURNS bigint
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN RETURN (SELECT c.revision FROM nightscout.tenant_registry_clock c WHERE c.singleton); END $$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_stamp() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ DECLARE r bigint; BEGIN SELECT c.revision + 1 INTO r FROM nightscout.tenant_registry_clock c WHERE c.singleton FOR UPDATE; IF r IS NULL THEN RETURN NULL; END IF; IF TG_OP = 'TRUNCATE' THEN INSERT INTO nightscout.tenant_registry_changes (tenant_id, revision) VALUES ('00000000-0000-0000-0000-000000000000'::uuid, r) ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision; RETURN NULL; END IF; IF TG_OP <> 'INSERT' THEN INSERT INTO nightscout.tenant_registry_changes (tenant_id, revision) VALUES (OLD.tenant_id, r) ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision; END IF; IF TG_OP <> 'DELETE' THEN INSERT INTO nightscout.tenant_registry_changes (tenant_id, revision) VALUES (NEW.tenant_id, r) ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision; END IF; RETURN NULL; END $$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) RETURNS TABLE(tenant_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ DECLARE t uuid; n integer := 0; caller text := coalesce(current_setting('app.current_tenant_id', true), ''); BEGIN IF page_size IS NULL OR page_size < 1 OR page_size > 10000 THEN RAISE EXCEPTION 'TENANT_REGISTRY_PAGE_REFUSED'; END IF; FOR t IN SELECT DISTINCT h.tenant_id FROM nightscout.tenant_registry_hosts h WHERE after_tenant IS NULL OR h.tenant_id > after_tenant ORDER BY 1 LOOP PERFORM set_config('app.current_tenant_id', t::text, true); IF EXISTS (SELECT 1 FROM nightscout.tenant_registry r WHERE r.tenant_id = t AND r.state = 'active') THEN tenant_id := t; RETURN NEXT; n := n + 1; EXIT WHEN n >= page_size; END IF; END LOOP; PERFORM set_config('app.current_tenant_id', caller, true); RETURN; END $$;

CREATE OR REPLACE FUNCTION nightscout.tenant_registry_touch() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN UPDATE nightscout.tenant_registry_clock SET revision = revision + 1; RETURN NULL; END $$;

-- The management-session definer belongs to its own role. PostgreSQL lets a role replace a function only if it may
-- create in the schema, so the right is given for this statement, as 0006 does for the owner change.
RESET ROLE;
GRANT CREATE ON SCHEMA nightscout TO nightscout_management_authority;
SET LOCAL ROLE nightscout_management_authority;

CREATE OR REPLACE FUNCTION nightscout.management_session_authority(target_tenant uuid, target_subject text, target_consumer text) RETURNS TABLE(kid text, public_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE bound uuid := nullif(current_setting('app.current_tenant_id',true),'')::uuid;
BEGIN
  IF bound IS NULL OR bound <> target_tenant THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM w.tenant_id FROM nightscout.tenant_lifecycle_windows w WHERE w.tenant_id=bound AND w.phase='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM a.tenant_id FROM nightscout.tenant_activity a WHERE a.tenant_id=bound AND NOT a.suspended AND a.deletion_request_id IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM c.tenant_id FROM nightscout.tenant_authorization_config c WHERE c.tenant_id=bound FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM p.tenant_id FROM nightscout.tenant_owner_policy p WHERE p.tenant_id=bound FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM a.principal FROM nightscout.tenant_owner_actors a WHERE a.tenant_id=bound AND a.principal=target_subject
    AND a.consumer=target_consumer AND a.active AND a.can_update FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM s.subject_id FROM nightscout.tenant_authorization_subjects s WHERE s.tenant_id=bound AND s.subject_id=target_subject
    AND s.display_name IS NOT NULL AND length(btrim(s.display_name))>0 FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM r.tenant_id FROM nightscout.tenant_registry r WHERE r.tenant_id=bound AND r.state='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM t.tenant_id FROM nightscout.access_tenants t WHERE t.tenant_id=bound AND t.active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  RETURN QUERY SELECT k.kid,k.public_key FROM nightscout.tenant_registry_keys k JOIN nightscout.access_keys a
    ON a.tenant_id=k.tenant_id AND a.kid=k.kid AND a.purpose='management' AND a.active
    WHERE k.tenant_id=bound AND k.purpose='management' FOR SHARE OF k,a;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
END$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA nightscout FROM nightscout_management_authority;
