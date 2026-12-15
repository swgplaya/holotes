// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use super::{Api, Code, Context, Identity, Reply};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{
        Path, Query, Request, State,
        rejection::{PathRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::IntoResponse,
    routing::{get, post},
};
use holotes_application::{
    banking::{MAX_FILE_BYTES, PreparedStatement, prepare_statement},
    identity::{Error, Permission},
};
use holotes_postgres::banking::{Page, Removal};
use http_body_util::BodyExt;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::Deserialize;
#[cfg(any(test, not(feature = "baseline-x100")))]
use std::time::Duration;
use std::time::Instant;
use tokio::sync::OwnedSemaphorePermit;
use tracing::{Instrument, Span};
use uuid::Uuid;

#[cfg(not(feature = "baseline-x100"))]
const IMPORT_REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

#[cfg(not(feature = "baseline-x100"))]
async fn import_statement_window(
    request: Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let deadline = tokio::time::Instant::now() + IMPORT_REQUEST_TIMEOUT;
    let window = holotes_postgres::baseline::Window {
        original: deadline,
        deadline,
        validated: Default::default(),
    };
    holotes_postgres::baseline::REQUEST
        .scope(window, next.run(request))
        .await
}

pub(super) fn write_routes() -> Router<Identity> {
    let routes = Router::new()
        .route("/imports/previews", post(preview))
        .route("/imports/previews/{id}/confirm", post(confirm));
    #[cfg(feature = "baseline-x100")]
    let routes = routes.layer(axum::middleware::from_fn(crate::baseline::bank));
    #[cfg(not(feature = "baseline-x100"))]
    let routes = routes.layer(tower_http::timeout::TimeoutLayer::with_status_code(
        StatusCode::GATEWAY_TIMEOUT,
        IMPORT_REQUEST_TIMEOUT,
    ));
    #[cfg(not(feature = "baseline-x100"))]
    let routes = routes.layer(axum::middleware::from_fn(import_statement_window));
    routes
}

pub(super) fn read_and_delete_routes() -> Router<Identity> {
    Router::new()
        .route("/transactions", get(transactions))
        .route("/imports", get(batches))
        .route("/imports/{id}/transactions", get(batch_rows))
        .route("/imports/{id}/original", get(original))
        .route("/imports/{id}", get(batch).delete(delete_batch))
        .route(
            "/transactions/unlinked",
            axum::routing::delete(delete_unlinked),
        )
        .route("/transactions/all", axum::routing::delete(clear_bank))
        .route("/transactions/clear-scope", get(clear_scope))
        .route("/transactions/clear-jobs/{id}", get(clear_job_status))
}

fn import_slot(state: &Identity) -> Result<OwnedSemaphorePermit, Api> {
    state.import_slots.clone().try_acquire_owned().map_err(|_| {
        tracing::warn!("bank import slots occupied");
        Api(Error::BankCapacity)
    })
}

async fn prepare(
    bytes: axum::body::Bytes,
    slot: OwnedSemaphorePermit,
) -> Result<(axum::body::Bytes, PreparedStatement, OwnedSemaphorePermit), Api> {
    let span = Span::current();
    let ((bytes, prepared), slot) = import_work(slot, move || {
        span.in_scope(|| {
            let started = Instant::now();
            let prepared = prepare_statement(&bytes).map_err(|_| Api(Error::Unavailable))?;
            tracing::info!(
                parse_ms = started.elapsed().as_millis() as u64,
                rows = prepared.parsed.raw_rows,
                "bank parse"
            );
            Ok((bytes, prepared))
        })
    })
    .await?;
    Ok((bytes, prepared, slot))
}

async fn import_work<T: Send + 'static>(
    slot: OwnedSemaphorePermit,
    work: impl FnOnce() -> Result<T, Api> + Send + 'static,
) -> Result<(T, OwnedSemaphorePermit), Api> {
    tokio::task::spawn_blocking(move || work().map(|value| (value, slot)))
        .await
        .map_err(|_| Api(Error::Unavailable))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, mpsc};
    use tokio::sync::{Semaphore, oneshot};

    #[tokio::test]
    async fn canceled_wait_does_not_release_running_import_slot() {
        let slots = Arc::new(Semaphore::new(1));
        let permit = slots.clone().try_acquire_owned().unwrap();
        let (started_tx, started_rx) = oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let task = tokio::spawn(import_work(permit, move || {
            let _ = started_tx.send(());
            release_rx.recv().unwrap();
            Ok(())
        }));
        started_rx.await.unwrap();
        let waited = tokio::time::timeout(Duration::from_millis(5), async {
            while !task.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(waited.is_err());
        task.abort();
        assert!(matches!(task.await, Err(error) if error.is_cancelled()));
        assert!(slots.clone().try_acquire_owned().is_err());
        release_tx.send(()).unwrap();
        assert!(
            tokio::time::timeout(Duration::from_secs(2), slots.acquire())
                .await
                .is_ok()
        );
    }
}

pub(super) fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &'static str,
) -> Result<&'a str, Api> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .and_then(|value| value.to_str().ok())
        .ok_or(Api(Error::Invalid))?;
    if values.next().is_some() {
        return Err(Api(Error::Invalid));
    }
    Ok(value)
}

