-- Privileges and role-scoped policies: one NOLOGIN group role per process (C6(3), amended 2026-12-07).
-- The deploy creates logins and grants them membership; it grants nothing else.

SET LOCAL search_path TO pg_catalog;

REVOKE ALL ON FUNCTION nightscout.clinical_instant_ms(v jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.devicestatus_day_of(v jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.devicestatus_write() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.ensure_storage_tenant_key() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.entries_lean_iso_ms(ms bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.human_session_expire() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.intern_storage_label(label_kind text, label_value text) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.management_session_authority(target_tenant uuid, target_subject text, target_consumer text) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.storage_tenant_key() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_lifecycle_backend_birth() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_notification_mark_ack(subject uuid, route text) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_alias(selected uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_lookup(lookup_host text, lookup_kind text) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_revision() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_stamp() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.tenant_registry_touch() FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) FROM PUBLIC;

-- nightscout_api
GRANT EXECUTE ON FUNCTION nightscout.clinical_instant_ms(v jsonb) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_day_of(v jsonb) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_write() TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.ensure_storage_tenant_key() TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_iso_ms(ms bigint) TO nightscout_api;
GRANT SELECT, INSERT (tenant_id, kind, value) ON nightscout.storage_labels TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.intern_storage_label(label_kind text, label_value text) TO nightscout_api;
GRANT SELECT, INSERT (tenant_id) ON nightscout.storage_tenant_keys TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.storage_tenant_key() TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.tenant_lifecycle_backend_birth() TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.tenant_notification_mark_ack(subject uuid, route text) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_alias(selected uuid) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_lookup(lookup_host text, lookup_kind text) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) TO nightscout_api;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) TO nightscout_api;
GRANT SELECT ON nightscout.access_credentials TO nightscout_api;
GRANT SELECT ON nightscout.access_keys TO nightscout_api;
GRANT SELECT ON nightscout.access_sessions TO nightscout_api;
GRANT SELECT ON nightscout.access_tenants TO nightscout_api;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.activity TO nightscout_api;
GRANT SELECT, DELETE, INSERT (doc, resend_order, day), UPDATE (doc, day) ON nightscout.devicestatus_rows TO nightscout_api;
GRANT SELECT, DELETE, INSERT (tenant_id, doc, id_kind), UPDATE (doc, id_kind) ON nightscout.devicestatus TO nightscout_api;
GRANT SELECT, DELETE, INSERT (tenant, day, body, ids, identifiers, max_srv_modified, min_srv_modified, count, devices) ON nightscout.devicestatus_days TO nightscout_api;
GRANT SELECT, DELETE, INSERT (tenant, object_id, identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras), UPDATE (identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras) ON nightscout.entries_rows TO nightscout_api;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.food TO nightscout_api;
GRANT SELECT ON nightscout.legacy_credential_config TO nightscout_api;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.legacy_credential_subjects TO nightscout_api;
GRANT SELECT ON nightscout.legacy_data_keys TO nightscout_api;
GRANT SELECT ON nightscout.management_session_requests TO nightscout_api;
GRANT SELECT, DELETE, INSERT (tenant_id, id_kind, doc), UPDATE (id_kind, doc) ON nightscout.profile TO nightscout_api;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_api;
GRANT INSERT ON nightscout.secret_audit TO nightscout_api;
GRANT SELECT, INSERT ON nightscout.secret_records TO nightscout_api;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.settings TO nightscout_api;
GRANT SELECT ON nightscout.tenant_activity TO nightscout_api;
GRANT SELECT, INSERT, UPDATE (acked_at, expires_at) ON nightscout.tenant_alarm_suppression TO nightscout_api;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_authorization_config TO nightscout_api;
GRANT SELECT, INSERT, DELETE, UPDATE (permissions, owner_fence) ON nightscout.tenant_authorization_roles TO nightscout_api;
GRANT SELECT, INSERT, DELETE ON nightscout.tenant_authorization_subject_roles TO nightscout_api;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.tenant_authorization_subjects TO nightscout_api;
GRANT SELECT (tenant_id, consumer, work_version, work_observed, work_completed, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments), UPDATE (work_observed, work_observed_at, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments) ON nightscout.tenant_consumer_checkpoint TO nightscout_api;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_api;
GRANT SELECT ON nightscout.tenant_notification_state TO nightscout_api;
GRANT SELECT ON nightscout.tenant_operator_policy TO nightscout_api;
GRANT SELECT ON nightscout.tenant_owner_actors TO nightscout_api;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_owner_policy TO nightscout_api;
GRANT SELECT ON nightscout.tenant_registry TO nightscout_api;
GRANT SELECT ON nightscout.tenant_registry_keys TO nightscout_api;
GRANT SELECT, INSERT (tenant_id), UPDATE (tenant_id) ON nightscout.tenant_seal_lock TO nightscout_api;
GRANT SELECT ON nightscout.tenant_settings TO nightscout_api;
GRANT SELECT, INSERT ON nightscout.tenant_subject_admin_audit TO nightscout_api;
GRANT SELECT, UPDATE (last_stamp, last_delete_stamp) ON nightscout.tenant_write_clock TO nightscout_api;
GRANT SELECT, DELETE, INSERT (tenant, object_id, identifier, srv_modified, srv_created, utc_offset, entered_by, event_type, insulin, carbs, duration, rate, absolute, created_ms, flags, extras), UPDATE (identifier, srv_modified, srv_created, utc_offset, entered_by, event_type, insulin, carbs, duration, rate, absolute, created_ms, flags, extras) ON nightscout.treatments_rows TO nightscout_api;

-- Human sessions (ENABLE oidc): lib/human-session/postgres.js; was granted by the deploy's identity-provider installer.
GRANT SELECT ON nightscout.human_identities TO nightscout_api;
GRANT SELECT, INSERT, UPDATE ON nightscout.human_sessions TO nightscout_api;
GRANT SELECT, INSERT ON nightscout.human_access_tokens TO nightscout_api;
GRANT SELECT, INSERT ON nightscout.human_logout_events TO nightscout_api;
-- Expired human rows of the bound tenant only (sessions with their tokens, tokens, logout events past 300 s).
GRANT EXECUTE ON FUNCTION nightscout.human_session_expire() TO nightscout_api;

-- nightscout_realtime
GRANT EXECUTE ON FUNCTION nightscout.tenant_lifecycle_backend_birth() TO nightscout_realtime;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_realtime;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_lookup(lookup_host text, lookup_kind text) TO nightscout_realtime;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_realtime;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) TO nightscout_realtime;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_realtime;
GRANT SELECT (tenant_id, version, paused, suspended) ON nightscout.tenant_activity TO nightscout_realtime;
GRANT SELECT ON nightscout.tenant_consumer_checkpoint TO nightscout_realtime;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_realtime;
GRANT SELECT ON nightscout.tenant_operator_policy TO nightscout_realtime;
GRANT SELECT ON nightscout.tenant_settings TO nightscout_realtime;
GRANT SELECT ON nightscout.tenant_write_clock TO nightscout_realtime;

