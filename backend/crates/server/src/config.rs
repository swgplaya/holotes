// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_application::identity::SessionPolicy;
use holotes_postgres::{DatabaseConfig, DatabaseRole, DatabaseTls};
use std::{fmt, net::SocketAddr, path::PathBuf, str::FromStr, time::Duration};

#[derive(Debug, PartialEq, Eq)]
pub struct ConfigError(pub &'static str);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid or missing configuration: {}", self.0)
    }
}
impl std::error::Error for ConfigError {}

pub struct HttpConfig {
    pub public: SocketAddr,
    pub internal: Option<SocketAddr>,
    pub max_body_bytes: usize,
    pub request_timeout: Duration,
    pub readiness_timeout: Duration,
    pub shutdown_timeout: Duration,
}

pub struct Config {
    pub database: DatabaseConfig,
    pub http: HttpConfig,
    pub identity: IdentityConfig,
}

pub struct IdentityConfig {
    pub origin: String,
    pub policy: SessionPolicy,
    pub parallelism: usize,
}

impl Config {
    pub fn from_env(role: DatabaseRole) -> Result<Self, ConfigError> {
        // SQLx also consumes these libpq-style settings. Require an unambiguous target and TLS identity.
        for key in [
            "PGHOSTADDR",
            "PGOPTIONS",
            "PGSSLCERT",
            "PGSSLKEY",
            "PGAPPNAME",
        ] {
            if std::env::var_os(key).is_some() {
                return Err(ConfigError(key));
            }
        }
        Self::load(role, |key| match std::env::var(key) {
            Ok(value) => Ok(Some(value)),
            Err(std::env::VarError::NotPresent) => Ok(None),
            Err(std::env::VarError::NotUnicode(_)) => Err(ConfigError(key)),
        })
    }

    pub fn load(
        role: DatabaseRole,
        lookup: impl Fn(&'static str) -> Result<Option<String>, ConfigError>,
    ) -> Result<Self, ConfigError> {
        let password_key = match role {
            DatabaseRole::Runtime => "HOLOTES_DB_RUNTIME_PASSWORD",
            DatabaseRole::Migrator => "HOLOTES_DB_MIGRATOR_PASSWORD",
        };
        let password = lookup(password_key)?
            .filter(|value| !value.trim().is_empty() && !value.contains('\0'))
            .ok_or(ConfigError(password_key))?;
        let tls = match lookup("HOLOTES_DB_TLS")?
            .as_deref()
            .unwrap_or("verify-full")
        {
            "disable" => DatabaseTls::Disabled,
            "verify-full" => DatabaseTls::VerifyFull(
                lookup("HOLOTES_DB_CA_FILE")?
                    .map(PathBuf::from)
                    .filter(|path| path.is_file())
                    .ok_or(ConfigError("HOLOTES_DB_CA_FILE"))?,
            ),
            _ => return Err(ConfigError("HOLOTES_DB_TLS")),
        };
        let host = lookup("HOLOTES_DB_HOST")?.unwrap_or_else(|| "127.0.0.1".into());
        if host.is_empty()
            || host
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | ','))
        {
            return Err(ConfigError("HOLOTES_DB_HOST"));
        }
        let database = lookup("HOLOTES_DB_NAME")?.unwrap_or_else(|| "holotes_dev".into());
        if database.is_empty()
            || database.len() > 63
            || !database
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return Err(ConfigError("HOLOTES_DB_NAME"));
        }
        let port = number(&lookup, "HOLOTES_DB_PORT", 5432_u16, 1, u16::MAX)?;
        let public: SocketAddr = lookup("HOLOTES_PUBLIC_BIND")?
            .unwrap_or_else(|| "127.0.0.1:8080".into())
            .parse()
            .map_err(|_| ConfigError("HOLOTES_PUBLIC_BIND"))?;
        let internal: Option<SocketAddr> = lookup("HOLOTES_INTERNAL_BIND")?
            .map(|value| {
                value
                    .parse()
                    .map_err(|_| ConfigError("HOLOTES_INTERNAL_BIND"))
            })
            .transpose()?;
        if internal.is_some_and(|address| {
            !address.ip().is_loopback() || address.port() == 0 || address.port() == public.port()
        }) {
            return Err(ConfigError("HOLOTES_INTERNAL_BIND"));
        }
        if public.port() == 0 {
            return Err(ConfigError("HOLOTES_PUBLIC_BIND"));
        }
        let ms =
            |key, default| number(&lookup, key, default, 1, 120_000).map(Duration::from_millis);
        let acquire_timeout = ms("HOLOTES_DB_ACQUIRE_MS", 500)?;
        let statement_timeout = ms("HOLOTES_DB_STATEMENT_MS", 3_000)?;
        let readiness_timeout = ms("HOLOTES_READY_TIMEOUT_MS", 1_000)?;
        let request_timeout = ms("HOLOTES_REQUEST_TIMEOUT_MS", 5_000)?;
        if readiness_timeout >= request_timeout {
            return Err(ConfigError("HOLOTES_READY_TIMEOUT_MS"));
        }
        let origin =
            lookup("HOLOTES_WEB_ORIGIN")?.unwrap_or_else(|| "https://localhost:18080".into());
        let authority = origin
            .strip_prefix("https://")
            .and_then(|value| value.parse::<axum::http::uri::Authority>().ok());
        if !authority.is_some_and(|value| {
            !value.host().is_empty()
                && !value.as_str().contains('@')
                && value.as_str() == value.as_str().to_ascii_lowercase()
                && value.port_u16() != Some(443)
                && value.port_u16() != Some(0)
        }) {
            return Err(ConfigError("HOLOTES_WEB_ORIGIN"));
        }
        let absolute_seconds = number(
            &lookup,
            "HOLOTES_SESSION_ABSOLUTE_SECONDS",
            43_200_i64,
            1,
            604_800,
        )?;
        let idle_seconds = number(
            &lookup,
            "HOLOTES_SESSION_IDLE_SECONDS",
            1_800_i64,
            1,
            absolute_seconds,
        )?;
        Ok(Self {
            identity: IdentityConfig {
                origin,
                policy: SessionPolicy {
                    absolute_seconds,
                    idle_seconds,
                },
                parallelism: number(&lookup, "HOLOTES_ARGON2_PARALLELISM", 2_usize, 1, 8)?,
            },
            database: DatabaseConfig {
                host,
                port,
                database,
                password,
                tls,
                acquire_timeout,
                statement_timeout,
                max_connections: number(&lookup, "HOLOTES_DB_MAX_CONNECTIONS", 8, 1, 64)?,
            },
            http: HttpConfig {
                public,
                internal,
                readiness_timeout,
                request_timeout,
                max_body_bytes: number(&lookup, "HOLOTES_MAX_BODY_BYTES", 65_536, 1, 1_048_576)?,
                shutdown_timeout: ms("HOLOTES_SHUTDOWN_MS", 10_000)?,
            },
        })
    }
}

