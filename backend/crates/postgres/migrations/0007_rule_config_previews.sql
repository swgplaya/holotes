CREATE TABLE holotes.rule_config_previews (
    id uuid PRIMARY KEY,
    actor_id uuid NOT NULL REFERENCES holotes.users(id),
    original_sha text NOT NULL CHECK (original_sha ~ '^[0-9a-f]{64}$'),
    ruleset_sha text NOT NULL CHECK (ruleset_sha ~ '^[0-9a-f]{64}$'),
    categories_sha text NOT NULL CHECK (categories_sha ~ '^[0-9a-f]{64}$'),
    resolved_rules jsonb NOT NULL CHECK (jsonb_typeof(resolved_rules) = 'array' AND jsonb_array_length(resolved_rules) <= 1000),
    received integer NOT NULL CHECK (received BETWEEN 0 AND 1000),
    duplicates_in_file integer NOT NULL CHECK (duplicates_in_file BETWEEN 0 AND received),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 minutes'),
    CHECK (expires_at > created_at)
);
CREATE INDEX rule_config_previews_actor ON holotes.rule_config_previews(actor_id, created_at DESC);
GRANT SELECT, INSERT ON holotes.rule_config_previews TO holotes_runtime;
UPDATE holotes.system_metadata SET schema_version = 7 WHERE singleton;