-- nightscout_realtime_window
GRANT EXECUTE ON FUNCTION nightscout.clinical_instant_ms(v jsonb) TO nightscout_realtime_window;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_iso_ms(ms bigint) TO nightscout_realtime_window;
GRANT SELECT ON nightscout.storage_labels TO nightscout_realtime_window;
GRANT EXECUTE ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) TO nightscout_realtime_window;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) TO nightscout_realtime_window;
GRANT SELECT ON nightscout.storage_tenant_keys TO nightscout_realtime_window;
GRANT EXECUTE ON FUNCTION nightscout.storage_tenant_key() TO nightscout_realtime_window;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) TO nightscout_realtime_window;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) TO nightscout_realtime_window;
GRANT SELECT ON nightscout.devicestatus_rows TO nightscout_realtime_window;
GRANT SELECT ON nightscout.devicestatus TO nightscout_realtime_window;
GRANT SELECT ON nightscout.entries_rows TO nightscout_realtime_window;
GRANT SELECT ON nightscout.profile TO nightscout_realtime_window;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_realtime_window;
GRANT SELECT ON nightscout.treatments_rows TO nightscout_realtime_window;

-- nightscout_evaluator
GRANT EXECUTE ON FUNCTION nightscout.clinical_instant_ms(v jsonb) TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_day_of(v jsonb) TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_iso_ms(ms bigint) TO nightscout_evaluator;
GRANT SELECT ON nightscout.storage_labels TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) TO nightscout_evaluator;
GRANT SELECT ON nightscout.storage_tenant_keys TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.storage_tenant_key() TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_lifecycle_backend_birth() TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) TO nightscout_evaluator;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) TO nightscout_evaluator;
GRANT SELECT ON nightscout.activity TO nightscout_evaluator;
GRANT SELECT ON nightscout.devicestatus_rows TO nightscout_evaluator;
GRANT SELECT ON nightscout.devicestatus TO nightscout_evaluator;
GRANT SELECT ON nightscout.devicestatus_days TO nightscout_evaluator;
GRANT SELECT ON nightscout.entries_rows TO nightscout_evaluator;
GRANT SELECT ON nightscout.food TO nightscout_evaluator;
GRANT SELECT ON nightscout.profile TO nightscout_evaluator;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_evaluator;
GRANT SELECT ON nightscout.tenant_activity TO nightscout_evaluator;
GRANT SELECT ON nightscout.tenant_alarm_suppression TO nightscout_evaluator;
GRANT SELECT, UPDATE (contract_digest, checkpoint, projection, work_version, work_observed, work_completed, work_observed_at, work_pending_at, work_due_at, work_enabled, work_activity_enabled, work_lifecycle_enabled, output_identity, output_digest, output_revision, output_restore_generation, notification_work_pending) ON nightscout.tenant_consumer_checkpoint TO nightscout_evaluator;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_evaluator;
GRANT SELECT, INSERT, DELETE, UPDATE (request_id) ON nightscout.tenant_notification_heads TO nightscout_evaluator;
GRANT SELECT, INSERT, DELETE, UPDATE (state, next_at, attempt, attempt_token, attempt_until, accepted_at) ON nightscout.tenant_notification_requests TO nightscout_evaluator;
GRANT SELECT, INSERT, UPDATE (revision, config_identity, producer) ON nightscout.tenant_notification_state TO nightscout_evaluator;
GRANT SELECT ON nightscout.tenant_operator_policy TO nightscout_evaluator;
GRANT SELECT ON nightscout.tenant_settings TO nightscout_evaluator;
GRANT SELECT ON nightscout.tenant_write_clock TO nightscout_evaluator;
GRANT SELECT ON nightscout.treatments_rows TO nightscout_evaluator;

