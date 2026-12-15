CREATE MATERIALIZED VIEW holotes.time_zone_names AS
    SELECT DISTINCT name FROM pg_catalog.pg_timezone_names
WITH DATA;

REVOKE ALL ON TABLE holotes.time_zone_names FROM PUBLIC, holotes_runtime;
CREATE UNIQUE INDEX time_zone_names_name_idx ON holotes.time_zone_names (name);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM holotes.time_zone_names)
       OR EXISTS (SELECT 1 FROM holotes.time_zone_names WHERE name IS NULL) THEN
        RAISE EXCEPTION 'Invalid time zone name catalog';
    END IF;

    UPDATE holotes.system_metadata SET schema_version = 12 WHERE singleton;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Missing schema marker';
    END IF;
END
$$;
