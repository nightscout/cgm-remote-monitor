-- Evaluator checkpoint, notification outbox, alarm suppression, display settings and owner configuration authority (C2).
-- Squashed baseline (C3(7), 2026-12-07): one transaction, applied once by lib/migrations/postgres.js.

SET LOCAL search_path TO pg_catalog;
SET LOCAL ROLE nightscout_owner;

CREATE TABLE nightscout.tenant_consumer_checkpoint (
    tenant_id uuid NOT NULL,
    consumer text NOT NULL,
    contract_digest text NOT NULL,
    checkpoint bigint NOT NULL,
    projection jsonb,
    work_version smallint DEFAULT 0 NOT NULL,
    work_observed bigint[],
    work_completed bigint[],
    work_observed_at bigint[],
    work_pending_at bigint,
    work_due_at bigint,
    work_enabled boolean DEFAULT true NOT NULL,
    work_activity_enabled boolean DEFAULT true NOT NULL,
    work_lifecycle_enabled boolean DEFAULT true NOT NULL,
    output_identity text,
    output_digest text,
    output_revision bigint DEFAULT 0 NOT NULL,
    output_restore_generation bigint,
    notification_work_pending boolean DEFAULT false NOT NULL,
    window_mark_version bigint,
    window_mark_full boolean DEFAULT false NOT NULL,
    window_mark_profile boolean DEFAULT false NOT NULL,
    window_mark_entries bigint,
    window_mark_devicestatus text COLLATE pg_catalog."C",
    window_mark_treatments text COLLATE pg_catalog."C",
    CONSTRAINT evaluator_completed_order CHECK ((((work_completed[1] IS NULL) OR ((work_observed[1] IS NOT NULL) AND (work_completed[1] <= work_observed[1]))) AND ((work_completed[2] IS NULL) OR ((work_observed[2] IS NOT NULL) AND (work_completed[2] <= work_observed[2]))) AND ((work_completed[3] IS NULL) OR ((work_observed[3] IS NOT NULL) AND (work_completed[3] <= work_observed[3]))) AND ((work_completed[4] IS NULL) OR ((work_observed[4] IS NOT NULL) AND (work_completed[4] <= work_observed[4]))) AND ((work_completed[5] IS NULL) OR ((work_observed[5] IS NOT NULL) AND (work_completed[5] <= work_observed[5]))) AND ((work_completed[6] IS NULL) OR ((work_observed[6] IS NOT NULL) AND (work_completed[6] <= work_observed[6]))))),
    CONSTRAINT evaluator_v2_arrays_required CHECK (((work_version <> 2) OR ((work_observed IS NOT NULL) AND (work_completed IS NOT NULL) AND (work_observed_at IS NOT NULL)))),
    CONSTRAINT tenant_consumer_checkpoint_output_restore_generation_check CHECK (((output_restore_generation IS NULL) OR (output_restore_generation > 0))),
    CONSTRAINT tenant_consumer_checkpoint_output_revision_check CHECK (((output_revision >= 0) AND (output_revision <= '9007199254740991'::bigint))),
    CONSTRAINT tenant_consumer_checkpoint_window_mark_version_check CHECK (((window_mark_version IS NULL) OR (window_mark_version >= 0))),
    CONSTRAINT tenant_consumer_checkpoint_work_version_check CHECK ((work_version = ANY (ARRAY[0, 2]))),
    CONSTRAINT tenant_consumer_checkpoint_pkey PRIMARY KEY (tenant_id, consumer)
)
WITH (fillfactor='60');
ALTER TABLE ONLY nightscout.tenant_consumer_checkpoint FORCE ROW LEVEL SECURITY;

