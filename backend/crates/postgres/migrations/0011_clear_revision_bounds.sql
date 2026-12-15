ALTER TABLE holotes.background_jobs ADD CONSTRAINT clear_bank_revision_bounds_check CHECK (
    kind <> 'clear_bank' OR (
        length(parameters->>'import_revision') < 19 OR
        (length(parameters->>'import_revision') = 19 AND (parameters->>'import_revision') COLLATE "C" <= '9223372036854775807')
    )
);
UPDATE holotes.system_metadata SET schema_version = 11 WHERE singleton;
