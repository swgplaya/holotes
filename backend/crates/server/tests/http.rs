// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    routing::get,
};
use holotes_application::{ReadinessError, ReadinessProbe, ReadinessResult, Version};
use holotes_postgres::{DatabaseConfig, DatabaseRole, DatabaseTls, PostgresReadiness};
use holotes_server::{config::HttpConfig, internal_router, public_router, serve};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Notify, oneshot},
};
use tower::ServiceExt;

struct Probe(ReadinessResult);
impl ReadinessProbe for Probe {
    fn check(&self) -> Pin<Box<dyn Future<Output = ReadinessResult> + Send + '_>> {
        Box::pin(async { self.0 })
    }
}

fn settings() -> HttpConfig {
    HttpConfig {
        public: "127.0.0.1:8080".parse().unwrap(),
        internal: None,
        max_body_bytes: 128,
        request_timeout: Duration::from_secs(1),
        readiness_timeout: Duration::from_millis(100),
        shutdown_timeout: Duration::from_secs(2),
    }
}

fn request(path: &str) -> Request<Body> {
    Request::builder().uri(path).body(Body::empty()).unwrap()
}

#[tokio::test]
async fn liveness_is_independent_and_request_id_is_server_generated() {
    let router = public_router(
        &settings(),
        Arc::new(Probe(Err(ReadinessError::DatabaseUnavailable))),
    );
    let mut request = request("/health/live");
    request
        .headers_mut()
        .insert("x-request-id", "untrusted".parse().unwrap());
    let response = router.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["x-request-id"].as_bytes().len(), 32);
}

#[tokio::test]
async fn ready_and_internal_routes() {
    let router = public_router(&settings(), Arc::new(Probe(Ok(Version(1)))));
    assert_eq!(
        router
            .clone()
            .oneshot(request("/health/ready"))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    for app in [router, internal_router(&settings())] {
        assert_eq!(
            app.oneshot(request("/internal/telegram"))
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }
}

#[tokio::test]
async fn unavailable_database_is_reported_without_details() {
    // Own the port but do not answer; this cannot connect to another database.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = DatabaseConfig {
        host: "127.0.0.1".into(),
        port: listener.local_addr().unwrap().port(),
        database: "holotes_foundation_test".into(),
        password: "synthetic".into(),
        tls: DatabaseTls::Disabled,
        max_connections: 1,
        acquire_timeout: Duration::from_secs(2),
        statement_timeout: Duration::from_secs(2),
    };
    let router = public_router(
        &settings(),
        Arc::new(PostgresReadiness {
            pool: config.pool(DatabaseRole::Runtime),
            timeout: Duration::from_millis(100),
        }),
    );
    let response = router.oneshot(request("/health/ready")).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        to_bytes(response.into_body(), 128).await.unwrap().as_ref(),
        br#"{"code":"database_unavailable"}"#
    );
}

#[tokio::test]
async fn oversized_requests_are_rejected_with_request_id() {
    let router = public_router(&settings(), Arc::new(Probe(Ok(Version(1)))));
    let mut request = request("/health/live");
    request
        .headers_mut()
        .insert("content-length", "129".parse().unwrap());
    let response = router.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(response.headers().contains_key("x-request-id"));
}

struct PendingProbe;
impl ReadinessProbe for PendingProbe {
    fn check(&self) -> Pin<Box<dyn Future<Output = ReadinessResult> + Send + '_>> {
        Box::pin(std::future::pending())
    }
}

#[tokio::test]
async fn request_timeout_is_bounded() {
    let mut config = settings();
    config.request_timeout = Duration::from_millis(30);
    let response = public_router(&config, Arc::new(PendingProbe))
        .oneshot(request("/health/ready"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
    assert!(response.headers().contains_key("x-request-id"));
}

#[tokio::test]
async fn graceful_shutdown_drains_a_live_request() {
    tokio::time::timeout(Duration::from_secs(8), async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let handler = {
            let (entered, release) = (entered.clone(), release.clone());
            move || async move {
                entered.notify_one();
                release.notified().await;
                "drained"
            }
        };
        let (stop, signal) = oneshot::channel();
        let server = tokio::spawn(serve(
            listener,
            None,
            Router::new().route("/", get(handler)),
            Router::new(),
            async {
                let _ = signal.await;
            },
            settings().shutdown_timeout,
        ));

        let mut client = TcpStream::connect(address).await.unwrap();
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        entered.notified().await;
        stop.send(()).unwrap();
        // Windows refusal can take longer than the entire polling budget.
        // A stopped listener must no longer complete a new handshake promptly.
        tokio::time::timeout(Duration::from_secs(1), async {
            while matches!(
                tokio::time::timeout(Duration::from_millis(100), TcpStream::connect(address)).await,
                Ok(Ok(_))
            ) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(!server.is_finished());
        release.notify_one();
        let mut body = Vec::new();
        client.read_to_end(&mut body).await.unwrap();
        assert!(body.ends_with(b"drained"));
        server.await.unwrap().unwrap();
    })
    .await
    .unwrap();
}
