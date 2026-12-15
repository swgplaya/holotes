// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use super::{Api, Context, Identity, Input, Reply};
use axum::{
    Json, Router,
    extract::{
        Path, Query, State,
        rejection::{PathRejection, QueryRejection},
    },
    response::IntoResponse,
    routing::get,
};
use holotes_application::{identity::Error, rules::RuleInput};
use serde::Deserialize;
use std::error::Error as StdError;

pub(super) fn routes() -> Router<Identity> {
    Router::new()
        .route("/rules", get(list).post(create))
        .route("/rules/config", get(export_config))
        .route("/rules/apply", axum::routing::post(apply))
        .route("/rules/jobs/{id}", get(job_status))
        .route("/rules/{id}", axum::routing::put(update).delete(remove))
}

async fn export_config(State(state): State<Identity>, context: Context) -> Reply {
    let value = state
        .store
        .export_rule_config(&context.access(&state)?)
        .await?;
    Ok((
        [(
            axum::http::header::CONTENT_DISPOSITION,
            "attachment; filename=\"holotes-rules.json\"",
        )],
        Json(value),
    )
        .into_response())
}

pub(super) fn config_routes() -> Router<Identity> {
    let routes = Router::new()
        .route(
            "/rules/config/previews",
            axum::routing::post(preview_config),
        )
        .route(
            "/rules/config/previews/{id}/confirm",
            axum::routing::post(confirm_config),
        )
        .layer(tower_http::limit::RequestBodyLimitLayer::new(1_048_576));
    #[cfg(feature = "baseline-x100")]
    let routes = routes.layer(axum::middleware::from_fn(crate::baseline::config));
    #[cfg(not(feature = "baseline-x100"))]
    let routes = routes.layer(tower_http::timeout::TimeoutLayer::with_status_code(
        axum::http::StatusCode::GATEWAY_TIMEOUT,
        std::time::Duration::from_secs(8),
    ));
    routes
}

async fn preview_config(
    State(state): State<Identity>,
    context: Context,
    request: axum::extract::Request,
) -> Reply {
    let permit = state
        .import_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| Api(Error::BankCapacity))?;
    let bytes = match axum::body::to_bytes(request.into_body(), 1_048_576).await {
        Ok(bytes) => bytes,
        Err(error) => {
            let mut source = StdError::source(&error);
            while let Some(cause) = source {
                if cause.is::<http_body_util::LengthLimitError>() {
                    return Ok((
                        axum::http::StatusCode::PAYLOAD_TOO_LARGE,
                        Json(serde_json::json!({"code":"payload_too_large"})),
                    )
                        .into_response());
                }
                source = cause.source();
            }
            return Err(Api(Error::Invalid));
        }
    };
    let (config, hash, _permit) = tokio::task::spawn_blocking(move || {
        let config = holotes_application::rules::decode_legacy_config(&bytes).map_err(Api)?;
        let hash = holotes_application::banking::sha256(&bytes);
        Ok::<_, Api>((config, hash, permit))
    })
    .await
    .map_err(|_| Api(Error::Unavailable))??;
    Ok((
        axum::http::StatusCode::CREATED,
        Json(
            state
                .store
                .preview_rule_config(&context.access(&state)?, config, &hash)
                .await?,
        ),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportMode {
    mode: String,
}

async fn confirm_config(
    State(state): State<Identity>,
    context: Context,
    path: Result<Path<uuid::Uuid>, PathRejection>,
    headers: axum::http::HeaderMap,
    Input(input): Input<ImportMode>,
) -> Reply {
    let Path(id) = path.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .confirm_rule_config(
                &context.access(&state)?,
                id,
                &input.mode,
                super::banking::key(&headers)?,
            )
            .await?,
    )
    .into_response())
}

async fn apply(
    State(state): State<Identity>,
    context: Context,
    headers: axum::http::HeaderMap,
    Input(input): Input<serde_json::Value>,
) -> Reply {
    let id = state
        .store
        .enqueue_rule_job(
            &context.access(&state)?,
            super::expected_session(&headers)?,
            super::banking::key(&headers)?,
            input,
        )
        .await?;
    Ok((
        axum::http::StatusCode::ACCEPTED,
        Json(serde_json::json!({"id":id})),
    )
        .into_response())
}

async fn job_status(
    State(state): State<Identity>,
    context: Context,
    path: Result<Path<uuid::Uuid>, PathRejection>,
    headers: axum::http::HeaderMap,
) -> Reply {
    let Path(id) = path.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .rule_job_status(
                &context.access(&state)?,
                super::expected_session(&headers)?,
                id,
            )
            .await?,
    )
    .into_response())
}

async fn list(State(state): State<Identity>, context: Context) -> Reply {
    Ok(Json(state.store.list_rules(&context.access(&state)?).await?).into_response())
}

async fn create(
    State(state): State<Identity>,
    context: Context,
    headers: axum::http::HeaderMap,
    Input(input): Input<RuleInput>,
) -> Reply {
    Ok((
        axum::http::StatusCode::CREATED,
        Json(
            state
                .store
                .save_rule(
                    &context.access(&state)?,
                    None,
                    None,
                    &input,
                    super::banking::key(&headers)?,
                )
                .await?,
        ),
    )
        .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    version: i64,
    rule: RuleInput,
}

async fn update(
    State(state): State<Identity>,
    context: Context,
    path: Result<Path<i64>, PathRejection>,
    headers: axum::http::HeaderMap,
    Input(input): Input<Change>,
) -> Reply {
    let Path(id) = path.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .save_rule(
                &context.access(&state)?,
                Some(id),
                Some(input.version),
                &input.rule,
                super::banking::key(&headers)?,
            )
            .await?,
    )
    .into_response())
}

#[derive(Deserialize)]
struct DeleteVersion {
    version: i64,
}

async fn remove(
    State(state): State<Identity>,
    context: Context,
    path: Result<Path<i64>, PathRejection>,
    query: Result<Query<DeleteVersion>, QueryRejection>,
    headers: axum::http::HeaderMap,
) -> Reply {
    let Path(id) = path.map_err(|_| Api(Error::Invalid))?;
    let Query(query) = query.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .delete_rule(
                &context.access(&state)?,
                id,
                query.version,
                super::banking::key(&headers)?,
            )
            .await?,
    )
    .into_response())
}
