-- Existing revoked sessions have no reliable reason; conservatively classify them
-- as security revocations. Existing active sessions remain valid.
ALTER TABLE holotes.sessions ADD COLUMN revocation_reason text;
UPDATE holotes.sessions SET revocation_reason='security' WHERE revoked_at IS NOT NULL;
ALTER TABLE holotes.sessions ADD CONSTRAINT sessions_revocation_reason_check CHECK (
    (revoked_at IS NULL AND revocation_reason IS NULL) OR
    (revoked_at IS NOT NULL AND revocation_reason IS NOT NULL AND revocation_reason IN ('logout','security'))
);
ALTER TABLE holotes.users ADD COLUMN security_version bigint NOT NULL DEFAULT 1 CHECK (security_version > 0);
GRANT UPDATE (revocation_reason) ON holotes.sessions TO holotes_runtime;
GRANT UPDATE (security_version) ON holotes.users TO holotes_runtime;
UPDATE holotes.system_metadata SET schema_version = 8 WHERE singleton;
