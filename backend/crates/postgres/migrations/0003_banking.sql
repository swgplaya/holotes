CREATE TABLE holotes.original_files (
    sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    size integer NOT NULL CHECK (size BETWEEN 0 AND 50331648),
    content bytea NOT NULL CHECK (octet_length(content) = size),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE holotes.import_previews (
    id uuid PRIMARY KEY,
    actor_id uuid NOT NULL REFERENCES holotes.users(id),
    original_sha text NOT NULL REFERENCES holotes.original_files(sha256),
    filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 180),
    parser_version integer NOT NULL CHECK (parser_version > 0),
    result_sha text NOT NULL CHECK (result_sha ~ '^[0-9a-f]{64}$'),
    valid boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 minutes'),
    CHECK (expires_at > created_at)
);

CREATE TABLE holotes.import_batches (
    id uuid PRIMARY KEY,
    preview_id uuid NOT NULL REFERENCES holotes.import_previews(id),
    imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    received integer NOT NULL CHECK (received BETWEEN 1 AND 100000),
    inserted integer NOT NULL CHECK (inserted BETWEEN 0 AND received),
    warnings jsonb NOT NULL CHECK (jsonb_typeof(warnings) = 'array')
);
CREATE INDEX import_batches_recent ON holotes.import_batches (imported_at DESC, id DESC);
CREATE INDEX import_batches_preview ON holotes.import_batches (preview_id);

CREATE TABLE holotes.bank_transactions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_hash text NOT NULL UNIQUE CHECK (source_hash ~ '^[0-9a-f]{64}$'),
    hash_version integer NOT NULL DEFAULT 1 CHECK (hash_version > 0),
    posted_at timestamp(0) NOT NULL,
    transaction_at timestamp(0),
    currency_code text NOT NULL CHECK (currency_code = 'RUB'),
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    signed_amount_minor bigint NOT NULL CHECK (abs(signed_amount_minor::numeric) = amount_minor),
    source_fields jsonb NOT NULL CHECK (jsonb_typeof(source_fields) = 'object')
);
CREATE INDEX bank_transactions_recent ON holotes.bank_transactions (posted_at DESC, id DESC);

CREATE TABLE holotes.import_batch_operations (
    batch_id uuid NOT NULL REFERENCES holotes.import_batches(id) ON DELETE CASCADE,
    transaction_id bigint NOT NULL REFERENCES holotes.bank_transactions(id),
    PRIMARY KEY (batch_id, transaction_id)
);
CREATE INDEX import_batch_operations_transaction ON holotes.import_batch_operations (transaction_id);

CREATE TABLE holotes.command_receipts (
    actor_id uuid NOT NULL REFERENCES holotes.users(id),
    operation text NOT NULL CHECK (operation IN ('confirm_import','delete_batch','delete_unlinked','clear_bank')),
    idempotency_key uuid NOT NULL,
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (actor_id, operation, idempotency_key)
);

ALTER TABLE holotes.audit_events DROP CONSTRAINT audit_events_action_check;
ALTER TABLE holotes.audit_events ADD CONSTRAINT audit_events_action_check CHECK (action IN (
    'company_initialized', 'login_succeeded', 'login_failed', 'logout', 'session_revoked',
    'user_created', 'role_changed', 'user_activated', 'user_deactivated',
    'password_changed', 'password_reset', 'administrator_recovered', 'locale_changed',
    'bank_import_confirmed', 'bank_original_downloaded', 'bank_batch_deleted',
    'bank_unlinked_deleted', 'bank_cleared'
));
ALTER TABLE holotes.audit_events ADD COLUMN bank_batch_id uuid;

GRANT SELECT, INSERT ON holotes.original_files, holotes.import_previews, holotes.command_receipts
    TO holotes_runtime;
GRANT SELECT, INSERT, DELETE ON holotes.bank_transactions, holotes.import_batches
    TO holotes_runtime;
GRANT SELECT, INSERT ON holotes.import_batch_operations TO holotes_runtime;

UPDATE holotes.system_metadata SET schema_version = 3 WHERE singleton;