-- nightscout_tenant_admin
GRANT EXECUTE ON FUNCTION nightscout.tenant_lifecycle_backend_birth() TO nightscout_tenant_admin;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_alias(selected uuid) TO nightscout_tenant_admin;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_tenant_admin;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_lookup(lookup_host text, lookup_kind text) TO nightscout_tenant_admin;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.access_credentials TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.access_keys TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.access_sessions TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.access_tenants TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.legacy_credential_config TO nightscout_tenant_admin;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.legacy_credential_subjects TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.legacy_data_keys TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.management_session_requests TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_tenant_admin;
GRANT INSERT ON nightscout.secret_audit TO nightscout_tenant_admin;
GRANT SELECT, INSERT ON nightscout.secret_records TO nightscout_tenant_admin;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_authorization_config TO nightscout_tenant_admin;
GRANT SELECT, INSERT, UPDATE (owner_fence) ON nightscout.tenant_authorization_roles TO nightscout_tenant_admin;
GRANT SELECT, INSERT, DELETE ON nightscout.tenant_authorization_subject_roles TO nightscout_tenant_admin;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.tenant_authorization_subjects TO nightscout_tenant_admin;
GRANT SELECT (tenant_id, consumer, work_version, work_observed, work_completed, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments), UPDATE (work_observed, work_observed_at, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments) ON nightscout.tenant_consumer_checkpoint TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.tenant_operator_policy TO nightscout_tenant_admin;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_owner_actors TO nightscout_tenant_admin;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_owner_configuration_authority TO nightscout_tenant_admin;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_owner_policy TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.tenant_registry TO nightscout_tenant_admin;
GRANT SELECT ON nightscout.tenant_registry_keys TO nightscout_tenant_admin;
GRANT SELECT, INSERT, UPDATE ON nightscout.tenant_settings TO nightscout_tenant_admin;
GRANT SELECT, INSERT ON nightscout.tenant_settings_history TO nightscout_tenant_admin;
GRANT SELECT, INSERT ON nightscout.tenant_subject_admin_audit TO nightscout_tenant_admin;