-- ordinal: the request's place among its evaluation's emissions (one
-- evaluation's requests share created_at); retries deliver them in that order (C2(8)).
CREATE TABLE nightscout.tenant_notification_requests (
    tenant_id uuid NOT NULL,
    request_id uuid NOT NULL,
    consumer text NOT NULL,
    dedup_key text NOT NULL,
    origin text NOT NULL,
    config_identity text NOT NULL,
    payload jsonb NOT NULL,
    state text NOT NULL,
    created_at bigint NOT NULL,
    next_at bigint NOT NULL,
    attempt integer NOT NULL,
    attempt_token uuid,
    attempt_until bigint,
    accepted_at bigint,
    ordinal integer DEFAULT 0 NOT NULL,
    CONSTRAINT tenant_notification_requests_attempt_check CHECK ((attempt >= 0)),
    CONSTRAINT tenant_notification_requests_ordinal_check CHECK ((ordinal >= 0)),
    CONSTRAINT tenant_notification_requests_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'attempting'::text, 'uncertain'::text, 'accepted'::text, 'cancelled'::text]))),
    CONSTRAINT tenant_notification_requests_pkey PRIMARY KEY (tenant_id, request_id)
);
ALTER TABLE ONLY nightscout.tenant_notification_requests FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_notification_heads (
    tenant_id uuid NOT NULL,
    consumer text NOT NULL,
    dedup_key text NOT NULL,
    request_id uuid,
    CONSTRAINT tenant_notification_heads_pkey PRIMARY KEY (tenant_id, consumer, dedup_key)
);
ALTER TABLE ONLY nightscout.tenant_notification_heads FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_notification_state (
    tenant_id uuid NOT NULL,
    consumer text NOT NULL,
    revision bigint NOT NULL,
    config_identity text NOT NULL,
    producer jsonb NOT NULL,
    CONSTRAINT tenant_notification_state_revision_check CHECK ((revision > 0)),
    CONSTRAINT tenant_notification_state_pkey PRIMARY KEY (tenant_id, consumer)
);
ALTER TABLE ONLY nightscout.tenant_notification_state FORCE ROW LEVEL SECURITY;

CREATE FUNCTION nightscout.tenant_notification_mark_ack(subject uuid, route text) RETURNS void
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'nightscout', 'pg_catalog'
    AS $$
  UPDATE tenant_notification_state
    SET producer=jsonb_set(producer,'{ackPending}','true'::jsonb)
    WHERE subject=nullif(current_setting('app.current_tenant_id',true),'')::uuid
      AND tenant_id=subject AND consumer=route AND NOT (producer @> '{"ackPending":true}'::jsonb)
$$;

