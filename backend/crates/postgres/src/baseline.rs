// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_application::identity::Error;
use sqlx::PgConnection;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::time::Instant;

pub const STATEMENT_MS: u64 = 300_000;
pub const IMPORT_BULK_STATEMENT_MS: u64 = 15_000;

#[derive(Clone)]
pub struct Window {
    pub original: Instant,
    pub deadline: Instant,
    pub validated: Arc<AtomicBool>,
}

tokio::task_local! {
    pub static REQUEST: Window;
}

pub(crate) fn validated() {
    let _ = REQUEST.try_with(|window| {
        if Instant::now() < window.original {
            window.validated.store(true, Ordering::Release);
        }
    });
}

// Only called inside confirm_on's transaction, after the advisory lock,
// authorization, receipt and preview checks. Never change session defaults.
#[cfg(feature = "baseline-x100")]
pub(crate) async fn bulk(conn: &mut PgConnection) -> Result<(), Error> {
    set_statement_budget(conn, STATEMENT_MS).await
}

#[cfg(not(feature = "baseline-x100"))]
pub(crate) async fn import_bulk(conn: &mut PgConnection) -> Result<(), Error> {
    set_statement_budget(conn, IMPORT_BULK_STATEMENT_MS).await
}

async fn set_statement_budget(conn: &mut PgConnection, max_statement_ms: u64) -> Result<(), Error> {
    let Ok(ms) = REQUEST.try_with(|window| {
        if !window.validated.load(Ordering::Acquire) {
            return 0;
        }
        window
            .deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(u128::from(max_statement_ms)) as i64
    }) else {
        // Direct store callers have no route deadline; keep their existing SQL budget.
        return Ok(());
    };
    if ms == 0 {
        return Err(Error::Unavailable);
    }
    sqlx::query("SELECT set_config('statement_timeout', $1::bigint::text, true)")
        .bind(ms)
        .execute(conn)
        .await
        .map_err(|_| Error::Unavailable)?;
    Ok(())
}