-- Human sessions (ENABLE oidc): lib/human-session/postgres.js; was granted by the deploy's identity-provider installer.
GRANT SELECT ON nightscout.human_identities TO nightscout_tenant_admin;
GRANT SELECT, INSERT, UPDATE ON nightscout.human_sessions TO nightscout_tenant_admin;
GRANT SELECT, INSERT ON nightscout.human_access_tokens TO nightscout_tenant_admin;
GRANT SELECT, INSERT ON nightscout.human_logout_events TO nightscout_tenant_admin;
-- Expired human rows of the bound tenant only (sessions with their tokens, tokens, logout events past 300 s).
GRANT EXECUTE ON FUNCTION nightscout.human_session_expire() TO nightscout_tenant_admin;
-- Owner activity (pause/resume, when configured): lib/tenant-activity/postgres.js.
GRANT SELECT, UPDATE (version, paused) ON nightscout.tenant_activity TO nightscout_tenant_admin;
GRANT INSERT ON nightscout.tenant_activity_audit TO nightscout_tenant_admin;

-- nightscout_admin
GRANT EXECUTE ON FUNCTION nightscout.management_session_authority(target_tenant uuid, target_subject text, target_consumer text) TO nightscout_admin;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_alias(selected uuid) TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (generation, enabled) ON nightscout.access_credentials TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (active) ON nightscout.access_keys TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (generation, expires_at, active) ON nightscout.access_sessions TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.access_tenants TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.legacy_credential_config TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.legacy_credential_subjects TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (active, signing) ON nightscout.legacy_data_keys TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.management_session_requests TO nightscout_admin;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_admin;
GRANT INSERT, SELECT (tenant_id) ON nightscout.secret_audit TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.secret_records TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_activity TO nightscout_admin;
GRANT INSERT, SELECT (tenant_id) ON nightscout.tenant_activity_audit TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (anonymous_roles, owner_fence) ON nightscout.tenant_authorization_config TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_authorization_roles TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_authorization_subject_roles TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_authorization_subjects TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (generation, enabled, deleted, definition) ON nightscout.tenant_connector_sources TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_consumer_checkpoint TO nightscout_admin;
GRANT SELECT ON nightscout.tenant_lifecycle_ceremony TO nightscout_admin;
GRANT SELECT ON nightscout.tenant_lifecycle_requests TO nightscout_admin;
GRANT SELECT (tenant_id) ON nightscout.tenant_lifecycle_restore_audit TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (active) ON nightscout.tenant_lifecycle_restore_authority TO nightscout_admin;
GRANT SELECT (tenant_id) ON nightscout.tenant_lifecycle_restore_resume TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_lifecycle_windows TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_operator_policy TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (active, can_update, delegable) ON nightscout.tenant_owner_actors TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (active) ON nightscout.tenant_owner_configuration_authority TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (owner_fence) ON nightscout.tenant_owner_policy TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (state, signing_version, updated_at) ON nightscout.tenant_registry TO nightscout_admin;
GRANT SELECT, UPDATE (revision) ON nightscout.tenant_registry_clock TO nightscout_admin;
GRANT SELECT, INSERT, DELETE ON nightscout.tenant_registry_hosts TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_registry_keys TO nightscout_admin;
GRANT SELECT, INSERT, UPDATE (version, environment) ON nightscout.tenant_settings TO nightscout_admin;
GRANT INSERT, SELECT (tenant_id) ON nightscout.tenant_settings_history TO nightscout_admin;
GRANT INSERT, SELECT (tenant_id) ON nightscout.tenant_subject_admin_audit TO nightscout_admin;
GRANT SELECT, INSERT ON nightscout.tenant_write_clock TO nightscout_admin;


-- nightscout_ui
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_ui;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_lookup(lookup_host text, lookup_kind text) TO nightscout_ui;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_ui;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_ui;

-- nightscout_vcpool
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_alias(selected uuid) TO nightscout_vcpool;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_vcpool;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_vcpool;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) TO nightscout_vcpool;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_vcpool;
GRANT INSERT ON nightscout.secret_audit TO nightscout_vcpool;
GRANT SELECT ON nightscout.secret_records TO nightscout_vcpool;
GRANT SELECT ON nightscout.tenant_activity TO nightscout_vcpool;
GRANT SELECT ON nightscout.tenant_connector_sources TO nightscout_vcpool;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_vcpool;
GRANT SELECT ON nightscout.tenant_registry TO nightscout_vcpool;
GRANT SELECT ON nightscout.tenant_registry_keys TO nightscout_vcpool;
GRANT SELECT (tenant_id, version, environment) ON nightscout.tenant_settings TO nightscout_vcpool;