pub(super) fn key(headers: &HeaderMap) -> Result<Uuid, Api> {
    Uuid::parse_str(single_header(headers, "idempotency-key")?).map_err(|_| Api(Error::Invalid))
}

async fn empty_command(request: Request) -> Result<Uuid, Api> {
    let id = key(request.headers())?;
    to_bytes(request.into_body(), 0)
        .await
        .map_err(|_| Api(Error::Invalid))?;
    Ok(id)
}

// Let the proxy finish writing a rejected upload before sending 413 when possible.
// Stay inside the handler so cancellation and the route timeout also stop the drain.
async fn discard_rejected_upload(mut body: Body) {
    let mut remaining = MAX_FILE_BYTES + 1;
    loop {
        // Bound each poll batch even for a stream of immediately ready empty frames.
        for _ in 0..64 {
            let Some(Ok(frame)) = body.frame().await else {
                return;
            };
            if let Some(data) = frame.data_ref() {
                // Frames are indivisible. Never request another after reaching the cap.
                remaining = remaining.saturating_sub(data.len());
                if remaining == 0 {
                    return;
                }
            }
        }
        tokio::task::yield_now().await;
    }
}

async fn preview(State(state): State<Identity>, context: Context, request: Request) -> Reply {
    let access = context.access(&state)?;
    state
        .store
        .principal(&access)
        .await?
        .user
        .require(Permission::EditData)?;
    if single_header(request.headers(), "content-type")? != "application/octet-stream" {
        return Err(Api(Error::Invalid));
    }
    let encoded = single_header(request.headers(), "x-filename")?;
    if encoded.len() > 2160 {
        return Err(Api(Error::Invalid));
    }
    let name = percent_decode_str(encoded)
        .decode_utf8()
        .map_err(|_| Api(Error::Invalid))?
        .into_owned();
    if name.chars().count() > 180
        || !name.to_ascii_lowercase().ends_with(".csv")
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
    {
        return Err(Api(Error::Invalid));
    }
    let slot = import_slot(&state)?;
    let oversized = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|size| size > MAX_FILE_BYTES as u64);
    let body = request.into_body();
    let bytes = if oversized {
        discard_rejected_upload(body).await;
        None
    } else {
        // Missing or smaller Content-Length never exempts the stream from the limit.
        to_bytes(body, MAX_FILE_BYTES).await.ok()
    };
    let Some(bytes) = bytes else {
        return Ok((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(Code {
                code: "file_too_large",
            }),
        )
            .into_response());
    };
    let (bytes, parsed, _slot) = prepare(bytes, slot).await?;
    let result = state
        .store
        .save_preview(&access, &name, &bytes, &parsed)
        .await?;
    Ok((StatusCode::CREATED, Json(result)).into_response())
}

async fn confirm(
    State(state): State<Identity>,
    context: Context,
    id: Result<Path<Uuid>, PathRejection>,
    request: Request,
) -> Reply {
    let Path(id) = id.map_err(|_| Api(Error::Invalid))?;
    let key = empty_command(request).await?;
    let access = context.access(&state)?;
    let slot = import_slot(&state)?;
    let (prepared, slot) = match state.store.preview_source(&access, id, key).await? {
        Some(source) => {
            let (_, parsed, slot) = prepare(source.content.into(), slot).await?;
            if parsed.result_sha != source.result_sha {
                return Err(Api(Error::Conflict));
            }
            (Some(parsed), slot)
        }
        None => (None, slot),
    };

    // Both paths retain admission. At most one other admitted request can wait
    // here, without a connection. Dropping this future cancels the FIFO wait.
    let queued = Instant::now();
    let writer = state.import_writer.clone().lock_owned().await;
    tracing::info!(
        queue_wait_ms = queued.elapsed().as_millis() as u64,
        "bank import admitted to write"
    );

    // The request owns the cancellation signal. The transaction owns both
    // permits through rollback or an already-started commit, even on HTTP timeout.
    let (cancelled, request_alive) = tokio::sync::oneshot::channel();
    let operation = async move {
        let _permits = (slot, writer);
        let access = context.access(&state)?;
        state
            .store
            .confirm_import(&access, id, key, prepared.as_ref(), cancelled)
            .await
            .map_err(Api)
    };
    let operation = holotes_postgres::baseline::REQUEST
        .with(|window| holotes_postgres::baseline::REQUEST.scope(window.clone(), operation));
    let write = tokio::spawn(operation.in_current_span());
    let result = write.await.map_err(|_| Api(Error::Unavailable))??;
    drop(request_alive);
    Ok(Json(result).into_response())
}

#[derive(Deserialize)]
struct Filters {
    page: Option<i64>,
    size: Option<i64>,
    start: Option<String>,
    end: Option<String>,
}

