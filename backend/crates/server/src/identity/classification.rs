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
use holotes_application::{classification::ManualClassification, identity::Error};
use holotes_postgres::classification::QueueFilters;
use serde::Deserialize;

pub(super) fn routes() -> Router<Identity> {
    Router::new()
        .route("/categories", get(categories).post(create_category))
        .route("/classifications", get(queue))
        .route("/classifications/{id}", axum::routing::put(save))
}

#[derive(Deserialize)]
struct NewCategory {
    report_kind: String,
    name: String,
}

async fn create_category(
    State(state): State<Identity>,
    context: Context,
    headers: axum::http::HeaderMap,
    Input(input): Input<NewCategory>,
) -> Reply {
    let category = state
        .store
        .create_category(
            &context.access(&state)?,
            &input.report_kind,
            &input.name,
            super::banking::key(&headers)?,
        )
        .await?;
    Ok((axum::http::StatusCode::CREATED, Json(category)).into_response())
}

async fn categories(State(state): State<Identity>, context: Context) -> Reply {
    Ok(Json(state.store.categories(&context.access(&state)?).await?).into_response())
}

#[derive(Deserialize)]
struct Filters {
    page: Option<i64>,
    size: Option<i64>,
    pending_only: Option<bool>,
    start: Option<String>,
    end: Option<String>,
    direction: Option<String>,
}

async fn queue(
    State(state): State<Identity>,
    context: Context,
    query: Result<Query<Filters>, QueryRejection>,
) -> Reply {
    let Query(filters) = query.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .classification_queue(
                &context.access(&state)?,
                QueueFilters {
                    page: filters.page.unwrap_or(1),
                    size: filters.size.unwrap_or(50),
                    pending_only: filters.pending_only.unwrap_or(true),
                    start: filters.start.as_deref(),
                    end: filters.end.as_deref(),
                    direction: filters.direction.as_deref(),
                },
            )
            .await?,
    )
    .into_response())
}

async fn save(
    State(state): State<Identity>,
    context: Context,
    path: Result<Path<i64>, PathRejection>,
    headers: axum::http::HeaderMap,
    Input(input): Input<ManualClassification>,
) -> Reply {
    let Path(id) = path.map_err(|_| Api(Error::Invalid))?;
    Ok(Json(
        state
            .store
            .save_classification(
                &context.access(&state)?,
                id,
                &input,
                super::banking::key(&headers)?,
            )
            .await?,
    )
    .into_response())
}