-- nightscout_operator
GRANT EXECUTE ON FUNCTION nightscout.clinical_instant_ms(v jsonb) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_day_of(v jsonb) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_write() TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.ensure_storage_tenant_key() TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_iso_ms(ms bigint) TO nightscout_operator;
GRANT SELECT, INSERT (tenant_id, kind, value) ON nightscout.storage_labels TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.intern_storage_label(label_kind text, label_value text) TO nightscout_operator;
GRANT SELECT, INSERT (tenant_id) ON nightscout.storage_tenant_keys TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.storage_tenant_key() TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_lifecycle_backend_birth() TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_changed(after_revision bigint, candidates uuid[]) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_revision() TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.tenant_registry_tenants(after_tenant uuid, page_size integer) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) TO nightscout_operator;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) TO nightscout_operator;
GRANT SELECT ON nightscout.access_credentials TO nightscout_operator;
GRANT SELECT ON nightscout.access_keys TO nightscout_operator;
GRANT SELECT ON nightscout.access_sessions TO nightscout_operator;
GRANT SELECT ON nightscout.access_tenants TO nightscout_operator;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.activity TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (doc, resend_order, day), UPDATE (doc, day) ON nightscout.devicestatus_rows TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (tenant_id, doc, id_kind), UPDATE (doc, id_kind) ON nightscout.devicestatus TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (tenant, day, body, ids, identifiers, max_srv_modified, min_srv_modified, count, devices) ON nightscout.devicestatus_days TO nightscout_operator;
GRANT SELECT ON nightscout.devicestatus_rows_default TO nightscout_operator;
GRANT USAGE ON SEQUENCE nightscout.devicestatus_rows_resend_order_seq TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (tenant, object_id, identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras), UPDATE (identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras) ON nightscout.entries_rows TO nightscout_operator;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.food TO nightscout_operator;
GRANT SELECT ON nightscout.human_access_tokens TO nightscout_operator;
GRANT SELECT ON nightscout.human_identities TO nightscout_operator;
GRANT SELECT ON nightscout.human_logout_events TO nightscout_operator;
GRANT SELECT ON nightscout.human_sessions TO nightscout_operator;
GRANT SELECT, UPDATE (root_verifiers, verifier_root_reference_id, root_version) ON nightscout.legacy_credential_config TO nightscout_operator;
GRANT SELECT, UPDATE (verifiers, verifier_token_prefix) ON nightscout.legacy_credential_subjects TO nightscout_operator;
GRANT SELECT, INSERT, UPDATE ON nightscout.legacy_data_keys TO nightscout_operator;
GRANT SELECT ON nightscout.management_session_requests TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (tenant_id, id_kind, doc), UPDATE (id_kind, doc) ON nightscout.profile TO nightscout_operator;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_operator;
GRANT SELECT ON nightscout.secret_audit TO nightscout_operator;
GRANT SELECT ON nightscout.secret_records TO nightscout_operator;
GRANT SELECT, INSERT, DELETE, UPDATE ON nightscout.settings TO nightscout_operator;
GRANT SELECT (tenant_id, version, paused, suspended, deletion_request_id, paused_before_deletion), UPDATE (version, paused, suspended, deletion_request_id, paused_before_deletion) ON nightscout.tenant_activity TO nightscout_operator;
GRANT INSERT (tenant_id, version, verb, authority, principal, consumer, paused, suspended) ON nightscout.tenant_activity_audit TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_alarm_suppression TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_authorization_config TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_authorization_roles TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_authorization_subject_roles TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_authorization_subjects TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_connector_sources TO nightscout_operator;
GRANT SELECT, UPDATE (work_observed, work_observed_at, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments) ON nightscout.tenant_consumer_checkpoint TO nightscout_operator;
GRANT SELECT, INSERT (tenant_id, claim_id, generation, artifact_digest), UPDATE (state, restored_at, activated_at) ON nightscout.tenant_lifecycle_restore_audit TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_lifecycle_restore_authority TO nightscout_operator;
GRANT SELECT, INSERT (tenant_id, resume_id, claim_id, generation, artifact_digest, interrupted) ON nightscout.tenant_lifecycle_restore_resume TO nightscout_operator;
GRANT SELECT, UPDATE (phase, generation, claim_id, artifact_digest) ON nightscout.tenant_lifecycle_windows TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_notification_heads TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_notification_requests TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_notification_state TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_operator_policy TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_owner_actors TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_owner_configuration_authority TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_owner_policy TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_registry TO nightscout_operator;
-- Tenant deletion (decision tenant-deletion-irreversible, C6(5)): lib/tenant-lifecycle/deletion.js, driven by the
-- admin REST API, runs as this role (the admin role may SET ROLE to it, 0001; it inherits nothing from it). The
-- window, audit, activity and clinical privileges above give the suspend, drain and erase under the restore fence;
-- the grants below are the request record and the erase of the tenant tables a restore never deletes from.
GRANT SELECT, INSERT (request_id, tenant_id, phase, requested_at), UPDATE (phase, executed_at) ON nightscout.tenant_lifecycle_requests TO nightscout_operator;
GRANT SELECT, INSERT (request_id, tenant_id, phase, requested_by, requested_consumer), UPDATE (phase, confirmed_by, confirmed_consumer, confirmed_at, cancelled_by, cancelled_consumer, cancelled_at, claim_id, started_by, started_consumer, started_at, executed_by, executed_consumer, executed_at) ON nightscout.tenant_lifecycle_ceremony TO nightscout_operator;
GRANT DELETE ON nightscout.storage_labels TO nightscout_operator;
GRANT DELETE ON nightscout.storage_tenant_keys TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_write_clock TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_consumer_checkpoint TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_authorization_config TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_authorization_roles TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_authorization_subjects TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_authorization_subject_roles TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_subject_admin_audit TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_owner_policy TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_owner_actors TO nightscout_operator;
GRANT DELETE ON nightscout.access_tenants TO nightscout_operator;
GRANT DELETE ON nightscout.access_credentials TO nightscout_operator;
GRANT DELETE ON nightscout.access_sessions TO nightscout_operator;
GRANT DELETE ON nightscout.access_keys TO nightscout_operator;
GRANT DELETE ON nightscout.management_session_requests TO nightscout_operator;
GRANT DELETE ON nightscout.human_identities TO nightscout_operator;
GRANT DELETE ON nightscout.human_sessions TO nightscout_operator;
GRANT DELETE ON nightscout.human_access_tokens TO nightscout_operator;
GRANT DELETE ON nightscout.human_logout_events TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_operator_policy TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_settings TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_settings_history TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_connector_sources TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_owner_configuration_authority TO nightscout_operator;
GRANT DELETE ON nightscout.legacy_credential_config TO nightscout_operator;
GRANT DELETE ON nightscout.legacy_credential_subjects TO nightscout_operator;
GRANT DELETE ON nightscout.legacy_data_keys TO nightscout_operator;
GRANT DELETE ON nightscout.secret_records TO nightscout_operator;
GRANT DELETE ON nightscout.secret_audit TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_alarm_suppression TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_notification_state TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_notification_heads TO nightscout_operator;
GRANT DELETE ON nightscout.tenant_notification_requests TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_registry_changes TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_registry_clock TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_registry_hosts TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_registry_keys TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (tenant_id), UPDATE (tenant_id) ON nightscout.tenant_seal_lock TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_settings TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_settings_history TO nightscout_operator;
GRANT SELECT ON nightscout.tenant_subject_admin_audit TO nightscout_operator;
GRANT SELECT, UPDATE (last_stamp) ON nightscout.tenant_write_clock TO nightscout_operator;
GRANT SELECT, DELETE, INSERT (tenant, object_id, identifier, srv_modified, srv_created, utc_offset, entered_by, event_type, insulin, carbs, duration, rate, absolute, created_ms, flags, extras), UPDATE (identifier, srv_modified, srv_created, utc_offset, entered_by, event_type, insulin, carbs, duration, rate, absolute, created_ms, flags, extras) ON nightscout.treatments_rows TO nightscout_operator;