fn number<T: Copy + Ord + FromStr>(
    lookup: &impl Fn(&'static str) -> Result<Option<String>, ConfigError>,
    key: &'static str,
    default: T,
    min: T,
    max: T,
) -> Result<T, ConfigError> {
    let value = match lookup(key)? {
        Some(value) => value.parse().map_err(|_| ConfigError(key))?,
        None => default,
    };
    (min..=max)
        .contains(&value)
        .then_some(value)
        .ok_or(ConfigError(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(extra: &[(&str, &str)], role: DatabaseRole) -> Result<Config, ConfigError> {
        Config::load(role, |key| {
            Ok(extra
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| (*v).to_owned())
                .or_else(|| match key {
                    "HOLOTES_DB_TLS" => Some("disable".into()),
                    "HOLOTES_DB_RUNTIME_PASSWORD" => Some("synthetic".into()),
                    _ => None,
                }))
        })
    }

    #[test]
    fn valid_defaults_and_separate_credentials() {
        let config = load(&[], DatabaseRole::Runtime).unwrap();
        assert_eq!(config.database.max_connections, 8);
        assert!(config.http.internal.is_none());
        assert_eq!(config.identity.policy.absolute_seconds, 43_200);
        assert_eq!(config.identity.policy.idle_seconds, 1_800);
        assert_eq!(
            load(&[], DatabaseRole::Migrator).err(),
            Some(ConfigError("HOLOTES_DB_MIGRATOR_PASSWORD"))
        );
        assert!(
            load(
                &[("HOLOTES_DB_MIGRATOR_PASSWORD", "synthetic-other")],
                DatabaseRole::Migrator
            )
            .is_ok()
        );
    }

    #[test]
    fn rejects_invalid_settings_and_redacts_values() {
        for (key, value) in [
            ("HOLOTES_DB_PORT", "0"),
            ("HOLOTES_DB_MAX_CONNECTIONS", "65"),
            ("HOLOTES_DB_RUNTIME_PASSWORD", " "),
            ("HOLOTES_DB_TLS", "synthetic-mistyped-value"),
            ("HOLOTES_READY_TIMEOUT_MS", "5000"),
            ("HOLOTES_INTERNAL_BIND", "0.0.0.0:9090"),
            ("HOLOTES_INTERNAL_BIND", "127.0.0.1:8080"),
            ("HOLOTES_WEB_ORIGIN", "http://localhost:18080"),
            ("HOLOTES_WEB_ORIGIN", "https://localhost:18080/path"),
            ("HOLOTES_WEB_ORIGIN", "https://user@localhost"),
            ("HOLOTES_SESSION_IDLE_SECONDS", "43201"),
            ("HOLOTES_ARGON2_PARALLELISM", "0"),
        ] {
            let error = load(&[(key, value)], DatabaseRole::Runtime).err().unwrap();
            assert_eq!(error.0, key);
            assert!(!error.to_string().contains("synthetic"));
        }
    }
}
