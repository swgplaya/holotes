ALTER TABLE holotes.classifications ADD COLUMN applied_rule_id bigint CHECK (applied_rule_id > 0);
ALTER TABLE holotes.classifications ADD COLUMN applied_rule_version bigint CHECK (applied_rule_version > 0);
ALTER TABLE holotes.classifications ADD CONSTRAINT classification_rule_reference_pair CHECK
    ((applied_rule_id IS NULL) = (applied_rule_version IS NULL));

-- Historical identifiers intentionally do not reference live rules or transactions:
-- a rule edit, rule deletion, or bank cleanup must not erase the audit trail.
CREATE TABLE holotes.classification_rule_applications (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id bigint NOT NULL CHECK (transaction_id > 0),
    rule_id bigint NOT NULL CHECK (rule_id > 0),
    rule_version bigint NOT NULL CHECK (rule_version > 0),
    actor_id uuid NOT NULL REFERENCES holotes.users(id),
    request_id text CHECK (request_id IS NULL OR request_id ~ '^[a-f0-9]{32}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX classification_rule_applications_transaction ON holotes.classification_rule_applications(transaction_id,id);
GRANT SELECT, INSERT ON holotes.classification_rule_applications TO holotes_runtime;
UPDATE holotes.system_metadata SET schema_version = 6 WHERE singleton;