-- nightscout_migration
GRANT EXECUTE ON FUNCTION nightscout.clinical_instant_ms(v jsonb) TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_day_of(v jsonb) TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.ensure_storage_tenant_key() TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_iso_ms(ms bigint) TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id, kind, value) ON nightscout.storage_labels TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.intern_storage_label(label_kind text, label_value text) TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id) ON nightscout.storage_tenant_keys TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.storage_tenant_key() TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.tenant_lifecycle_backend_birth() TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) TO nightscout_migration;
GRANT EXECUTE ON FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id, doc, id_kind) ON nightscout.activity TO nightscout_migration;
GRANT SELECT, INSERT (doc, day) ON nightscout.devicestatus_rows TO nightscout_migration;
GRANT SELECT, INSERT (tenant, day, body, ids, identifiers, max_srv_modified, min_srv_modified, count, devices) ON nightscout.devicestatus_days TO nightscout_migration;
GRANT USAGE ON SEQUENCE nightscout.devicestatus_rows_resend_order_seq TO nightscout_migration;
GRANT SELECT, INSERT (tenant, object_id, identifier, srv_modified, srv_created, utc_offset, date, sgv, type, direction, device, date_string_offset, sys_time_offset, flags, extras) ON nightscout.entries_rows TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id, id_kind, doc) ON nightscout.food TO nightscout_migration;
GRANT SELECT, UPDATE (generation) ON nightscout.legacy_move_route_clock TO nightscout_migration;
GRANT SELECT, INSERT, UPDATE ON nightscout.legacy_moves TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id, id_kind, doc) ON nightscout.profile TO nightscout_migration;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_migration;
GRANT SELECT, INSERT, UPDATE (version, paused, suspended) ON nightscout.tenant_activity TO nightscout_migration;
GRANT SELECT, INSERT ON nightscout.tenant_activity_audit TO nightscout_migration;
GRANT SELECT (tenant_id, consumer, work_version, work_observed, work_completed, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments), UPDATE (work_observed, work_observed_at, work_pending_at, window_mark_version, window_mark_full, window_mark_profile, window_mark_entries, window_mark_devicestatus, window_mark_treatments) ON nightscout.tenant_consumer_checkpoint TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id, claim_id, generation, artifact_digest), UPDATE (state, restored_at, activated_at) ON nightscout.tenant_lifecycle_restore_audit TO nightscout_migration;
GRANT SELECT ON nightscout.tenant_lifecycle_restore_authority TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id, resume_id, claim_id, generation, artifact_digest, interrupted) ON nightscout.tenant_lifecycle_restore_resume TO nightscout_migration;
GRANT SELECT, UPDATE (phase, generation, claim_id, artifact_digest) ON nightscout.tenant_lifecycle_windows TO nightscout_migration;
GRANT SELECT, INSERT (tenant_id), UPDATE (tenant_id) ON nightscout.tenant_seal_lock TO nightscout_migration;
GRANT SELECT (tenant_id, last_stamp), UPDATE (last_stamp) ON nightscout.tenant_write_clock TO nightscout_migration;
GRANT SELECT, INSERT (tenant, object_id, identifier, srv_modified, srv_created, utc_offset, entered_by, event_type, insulin, carbs, duration, rate, absolute, created_ms, flags, extras) ON nightscout.treatments_rows TO nightscout_migration;

