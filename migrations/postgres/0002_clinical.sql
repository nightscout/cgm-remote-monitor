-- Clinical rows (entries, treatments), the installation tenant keys and label dictionary, and the write clock (C3(3), C3(4), C4(6)).
-- Squashed baseline (C3(7), 2026-12-07): one transaction, applied once by lib/migrations/postgres.js.

SET LOCAL search_path TO pg_catalog;
SET LOCAL ROLE nightscout_owner;

CREATE FUNCTION nightscout.ensure_storage_tenant_key() RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE k integer;
BEGIN
  -- Look the key up first: a tenant that has one takes no write lock on the key table (R6-LOCK).
  k := "nightscout".storage_tenant_key();
  IF k IS NULL THEN
    INSERT INTO "nightscout".storage_tenant_keys(tenant_id) SELECT NULLIF(current_setting('app.current_tenant_id',true),'')::uuid ON CONFLICT (tenant_id) DO NOTHING;
    k := "nightscout".storage_tenant_key();
  END IF;
  RETURN k;
END
$$;

CREATE FUNCTION nightscout.entries_lean_iso_ms(ms bigint) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
    WITH parts AS (SELECT floor(ms::numeric / 86400000)::integer - 10957 AS since_2000,
      ((ms % 86400000 + 86400000) % 86400000)::integer AS day_ms),
    cycles AS (SELECT *, floor(since_2000::numeric / 146097)::integer AS cycle FROM parts),
    civil AS (SELECT *, DATE '2000-01-01' + (since_2000 - cycle * 146097) AS day FROM cycles),
    years AS (SELECT *, extract(year FROM day)::integer + cycle * 400 AS yr FROM civil)
    SELECT CASE WHEN yr BETWEEN 0 AND 9999 THEN lpad(yr::text, 4, '0')
      ELSE (CASE WHEN yr < 0 THEN '-' ELSE '+' END) || lpad(abs(yr)::text, 6, '0') END ||
      to_char(day::timestamp + day_ms * INTERVAL '1 millisecond', '-MM-DD"T"HH24:MI:SS.MS"Z"') FROM years
    $$;

CREATE FUNCTION nightscout.treatments_lean_iso_ms(ms bigint) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
    WITH parts AS (SELECT floor(ms::numeric / 86400000)::integer - 10957 AS since_2000,
      ((ms % 86400000 + 86400000) % 86400000)::integer AS day_ms),
    cycles AS (SELECT *, floor(since_2000::numeric / 146097)::integer AS cycle FROM parts),
    civil AS (SELECT *, DATE '2000-01-01' + (since_2000 - cycle * 146097) AS day FROM cycles),
    years AS (SELECT *, extract(year FROM day)::integer + cycle * 400 AS yr FROM civil)
    SELECT CASE WHEN yr BETWEEN 0 AND 9999 THEN lpad(yr::text, 4, '0')
      ELSE (CASE WHEN yr < 0 THEN '-' ELSE '+' END) || lpad(abs(yr)::text, 6, '0') END ||
      to_char(day::timestamp + day_ms * INTERVAL '1 millisecond', '-MM-DD"T"HH24:MI:SS.MS"Z"') FROM years
    $$;

CREATE TABLE nightscout.storage_tenant_keys (
    tenant_id uuid NOT NULL,
    tenant_key integer NOT NULL GENERATED ALWAYS AS IDENTITY,
    CONSTRAINT storage_tenant_keys_tenant_id_check CHECK ((tenant_id <> '00000000-0000-0000-0000-000000000000'::uuid)),
    CONSTRAINT storage_tenant_keys_pkey PRIMARY KEY (tenant_id),
    CONSTRAINT storage_tenant_keys_tenant_key_key UNIQUE (tenant_key)
);
ALTER TABLE ONLY nightscout.storage_tenant_keys FORCE ROW LEVEL SECURITY;

