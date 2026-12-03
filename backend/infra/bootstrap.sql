-- SPDX-License-Identifier: AGPL-3.0-only
-- SPDX-FileCopyrightText: 2026 swgplaya
-- Run once as bootstrap owner in a fresh dedicated database.
\getenv migrator_password HOLOTES_DB_MIGRATOR_PASSWORD
\getenv runtime_password HOLOTES_DB_RUNTIME_PASSWORD
SELECT current_database() AS database_name \gset

CREATE ROLE holotes_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'migrator_password';
CREATE ROLE holotes_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'runtime_password';

REVOKE ALL ON DATABASE :"database_name" FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database_name" TO holotes_migrator, holotes_runtime;
CREATE SCHEMA holotes AUTHORIZATION holotes_migrator;
GRANT USAGE ON SCHEMA holotes TO holotes_runtime;