-- nightscout_seal_operator
GRANT EXECUTE ON FUNCTION nightscout.clinical_instant_ms(v jsonb) TO nightscout_seal_operator;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_day_of(v jsonb) TO nightscout_seal_operator;
GRANT EXECUTE ON FUNCTION nightscout.devicestatus_write() TO nightscout_seal_operator;
GRANT EXECUTE ON FUNCTION nightscout.ensure_storage_tenant_key() TO nightscout_seal_operator;
GRANT SELECT, INSERT (tenant_id, kind, value) ON nightscout.storage_labels TO nightscout_seal_operator;
GRANT EXECUTE ON FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) TO nightscout_seal_operator;
GRANT EXECUTE ON FUNCTION nightscout.intern_storage_label(label_kind text, label_value text) TO nightscout_seal_operator;
GRANT SELECT, INSERT (tenant_id) ON nightscout.storage_tenant_keys TO nightscout_seal_operator;
GRANT EXECUTE ON FUNCTION nightscout.storage_tenant_key() TO nightscout_seal_operator;
GRANT SELECT, DELETE, INSERT (doc, resend_order, day), UPDATE (doc, day) ON nightscout.devicestatus_rows TO nightscout_seal_operator;
GRANT SELECT, DELETE, INSERT (tenant_id, doc, id_kind), UPDATE (doc, id_kind) ON nightscout.devicestatus TO nightscout_seal_operator;
GRANT SELECT, DELETE, INSERT (tenant, day, body, ids, identifiers, max_srv_modified, min_srv_modified, count, devices) ON nightscout.devicestatus_days TO nightscout_seal_operator;
GRANT SELECT ON nightscout.schema_migrations TO nightscout_seal_operator;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_seal_operator;
GRANT SELECT, INSERT (tenant_id), UPDATE (tenant_id) ON nightscout.tenant_seal_lock TO nightscout_seal_operator;

