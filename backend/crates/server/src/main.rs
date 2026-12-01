use holotes_postgres::{DatabaseRole, PostgresReadiness, migrate};
use holotes_server::{config::Config, internal_router, public_router, serve};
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
        .with(Targets::new().with_target("holotes_server", tracing::Level::INFO))
        .init();
    let role = match std::env::args_os().skip(1).collect::<Vec<_>>().as_slice() {
        [] => DatabaseRole::Runtime,
        [arg] if arg == "serve" => DatabaseRole::Runtime,
        [arg] if arg == "migrate" => DatabaseRole::Migrator,
        _ => {
            tracing::error!("usage: holotes-server [serve|migrate]");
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
        DatabaseRole::Migrator => {
            let result = migrate(&pool)
                .await
                .map_err(|_| "database migration failed");
            pool.close().await;
            if result.is_ok() {
                tracing::info!("database migrations complete");
            }
            result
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
    tracing::info!(public = %http.public, internal_enabled = internal.is_some(), "server started");
    let result = serve(
        public,
        internal,
        public_router(&http, probe),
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