CREATE FUNCTION nightscout.storage_tenant_key() RETURNS integer
    LANGUAGE sql STABLE
    RETURN (SELECT storage_tenant_keys.tenant_key FROM nightscout.storage_tenant_keys WHERE (storage_tenant_keys.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

CREATE TABLE nightscout.storage_labels (
    tenant_id uuid NOT NULL,
    label_key integer NOT NULL GENERATED ALWAYS AS IDENTITY,
    kind text NOT NULL COLLATE pg_catalog."C",
    value text NOT NULL COLLATE pg_catalog."C",
    CONSTRAINT storage_labels_kind_check CHECK ((kind = ANY (ARRAY['device'::text, 'type'::text, 'direction'::text, 'enteredBy'::text, 'eventType'::text]))),
    CONSTRAINT storage_labels_pkey PRIMARY KEY (label_key),
    CONSTRAINT storage_labels_tenant_kind_value UNIQUE (tenant_id, kind, value),
    CONSTRAINT storage_labels_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES nightscout.storage_tenant_keys(tenant_id) ON DELETE CASCADE
);
ALTER TABLE ONLY nightscout.storage_labels FORCE ROW LEVEL SECURITY;

CREATE FUNCTION nightscout.storage_label(label_kind text, wanted_key integer) RETURNS text
    LANGUAGE sql STABLE STRICT
    RETURN (SELECT storage_labels.value FROM nightscout.storage_labels WHERE ((storage_labels.label_key = storage_label.wanted_key) AND (storage_labels.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (storage_labels.kind = storage_label.label_kind)));

CREATE FUNCTION nightscout.entries_lean_labels_valid(integer, integer, integer) RETURNS boolean
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    RETURN ((($1 IS NULL) OR (nightscout.storage_label('device'::text, $1) IS NOT NULL)) AND (($2 IS NULL) OR (nightscout.storage_label('type'::text, $2) IS NOT NULL)) AND (($3 IS NULL) OR (nightscout.storage_label('direction'::text, $3) IS NOT NULL)));

CREATE FUNCTION nightscout.intern_storage_label(label_kind text, label_value text) RETURNS integer
    LANGUAGE sql STRICT
    BEGIN ATOMIC
 SELECT nightscout.ensure_storage_tenant_key() AS ensure_storage_tenant_key;
 INSERT INTO nightscout.storage_labels (tenant_id, kind, value)  SELECT (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid AS "nullif",
             intern_storage_label.label_kind AS label_kind,
             intern_storage_label.label_value AS label_value
           WHERE (NOT (EXISTS ( SELECT
                    FROM nightscout.storage_labels storage_labels_1
                   WHERE ((storage_labels_1.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (storage_labels_1.kind = intern_storage_label.label_kind) AND (storage_labels_1.value = intern_storage_label.label_value))))) ON CONFLICT(tenant_id, kind, value) DO NOTHING;
 SELECT storage_labels.label_key
    FROM nightscout.storage_labels
   WHERE ((storage_labels.tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid) AND (storage_labels.kind = intern_storage_label.label_kind) AND (storage_labels.value = intern_storage_label.label_value));
END;

CREATE FUNCTION nightscout.treatments_lean_labels_valid(integer, integer) RETURNS boolean
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    RETURN ((($1 IS NULL) OR (nightscout.storage_label('enteredBy'::text, $1) IS NOT NULL)) AND (($2 IS NULL) OR (nightscout.storage_label('eventType'::text, $2) IS NOT NULL)));

CREATE TABLE nightscout.tenant_write_clock (
    tenant_id uuid NOT NULL,
    last_stamp bigint NOT NULL,
    last_delete_stamp bigint DEFAULT 0 NOT NULL,
    CONSTRAINT tenant_write_clock_delete_not_ahead CHECK ((last_delete_stamp <= last_stamp)),
    CONSTRAINT tenant_write_clock_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_write_clock FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.entries_rows (
    tenant integer DEFAULT nightscout.storage_tenant_key() NOT NULL,
    object_id bytea NOT NULL,
    identifier text COLLATE pg_catalog."C",
    srv_modified bigint,
    srv_created bigint,
    utc_offset smallint,
    date double precision NOT NULL,
    sgv smallint,
    type integer,
    direction integer,
    device integer,
    date_string_offset integer,
    sys_time_offset integer,
    flags smallint DEFAULT 0 NOT NULL,
    extras jsonb,
    CONSTRAINT entries_rows_object_id_check CHECK ((octet_length(object_id) = 12)),
    CONSTRAINT entries_rows_pkey PRIMARY KEY (tenant, object_id),
    CONSTRAINT entries_rows_tenant_fkey FOREIGN KEY (tenant) REFERENCES nightscout.storage_tenant_keys(tenant_key)
);
ALTER TABLE ONLY nightscout.entries_rows FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.treatments_rows (
    tenant integer DEFAULT nightscout.storage_tenant_key() NOT NULL,
    object_id bytea NOT NULL,
    identifier text COLLATE pg_catalog."C",
    srv_modified bigint,
    srv_created bigint,
    utc_offset smallint,
    entered_by integer,
    event_type integer,
    insulin double precision,
    carbs double precision,
    duration double precision,
    rate double precision,
    absolute double precision,
    created_ms bigint,
    flags smallint DEFAULT 0 NOT NULL,
    extras jsonb,
    resend_order bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
    CONSTRAINT treatments_rows_object_id_check CHECK ((octet_length(object_id) = 12)),
    CONSTRAINT treatments_rows_pkey PRIMARY KEY (tenant, object_id),
    CONSTRAINT treatments_rows_tenant_fkey FOREIGN KEY (tenant) REFERENCES nightscout.storage_tenant_keys(tenant_key)
);
ALTER TABLE ONLY nightscout.treatments_rows FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX entries_identifier_unique ON nightscout.entries_rows USING btree (tenant, identifier) WHERE ((identifier IS NOT NULL) AND (identifier <> ''::text));

CREATE UNIQUE INDEX entries_tenant_date_type ON nightscout.entries_rows USING btree (tenant, date, type);

CREATE INDEX entries_tenant_history ON nightscout.entries_rows USING btree (tenant, srv_modified);

CREATE UNIQUE INDEX treatments_identifier_unique ON nightscout.treatments_rows USING btree (tenant, identifier) WHERE ((identifier IS NOT NULL) AND (identifier <> ''::text));

CREATE INDEX treatments_tenant_event_time ON nightscout.treatments_rows USING btree (tenant, event_type, created_ms);

CREATE INDEX treatments_tenant_history ON nightscout.treatments_rows USING btree (tenant, srv_modified);

CREATE INDEX treatments_tenant_mills_time ON nightscout.treatments_rows USING btree (tenant, created_ms) WHERE (extras ? 'mills'::text);

CREATE INDEX treatments_tenant_time ON nightscout.treatments_rows USING btree (tenant, created_ms);

CREATE INDEX treatments_tenant_untimed ON nightscout.treatments_rows USING btree (tenant, (
CASE COALESCE(jsonb_typeof((extras -> 'created_at'::text)), 'null'::text)
    WHEN 'null'::text THEN 1
    WHEN 'number'::text THEN 2
    WHEN 'boolean'::text THEN 8
    WHEN 'object'::text THEN 4
    ELSE 5
END), (
CASE
    WHEN (jsonb_typeof((extras -> 'created_at'::text)) = 'number'::text) THEN ((extras -> 'created_at'::text))::numeric
    ELSE NULL::numeric
END), (
CASE
    WHEN (jsonb_typeof((extras -> 'created_at'::text)) = 'boolean'::text) THEN ((extras -> 'created_at'::text))::boolean
    ELSE NULL::boolean
END), object_id DESC) WHERE (created_ms IS NULL);

ALTER TABLE nightscout.entries_rows ENABLE ROW LEVEL SECURITY;

CREATE POLICY entries_tenant_isolation ON nightscout.entries_rows USING ((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key))) WITH CHECK (((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key)) AND nightscout.entries_lean_labels_valid(device, type, direction)));

CREATE POLICY storage_label_isolation ON nightscout.storage_labels USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.storage_labels ENABLE ROW LEVEL SECURITY;

CREATE POLICY storage_tenant_isolation ON nightscout.storage_tenant_keys USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.storage_tenant_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE nightscout.tenant_write_clock ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_write_clock_isolation ON nightscout.tenant_write_clock USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

ALTER TABLE nightscout.treatments_rows ENABLE ROW LEVEL SECURITY;

CREATE POLICY treatments_tenant_isolation ON nightscout.treatments_rows USING ((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key))) WITH CHECK (((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key)) AND nightscout.treatments_lean_labels_valid(entered_by, event_type)));
