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

fn init_tracing() {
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
}

#[tokio::main]
async fn main() -> ExitCode {
    init_tracing();
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    #[cfg(feature = "baseline-x100")]
    if matches!(args.as_slice(), [arg] if arg == "baseline-fingerprint") {
        println!("{}", holotes_server::baseline::fingerprint());
        return ExitCode::SUCCESS;
    }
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
    #[cfg(feature = "baseline-x100")]
    if matches!(role, DatabaseRole::Runtime)
        && holotes_server::baseline::activate(&config).is_none()
    {
        return ExitCode::FAILURE;
    }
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
        DatabaseRole::Runtime => {
            run(
                config,
                pool,
                #[cfg(test)]
                None,
            )
            .await
        }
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

async fn run(
    config: Config,
    pool: holotes_postgres::Pool,
    #[cfg(test)] barrier: Option<rule_job_test_server::Barrier>,
) -> Result<(), &'static str> {
    let signal = termination_signal().map_err(|_| "signal registration failed")?;
    let (worker_stop, worker_rx) = tokio::sync::watch::channel(false);
    let stop_on_signal = worker_stop.clone();
    let shutdown = async move {
        signal.await;
        stop_on_signal.send_replace(true);
    };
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
    let mut worker = tokio::spawn(rule_worker(
        IdentityStore(pool.clone()),
        worker_rx,
        #[cfg(test)]
        barrier,
    ));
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
    worker_stop.send_replace(true);
    if tokio::time::timeout(http.shutdown_timeout, &mut worker)
        .await
        .is_err()
    {
        worker.abort();
        let _ = worker.await;
    }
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

async fn rule_worker(
    store: IdentityStore,
    mut stop: tokio::sync::watch::Receiver<bool>,
    #[cfg(test)] mut barrier: Option<rule_job_test_server::Barrier>,
) {
    use holotes_application::{banking::BackgroundJobKind, identity::Error};

    loop {
        if *stop.borrow() {
            break;
        }
        match store.claim_background_job().await {
            Ok(Some((id, token, kind))) => {
                #[cfg(test)]
                let controlled = barrier.is_some()
                    && matches!(kind, BackgroundJobKind::ApplyClassificationRules);
                let result = tokio::time::timeout(std::time::Duration::from_secs(110), async {
                    match kind {
                        BackgroundJobKind::ApplyClassificationRules => {
                            #[cfg(test)]
                            if let Some(barrier) = barrier.take() {
                                return barrier.execute(&store, id, token, &mut stop).await;
                            }
                            store.execute_rule_job(id, token).await
                        }
                        BackgroundJobKind::ClearBank => {
                            store.execute_clear_bank_job(id, token).await
                        }
                    }
                })
                .await
                .unwrap_or(Err(Error::Unavailable));
                #[cfg(test)]
                let failed = result.is_err();
                if let Err(error) = result
                    && store
                        .finish_rule_job_failure(id, token, error)
                        .await
                        .is_err()
                {
                    tracing::warn!("rule job failure state will be recovered after lease expiry");
                }
                // A failed controlled attempt must never fall through to an
                // uncontrolled retry. Keep normal lease recovery in production.
                #[cfg(test)]
                if failed && controlled {
                    tracing::warn!(%id, "controlled worker stopped after failed attempt");
                    break;
                }
            }
            Ok(None) | Err(_) => {
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {},
                    _ = stop.changed() => {},
                }
            }
        }
    }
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

#[cfg(test)]
mod rule_job_test_server {
    use super::{Config, DatabaseRole, IdentityStore, init_tracing, run};
    use holotes_application::identity::Error;
    use std::{io, path::PathBuf, time::Duration};
    use tokio::{
        fs,
        io::{AsyncReadExt, AsyncWriteExt},
        sync::watch,
        time::{Instant, sleep, sleep_until, timeout_at},
    };
    use uuid::Uuid;

    const MAX_WAIT: Duration = Duration::from_secs(10);
    const COMPLETION_RESERVE: Duration = Duration::from_secs(1);
    const POLL_INTERVAL: Duration = Duration::from_millis(25);

    pub(super) struct Barrier {
        directory: PathBuf,
        run_id: Uuid,
    }

    #[test]
    #[ignore = "starts a server for an isolated test stand"]
    fn serve_with_rule_job_barrier() {
        let directory = PathBuf::from(
            std::env::var_os("HOLOTES_TEST_BARRIER_DIR").expect("missing test barrier directory"),
        );
        assert!(directory.is_dir(), "test barrier directory must exist");
        let run_id = std::env::var("HOLOTES_TEST_RUN_ID")
            .ok()
            .and_then(|value| value.parse::<Uuid>().ok())
            .expect("test run ID must be a UUID");

        init_tracing();
        let role = DatabaseRole::Runtime;
        let config = Config::from_env(role).unwrap_or_else(|error| {
            panic!("invalid server configuration field: {}", error.0);
        });
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("test server runtime failed")
            .block_on(async {
                let pool = config.database.pool(role);
                run(config, pool, Some(Barrier { directory, run_id })).await
            })
            .expect("test server failed");
    }

    impl Barrier {
        pub(super) async fn execute(
            self,
            store: &IdentityStore,
            job_id: Uuid,
            token: Uuid,
            stop: &mut watch::Receiver<bool>,
        ) -> Result<(), Error> {
            let preparing = Instant::now();
            let prepared = store.prepare_rule_job(job_id, token).await?;
            let started = Instant::now();
            let prepare_ms = started.duration_since(preparing).as_millis() as u64;
            let limit = (started + MAX_WAIT)
                .min(Instant::from_std(prepared.attempt_deadline()) - COMPLETION_RESERVE);
            let remaining_ms: i64 = timeout_at(
                limit,
                sqlx::query_scalar(
                    "SELECT floor(extract(epoch FROM
                    (LEAST(lease_until, deadline_at) - clock_timestamp())) * 1000)::bigint
                 FROM holotes.background_jobs
                 WHERE id=$1 AND status='running' AND lease_token=$2",
                )
                .bind(job_id)
                .bind(token)
                .fetch_one(&store.0),
            )
            .await
            .map_err(|_| Error::Unavailable)?
            .map_err(|_| Error::Unavailable)?;
            let remaining = Duration::from_millis(remaining_ms.try_into().unwrap_or(0));
            let deadline = limit.min(started + remaining.saturating_sub(COMPLETION_RESERVE));
            let wait_id = Uuid::new_v4();
            let pid = prepared.snapshot_pid();
            let size = store.0.size();
            let idle = store.0.num_idle();
            // The wall clock only transfers the remaining window to the host.
            // Instant is authoritative even when the VM clock drifts.
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| Error::Unavailable)?
                .as_millis();
            let budget = deadline
                .saturating_duration_since(Instant::now())
                .as_millis();
            let marker = format!(
                "{} {job_id} {wait_id} {pid} {now} {budget} {prepare_ms} {size} {idle}\n",
                self.run_id
            );
            let outcome = if *stop.borrow() || budget == 0 {
                "not_started"
            } else {
                tokio::select! {
                    biased;
                    _ = stop.changed() => "stopped",
                    _ = sleep_until(deadline) => "timeout",
                    result = self.exchange(&marker, wait_id) => match result {
                        Ok(reason) => reason,
                        Err(err) => {
                            tracing::warn!(%job_id, %wait_id, kind=?err.kind(), "barrier file error");
                            "io_error"
                        }
                    },
                }
            };
            let pause_ms = started.elapsed().as_millis() as u64;
            tracing::info!(%job_id, %wait_id, pid, prepare_ms, pause_ms, outcome, "controlled snapshot");
            if outcome != "released" || *stop.borrow() || Instant::now() >= deadline {
                // Drop the only prepared value before acknowledging rejection.
                drop(prepared);
                let reason = if outcome == "released" {
                    "interrupted"
                } else {
                    outcome
                };
                let ack = format!("{marker}{reason} {pause_ms}\n");
                if !matches!(
                    timeout_at(
                        limit + COMPLETION_RESERVE,
                        self.publish("ack", wait_id, &ack)
                    )
                    .await,
                    Ok(Ok(()))
                ) {
                    tracing::warn!(%job_id, %wait_id, reason, "barrier rejection acknowledgement failed");
                }
                return Err(Error::Unavailable);
            }
            let ack = format!("{marker}released {pause_ms}\n");
            timeout_at(deadline, self.publish("ack", wait_id, &ack))
                .await
                .map_err(|_| Error::Unavailable)?
                .map_err(|_| Error::Unavailable)?;
            if *stop.borrow() || Instant::now() >= deadline {
                return Err(Error::Unavailable);
            }
            let completing = Instant::now();
            let result = store.complete_rule_job(prepared).await;
            tracing::info!(%job_id, %wait_id, completion_ms=completing.elapsed().as_millis() as u64, success=result.is_ok(), "controlled completion");
            result
        }

        async fn publish(&self, name: &str, wait_id: Uuid, contents: &str) -> io::Result<()> {
            let temporary = self.directory.join(format!("{name}.{wait_id}.tmp"));
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            let mut file = options.open(&temporary).await?;
            file.write_all(contents.as_bytes()).await?;
            file.flush().await?;
            drop(file);
            fs::rename(&temporary, self.directory.join(name)).await
        }

        async fn exchange(&self, line: &str, wait_id: Uuid) -> io::Result<&'static str> {
            let marker = line.as_bytes();
            for name in ["ready", "release", "cancel", "ack"] {
                if self.matches(name, marker).await?.is_some() {
                    return Ok("stale_marker");
                }
            }
            self.publish("ready", wait_id, line).await?;
            loop {
                if self.matches("ready", marker).await? != Some(true) {
                    return Ok("invalid_ready");
                }
                let release = self.matches("release", marker).await?;
                let cancel = self.matches("cancel", marker).await?;
                match (release, cancel) {
                    (Some(_), Some(_)) => return Ok("conflicting_markers"),
                    (_, Some(false)) => return Ok("invalid_cancel"),
                    (_, Some(true)) => return Ok("cancelled"),
                    (Some(false), _) => return Ok("invalid_release"),
                    (Some(true), _) => {
                        if self.matches("ready", marker).await? != Some(true)
                            || self.matches("release", marker).await? != Some(true)
                            || self.matches("cancel", marker).await?.is_some()
                        {
                            return Ok("changed_marker");
                        }
                        return Ok("released");
                    }
                    _ => sleep(POLL_INTERVAL).await,
                }
            }
        }

        async fn matches(&self, name: &str, marker: &[u8]) -> io::Result<Option<bool>> {
            let file = match marker_read_options()?.open(self.directory.join(name)).await {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            };
            let metadata = file.metadata().await?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
                if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Ok(Some(false));
                }
            }
            if !metadata.is_file() || metadata.len() != marker.len() as u64 {
                return Ok(Some(false));
            }
            let mut contents = Vec::with_capacity(marker.len() + 1);
            file.take((marker.len() + 1) as u64)
                .read_to_end(&mut contents)
                .await?;
            Ok(Some(contents == marker))
        }
    }

    fn marker_read_options() -> io::Result<fs::OpenOptions> {
        let mut options = fs::OpenOptions::new();
        options.read(true);

        // Linux UAPI fcntl flags on the architectures used by the test image.
        // O_NONBLOCK prevents waiting on a substituted FIFO before fstat.
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        options.custom_flags((1 << 17) | (1 << 11)); // O_NOFOLLOW | O_NONBLOCK
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        options.custom_flags((1 << 15) | (1 << 11)); // O_NOFOLLOW | O_NONBLOCK
        #[cfg(windows)]
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
        #[cfg(not(any(
            windows,
            all(
                target_os = "linux",
                any(target_arch = "x86_64", target_arch = "aarch64")
            ),
        )))]
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "test marker open flags unavailable",
        ));

        #[cfg(any(
            windows,
            all(
                target_os = "linux",
                any(target_arch = "x86_64", target_arch = "aarch64")
            ),
        ))]
        Ok(options)
    }
}