-- nightscout_devicestatus_owner
GRANT SELECT (tenant_id, tenant_key) ON nightscout.storage_tenant_keys TO nightscout_devicestatus_owner;

-- nightscout_management_authority
GRANT SELECT, UPDATE (active) ON nightscout.access_keys TO nightscout_management_authority;
GRANT SELECT, UPDATE (active) ON nightscout.access_tenants TO nightscout_management_authority;
GRANT SELECT, UPDATE (version) ON nightscout.tenant_activity TO nightscout_management_authority;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_authorization_config TO nightscout_management_authority;
GRANT SELECT, UPDATE (display_name) ON nightscout.tenant_authorization_subjects TO nightscout_management_authority;
GRANT SELECT ON nightscout.tenant_lifecycle_windows TO nightscout_management_authority;
GRANT SELECT, UPDATE (active) ON nightscout.tenant_owner_actors TO nightscout_management_authority;
GRANT SELECT, UPDATE (owner_fence) ON nightscout.tenant_owner_policy TO nightscout_management_authority;
GRANT SELECT, UPDATE (state) ON nightscout.tenant_registry TO nightscout_management_authority;
GRANT SELECT, UPDATE (public_key) ON nightscout.tenant_registry_keys TO nightscout_management_authority;


CREATE POLICY notification_discovery_read ON nightscout.tenant_notification_requests FOR SELECT TO nightscout_evaluator USING (true);

CREATE POLICY notification_discovery_read ON nightscout.tenant_notification_state FOR SELECT TO nightscout_evaluator USING (true);

CREATE POLICY pgstream_evaluator_metadata ON nightscout.tenant_consumer_checkpoint TO nightscout_evaluator USING (true) WITH CHECK (true);

CREATE POLICY pgstream_realtime_output ON nightscout.tenant_consumer_checkpoint FOR SELECT TO nightscout_realtime USING ((consumer = 'evaluator-compose-demo-completed'::text));

CREATE POLICY tenant_restore_authority_admin_insert ON nightscout.tenant_lifecycle_restore_authority FOR INSERT TO nightscout_admin WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_restore_authority_admin_read ON nightscout.tenant_lifecycle_restore_authority FOR SELECT TO nightscout_admin USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY tenant_restore_authority_admin_update ON nightscout.tenant_lifecycle_restore_authority FOR UPDATE TO nightscout_admin USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE POLICY trusted_worker_evaluator ON nightscout.tenant_activity FOR SELECT TO nightscout_evaluator USING (true);

CREATE POLICY trusted_worker_evaluator ON nightscout.tenant_operator_policy FOR SELECT TO nightscout_evaluator USING (true);

CREATE POLICY trusted_worker_evaluator ON nightscout.tenant_settings FOR SELECT TO nightscout_evaluator USING (true);

CREATE POLICY trusted_worker_evaluator ON nightscout.tenant_write_clock FOR SELECT TO nightscout_evaluator USING (true);

CREATE POLICY trusted_worker_realtime ON nightscout.tenant_activity FOR SELECT TO nightscout_realtime USING (true);

CREATE POLICY trusted_worker_realtime ON nightscout.tenant_operator_policy FOR SELECT TO nightscout_realtime USING (true);

CREATE POLICY trusted_worker_realtime ON nightscout.tenant_settings FOR SELECT TO nightscout_realtime USING (true);

CREATE POLICY trusted_worker_realtime ON nightscout.tenant_write_clock FOR SELECT TO nightscout_realtime USING (true);