CREATE TABLE nightscout.tenant_alarm_suppression (
    tenant_id uuid NOT NULL,
    alarm_group text NOT NULL,
    alarm_level integer NOT NULL,
    alarm_direction text DEFAULT ''::text NOT NULL,
    acked_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    CONSTRAINT tenant_alarm_suppression_pkey PRIMARY KEY (tenant_id, alarm_group, alarm_level, alarm_direction)
);
ALTER TABLE ONLY nightscout.tenant_alarm_suppression FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_settings (
    tenant_id uuid NOT NULL,
    version integer NOT NULL,
    "values" jsonb NOT NULL,
    environment jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT tenant_settings_version_check CHECK ((version > 0)),
    CONSTRAINT tenant_settings_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_settings FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_settings_history (
    tenant_id uuid NOT NULL,
    version integer NOT NULL,
    "values" jsonb NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    operation text NOT NULL,
    event_time bigint NOT NULL,
    restored_from integer,
    environment jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT tenant_settings_history_check CHECK (((restored_from > 0) AND (restored_from < version))),
    CONSTRAINT tenant_settings_history_check1 CHECK (((operation = 'rollback'::text) = (restored_from IS NOT NULL))),
    CONSTRAINT tenant_settings_history_operation_check CHECK ((operation = ANY (ARRAY['replace'::text, 'rollback'::text, 'environment'::text]))),
    CONSTRAINT tenant_settings_version_check CHECK ((version > 0)),
    CONSTRAINT tenant_settings_history_pkey PRIMARY KEY (tenant_id, version)
);
ALTER TABLE ONLY nightscout.tenant_settings_history FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_connector_sources (
    tenant_id uuid NOT NULL,
    source_id text NOT NULL,
    generation bigint NOT NULL,
    enabled boolean NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    definition jsonb NOT NULL,
    CONSTRAINT tenant_connector_sources_check CHECK (((NOT deleted) OR (NOT enabled))),
    CONSTRAINT tenant_connector_sources_generation_check CHECK (((generation > 0) AND (generation <= '9007199254740991'::bigint))),
    CONSTRAINT tenant_connector_sources_pkey PRIMARY KEY (tenant_id, source_id)
);
ALTER TABLE ONLY nightscout.tenant_connector_sources FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_owner_configuration_authority (
    tenant_id uuid NOT NULL,
    principal text NOT NULL,
    consumer text NOT NULL,
    active boolean DEFAULT false NOT NULL,
    can_configure boolean DEFAULT false NOT NULL,
    owner_fence boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_owner_configuration_authority_pkey PRIMARY KEY (tenant_id, principal, consumer)
);
ALTER TABLE ONLY nightscout.tenant_owner_configuration_authority FORCE ROW LEVEL SECURITY;

CREATE INDEX pgstream_evaluator_notification_pending ON nightscout.tenant_consumer_checkpoint USING btree (consumer, substr(sha256(((tenant_id)::text)::bytea), 1, 8), tenant_id) WHERE ((work_version = 2) AND work_enabled AND notification_work_pending);

CREATE INDEX pgstream_evaluator_pending ON nightscout.tenant_consumer_checkpoint USING btree (consumer, substr(sha256(((tenant_id)::text)::bytea), 1, 8), tenant_id) WHERE ((work_version = 2) AND work_enabled AND (work_pending_at IS NOT NULL));

CREATE INDEX pgstream_evaluator_slice ON nightscout.tenant_consumer_checkpoint USING btree (consumer, substr(sha256(((tenant_id)::text)::bytea), 1, 8), tenant_id) WHERE ((work_version = 2) AND work_enabled);

CREATE INDEX tenant_notification_attempt_schedule ON nightscout.tenant_notification_requests USING btree (consumer, attempt_until, tenant_id, substr(sha256(((tenant_id)::text)::bytea), 1, 8)) WHERE ((state = 'attempting'::text) AND (attempt_until IS NOT NULL) AND (dedup_key ~~ 'realtime-cycle:%'::text));

CREATE INDEX tenant_notification_due ON nightscout.tenant_notification_requests USING btree (tenant_id, consumer, state, next_at, created_at);

CREATE INDEX tenant_notification_producer_schedule ON nightscout.tenant_notification_state USING btree (consumer, (
CASE
    WHEN (producer @> '{"ackPending": true}'::jsonb) THEN (0)::bigint
    ELSE ((producer ->> 'repeatAt'::text))::bigint
END), tenant_id, substr(sha256(((tenant_id)::text)::bytea), 1, 8)) WHERE ((producer @> '{"ackPending": true}'::jsonb) OR (jsonb_typeof((producer -> 'repeatAt'::text)) = 'number'::text));

CREATE INDEX tenant_notification_retry_schedule ON nightscout.tenant_notification_requests USING btree (consumer, next_at, tenant_id, substr(sha256(((tenant_id)::text)::bytea), 1, 8)) WHERE ((state = ANY (ARRAY['pending'::text, 'uncertain'::text])) AND (dedup_key ~~ 'realtime-cycle:%'::text));

ALTER TABLE nightscout.tenant_alarm_suppression ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_alarm_suppression_isolation ON nightscout.tenant_alarm_suppression USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_connector_sources ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_connector_sources_tenant ON nightscout.tenant_connector_sources USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_consumer_checkpoint ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_consumer_checkpoint_isolation ON nightscout.tenant_consumer_checkpoint USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_notification_heads ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_notification_heads_tenant ON nightscout.tenant_notification_heads USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_notification_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_notification_requests_tenant ON nightscout.tenant_notification_requests USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_notification_state ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_notification_state_tenant ON nightscout.tenant_notification_state USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_owner_configuration_authority ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_owner_configuration_authority_tenant ON nightscout.tenant_owner_configuration_authority USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.tenant_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_settings_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_settings_history_tenant ON nightscout.tenant_settings_history USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_settings_tenant ON nightscout.tenant_settings USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));
