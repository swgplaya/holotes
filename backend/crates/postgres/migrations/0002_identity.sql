CREATE TABLE holotes.company_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
    time_zone text NOT NULL CHECK (char_length(time_zone) BETWEEN 1 AND 128),
    initialized_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE holotes.users (
    id uuid PRIMARY KEY,
    login text NOT NULL UNIQUE CHECK (login COLLATE "C" ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
    password_hash text NOT NULL CHECK (char_length(password_hash) BETWEEN 1 AND 512),
    role text NOT NULL CHECK (role IN ('administrator', 'editor', 'viewer')),
    active boolean NOT NULL DEFAULT true,
    locale text NOT NULL DEFAULT 'ru' CHECK (locale COLLATE "C" ~ '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$' AND char_length(locale) <= 35),
    version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX users_active_admin ON holotes.users (id) WHERE active AND role = 'administrator';

CREATE TABLE holotes.sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES holotes.users (id),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (expires_at > created_at)
);
CREATE INDEX sessions_active_user ON holotes.sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE holotes.audit_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    action text NOT NULL CHECK (action IN (
        'company_initialized', 'login_succeeded', 'login_failed', 'logout', 'session_revoked',
        'user_created', 'role_changed', 'user_activated', 'user_deactivated',
        'password_changed', 'password_reset', 'administrator_recovered', 'locale_changed'
    )),
    actor_id uuid REFERENCES holotes.users (id),
    target_id uuid REFERENCES holotes.users (id),
    request_id text CHECK (request_id IS NULL OR request_id ~ '^[a-f0-9]{32}$'),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Fixed number of buckets bounds storage even when every supplied login is different.
CREATE TABLE holotes.login_attempts (
    bucket integer PRIMARY KEY CHECK (bucket BETWEEN 0 AND 4096),
    window_started_at timestamptz NOT NULL,
    attempts integer NOT NULL CHECK (attempts > 0)
);

GRANT SELECT ON holotes.company_settings TO holotes_runtime;
GRANT SELECT, INSERT ON holotes.users TO holotes_runtime;
GRANT UPDATE (password_hash, role, active, locale, version, updated_at) ON holotes.users TO holotes_runtime;
GRANT SELECT, INSERT ON holotes.sessions TO holotes_runtime;
GRANT UPDATE (last_seen_at, revoked_at) ON holotes.sessions TO holotes_runtime;
GRANT SELECT, INSERT ON holotes.audit_events TO holotes_runtime;
GRANT SELECT, INSERT, UPDATE ON holotes.login_attempts TO holotes_runtime;

UPDATE holotes.system_metadata SET schema_version = 2 WHERE singleton;
