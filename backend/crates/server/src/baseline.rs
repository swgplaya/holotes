// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use axum::{
    extract::Request,
    middleware::Next,
    response::{IntoResponse, Response},
};
use holotes_postgres::baseline::{REQUEST, STATEMENT_MS, Window};
use std::{
    sync::{OnceLock, atomic::Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{Instant, timeout_at};

static STOP: OnceLock<Instant> = OnceLock::new();
const BANK: u64 = 90_000;
const CONFIG: u64 = 8_000;
const FACTOR: u64 = 100;

pub fn fingerprint() -> String {
    let profile = format!(
        "v1:{FACTOR}:{}:{}:{STATEMENT_MS}:500:3000:5000",
        BANK * FACTOR,
        CONFIG * FACTOR
    );
    holotes_application::banking::sha256(profile.as_bytes())
}

pub fn activate(config: &crate::config::Config) -> Option<()> {
    let now = Instant::now();
    let end = std::env::var("HOLOTES_BASELINE_STOP_MS")
        .ok()?
        .parse::<u64>()
        .ok()?;
    let left = Duration::from_millis(end)
        .checked_sub(SystemTime::now().duration_since(UNIX_EPOCH).ok()?)?;
    let db = &config.database;
    if std::env::var("HOLOTES_BASELINE_PROFILE").ok()? != fingerprint()
        || left.is_zero()
        || left > Duration::from_secs(14_220)
        || db.host != "db"
        || !(db.database == "holotes_dev" || db.database.starts_with("holotes_e2e_"))
        || !config.identity.origin.starts_with("https://localhost:")
        || db.acquire_timeout != Duration::from_millis(500)
        || db.statement_timeout != Duration::from_secs(3)
        || config.http.request_timeout != Duration::from_secs(5)
        || config.http.internal.is_some()
    {
        return None;
    }
    STOP.set(now + left).ok()
}

pub async fn bank(request: Request, next: Next) -> Response {
    dispatch(request, next, BANK).await
}

pub async fn config(request: Request, next: Next) -> Response {
    dispatch(request, next, CONFIG).await
}

async fn dispatch(request: Request, next: Next, ms: u64) -> Response {
    let start = Instant::now();
    let expired = || axum::http::StatusCode::GATEWAY_TIMEOUT.into_response();
    let Some(&stop) = STOP.get() else {
        return expired();
    };
    if start >= stop {
        return expired();
    }
    let original = stop.min(start + Duration::from_millis(ms));
    let deadline = stop.min(start + Duration::from_millis(ms * FACTOR));
    let window = Window {
        original,
        deadline,
        validated: Default::default(),
    };
    // Both absolute deadlines are fixed before polling the handler. An
    // unvalidated request cannot use the extended window.
    let mut handler = std::pin::pin!(REQUEST.scope(window.clone(), next.run(request)));
    match timeout_at(original, &mut handler).await {
        Ok(response) => response,
        Err(_) if window.validated.load(Ordering::Acquire) && Instant::now() < deadline => {
            timeout_at(deadline, handler)
                .await
                .unwrap_or_else(|_| expired())
        }
        Err(_) => expired(),
    }
}
