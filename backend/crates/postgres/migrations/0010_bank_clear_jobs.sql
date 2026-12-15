ALTER TABLE holotes.background_jobs DROP CONSTRAINT background_jobs_kind_check;
ALTER TABLE holotes.background_jobs ADD CONSTRAINT background_jobs_kind_check CHECK (kind IN ('apply_classification_rules','clear_bank'));
ALTER TABLE holotes.background_jobs ADD COLUMN request_id text CHECK (request_id IS NULL OR request_id ~ '^[a-f0-9]{32}$');
ALTER TABLE holotes.background_jobs ADD CONSTRAINT clear_bank_parameters_check CHECK (
    kind <> 'clear_bank' OR (parameter_version = 1 AND parameters ? 'import_revision' AND jsonb_typeof(parameters->'import_revision') = 'string'
    AND parameters->>'import_revision' ~ '^(0|[1-9][0-9]*)$' AND parameters - 'import_revision' = '{}'::jsonb
    AND snapshot_at IS NULL AND rules_sha IS NULL));
DROP INDEX holotes.background_jobs_one_running;
CREATE UNIQUE INDEX background_jobs_one_running ON holotes.background_jobs ((true)) WHERE status = 'running';
CREATE TABLE holotes.bank_import_revision (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    import_revision bigint NOT NULL DEFAULT 0 CHECK (import_revision >= 0)
);
INSERT INTO holotes.bank_import_revision(singleton) VALUES (true);
GRANT SELECT ON holotes.bank_import_revision TO holotes_runtime;
GRANT UPDATE (import_revision) ON holotes.bank_import_revision TO holotes_runtime;
UPDATE holotes.system_metadata SET schema_version = 10 WHERE singleton;
