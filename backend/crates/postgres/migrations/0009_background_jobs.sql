CREATE TABLE holotes.background_jobs (
    id uuid PRIMARY KEY,
    kind text NOT NULL CHECK (kind = 'apply_classification_rules'),
    actor_id uuid NOT NULL REFERENCES holotes.users(id),
    session_id uuid NOT NULL REFERENCES holotes.sessions(id),
    security_version bigint NOT NULL CHECK (security_version > 0),
    idempotency_key uuid NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    parameter_version integer NOT NULL CHECK (parameter_version = 1),
    parameters jsonb NOT NULL CHECK (jsonb_typeof(parameters) = 'object'),
    status text NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    lease_token uuid,
    lease_until timestamptz,
    deadline_at timestamptz NOT NULL,
    snapshot_at timestamptz,
    rules_sha text CHECK (rules_sha IS NULL OR rules_sha ~ '^[0-9a-f]{64}$'),
    result jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    error_code text CHECK (error_code IS NULL OR error_code IN ('conflict','permission_revoked','capacity','deadline','unavailable')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    started_at timestamptz,
    finished_at timestamptz,
    UNIQUE (actor_id, kind, idempotency_key),
    CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
    CHECK ((status = 'running') = (lease_token IS NOT NULL)),
    CHECK ((status IN ('succeeded','failed')) = (finished_at IS NOT NULL)),
    CHECK ((status = 'succeeded') = (result IS NOT NULL)),
    CHECK ((status = 'failed') = (error_code IS NOT NULL)),
    CHECK ((snapshot_at IS NULL) = (rules_sha IS NULL))
);
CREATE INDEX background_jobs_claim ON holotes.background_jobs(created_at,id) WHERE status IN ('queued','running');
CREATE INDEX background_jobs_actor ON holotes.background_jobs(actor_id,created_at DESC,id DESC);
CREATE UNIQUE INDEX background_jobs_one_running ON holotes.background_jobs(kind) WHERE status = 'running';

-- IDs deliberately have no FK to mutable bank facts: deletion after snapshot
-- must remain observable as a skipped candidate.
CREATE TABLE holotes.classification_job_candidates (
    job_id uuid NOT NULL REFERENCES holotes.background_jobs(id),
    transaction_id bigint NOT NULL CHECK (transaction_id > 0),
    classification_version bigint NOT NULL CHECK (classification_version >= 0),
    PRIMARY KEY (job_id, transaction_id)
);
GRANT SELECT, INSERT, UPDATE ON holotes.background_jobs TO holotes_runtime;
GRANT SELECT, INSERT ON holotes.classification_job_candidates TO holotes_runtime;
UPDATE holotes.system_metadata SET schema_version = 9 WHERE singleton;
