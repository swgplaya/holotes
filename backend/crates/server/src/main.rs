// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_domain::identity::{normalize_login, valid_password, weak_password};
use holotes_postgres::identity::IdentityStore;
use holotes_postgres::{DatabaseRole, PostgresReadiness, migrate};
use holotes_server::{
    config::Config, identity::Identity, internal_router, password::Passwords, product_router, serve,
};
use std::{future::Future, io, process::ExitCode, sync::Arc};
use tokio::net::TcpListener;
use tracing_subscriber::{filter::Targets, layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .json()
                .with_current_span(true)
                .with_span_list(false)
                .with_target(false),
        )
        .with(
            Targets::new()
                .with_target("holotes_server", tracing::Level::INFO)
                .with_target("holotes_postgres::banking", tracing::Level::INFO),
        )
        .init();
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    let role = match args.as_slice() {
        [] => DatabaseRole::Runtime,
        [arg] if arg == "serve" => DatabaseRole::Runtime,
        [arg] if arg == "migrate" => DatabaseRole::Migrator,
        [arg, _, _] | [arg, _, _, _] if arg == "initialize" => DatabaseRole::Migrator,
        [arg, _] if arg == "recover-admin" => DatabaseRole::Migrator,
        _ => {
            eprintln!("{}", cli_text::text("cli-usage"));
            return ExitCode::FAILURE;
        }
    };
    let config = match Config::from_env(role) {
        Ok(config) => config,
        Err(error) => {
            tracing::error!(field = error.0, "invalid configuration");
            return ExitCode::FAILURE;
        }
    };
    let pool = config.database.pool(role);
    let result = match role {
        DatabaseRole::Migrator if args[0] == "migrate" => {
            let result = migrate(&pool)
                .await
                .map_err(|_| "database migration failed");
            pool.close().await;
            if result.is_ok() {
                tracing::info!("database migrations complete");
            }
            result
        }
        DatabaseRole::Migrator => {
            let result = administer(IdentityStore(pool.clone()), &args).await;
            pool.close().await;
            return match result {
                Ok(()) => {
                    println!("{}", cli_text::text("cli-operation-complete"));
                    ExitCode::SUCCESS
                }
                Err(key) => {
                    eprintln!("{}", cli_text::text(key));
                    ExitCode::FAILURE
                }
            };
        }
        DatabaseRole::Runtime => run(config, pool).await,
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            tracing::error!(message);
            ExitCode::FAILURE
        }
    }
}

async fn administer(store: IdentityStore, args: &[std::ffi::OsString]) -> Result<(), &'static str> {
    let argument = |index: usize| {
        args.get(index)
            .and_then(|item| item.to_str())
            .ok_or("cli-invalid-argument")
    };
    let initialize = args[0] == "initialize";
    let (name, login, zone) = if initialize {
        let name = argument(1)?.trim();
        if !(1..=160).contains(&name.chars().count()) || name.chars().any(char::is_control) {
            return Err("cli-invalid-company");
        }
        let zone = if args.len() == 4 {
            argument(3)?
        } else {
            "Europe/Moscow"
        };
        (name, argument(2)?, zone)
    } else {
        ("", argument(1)?, "")
    };
    let login = normalize_login(login).ok_or("cli-invalid-login")?;
    if store
        .initialized()
        .await
        .map_err(|_| "cli-database-unavailable")?
        == initialize
    {
        return Err(if initialize {
            "cli-initialized"
        } else {
            "cli-not-initialized"
        });
    }
    let password = rpassword::prompt_password(format!("{} ", cli_text::text("cli-password")))
        .map_err(|_| "cli-terminal-required")?;
    let confirmation =
        rpassword::prompt_password(format!("{} ", cli_text::text("cli-repeat-password")))
            .map_err(|_| "cli-terminal-required")?;
    if !valid_password(&password) {
        return Err("cli-password-length");
    }
    if password != confirmation {
        return Err("cli-password-mismatch");
    }
    if weak_password(&password) {
        eprintln!("{}", cli_text::text("cli-password-weak"));
    }
    drop(confirmation);
    let hash = Passwords::new(1)
        .hash(password)
        .await
        .map_err(|_| "cli-password-processing")?;
    let result = if initialize {
        store.bootstrap(name, zone, &login, &hash).await
    } else {
        store.recover(&login, &hash).await
    };
    result.map_err(|error| {
        use holotes_application::identity::Error;
        match error {
            Error::Conflict => "cli-initialized",
            Error::Invalid => "cli-invalid-zone",
            Error::NotFound => "cli-admin-not-found",
            _ => "cli-operation-failed",
        }
    })?;
    Ok(())
}

async fn run(config: Config, pool: holotes_postgres::Pool) -> Result<(), &'static str> {
    let shutdown = termination_signal().map_err(|_| "signal registration failed")?;
    let http = config.http;
    let public = TcpListener::bind(http.public)
        .await
        .map_err(|_| "public listener failed")?;
    let internal = match http.internal {
        Some(address) => Some(
            TcpListener::bind(address)
                .await
                .map_err(|_| "internal listener failed")?,
        ),
        None => None,
    };
    let probe = Arc::new(PostgresReadiness {
        pool: pool.clone(),
        timeout: http.readiness_timeout,
    });
    let identity = Identity::new(
        IdentityStore(pool.clone()),
        config.identity.policy,
        config.identity.origin,
        config.identity.parallelism,
    )
    .await
    .map_err(|_| "identity startup failed")?;
    tracing::info!(public = %http.public, internal_enabled = internal.is_some(), "server started");
    let result = serve(
        public,
        internal,
        product_router(&http, probe, identity),
        internal_router(&http),
        shutdown,
        http.shutdown_timeout,
    )
    .await;
    if result.is_ok() {
        // After draining HTTP there should be no borrowed connections. Bound final cleanup.
        tokio::time::timeout(http.shutdown_timeout, pool.close())
            .await
            .map_err(|_| "pool shutdown deadline elapsed")?;
    }
    result.map_err(|error| {
        if error.kind() == io::ErrorKind::TimedOut {
            "HTTP shutdown deadline elapsed"
        } else {
            "HTTP listener failed"
        }
    })
}

#[cfg(unix)]
fn termination_signal() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        tokio::select! { _ = interrupt.recv() => {}, _ = terminate.recv() => {} }
    })
}

#[cfg(windows)]
fn termination_signal() -> io::Result<impl Future<Output = ()>> {
    use tokio::signal::windows::{ctrl_break, ctrl_c};
    let mut interrupt = ctrl_c()?;
    let mut interrupt_break = ctrl_break()?;
    Ok(async move {
        tokio::select! { _ = interrupt.recv() => {}, _ = interrupt_break.recv() => {} }
    })
}
mod cli_text;
