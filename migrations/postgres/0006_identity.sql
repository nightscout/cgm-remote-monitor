-- Access, authorization, human sessions, legacy credentials, secrets and operator policy (C6).
-- Squashed baseline (C3(7), 2026-12-07): one transaction, applied once by lib/migrations/postgres.js.

SET LOCAL search_path TO pg_catalog;
SET LOCAL ROLE nightscout_owner;

CREATE FUNCTION nightscout.management_session_authority(target_tenant uuid, target_subject text, target_consumer text) RETURNS TABLE(kid text, public_key text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'nightscout'
    AS $$
DECLARE bound uuid := nullif(current_setting('app.current_tenant_id',true),'')::uuid;
BEGIN
  IF bound IS NULL OR bound <> target_tenant THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM w.tenant_id FROM tenant_lifecycle_windows w WHERE w.tenant_id=bound AND w.phase='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM a.tenant_id FROM tenant_activity a WHERE a.tenant_id=bound AND NOT a.suspended AND a.deletion_request_id IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM c.tenant_id FROM tenant_authorization_config c WHERE c.tenant_id=bound FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM p.tenant_id FROM tenant_owner_policy p WHERE p.tenant_id=bound FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM a.principal FROM tenant_owner_actors a WHERE a.tenant_id=bound AND a.principal=target_subject
    AND a.consumer=target_consumer AND a.active AND a.can_update FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM s.subject_id FROM tenant_authorization_subjects s WHERE s.tenant_id=bound AND s.subject_id=target_subject
    AND s.display_name IS NOT NULL AND length(btrim(s.display_name))>0 FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM r.tenant_id FROM tenant_registry r WHERE r.tenant_id=bound AND r.state='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  PERFORM t.tenant_id FROM access_tenants t WHERE t.tenant_id=bound AND t.active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
  RETURN QUERY SELECT k.kid,k.public_key FROM tenant_registry_keys k JOIN access_keys a
    ON a.tenant_id=k.tenant_id AND a.kid=k.kid AND a.purpose='management' AND a.active
    WHERE k.tenant_id=bound AND k.purpose='management' FOR SHARE OF k,a;
  IF NOT FOUND THEN RAISE EXCEPTION 'MANAGEMENT_SESSION_REFUSED'; END IF;
END$$;

CREATE TABLE nightscout.access_tenants (
    tenant_id uuid NOT NULL,
    active boolean NOT NULL,
    CONSTRAINT access_tenants_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.access_tenants FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.access_keys (
    tenant_id uuid NOT NULL,
    kid text NOT NULL,
    purpose text NOT NULL,
    active boolean NOT NULL,
    CONSTRAINT access_keys_purpose_check CHECK ((purpose = ANY (ARRAY['data'::text, 'management'::text]))),
    CONSTRAINT access_keys_pkey PRIMARY KEY (tenant_id, kid, purpose),
    CONSTRAINT access_keys_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.access_tenants(tenant_id)
);
ALTER TABLE ONLY nightscout.access_keys FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.access_credentials (
    tenant_id uuid NOT NULL,
    credential_id text NOT NULL,
    subject_id text NOT NULL,
    generation integer NOT NULL,
    enabled boolean NOT NULL,
    CONSTRAINT access_credentials_generation_check CHECK ((generation > 0)),
    CONSTRAINT access_credentials_pkey PRIMARY KEY (tenant_id, credential_id),
    CONSTRAINT access_credentials_tenant_id_credential_id_subject_id_key UNIQUE (tenant_id, credential_id, subject_id),
    CONSTRAINT access_credentials_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.access_tenants(tenant_id)
);
ALTER TABLE ONLY nightscout.access_credentials FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.access_sessions (
    tenant_id uuid NOT NULL,
    session_id text NOT NULL,
    subject_id text NOT NULL,
    credential_id text NOT NULL,
    generation integer NOT NULL,
    expires_at bigint NOT NULL,
    active boolean NOT NULL,
    purpose text NOT NULL,
    CONSTRAINT access_sessions_generation_check CHECK ((generation > 0)),
    CONSTRAINT access_sessions_purpose_check CHECK ((purpose = ANY (ARRAY['data'::text, 'management'::text]))),
    CONSTRAINT access_sessions_pkey PRIMARY KEY (tenant_id, session_id),
    CONSTRAINT access_sessions_tenant_id_credential_id_subject_id_fkey FOREIGN KEY (tenant_id, credential_id, subject_id) REFERENCES nightscout.access_credentials(tenant_id, credential_id, subject_id)
);
ALTER TABLE ONLY nightscout.access_sessions FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.management_session_requests (
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    subject_id text NOT NULL,
    consumer text NOT NULL,
    credential_id text NOT NULL,
    session_id text NOT NULL,
    credential_generation integer NOT NULL,
    issued_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    kid text NOT NULL,
    key_version integer NOT NULL,
    lifetime_seconds integer NOT NULL,
    operator_principal text NOT NULL,
    operator_consumer text NOT NULL,
    CONSTRAINT management_session_requests_check CHECK ((expires_at > issued_at)),
    CONSTRAINT management_session_requests_credential_generation_check CHECK ((credential_generation > 0)),
    CONSTRAINT management_session_requests_key_version_check CHECK ((key_version > 0)),
    CONSTRAINT management_session_requests_pkey PRIMARY KEY (tenant_id, request_id),
    CONSTRAINT management_session_requests_tenant_id_session_id_key UNIQUE (tenant_id, session_id),
    CONSTRAINT management_session_requests_tenant_id_credential_id_subjec_fkey FOREIGN KEY (tenant_id, credential_id, subject_id) REFERENCES nightscout.access_credentials(tenant_id, credential_id, subject_id),
    CONSTRAINT management_session_requests_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES nightscout.access_sessions(tenant_id, session_id)
);
ALTER TABLE ONLY nightscout.management_session_requests FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_authorization_config (
    tenant_id uuid NOT NULL,
    anonymous_roles text[] NOT NULL,
    owner_fence boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_authorization_config_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_authorization_config FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_authorization_roles (
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    permissions text[] NOT NULL,
    owner_fence boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_authorization_roles_pkey PRIMARY KEY (tenant_id, name)
);
ALTER TABLE ONLY nightscout.tenant_authorization_roles FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_authorization_subjects (
    tenant_id uuid NOT NULL,
    subject_id text NOT NULL,
    display_name text,
    notes text,
    created_at text,
    CONSTRAINT tenant_authorization_subjects_pkey PRIMARY KEY (tenant_id, subject_id)
);
ALTER TABLE ONLY nightscout.tenant_authorization_subjects FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_authorization_subject_roles (
    tenant_id uuid NOT NULL,
    subject_id text NOT NULL,
    role_name text NOT NULL,
    CONSTRAINT tenant_authorization_subject_roles_pkey PRIMARY KEY (tenant_id, subject_id, role_name),
    CONSTRAINT tenant_authorization_subject_roles_tenant_id_role_name_fkey FOREIGN KEY (tenant_id, role_name) REFERENCES nightscout.tenant_authorization_roles(tenant_id, name),
    CONSTRAINT tenant_authorization_subject_roles_tenant_id_subject_id_fkey FOREIGN KEY (tenant_id, subject_id) REFERENCES nightscout.tenant_authorization_subjects(tenant_id, subject_id)
);
ALTER TABLE ONLY nightscout.tenant_authorization_subject_roles FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_owner_policy (
    tenant_id uuid NOT NULL,
    catalogue_digest text NOT NULL,
    ceiling text[] NOT NULL,
    owner_fence boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_owner_policy_pkey PRIMARY KEY (tenant_id),
    CONSTRAINT tenant_owner_policy_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_authorization_config(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_owner_policy FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_owner_actors (
    tenant_id uuid NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    active boolean NOT NULL,
    can_update boolean NOT NULL,
    delegable text[] NOT NULL,
    owner_fence boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_owner_actors_pkey PRIMARY KEY (tenant_id, principal, consumer),
    CONSTRAINT tenant_owner_actors_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.tenant_owner_policy(tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_owner_actors FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_subject_admin_audit (
    event_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    subject_id text NOT NULL,
    operation text NOT NULL,
    event_time bigint NOT NULL,
    outcome text,
    detail jsonb,
    CONSTRAINT tenant_subject_admin_audit_operation_check CHECK ((operation = ANY (ARRAY['update'::text, 'remove'::text, 'create'::text, 'create-role'::text, 'issue'::text, 'owner-add'::text, 'owner-transfer'::text, 'owner-recover'::text, 'update-role'::text, 'remove-role'::text]))),
    CONSTRAINT tenant_subject_admin_audit_outcome_check CHECK ((outcome = ANY (ARRAY['applied'::text, 'refused'::text]))),
    CONSTRAINT tenant_subject_admin_audit_ownership_record CHECK (((operation = ANY (ARRAY['owner-add'::text, 'owner-transfer'::text, 'owner-recover'::text])) = ((outcome IS NOT NULL) AND (detail IS NOT NULL)))),
    CONSTRAINT tenant_subject_admin_audit_pkey PRIMARY KEY (event_id)
);
ALTER TABLE ONLY nightscout.tenant_subject_admin_audit FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.human_identities (
    tenant_id uuid NOT NULL,
    issuer text NOT NULL,
    provider_subject text NOT NULL,
    subject_id text NOT NULL,
    credential_id text NOT NULL,
    enabled boolean NOT NULL,
    generation integer NOT NULL,
    purposes text[] NOT NULL,
    CONSTRAINT human_identities_generation_check CHECK ((generation > 0)),
    CONSTRAINT human_identities_pkey PRIMARY KEY (tenant_id, issuer, provider_subject)
);
ALTER TABLE ONLY nightscout.human_identities FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.human_sessions (
    tenant_id uuid NOT NULL,
    session_id text NOT NULL,
    subject_id text NOT NULL,
    purpose text NOT NULL,
    issuer text NOT NULL,
    provider_subject text NOT NULL,
    provider_session text,
    authenticated_at bigint NOT NULL,
    created_at bigint NOT NULL,
    absolute_expires_at bigint NOT NULL,
    idle_expires_at bigint NOT NULL,
    active boolean NOT NULL,
    authority_generation integer NOT NULL,
    credential_generation integer NOT NULL,
    CONSTRAINT human_sessions_authority_generation_check CHECK ((authority_generation > 0)),
    CONSTRAINT human_sessions_check CHECK ((created_at >= authenticated_at)),
    CONSTRAINT human_sessions_check1 CHECK (((absolute_expires_at > created_at) AND (absolute_expires_at <= (created_at + (CASE purpose WHEN 'data'::text THEN 2592000 ELSE 43200 END))) AND (idle_expires_at > created_at) AND (idle_expires_at <= absolute_expires_at))),
    CONSTRAINT human_sessions_credential_generation_check CHECK ((credential_generation > 0)),
    CONSTRAINT human_sessions_purpose_check CHECK ((purpose = ANY (ARRAY['data'::text, 'management'::text]))),
    CONSTRAINT human_sessions_pkey PRIMARY KEY (tenant_id, session_id),
    CONSTRAINT human_sessions_tenant_id_issuer_provider_subject_fkey FOREIGN KEY (tenant_id, issuer, provider_subject) REFERENCES nightscout.human_identities(tenant_id, issuer, provider_subject)
);
ALTER TABLE ONLY nightscout.human_sessions FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.human_access_tokens (
    tenant_id uuid NOT NULL,
    token_hash text NOT NULL,
    session_id text NOT NULL,
    expires_at bigint NOT NULL,
    kid text,
    issued_at bigint,
    CONSTRAINT human_access_tokens_pkey PRIMARY KEY (tenant_id, token_hash),
    CONSTRAINT human_access_tokens_tenant_id_session_id_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES nightscout.human_sessions(tenant_id, session_id)
);
ALTER TABLE ONLY nightscout.human_access_tokens FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.human_logout_events (
    tenant_id uuid NOT NULL,
    issuer text NOT NULL,
    event_id text NOT NULL,
    issued_at bigint NOT NULL,
    CONSTRAINT human_logout_events_pkey PRIMARY KEY (tenant_id, issuer, event_id)
);
ALTER TABLE ONLY nightscout.human_logout_events FORCE ROW LEVEL SECURITY;

-- Removal of expired human rows of the bound tenant, the only removal the service role may make (C3(6)):
-- sessions past their idle or absolute limit with all their tokens, expired tokens, and provider logout events
-- past their 300 s acceptance window. Called by lib/human-session/postgres.js on each sign-in, renewal and
-- provider logout; at most 64 rows of each kind per call, by the database clock.
CREATE FUNCTION nightscout.human_session_expire() RETURNS integer
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$
  WITH bound AS (SELECT nullif(current_setting('app.current_tenant_id',true),'')::uuid AS tenant,
      floor(extract(epoch FROM clock_timestamp()))::bigint AS at),
    ended AS (SELECT s.tenant_id,s.session_id FROM human_sessions s, bound b
      WHERE s.tenant_id=b.tenant AND (s.idle_expires_at<=b.at OR s.absolute_expires_at<=b.at) LIMIT 64),
    tokens AS (DELETE FROM human_access_tokens t USING bound b WHERE t.tenant_id=b.tenant AND
      (t.token_hash IN (SELECT x.token_hash FROM human_access_tokens x WHERE x.tenant_id=b.tenant AND x.expires_at<=b.at LIMIT 64)
       OR t.session_id IN (SELECT e.session_id FROM ended e)) RETURNING 1),
    sessions AS (DELETE FROM human_sessions s USING ended e WHERE s.tenant_id=e.tenant_id AND s.session_id=e.session_id RETURNING 1),
    events AS (DELETE FROM human_logout_events v USING bound b WHERE v.tenant_id=b.tenant AND (v.issuer,v.event_id) IN
      (SELECT x.issuer,x.event_id FROM human_logout_events x WHERE x.tenant_id=b.tenant AND x.issued_at<=b.at-300 LIMIT 64) RETURNING 1)
  SELECT ((SELECT count(*) FROM tokens)+(SELECT count(*) FROM sessions)+(SELECT count(*) FROM events))::integer
$$;

CREATE TABLE nightscout.legacy_credential_config (
    tenant_id uuid NOT NULL,
    root_reference_id text NOT NULL,
    root_verifiers text[],
    verifier_root_reference_id text,
    root_version integer DEFAULT 1 NOT NULL,
    CONSTRAINT legacy_credential_config_root_version_check CHECK ((root_version > 0)),
    CONSTRAINT legacy_credential_config_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.legacy_credential_config FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.legacy_credential_subjects (
    tenant_id uuid NOT NULL,
    subject_id text NOT NULL,
    token_prefix text NOT NULL,
    verifiers text[],
    verifier_token_prefix text,
    credential_version integer DEFAULT 1 NOT NULL,
    CONSTRAINT legacy_credential_subjects_credential_version_check CHECK ((credential_version > 0)),
    CONSTRAINT legacy_credential_subjects_pkey PRIMARY KEY (tenant_id, subject_id),
    CONSTRAINT legacy_credential_subjects_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.legacy_credential_config(tenant_id)
);
ALTER TABLE ONLY nightscout.legacy_credential_subjects FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.legacy_data_keys (
    tenant_id uuid NOT NULL,
    kid text NOT NULL,
    public_key text NOT NULL,
    active boolean NOT NULL,
    signing boolean NOT NULL,
    CONSTRAINT legacy_data_keys_signer_active CHECK (((NOT signing) OR active)),
    CONSTRAINT legacy_data_keys_pkey PRIMARY KEY (tenant_id, kid),
    CONSTRAINT legacy_data_keys_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.legacy_credential_config(tenant_id)
);
ALTER TABLE ONLY nightscout.legacy_data_keys FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.secret_records (
    tenant_id uuid NOT NULL,
    id text NOT NULL,
    format integer NOT NULL,
    ciphertext text NOT NULL,
    CONSTRAINT secret_records_format_check CHECK ((format = 1)),
    CONSTRAINT secret_records_pkey PRIMARY KEY (tenant_id, id)
);
ALTER TABLE ONLY nightscout.secret_records FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.secret_audit (
    event_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    operation text NOT NULL,
    secret_id text,
    phase text NOT NULL,
    event_time bigint NOT NULL,
    CONSTRAINT secret_audit_check CHECK (((operation = ANY (ARRAY['encrypt'::text, 'decrypt'::text, 'reveal'::text, 'issue-legacy'::text])) = (secret_id IS NOT NULL))),
    CONSTRAINT secret_audit_operation_check CHECK ((operation = ANY (ARRAY['encrypt'::text, 'decrypt'::text, 'reveal'::text, 'sign'::text, 'verify'::text, 'issue-legacy'::text]))),
    CONSTRAINT secret_audit_phase_check CHECK ((phase = 'authorized'::text)),
    CONSTRAINT secret_audit_pkey PRIMARY KEY (event_id)
);
ALTER TABLE ONLY nightscout.secret_audit FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_operator_policy (
    tenant_id uuid NOT NULL,
    generation integer NOT NULL,
    policy jsonb NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    event_time bigint NOT NULL,
    CONSTRAINT tenant_operator_policy_generation_check CHECK ((generation > 0)),
    CONSTRAINT tenant_operator_policy_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_operator_policy FORCE ROW LEVEL SECURITY;

CREATE INDEX human_sessions_provider_session ON nightscout.human_sessions USING btree (tenant_id, issuer, provider_session);

CREATE UNIQUE INDEX legacy_data_one_signer ON nightscout.legacy_data_keys USING btree (tenant_id) WHERE signing;

CREATE INDEX secret_audit_tenant_time ON nightscout.secret_audit USING btree (tenant_id, event_time, event_id);

CREATE INDEX tenant_subject_admin_audit_tenant ON nightscout.tenant_subject_admin_audit USING btree (tenant_id);

ALTER TABLE nightscout.access_credentials ENABLE ROW LEVEL SECURITY;

CREATE POLICY access_credentials_tenant ON nightscout.access_credentials USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.access_keys ENABLE ROW LEVEL SECURITY;

CREATE POLICY access_keys_tenant ON nightscout.access_keys USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.access_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY access_sessions_tenant ON nightscout.access_sessions USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.access_tenants ENABLE ROW LEVEL SECURITY;

CREATE POLICY access_tenants_tenant ON nightscout.access_tenants USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.human_access_tokens ENABLE ROW LEVEL SECURITY;

CREATE POLICY human_access_tokens_tenant ON nightscout.human_access_tokens USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.human_identities ENABLE ROW LEVEL SECURITY;

CREATE POLICY human_identities_tenant ON nightscout.human_identities USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.human_logout_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY human_logout_events_tenant ON nightscout.human_logout_events USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.human_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY human_sessions_tenant ON nightscout.human_sessions USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.legacy_credential_config ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_credential_config_tenant ON nightscout.legacy_credential_config USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.legacy_credential_subjects ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_credential_subjects_tenant ON nightscout.legacy_credential_subjects USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.legacy_data_keys ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_data_keys_tenant ON nightscout.legacy_data_keys USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.management_session_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY management_session_requests_tenant ON nightscout.management_session_requests USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.secret_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY secret_audit_tenant ON nightscout.secret_audit USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.secret_records ENABLE ROW LEVEL SECURITY;

CREATE POLICY secret_records_tenant ON nightscout.secret_records USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_authorization_config ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_authorization_config_tenant ON nightscout.tenant_authorization_config USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_authorization_roles ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_authorization_roles_tenant ON nightscout.tenant_authorization_roles USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_authorization_subject_roles ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_authorization_subject_roles_tenant ON nightscout.tenant_authorization_subject_roles USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_authorization_subjects ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_authorization_subjects_tenant ON nightscout.tenant_authorization_subjects USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_operator_policy ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_operator_policy_tenant ON nightscout.tenant_operator_policy USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_owner_actors ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_owner_actors_tenant ON nightscout.tenant_owner_actors USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_owner_policy ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_owner_policy_tenant ON nightscout.tenant_owner_policy USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_subject_admin_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_subject_admin_audit_tenant ON nightscout.tenant_subject_admin_audit USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

-- The installer adds what the owning role may not (cross-owner references, other owners).
RESET ROLE;

-- PostgreSQL gives a function only to a role that may create in its schema; the right lasts for this statement.
GRANT CREATE ON SCHEMA nightscout TO nightscout_management_authority;
ALTER FUNCTION nightscout.management_session_authority(target_tenant uuid, target_subject text, target_consumer text) OWNER TO nightscout_management_authority;
REVOKE CREATE ON SCHEMA nightscout FROM nightscout_management_authority;
