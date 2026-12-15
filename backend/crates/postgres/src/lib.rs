// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_application::{ReadinessError, ReadinessProbe, ReadinessResult, Version};
use sqlx::{
    ConnectOptions, PgPool,
    migrate::{MigrateError, Migrator},
    postgres::{PgConnectOptions, PgPoolOptions, PgSslMode},
};
use std::{future::Future, path::PathBuf, pin::Pin, time::Duration};

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");
pub type Pool = PgPool;

pub mod baseline;

#[derive(Clone, Copy)]
pub enum DatabaseRole {
    Runtime,
    Migrator,
}

impl DatabaseRole {
    pub fn username(self) -> &'static str {
        match self {
            Self::Runtime => "holotes_runtime",
            Self::Migrator => "holotes_migrator",
        }
    }
}

pub enum DatabaseTls {
    Disabled,
    VerifyFull(PathBuf),
}

pub struct DatabaseConfig {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub password: String,
    pub tls: DatabaseTls,
    pub max_connections: u32,
    pub acquire_timeout: Duration,
    pub statement_timeout: Duration,
}

impl DatabaseConfig {
    pub fn pool(&self, role: DatabaseRole) -> PgPool {
        let options = PgConnectOptions::new_without_pgpass()
            .host(&self.host)
            .port(self.port)
            .database(&self.database)
            .username(role.username())
            .password(&self.password)
            .options([
                ("search_path", "holotes".to_owned()),
                (
                    "statement_timeout",
                    self.statement_timeout.as_millis().to_string(),
                ),
            ])
            .disable_statement_logging();
        let options = match &self.tls {
            DatabaseTls::Disabled => options.ssl_mode(PgSslMode::Disable),
            DatabaseTls::VerifyFull(ca) => {
                options.ssl_mode(PgSslMode::VerifyFull).ssl_root_cert(ca)
            }
        };
        let limit = match role {
            DatabaseRole::Runtime => self.max_connections,
            DatabaseRole::Migrator => 1,
        };
        PgPoolOptions::new()
            .max_connections(limit)
            .acquire_timeout(self.acquire_timeout)
            .connect_lazy_with(options)
    }
}

pub async fn migrate(pool: &PgPool) -> Result<(), MigrateError> {
    MIGRATOR.run(pool).await
}

pub struct PostgresReadiness {
    pub pool: PgPool,
    pub timeout: Duration,
}

impl ReadinessProbe for PostgresReadiness {
    fn check(&self) -> Pin<Box<dyn Future<Output = ReadinessResult> + Send + '_>> {
        Box::pin(async {
            tokio::time::timeout(self.timeout, async {
                let mut conn = self
                    .pool
                    .acquire()
                    .await
                    .map_err(|_| ReadinessError::DatabaseUnavailable)?;
                check_schema(&mut conn).await
            })
            .await
            .unwrap_or(Err(ReadinessError::DatabaseUnavailable))
        })
    }
}

// This gate complements mandatory process shutdown before DDL. It does
// not coordinate concurrent upgrades or rely on cached HTTP readiness.
async fn worker_schema(
    conn: &mut sqlx::PgConnection,
) -> Result<(), holotes_application::identity::Error> {
    check_schema(conn).await.map(|_| ()).map_err(|reason| {
        tracing::debug!(?reason, "worker schema verification failed");
        holotes_application::identity::Error::Unavailable
    })
}

async fn check_schema(conn: &mut sqlx::PgConnection) -> ReadinessResult {
    let Some(version) = MIGRATOR.iter().last().map(|migration| migration.version) else {
        return Err(ReadinessError::SchemaIncompatible);
    };
    // A single statement reads the marker and the bounded migration ledger in one snapshot.
    let rows = sqlx::query_as::<_, (i64, i64, bool, Vec<u8>)>(
        "SELECT s.schema_version, m.version, m.success, m.checksum
         FROM holotes.system_metadata s CROSS JOIN holotes._sqlx_migrations m
         WHERE s.singleton ORDER BY m.version LIMIT $1",
    )
    .bind(
        i64::try_from(MIGRATOR.iter().count() + 1)
            .map_err(|_| ReadinessError::SchemaIncompatible)?,
    )
    .fetch_all(conn)
    .await
    .map_err(|error| {
        if error
            .as_database_error()
            .and_then(|db| db.code())
            .is_some_and(|code| matches!(code.as_ref(), "42P01" | "42703" | "3F000" | "42501"))
        {
            ReadinessError::SchemaIncompatible
        } else {
            ReadinessError::DatabaseUnavailable
        }
    })?;
    if rows.len() != MIGRATOR.iter().count()
        || !rows.iter().zip(MIGRATOR.iter()).all(
            |((marker, applied, success, checksum), expected)| {
                *marker == version
                    && *applied == expected.version
                    && *success
                    && checksum.as_slice() == expected.checksum.as_ref()
            },
        )
    {
        return Err(ReadinessError::SchemaIncompatible);
    }
    Ok(Version(version))
}
pub mod banking;
pub mod classification;
pub mod clear_jobs;
pub mod identity;
pub mod rules;
