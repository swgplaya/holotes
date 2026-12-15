// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

#[cfg(feature = "baseline-x100")]
pub mod baseline;
pub mod config;
pub mod identity;
pub mod password;

use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use config::HttpConfig;
use holotes_application::{ReadinessError, ReadinessProbe};
use serde::Serialize;
use std::{future::Future, io, sync::Arc, time::Instant};
use tokio::{net::TcpListener, sync::watch};
use tower_http::{limit::RequestBodyLimitLayer, timeout::TimeoutLayer};
use tracing::Instrument;

#[derive(Serialize)]
struct Payload {
    status: &'static str,
}

async fn live() -> Json<Payload> {
    Json(Payload { status: "live" })
}

async fn ready(State(probe): State<Arc<dyn ReadinessProbe>>) -> Result<Json<Payload>, ApiError> {
    probe.check().await.map_err(ApiError::from)?;
    Ok(Json(Payload { status: "ready" }))
}

enum ApiError {
    NotFound,
    DatabaseUnavailable,
    SchemaIncompatible,
}

impl From<ReadinessError> for ApiError {
    fn from(error: ReadinessError) -> Self {
        match error {
            ReadinessError::DatabaseUnavailable => Self::DatabaseUnavailable,
            ReadinessError::SchemaIncompatible => Self::SchemaIncompatible,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        #[derive(Serialize)]
        struct ErrorBody {
            code: &'static str,
        }
        let (status, code) = match self {
            Self::NotFound => (StatusCode::NOT_FOUND, "not_found"),
            Self::DatabaseUnavailable => (StatusCode::SERVICE_UNAVAILABLE, "database_unavailable"),
            Self::SchemaIncompatible => (StatusCode::SERVICE_UNAVAILABLE, "schema_incompatible"),
        };
        (status, Json(ErrorBody { code })).into_response()
    }
}

pub fn public_router(config: &HttpConfig, probe: Arc<dyn ReadinessProbe>) -> Router {
    protect(health_router(probe), config)
}

pub fn product_router(
    config: &HttpConfig,
    probe: Arc<dyn ReadinessProbe>,
    identity: identity::Identity,
) -> Router {
    bounded(health_router(probe), config)
        .nest("/api/v1", identity::routes(identity, config))
        .route("/backend-build-info.json", get(backend_build_info))
        .route("/backend-source.tar.gz", get(backend_source))
        .layer(middleware::from_fn(request_id))
}

async fn backend_build_info() -> Response {
    source_artifact("backend-build-info.json", "application/json").await
}

async fn backend_source() -> Response {
    source_artifact("holotes-corresponding-source.tar.gz", "application/gzip").await
}

async fn source_artifact(name: &str, media_type: &'static str) -> Response {
    let path = std::path::Path::new("/usr/share/doc/holotes").join(name);
    match tokio::fs::read(path).await {
        Ok(bytes) => (
            [
                ("content-type", media_type),
                ("cache-control", "no-store"),
                ("x-content-type-options", "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

fn health_router(probe: Arc<dyn ReadinessProbe>) -> Router {
    Router::new()
        .route("/health/live", get(live))
        .route("/health/ready", get(ready))
        .fallback(|| async { ApiError::NotFound })
        .with_state(probe)
}

pub fn internal_router(config: &HttpConfig) -> Router {
    protect(
        Router::new().fallback(|| async { ApiError::NotFound }),
        config,
    )
}

fn protect(router: Router, config: &HttpConfig) -> Router {
    bounded(router, config).layer(middleware::from_fn(request_id))
}

fn bounded(router: Router, config: &HttpConfig) -> Router {
    router
        .layer(RequestBodyLimitLayer::new(config.max_body_bytes))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::GATEWAY_TIMEOUT,
            config.request_timeout,
        ))
}

async fn request_id(mut request: Request, next: Next) -> Response {
    let id = uuid::Uuid::new_v4().simple();
    let header = HeaderValue::from_str(&id.to_string()).expect("hex UUID is a valid header");
    request.headers_mut().insert("x-request-id", header.clone());
    let api = request.uri().path().starts_with("/api/");
    let start = Instant::now();
    // Log only server-controlled fields. Paths, headers, bodies and DB options are excluded.
    let mut response = async move {
        let response = next.run(request).await;
        tracing::info!(
            status = response.status().as_u16(),
            elapsed_ms = start.elapsed().as_millis() as u64,
            "http response"
        );
        response
    }
    .instrument(tracing::info_span!("http_request", request_id = %id))
    .await;
    response.headers_mut().insert("x-request-id", header);
    if api {
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        );
    }
    response
}

pub async fn serve(
    public: TcpListener,
    private: Option<TcpListener>,
    routes: Router,
    private_routes: Router,
    shutdown: impl Future<Output = ()>,
    grace: std::time::Duration,
) -> io::Result<()> {
    let (stop, public_stop) = watch::channel(false);
    let private_stop = stop.subscribe();
    let listeners = async move {
        let external = async {
            axum::serve(public, routes)
                .with_graceful_shutdown(wait_stop(public_stop))
                .await
        };
        let internal = async {
            if let Some(listener) = private {
                axum::serve(listener, private_routes)
                    .with_graceful_shutdown(wait_stop(private_stop))
                    .await?;
            }
            Ok(())
        };
        tokio::try_join!(external, internal).map(|_| ())
    };
    tokio::pin!(listeners);
    tokio::select! {
        result = &mut listeners => result,
        () = shutdown => {
            stop.send_replace(true);
            tokio::time::timeout(grace, &mut listeners).await
                .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "shutdown deadline elapsed"))?
        }
    }
}

async fn wait_stop(mut stop: watch::Receiver<bool>) {
    let _ = stop.wait_for(|requested| *requested).await;
}
