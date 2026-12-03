// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use holotes_postgres::{DatabaseConfig, DatabaseRole, DatabaseTls, PostgresReadiness, migrate};
use holotes_server::{config::HttpConfig, public_router};
use std::{sync::Arc, time::Duration};
use tower::ServiceExt;

#[path = "support/identity.rs"]
mod identity;

#[tokio::test]
#[ignore = "requires a freshly bootstrapped disposable loopback PostgreSQL cluster"]
async fn postgres_foundation() {
    let port: u16 = std::env::var("HOLOTES_TEST_DB_PORT")
        .expect("explicit test port")
        .parse()
        .unwrap();
    let database = |role: DatabaseRole| DatabaseConfig {
        host: "127.0.0.1".into(),
        port,
        database: "holotes_foundation_test".into(),
        password: std::env::var(match role {
            DatabaseRole::Runtime => "HOLOTES_DB_RUNTIME_PASSWORD",
            DatabaseRole::Migrator => "HOLOTES_DB_MIGRATOR_PASSWORD",
        })
        .expect("disposable test password"),
        tls: DatabaseTls::Disabled,
        max_connections: 2,
        acquire_timeout: Duration::from_secs(2),
        statement_timeout: Duration::from_secs(2),
    };
    let config = HttpConfig {
        public: "127.0.0.1:8080".parse().unwrap(),
        internal: None,
        max_body_bytes: 4096,
        request_timeout: Duration::from_secs(8),
        readiness_timeout: Duration::from_secs(3),
        shutdown_timeout: Duration::from_secs(1),
    };
    let runtime = database(DatabaseRole::Runtime).pool(DatabaseRole::Runtime);
    let migration = database(DatabaseRole::Migrator).pool(DatabaseRole::Migrator);
    let router = public_router(
        &config,
        Arc::new(PostgresReadiness {
            pool: runtime.clone(),
            timeout: config.readiness_timeout,
        }),
    );
    let response = |path| {
        router
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
    };
    assert_eq!(
        response("/health/live").await.unwrap().status(),
        StatusCode::OK
    );
    let before = response("/health/ready").await.unwrap();
    assert_eq!(before.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = axum::body::to_bytes(before.into_body(), 128).await.unwrap();
    assert_eq!(body.as_ref(), br#"{"code":"schema_incompatible"}"#);

    let up_to_identity = sqlx::migrate!("../postgres/migrations");
    up_to_identity
        .run_to(2, &migration)
        .await
        .expect("create Identity v2");
    sqlx::query("INSERT INTO holotes.audit_events(action) VALUES ('login_failed')")
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    migrate(&migration).await.expect("upgrade Identity");
    let preserved: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.audit_events WHERE action='login_failed' AND bank_batch_id IS NULL")
        .fetch_one(&migration).await.unwrap();
    assert_eq!(preserved, 1);
    migrate(&migration).await.expect("idempotent repeat");
    let ready = response("/health/ready").await.unwrap();
    assert_eq!(ready.status(), StatusCode::OK);
    assert!(ready.headers().contains_key("x-request-id"));
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes._sqlx_migrations")
        .fetch_one(&runtime)
        .await
        .unwrap();
    assert_eq!(count, 3);
    let version: String = sqlx::query_scalar("SHOW server_version")
        .fetch_one(&runtime)
        .await
        .unwrap();
    println!("test PostgreSQL: {version}");

    for sql in [
        "CREATE ROLE forbidden",
        "CREATE SCHEMA forbidden",
        "CREATE TEMP TABLE forbidden(value int)",
        "CREATE TABLE holotes.forbidden(value int)",
        "CREATE TABLE public.forbidden(value int)",
        "UPDATE holotes.system_metadata SET schema_version = 2",
        "DELETE FROM holotes._sqlx_migrations",
        "SET ROLE holotes_migrator",
        "UPDATE holotes.audit_events SET action='logout'",
        "DELETE FROM holotes.audit_events",
        "DELETE FROM holotes.original_files",
        "UPDATE holotes.original_files SET content=''::bytea",
        "DELETE FROM holotes.command_receipts",
        "UPDATE holotes.bank_transactions SET amount_minor=0",
        "TRUNCATE holotes.audit_events",
        "UPDATE holotes.users SET login='renamed'",
        "DELETE FROM holotes.users",
        "UPDATE holotes.sessions SET token_hash=decode(repeat('00',32),'hex')",
        "DELETE FROM holotes.sessions",
        "INSERT INTO holotes.company_settings(name,time_zone) VALUES ('Test','Europe/Moscow')",
    ] {
        let error = sqlx::query(sql)
            .execute(&runtime)
            .await
            .expect_err("runtime must be denied");
        assert_eq!(
            error
                .as_database_error()
                .and_then(|error| error.code())
                .as_deref(),
            Some("42501"),
            "{sql}"
        );
    }
    sqlx::query("UPDATE holotes.system_metadata SET schema_version = 99")
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    sqlx::query("UPDATE holotes.system_metadata SET schema_version = 3")
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("UPDATE holotes._sqlx_migrations SET checksum = decode('ff', 'hex')")
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    let concurrent_migration = database(DatabaseRole::Migrator).pool(DatabaseRole::Migrator);
    identity::exercise(&config, runtime, migration, concurrent_migration).await;
}
