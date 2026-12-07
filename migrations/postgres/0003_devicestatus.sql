-- Device status: hot rows partitioned by sealed day, the day index, the seal lock, and the view whose INSTEAD OF trigger is the write path (C1).
-- Squashed baseline (C3(7), 2026-12-07): one transaction, applied once by lib/migrations/postgres.js.

SET LOCAL search_path TO pg_catalog;
SET LOCAL ROLE nightscout_devicestatus_owner;

CREATE FUNCTION nightscout.clinical_instant_ms(v jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  n numeric;
  s text;
  parts text[];
  epoch_days integer;
  offset_minutes integer := 0;
BEGIN
  IF jsonb_typeof(v) = 'number' THEN
    n := (v #>> '{}')::numeric;
    IF n = trunc(n) AND abs(n) <= 8640000000000000 THEN RETURN n::bigint; END IF;
    RETURN NULL;
  END IF;
  IF jsonb_typeof(v) <> 'string' THEN RETURN NULL; END IF;
  s := v #>> '{}';
  IF length(s) NOT BETWEEN 20 AND 29 THEN RETURN NULL; END IF;
  parts := regexp_match(s COLLATE "C",
    '^([0-9]{4})-([0-9]{2})-([0-9]{2})T([01][0-9]|2[0-3]):([0-5][0-9]):([0-5][0-9])(?:[.]([0-9]{1,3}))?(?:Z|([+-])([01][0-9]|2[0-3]):([0-5][0-9]))$');
  IF parts IS NULL OR parts[1] = '0000' THEN RETURN NULL; END IF;
  BEGIN
    epoch_days := make_date(parts[1]::int, parts[2]::int, parts[3]::int) - DATE '1970-01-01';
  EXCEPTION WHEN datetime_field_overflow THEN RETURN NULL;
  END;
  IF parts[8] IS NOT NULL THEN
    offset_minutes := (parts[9]::int * 60 + parts[10]::int)
      * CASE parts[8] WHEN '-' THEN -1 ELSE 1 END;
  END IF;
  RETURN epoch_days::bigint * 86400000
    + (parts[4]::int * 60 + parts[5]::int - offset_minutes) * 60000
    + parts[6]::int * 1000 + rpad(coalesce(parts[7], ''), 3, '0')::int;
END
$_$;

CREATE FUNCTION nightscout.devicestatus_day_of(v jsonb) RETURNS date
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    RETURN CASE WHEN ((jsonb_typeof(v) = 'string'::text) AND (((v #>> '{}'::text[]) COLLATE "C") ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'::text) AND (nightscout.clinical_instant_ms(v) IS NOT NULL)) THEN (substr((v #>> '{}'::text[]), 1, 10))::date ELSE NULL::date END;

CREATE FUNCTION nightscout.devicestatus_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  claimed text := NEW.doc ->> 'identifier';
  oid bytea;
  d date;
BEGIN
  IF jsonb_typeof(NEW.doc -> '_id') IS DISTINCT FROM 'string' OR (NEW.doc ->> '_id') COLLATE "C" !~ '^[0-9a-f]{24}$' THEN
    RAISE EXCEPTION 'IDENTITY_UNSUPPORTED';
  END IF;
  IF jsonb_typeof(NEW.doc -> 'identifier') IS DISTINCT FROM 'string' OR claimed = '' THEN claimed := NULL; END IF;
  oid := decode(NEW.doc ->> '_id', 'hex');
  d := "nightscout".devicestatus_day_of(NEW.doc -> 'created_at');
  IF TG_OP='INSERT' THEN
    -- The rows' tenant column defaults to the bound tenant's key: allocate it on a first write.
    PERFORM "nightscout".ensure_storage_tenant_key();
    -- devicestatus-identity-day-bound: every hot row, and the sealed day of
    -- the record's own created_at only.
    IF EXISTS (SELECT FROM "nightscout".devicestatus_rows WHERE tenant=(SELECT "nightscout".storage_tenant_key()) AND object_id=oid)
      OR EXISTS (SELECT FROM "nightscout".devicestatus_days WHERE tenant=(SELECT "nightscout".storage_tenant_key()) AND day=d AND ids @> ARRAY[oid]) THEN
      RAISE EXCEPTION USING ERRCODE='unique_violation', MESSAGE='duplicate device-status identity',
        CONSTRAINT='devicestatus_pkey', TABLE='devicestatus_rows', SCHEMA='nightscout';
    END IF;
  ELSE
    IF oid IS DISTINCT FROM OLD.object_id THEN
      RAISE EXCEPTION 'DEVICE_STATUS_IDENTITY_IMMUTABLE';
    END IF;
    IF claimed IS NOT DISTINCT FROM OLD.identifier THEN claimed := NULL; END IF;
  END IF;
  IF claimed IS NOT NULL AND (EXISTS (SELECT FROM "nightscout".devicestatus_rows WHERE tenant=(SELECT "nightscout".storage_tenant_key()) AND identifier=claimed
      AND (TG_OP='INSERT' OR object_id IS DISTINCT FROM OLD.object_id))
    OR EXISTS (SELECT FROM "nightscout".devicestatus_days WHERE tenant=(SELECT "nightscout".storage_tenant_key()) AND day=d AND identifiers @> ARRAY[claimed COLLATE "C"])) THEN
    RAISE EXCEPTION USING ERRCODE='unique_violation', MESSAGE='duplicate device-status identifier',
        CONSTRAINT='devicestatus_identifier_unique', TABLE='devicestatus_rows', SCHEMA='nightscout';
  END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO "nightscout".devicestatus_rows(doc,day) VALUES(NEW.doc,d) RETURNING object_id,created_at,device,"date",identifier,"srvModified","isValid",resend_order,day INTO NEW.object_id,NEW.created_at,NEW.device,NEW."date",NEW.identifier,NEW."srvModified",NEW."isValid",NEW.resend_order,NEW.day;
  ELSE
    UPDATE "nightscout".devicestatus_rows SET doc=NEW.doc, day=d WHERE tenant=(SELECT "nightscout".storage_tenant_key()) AND object_id=OLD.object_id RETURNING object_id,created_at,device,"date",identifier,"srvModified","isValid",resend_order,day INTO NEW.object_id,NEW.created_at,NEW.device,NEW."date",NEW.identifier,NEW."srvModified",NEW."isValid",NEW.resend_order,NEW.day;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN NEW;
END
$_$;

CREATE TABLE nightscout.devicestatus_rows (
    tenant integer DEFAULT nightscout.storage_tenant_key() NOT NULL,
    doc jsonb NOT NULL,
    object_id bytea GENERATED ALWAYS AS (
CASE
    WHEN ((jsonb_typeof((doc -> '_id'::text)) = 'string'::text) AND (((doc ->> '_id'::text) COLLATE "C") ~ '^[0-9a-f]{24}$'::text)) THEN decode((doc ->> '_id'::text), 'hex'::text)
    ELSE NULL::bytea
END) STORED NOT NULL,
    created_at text GENERATED ALWAYS AS (
CASE
    WHEN (jsonb_typeof((doc -> 'created_at'::text)) = 'string'::text) THEN (doc ->> 'created_at'::text)
    ELSE NULL::text
END) STORED NOT NULL COLLATE pg_catalog."C",
    device text GENERATED ALWAYS AS (
CASE
    WHEN (jsonb_typeof((doc -> 'device'::text)) = 'string'::text) THEN (doc ->> 'device'::text)
    ELSE NULL::text
END) STORED,
    date double precision GENERATED ALWAYS AS (
CASE
    WHEN ((jsonb_typeof((doc -> 'date'::text)) = 'number'::text) AND (abs(((doc ->> 'date'::text))::numeric) <= ('8640000000000000'::bigint)::numeric)) THEN ((doc ->> 'date'::text))::double precision
    ELSE NULL::double precision
END) STORED,
    identifier text GENERATED ALWAYS AS (
CASE
    WHEN (jsonb_typeof((doc -> 'identifier'::text)) = 'string'::text) THEN (doc ->> 'identifier'::text)
    ELSE NULL::text
END) STORED,
    "srvModified" bigint GENERATED ALWAYS AS (
CASE
    WHEN ((jsonb_typeof((doc -> 'srvModified'::text)) = 'number'::text) AND ((doc ->> 'srvModified'::text) ~ '^-?[0-9]{1,16}$'::text)) THEN ((doc ->> 'srvModified'::text))::bigint
    ELSE NULL::bigint
END) STORED,
    "isValid" boolean GENERATED ALWAYS AS (
CASE
    WHEN (jsonb_typeof((doc -> 'isValid'::text)) = 'boolean'::text) THEN ((doc ->> 'isValid'::text))::boolean
    ELSE NULL::boolean
END) STORED,
    resend_order bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY,
    day date NOT NULL,
    CONSTRAINT devicestatus_pkey PRIMARY KEY (tenant, object_id, day)
)
PARTITION BY RANGE (day);
ALTER TABLE ONLY nightscout.devicestatus_rows ALTER COLUMN doc SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows ALTER COLUMN object_id SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows ALTER COLUMN created_at SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows ALTER COLUMN device SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows ALTER COLUMN identifier SET STORAGE MAIN;

ALTER TABLE ONLY nightscout.devicestatus_rows FORCE ROW LEVEL SECURITY;

CREATE VIEW nightscout.devicestatus WITH (security_invoker='true') AS
 SELECT (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid AS tenant_id,
    doc,
    'objectid'::text AS id_kind,
    (doc ->> '_id'::text) AS _id,
    object_id,
    created_at,
    device,
    date,
    identifier,
    "srvModified",
    "isValid",
    resend_order,
    day
   FROM nightscout.devicestatus_rows;

CREATE TABLE nightscout.devicestatus_rows_default PARTITION OF nightscout.devicestatus_rows DEFAULT;
ALTER TABLE ONLY nightscout.devicestatus_rows_default ALTER COLUMN doc SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows_default ALTER COLUMN object_id SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows_default ALTER COLUMN created_at SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows_default ALTER COLUMN device SET STORAGE MAIN;
ALTER TABLE ONLY nightscout.devicestatus_rows_default ALTER COLUMN identifier SET STORAGE MAIN;

CREATE TABLE nightscout.devicestatus_days (
    tenant integer NOT NULL,
    day date NOT NULL,
    body bytea NOT NULL,
    ids bytea[] NOT NULL,
    identifiers text[] COLLATE pg_catalog."C",
    max_srv_modified bigint,
    min_srv_modified bigint,
    count integer NOT NULL,
    devices text[] COLLATE pg_catalog."C",
    CONSTRAINT devicestatus_days_check CHECK (((count > 0) AND (count = cardinality(ids)))),
    CONSTRAINT devicestatus_days_pkey PRIMARY KEY (tenant, day)
);
ALTER TABLE ONLY nightscout.devicestatus_days ALTER COLUMN body SET STORAGE EXTERNAL;

ALTER TABLE ONLY nightscout.devicestatus_days FORCE ROW LEVEL SECURITY;

CREATE TABLE nightscout.tenant_seal_lock (
    tenant_id uuid NOT NULL,
    CONSTRAINT tenant_seal_lock_pkey PRIMARY KEY (tenant_id)
);
ALTER TABLE ONLY nightscout.tenant_seal_lock FORCE ROW LEVEL SECURITY;

CREATE INDEX devicestatus_days_history ON nightscout.devicestatus_days USING btree (tenant, max_srv_modified) INCLUDE (min_srv_modified, day);

CREATE INDEX devicestatus_days_history_from ON nightscout.devicestatus_days USING btree (tenant, min_srv_modified) INCLUDE (max_srv_modified, day);

CREATE UNIQUE INDEX devicestatus_identifier_unique ON nightscout.devicestatus_rows USING btree (tenant, identifier, day) WHERE ((identifier IS NOT NULL) AND (identifier <> ''::text));

CREATE INDEX devicestatus_tenant_created_identifier_date ON nightscout.devicestatus_rows USING btree (tenant, created_at DESC, identifier DESC, date DESC);

CREATE INDEX devicestatus_tenant_modified ON nightscout.devicestatus_rows USING btree (tenant, "srvModified");

CREATE TRIGGER devicestatus_write INSTEAD OF INSERT OR UPDATE ON nightscout.devicestatus FOR EACH ROW EXECUTE FUNCTION nightscout.devicestatus_write();

ALTER TABLE nightscout.devicestatus_days ENABLE ROW LEVEL SECURITY;

CREATE POLICY devicestatus_days_tenant ON nightscout.devicestatus_days USING ((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key))) WITH CHECK ((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key)));

ALTER TABLE nightscout.devicestatus_rows ENABLE ROW LEVEL SECURITY;

CREATE POLICY devicestatus_tenant_isolation ON nightscout.devicestatus_rows USING ((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key))) WITH CHECK ((tenant = ( SELECT nightscout.storage_tenant_key() AS storage_tenant_key)));

ALTER TABLE nightscout.tenant_seal_lock ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_seal_lock_tenant ON nightscout.tenant_seal_lock USING ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid)) WITH CHECK ((tenant_id = (NULLIF(current_setting('app.current_tenant_id'::text, true), ''::text))::uuid));

-- The installing superuser adds what the owning role may not (cross-owner references, other owners).
RESET ROLE;

ALTER TABLE nightscout.devicestatus_days ADD CONSTRAINT devicestatus_days_tenant_fkey FOREIGN KEY (tenant) REFERENCES nightscout.storage_tenant_keys(tenant_key);

ALTER TABLE nightscout.devicestatus_rows ADD CONSTRAINT devicestatus_rows_tenant_fkey FOREIGN KEY (tenant) REFERENCES nightscout.storage_tenant_keys(tenant_key);
