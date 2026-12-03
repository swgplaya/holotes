// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use super::{Api, Code, Context, Identity, Reply};
use axum::{
    Json, Router,
    body::to_bytes,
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
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tokio::sync::OwnedSemaphorePermit;
use tracing::Span;
use uuid::Uuid;

pub(super) fn write_routes() -> Router<Identity> {
    Router::new()
        .route("/imports/previews", post(preview))
        .route("/imports/previews/{id}/confirm", post(confirm))
        .layer(tower_http::timeout::TimeoutLayer::with_status_code(
            StatusCode::GATEWAY_TIMEOUT,
            Duration::from_secs(90),
        ))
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

fn single_header<'a>(headers: &'a HeaderMap, name: &'static str) -> Result<&'a str, Api> {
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

fn key(headers: &HeaderMap) -> Result<Uuid, Api> {
    Uuid::parse_str(single_header(headers, "idempotency-key")?).map_err(|_| Api(Error::Invalid))
}

async fn empty_command(request: Request) -> Result<Uuid, Api> {
    let id = key(request.headers())?;
    to_bytes(request.into_body(), 0)
        .await
        .map_err(|_| Api(Error::Invalid))?;
    Ok(id)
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
    if request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|size| size > MAX_FILE_BYTES)
    {
        return Ok((
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(Code {
                code: "file_too_large",
            }),
        )
            .into_response());
    }
    let Ok(bytes) = to_bytes(request.into_body(), MAX_FILE_BYTES).await else {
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
    let Some(source) = state.store.preview_source(&access, id, key).await? else {
        return Ok(Json(state.store.confirm_import(&access, id, key, None).await?).into_response());
    };
    let (_, parsed, _slot) = prepare(source.content.into(), slot).await?;
    if parsed.result_sha != source.result_sha {
        return Err(Api(Error::Conflict));
    }
    Ok(Json(
        state
            .store
            .confirm_import(&access, id, key, Some(&parsed))
            .await?,
    )
    .into_response())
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
    remove(&state, &context, request, Removal::All).await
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