impl Filters {
    fn page(&self) -> Page {
        Page {
            index: self.page.unwrap_or(1),
            size: self.size.unwrap_or(50),
        }
    }
}

async fn transactions(
    State(state): State<Identity>,
    context: Context,
    query: Result<Query<Filters>, QueryRejection>,
) -> Reply {
    list(&state, &context, query, None).await
}

async fn batch_rows(
    State(state): State<Identity>,
    context: Context,
    id: Result<Path<Uuid>, PathRejection>,
    query: Result<Query<Filters>, QueryRejection>,
) -> Reply {
    let Path(id) = id.map_err(|_| Api(Error::Invalid))?;
    list(&state, &context, query, Some(id)).await
}

async fn list(
    state: &Identity,
    context: &Context,
    query: Result<Query<Filters>, QueryRejection>,
    batch: Option<Uuid>,
) -> Reply {
    let Query(filters) = query.map_err(|_| Api(Error::Invalid))?;
    let result = state
        .store
        .bank_transactions(
            &context.access(state)?,
            filters.page(),
            filters.start.as_deref(),
            filters.end.as_deref(),
            batch,
        )
        .await?;
    Ok(Json(result).into_response())
}

async fn batches(
    State(state): State<Identity>,
    context: Context,
    query: Result<Query<Filters>, QueryRejection>,
) -> Reply {
    let Query(filters) = query.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .bank_batches(&context.access(&state)?, filters.page())
            .await?,
    )
    .into_response())
}

async fn batch(
    State(state): State<Identity>,
    context: Context,
    id: Result<Path<Uuid>, PathRejection>,
) -> Reply {
    let Path(id) = id.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(state.store.bank_batch(&context.access(&state)?, id).await?).into_response())
}

async fn original(
    State(state): State<Identity>,
    context: Context,
    id: Result<Path<Uuid>, PathRejection>,
) -> Reply {
    let Path(id) = id.map_err(|_| Api(Error::Invalid))?;
    let _slot = import_slot(&state)?;
    let (name, bytes) = state
        .store
        .bank_original(&context.access(&state)?, id)
        .await?;
    let disposition = format!(
        "attachment; filename=\"statement.csv\"; filename*=UTF-8''{}",
        utf8_percent_encode(&name, NON_ALPHANUMERIC)
    );
    let mut response = bytes.into_response();
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition).map_err(|_| Api(Error::Unavailable))?,
    );
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

async fn delete_batch(
    State(state): State<Identity>,
    context: Context,
    id: Result<Path<Uuid>, PathRejection>,
    request: Request,
) -> Reply {
    let Path(id) = id.map_err(|_| Api(Error::Invalid))?;
    remove(&state, &context, request, Removal::Batch(id)).await
}

async fn delete_unlinked(
    State(state): State<Identity>,
    context: Context,
    request: Request,
) -> Reply {
    remove(&state, &context, request, Removal::Unlinked).await
}

async fn clear_bank(State(state): State<Identity>, context: Context, request: Request) -> Reply {
    let expected = super::expected_session(request.headers())?;
    let key = key(request.headers())?;
    let bytes = to_bytes(request.into_body(), 1024)
        .await
        .map_err(|_| Api(Error::Invalid))?;
    let input = if bytes.is_empty() {
        None
    } else {
        Some(
            serde_json::from_slice::<holotes_application::banking::ClearBankParametersV1>(&bytes)
                .map_err(|_| Api(Error::Invalid))?,
        )
    };
    match state
        .store
        .enqueue_clear_bank(
            &context.access(&state)?,
            expected,
            key,
            input.as_ref().map(|v| v.import_revision.as_str()),
        )
        .await?
    {
        holotes_postgres::clear_jobs::ClearAdmission::Receipt(value) => {
            Ok(Json(value).into_response())
        }
        holotes_postgres::clear_jobs::ClearAdmission::Job(id) => {
            let location = format!("/api/v1/transactions/clear-jobs/{id}");
            Ok((
                StatusCode::ACCEPTED,
                [(header::LOCATION, location)],
                Json(serde_json::json!({"id":id})),
            )
                .into_response())
        }
    }
}

async fn clear_scope(State(state): State<Identity>, context: Context, headers: HeaderMap) -> Reply {
    Ok(Json(
        state
            .store
            .clear_scope(&context.access(&state)?, super::expected_session(&headers)?)
            .await?,
    )
    .into_response())
}

async fn clear_job_status(
    State(state): State<Identity>,
    context: Context,
    id: Result<Path<Uuid>, PathRejection>,
    headers: HeaderMap,
) -> Reply {
    let Path(id) = id.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .clear_job_status(
                &context.access(&state)?,
                super::expected_session(&headers)?,
                id,
            )
            .await?,
    )
    .into_response())
}

async fn remove(state: &Identity, context: &Context, request: Request, command: Removal) -> Reply {
    Ok(Json(
        state
            .store
            .remove_bank_data(
                &context.access(state)?,
                command,
                empty_command(request).await?,
            )
            .await?,
    )
    .into_response())
}
