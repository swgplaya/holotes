CREATE TABLE holotes.system_metadata (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    schema_version bigint NOT NULL CHECK (schema_version > 0),
    initialized_at timestamptz NOT NULL DEFAULT current_timestamp
);

INSERT INTO holotes.system_metadata (schema_version) VALUES (1);

REVOKE ALL ON TABLE holotes.system_metadata, holotes._sqlx_migrations FROM PUBLIC;
GRANT SELECT ON TABLE holotes.system_metadata, holotes._sqlx_migrations TO holotes_runtime;
