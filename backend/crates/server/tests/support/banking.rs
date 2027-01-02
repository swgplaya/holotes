// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use super::{
    Body, ORIGIN, PASSWORD, Pool, Request, Router, ServiceExt, StatusCode, create, expected, get,
    modify, proof, sign_in, to_bytes,
};
use serde_json::{Value, json};
use std::time::Instant;
use uuid::Uuid;

#[path = "bulk_import.rs"]
mod bulk_import;

#[path = "import_size.rs"]
mod import_size;

const DEMO: &[u8] = include_bytes!("../../../../../demo_data/tbank_demo_statement.csv");
const HEADER: &str =
    "Номер счета;Дебет/Кредит;Дата проведения;Сумма в валюте счета;Валюта счета;Описание операции";

async fn request(
    router: &Router,
    actor: &str,
    method: &str,
    path: &str,
    key: Option<Uuid>,
    payload: Vec<u8>,
) -> (StatusCode, Value) {
    let (_, csrf) = proof(router, actor).await;
    let mut request = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"))
        .header("cookie", actor)
        .header("x-csrf-token", csrf)
        .header("origin", ORIGIN)
        .header("content-type", "application/octet-stream")
        .header("x-filename", "synthetic.csv");
    if let Some(key) = key {
        request = request.header("idempotency-key", key.to_string());
    }
    let response = router
        .clone()
        .oneshot(request.body(Body::from(payload)).unwrap())
        .await
        .unwrap();
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn request_with_content_length(
    router: &Router,
    actor: &str,
    path: &str,
    payload: Vec<u8>,
) -> axum::response::Response {
    let (_, csrf) = proof(router, actor).await;
    let length = payload.len();
    let request = Request::builder()
        .method("POST")
        .uri(format!("/api/v1{path}"))
        .header("cookie", actor)
        .header("x-csrf-token", csrf)
        .header("origin", ORIGIN)
        .header("content-type", "application/octet-stream")
        .header("content-length", length)
        .body(Body::from(payload))
        .unwrap();
    router.clone().oneshot(request).await.unwrap()
}

async fn rule_import_state(db: &Pool) -> (Vec<Uuid>, Vec<Value>, i64, i64) {
    sqlx::query_as(
        "SELECT ARRAY(SELECT id FROM holotes.rule_config_previews ORDER BY id),
                ARRAY(SELECT to_jsonb(r) FROM holotes.classification_rules r ORDER BY id),
                (SELECT count(*) FROM holotes.audit_events WHERE action='rules_imported'),
                (SELECT count(*) FROM holotes.command_receipts WHERE operation='import_rules')",
    )
    .fetch_one(db)
    .await
    .unwrap()
}

async fn preview(router: &Router, actor: &str, data: &[u8]) -> Value {
    let (status, preview) = request(
        router,
        actor,
        "POST",
        "/imports/previews",
        None,
        data.to_vec(),
    )
    .await;
    assert_eq!(status, 201, "{preview}");
    preview
}

async fn confirm(router: &Router, actor: &str, preview: &Value, key: Uuid) -> (StatusCode, Value) {
    request(
        router,
        actor,
        "POST",
        &format!(
            "/imports/previews/{}/confirm",
            preview["id"].as_str().unwrap()
        ),
        Some(key),
        vec![],
    )
    .await
}

async fn remove(router: &Router, actor: &str, path: &str, key: Uuid) -> (StatusCode, Value) {
    request(router, actor, "DELETE", path, Some(key), vec![]).await
}

async fn count(migration: &Pool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM holotes.bank_transactions")
        .fetch_one(migration)
        .await
        .unwrap()
}

async fn classify_with_key(
    router: &Router,
    actor: &str,
    path: &str,
    input: &Value,
    key: Uuid,
) -> (StatusCode, Value) {
    let (_, csrf) = proof(router, actor).await;
    let request = Request::builder()
        .method("PUT")
        .uri(format!("/api/v1{path}"))
        .header("cookie", actor)
        .header("x-csrf-token", csrf)
        .header("origin", ORIGIN)
        .header("content-type", "application/json")
        .header("idempotency-key", key.to_string())
        .body(Body::from(input.to_string()))
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn json_with_key(
    router: &Router,
    actor: &str,
    method: &str,
    path: &str,
    input: &Value,
    key: Uuid,
) -> (StatusCode, Value) {
    let (_, csrf) = proof(router, actor).await;
    let pair = expected(router, actor).await;
    let request = Request::builder()
        .header("x-expected-user-id", pair.user_id.to_string())
        .header("x-expected-session-id", pair.session_id.to_string())
        .method(method)
        .uri(format!("/api/v1{path}"))
        .header("cookie", actor)
        .header("x-csrf-token", csrf)
        .header("origin", ORIGIN)
        .header("content-type", "application/json")
        .header("idempotency-key", key.to_string())
        .body(Body::from(input.to_string()))
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

// Observe committed effects independently of the worker transaction, including
// lease, attempts, terminal fields and the entire small synthetic bank.
async fn worker_state(migration: &Pool) -> Value {
    sqlx::query_scalar(
        "SELECT jsonb_build_array(
          (SELECT jsonb_agg(j ORDER BY id) FROM holotes.background_jobs j),
          (SELECT jsonb_agg(c ORDER BY job_id,transaction_id) FROM holotes.classification_job_candidates c),
          (SELECT jsonb_agg(t ORDER BY id) FROM holotes.bank_transactions t),
          (SELECT jsonb_agg(b ORDER BY id) FROM holotes.import_batches b),
          (SELECT jsonb_agg(l ORDER BY batch_id,transaction_id) FROM holotes.import_batch_operations l),
          (SELECT jsonb_agg(c ORDER BY transaction_id) FROM holotes.classifications c),
          (SELECT jsonb_agg(h ORDER BY id) FROM holotes.classification_rule_applications h),
          (SELECT jsonb_agg(r ORDER BY actor_id,operation,idempotency_key) FROM holotes.command_receipts r),
          (SELECT jsonb_agg(a ORDER BY id) FROM holotes.audit_events a),
          (SELECT to_jsonb(r) FROM holotes.bank_import_revision r))",
    ).fetch_one(migration).await.unwrap()
}

async fn clear_bank(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    migration: &Pool,
    actor: &str,
    key: Uuid,
) -> (StatusCode, Value) {
    let revision: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(migration)
    .await
    .unwrap();
    let response = json_with_key(
        router,
        actor,
        "DELETE",
        "/transactions/all",
        &json!({"import_revision": revision.to_string()}),
        key,
    )
    .await;
    if response.0 != StatusCode::ACCEPTED {
        return response;
    }
    let id = Uuid::parse_str(response.1["id"].as_str().unwrap()).unwrap();
    let (claimed, token, kind) = store
        .claim_background_job()
        .await
        .unwrap()
        .expect("clear job must be claimable");
    assert_eq!(claimed, id);
    assert_eq!(
        kind,
        holotes_application::banking::BackgroundJobKind::ClearBank
    );
    store.execute_clear_bank_job(claimed, token).await.unwrap();
    let pair = expected(router, actor).await;
    let request = Request::builder()
        .uri(format!("/api/v1/transactions/clear-jobs/{id}"))
        .header("cookie", actor)
        .header("x-expected-user-id", pair.user_id.to_string())
        .header("x-expected-session-id", pair.session_id.to_string())
        .body(Body::empty())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    let job: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(job["status"], "succeeded", "{job}");
    (StatusCode::ACCEPTED, job["result"].clone())
}

async fn clear_request(
    router: &Router,
    actor: &str,
    auth: (holotes_application::identity::ExpectedSession, &str),
    target: (&str, &str),
    key: Uuid,
    body: &str,
    source: (&str, Option<&str>),
) -> (StatusCode, Value) {
    let (status, body, _) =
        clear_request_observed(router, actor, auth, target, key, body, source).await;
    (status, body)
}

async fn clear_request_observed(
    router: &Router,
    actor: &str,
    auth: (holotes_application::identity::ExpectedSession, &str),
    target: (&str, &str),
    key: Uuid,
    body: &str,
    source: (&str, Option<&str>),
) -> (StatusCode, Value, Option<String>) {
    let (pair, csrf) = auth;
    let (method, path) = target;
    let (origin, fetch_site) = source;
    let mut request = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"))
        .header("cookie", actor)
        .header("origin", origin)
        .header("x-csrf-token", csrf)
        .header("content-type", "application/json")
        .header("idempotency-key", key.to_string())
        .header("x-expected-user-id", pair.user_id.to_string())
        .header("x-expected-session-id", pair.session_id.to_string());
    if let Some(site) = fetch_site {
        request = request.header("sec-fetch-site", site);
    }
    let response = router
        .clone()
        .oneshot(request.body(Body::from(body.to_owned())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let request_id = response
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        request_id,
    )
}

pub(super) async fn clear_job_contract(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    admin: &str,
    migration: &Pool,
    concurrent_migration: &Pool,
) {
    let pair = expected(router, admin).await;
    let (_, csrf) = proof(router, admin).await;
    let csrf = csrf.as_str();
    let call = |method: &'static str,
                path: String,
                key: Uuid,
                body: String,
                origin: &'static str,
                site: Option<&'static str>,
                expected_pair| async move {
        clear_request(
            router,
            admin,
            (expected_pair, csrf),
            (method, &path),
            key,
            &body,
            (origin, site),
        )
        .await
    };
    let current: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(migration)
    .await
    .unwrap();
    let before = preview(
        router,
        admin,
        format!("{HEADER}\n1;Кредит;01.01.2026;123.45;643;clear-contract").as_bytes(),
    )
    .await;
    let import_key = Uuid::new_v4();
    let first_import = confirm(router, admin, &before, import_key).await;
    assert_eq!(first_import.0, StatusCode::OK);
    assert_eq!(
        confirm(router, admin, &before, import_key).await,
        first_import
    );
    let after_replay: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(after_replay, current + 1);
    let invalid = preview(
        router,
        admin,
        format!("{HEADER}\n4;Кредит;01.01.2026;invalid;643;clear-invalid").as_bytes(),
    )
    .await;
    assert_eq!(
        confirm(router, admin, &invalid, Uuid::new_v4()).await.0,
        StatusCode::CONFLICT
    );
    let after_failed_import: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(after_failed_import, after_replay);
    let command = |revision: i64| json!({"import_revision":revision.to_string()}).to_string();
    let key = Uuid::new_v4();
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            key,
            command(current),
            ORIGIN,
            None,
            pair
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let revision = current + 1;
    assert_eq!(
        clear_request(
            router,
            admin,
            (pair, "invalid"),
            ("DELETE", "/transactions/all"),
            Uuid::new_v4(),
            &command(revision),
            (ORIGIN, None)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    for login in ["bank-editor", "bank-viewer"] {
        let cookie = sign_in(router, login, PASSWORD)
            .await
            .cookie("__Host-holotes_session");
        let role_pair = expected(router, &cookie).await;
        let (_, role_csrf) = proof(router, &cookie).await;
        for (method, path) in [
            ("GET", "/transactions/clear-scope"),
            ("DELETE", "/transactions/all"),
        ] {
            assert_eq!(
                clear_request(
                    router,
                    &cookie,
                    (role_pair, &role_csrf),
                    (method, path),
                    Uuid::new_v4(),
                    &command(revision),
                    (ORIGIN, None)
                )
                .await
                .0,
                StatusCode::FORBIDDEN
            );
        }
    }
    for (origin, site) in [
        ("https://other.invalid", None),
        (ORIGIN, Some("cross-site")),
    ] {
        assert_eq!(
            call(
                "DELETE",
                "/transactions/all".into(),
                Uuid::new_v4(),
                command(revision),
                origin,
                site,
                pair
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
    }
    for altered in [
        holotes_application::identity::ExpectedSession {
            user_id: Uuid::new_v4(),
            ..pair
        },
        holotes_application::identity::ExpectedSession {
            session_id: Uuid::new_v4(),
            ..pair
        },
    ] {
        assert_eq!(
            call(
                "DELETE",
                "/transactions/all".into(),
                Uuid::new_v4(),
                command(revision),
                ORIGIN,
                None,
                altered
            )
            .await
            .0,
            StatusCode::CONFLICT
        );
    }
    let queued = call(
        "DELETE",
        "/transactions/all".into(),
        key,
        command(revision),
        ORIGIN,
        Some("same-origin"),
        pair,
    )
    .await;
    assert_eq!(queued.0, StatusCode::ACCEPTED);
    let id = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
    let mut queued_rules = Vec::new();
    for _ in 0..19 {
        let response = json_with_key(
            router,
            admin,
            "POST",
            "/rules/apply",
            &json!({}),
            Uuid::new_v4(),
        )
        .await;
        assert_eq!(response.0, StatusCode::ACCEPTED);
        queued_rules.push(Uuid::parse_str(response.1["id"].as_str().unwrap()).unwrap());
    }
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            key,
            command(revision),
            ORIGIN,
            None,
            pair
        )
        .await,
        queued
    );
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            Uuid::new_v4(),
            command(revision),
            ORIGIN,
            None,
            pair
        )
        .await
        .0,
        StatusCode::TOO_MANY_REQUESTS
    );
    sqlx::query("UPDATE holotes.background_jobs SET status='failed',error_code='deadline',finished_at=clock_timestamp() WHERE id=ANY($1)").bind(&queued_rules).execute(migration).await.unwrap();
    create(router, admin, "clear-other-admin", "administrator").await;
    let other = sign_in(router, "clear-other-admin", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let other_pair = expected(router, &other).await;
    let (_, other_csrf) = proof(router, &other).await;
    assert_eq!(
        clear_request(
            router,
            &other,
            (other_pair, &other_csrf),
            ("GET", &format!("/transactions/clear-jobs/{id}")),
            key,
            "",
            (ORIGIN, None)
        )
        .await
        .0,
        StatusCode::OK
    );
    for expiry in [
        "UPDATE holotes.sessions SET created_at=clock_timestamp()-interval '1 day',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        "UPDATE holotes.sessions SET last_seen_at=clock_timestamp()-interval '1 day' WHERE id=$1",
    ] {
        sqlx::query(expiry)
            .bind(other_pair.session_id)
            .execute(migration)
            .await
            .unwrap();
        assert_eq!(
            clear_request(
                router,
                &other,
                (other_pair, &other_csrf),
                ("GET", "/transactions/clear-scope"),
                key,
                "",
                (ORIGIN, None)
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
        sqlx::query("UPDATE holotes.sessions SET expires_at=clock_timestamp()+interval '1 hour',last_seen_at=clock_timestamp() WHERE id=$1").bind(other_pair.session_id).execute(migration).await.unwrap();
    }
    assert_eq!(
        call(
            "GET",
            format!("/transactions/clear-jobs/{}", Uuid::new_v4()),
            key,
            String::new(),
            ORIGIN,
            None,
            pair
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            key,
            command(revision),
            ORIGIN,
            None,
            pair
        )
        .await,
        queued
    );
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            key,
            command(revision + 1),
            ORIGIN,
            None,
            pair
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let duplicate = preview(
        router,
        admin,
        format!("{HEADER}\n1;Кредит;01.01.2026;123.45;643;clear-contract").as_bytes(),
    )
    .await;
    let imported = confirm(router, admin, &duplicate, Uuid::new_v4()).await;
    assert_eq!(imported.0, StatusCode::OK);
    assert_eq!(imported.1["inserted"], 0);
    let retained_before: (i64,i64,i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.original_files),(SELECT count(*) FROM holotes.import_previews),(SELECT count(*) FROM holotes.classification_rule_applications),(SELECT count(*) FROM holotes.classification_rules)").fetch_one(migration).await.unwrap();
    let (claimed, token, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, id);
    let error = store.execute_clear_bank_job(id, token).await.unwrap_err();
    assert_eq!(error, holotes_application::identity::Error::Conflict);
    store
        .finish_rule_job_failure(id, token, error)
        .await
        .unwrap();
    assert_eq!(count(migration).await, 1);
    let revision = revision + 1;
    let key = Uuid::new_v4();
    let (queued_status, queued_body, response_request_id) = clear_request_observed(
        router,
        admin,
        (pair, csrf),
        ("DELETE", "/transactions/all"),
        key,
        &command(revision),
        (ORIGIN, None),
    )
    .await;
    let queued = (queued_status, queued_body);
    assert_eq!(queued.0, StatusCode::ACCEPTED);
    let id = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
    // C2-R04-04: verify the HTTP principal and request before worker execution.
    let (job_actor, job_session, job_request, job_status): (Uuid, Uuid, Option<String>, String) =
        sqlx::query_as(
            "SELECT actor_id,session_id,request_id,status FROM holotes.background_jobs WHERE id=$1",
        )
        .bind(id)
        .fetch_one(concurrent_migration)
        .await
        .unwrap();
    assert_eq!((job_actor, job_session), (pair.user_id, pair.session_id));
    assert_eq!(job_status, "queued");
    let job_request = job_request.expect("clear job must retain the HTTP request ID");
    assert_eq!(response_request_id.as_deref(), Some(job_request.as_str()));
    assert_eq!(job_request.len(), 32);
    assert!(
        job_request
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    );
    let before = worker_state(migration).await;
    for (break_schema, restore) in [
        (
            "UPDATE holotes.system_metadata SET schema_version=schema_version-1",
            "UPDATE holotes.system_metadata SET schema_version=schema_version+1",
        ),
        (
            "UPDATE holotes._sqlx_migrations SET success=false WHERE version=1",
            "UPDATE holotes._sqlx_migrations SET success=true WHERE version=1",
        ),
        (
            "REVOKE SELECT ON holotes._sqlx_migrations FROM holotes_runtime",
            "GRANT SELECT ON holotes._sqlx_migrations TO holotes_runtime",
        ),
    ] {
        sqlx::query(break_schema).execute(migration).await.unwrap();
        let denied = store.claim_background_job().await;
        sqlx::query(restore).execute(migration).await.unwrap();
        assert_eq!(
            denied.unwrap_err(),
            holotes_application::identity::Error::Unavailable
        );
        assert!(worker_state(migration).await == before);
    }
    let (claimed, first, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, id);
    let running = worker_state(migration).await;
    sqlx::query("UPDATE holotes._sqlx_migrations SET checksum=checksum || decode('ff','hex') WHERE version=1").execute(migration).await.unwrap();
    let denied = store.execute_clear_bank_job(id, first).await;
    let failure = store
        .finish_rule_job_failure(id, first, holotes_application::identity::Error::Conflict)
        .await;
    sqlx::query("UPDATE holotes._sqlx_migrations SET checksum=substring(checksum FROM 1 FOR octet_length(checksum)-1) WHERE version=1").execute(migration).await.unwrap();
    assert_eq!(
        denied.unwrap_err(),
        holotes_application::identity::Error::Unavailable
    );
    assert_eq!(
        failure.unwrap_err(),
        holotes_application::identity::Error::Unavailable
    );
    assert!(worker_state(migration).await == running);
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(id).execute(migration).await.unwrap();
    let (_, second, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_ne!(first, second);
    let reclaimed = worker_state(migration).await;
    store
        .finish_rule_job_failure(id, first, holotes_application::identity::Error::Conflict)
        .await
        .unwrap();
    assert!(worker_state(migration).await == reclaimed);
    assert_eq!(
        store.execute_clear_bank_job(id, first).await.unwrap_err(),
        holotes_application::identity::Error::Conflict
    );
    sqlx::query("UPDATE holotes.sessions SET last_seen_at=clock_timestamp()-interval '1 minute' WHERE id=$1")
        .bind(pair.session_id)
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("CREATE FUNCTION holotes.test_clear_receipt_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(725619047199); RETURN NEW; END $$").execute(migration).await.unwrap();
    sqlx::query("CREATE TRIGGER test_clear_receipt_barrier BEFORE INSERT ON holotes.command_receipts FOR EACH ROW WHEN (NEW.operation='clear_bank') EXECUTE FUNCTION holotes.test_clear_receipt_barrier()").execute(migration).await.unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047199)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let worker_store = store.clone();
    let worker = tokio::spawn(async move { worker_store.execute_clear_bank_job(id, second).await });
    let mut waiting = false;
    for _ in 0..200 {
        waiting = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=168 AND objid=4064541471 AND NOT granted)").fetch_one(concurrent_migration).await.unwrap();
        if waiting {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(waiting, "worker did not reach receipt barrier");
    let observed: (i64,i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$1),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=(SELECT request_id FROM holotes.background_jobs WHERE id=$2))")
        .bind(key).bind(id).fetch_one(concurrent_migration).await.unwrap();
    assert_eq!(observed, (1, 0, 0));
    let last_seen: String =
        sqlx::query_scalar("SELECT last_seen_at::text FROM holotes.sessions WHERE id=$1")
            .bind(pair.session_id)
            .fetch_one(&store.0)
            .await
            .unwrap();
    let status_path = format!("/transactions/clear-jobs/{id}");
    for (method, path, body) in [
        ("GET", status_path, String::new()),
        ("GET", "/auth/csrf".into(), String::new()),
        ("DELETE", "/transactions/all".into(), command(revision)),
    ] {
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            call(method, path, key, body, ORIGIN, None, pair),
        )
        .await
        .expect("MVCC read blocked by worker locks");
        assert_eq!(
            response.0,
            if method == "DELETE" {
                StatusCode::ACCEPTED
            } else {
                StatusCode::OK
            }
        );
        if method == "DELETE" {
            assert_eq!(response.1["id"], id.to_string());
        } else if response.1.get("status").is_some() {
            assert_eq!(response.1["status"], "running");
            assert!(response.1["result"].is_null());
        }
    }
    let after: String =
        sqlx::query_scalar("SELECT last_seen_at::text FROM holotes.sessions WHERE id=$1")
            .bind(pair.session_id)
            .fetch_one(&store.0)
            .await
            .unwrap();
    assert_eq!(after, last_seen);
    let profile = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        get(router, "/profile", admin),
    )
    .await
    .expect("profile blocked by the clear worker");
    assert_eq!(profile.status, StatusCode::OK);
    let touched: bool = sqlx::query_scalar(
        "SELECT last_seen_at > $2::text::timestamptz FROM holotes.sessions WHERE id=$1",
    )
    .bind(pair.session_id)
    .bind(&last_seen)
    .fetch_one(concurrent_migration)
    .await
    .unwrap();
    assert!(touched, "profile did not update last_seen_at");
    worker.abort();
    assert!(worker.await.unwrap_err().is_cancelled());
    blocker.rollback().await.unwrap();
    let rolled_back: (i64,i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$1),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=(SELECT request_id FROM holotes.background_jobs WHERE id=$2))")
        .bind(key).bind(id).fetch_one(migration).await.unwrap();
    assert_eq!(rolled_back, (1, 0, 0));
    sqlx::query("DROP TRIGGER test_clear_receipt_barrier ON holotes.command_receipts")
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(id).execute(migration).await.unwrap();
    let (reclaimed, final_token, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(reclaimed, id);
    assert_ne!(second, final_token);
    let persisted_revision: String = sqlx::query_scalar(
        "SELECT parameters->>'import_revision' FROM holotes.background_jobs WHERE id=$1",
    )
    .bind(id)
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(persisted_revision, revision.to_string());
    store.execute_clear_bank_job(id, final_token).await.unwrap();
    sqlx::query("DROP FUNCTION holotes.test_clear_receipt_barrier()")
        .execute(migration)
        .await
        .unwrap();
    let result: (String, i64, i64, i64) = sqlx::query_as("SELECT status,(SELECT count(*) FROM holotes.bank_transactions),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$2),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=j.request_id) FROM holotes.background_jobs j WHERE id=$1")
        .bind(id).bind(key).fetch_one(migration).await.unwrap();
    assert_eq!(result, ("succeeded".into(), 0, 1, 1));
    let audit_link: Vec<(Option<Uuid>, Option<String>)> = sqlx::query_as(
        "SELECT actor_id,request_id FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=$1 ORDER BY id",
    )
    .bind(&job_request)
    .fetch_all(concurrent_migration)
    .await
    .unwrap();
    assert_eq!(audit_link, vec![(Some(pair.user_id), Some(job_request))]);
    let retained_after: (i64,i64,i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.original_files),(SELECT count(*) FROM holotes.import_previews),(SELECT count(*) FROM holotes.classification_rule_applications),(SELECT count(*) FROM holotes.classification_rules)").fetch_one(migration).await.unwrap();
    assert_eq!(retained_after, retained_before);
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            key,
            command(revision),
            ORIGIN,
            None,
            pair
        )
        .await,
        queued
    );
    let historical = Uuid::new_v4();
    sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'clear_bank',$2,$3,'{\"batches\":2,\"transactions\":3}')")
        .bind(pair.user_id).bind(historical).bind(holotes_application::banking::sha256(b"clear_bank")).execute(migration).await.unwrap();
    let replay = call(
        "DELETE",
        "/transactions/all".into(),
        historical,
        String::new(),
        ORIGIN,
        None,
        pair,
    )
    .await;
    assert_eq!(
        replay,
        (StatusCode::OK, json!({"batches":2,"transactions":3}))
    );
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            Uuid::new_v4(),
            String::new(),
            ORIGIN,
            None,
            pair
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let rollback_import = preview(
        router,
        admin,
        format!("{HEADER}\n3;Кредит;02.01.2026;9.87;643;clear-rollback").as_bytes(),
    )
    .await;
    assert_eq!(
        confirm(router, admin, &rollback_import, Uuid::new_v4())
            .await
            .0,
        StatusCode::OK
    );
    let imported_after_commit: (i64,i64) = sqlx::query_as("SELECT count(*),coalesce(sum(signed_amount_minor),0)::bigint FROM holotes.bank_transactions").fetch_one(migration).await.unwrap();
    assert_eq!(imported_after_commit, (1, 987));
    assert_eq!(
        call(
            "DELETE",
            "/transactions/all".into(),
            key,
            command(revision),
            ORIGIN,
            None,
            pair
        )
        .await,
        queued
    );
    let rollback_key = Uuid::new_v4();
    let rollback_job = call(
        "DELETE",
        "/transactions/all".into(),
        rollback_key,
        command(revision + 1),
        ORIGIN,
        None,
        pair,
    )
    .await;
    assert_eq!(rollback_job.0, StatusCode::ACCEPTED);
    let rollback_id = Uuid::parse_str(rollback_job.1["id"].as_str().unwrap()).unwrap();
    let rollback_binding: (Uuid, Uuid, Option<String>) = sqlx::query_as(
        "SELECT actor_id,session_id,request_id FROM holotes.background_jobs WHERE id=$1",
    )
    .bind(rollback_id)
    .fetch_one(concurrent_migration)
    .await
    .unwrap();
    let (claimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, rollback_id);
    sqlx::query("ALTER TABLE holotes.audit_events ADD CONSTRAINT test_clear_reject_audit CHECK (action <> 'bank_cleared') NOT VALID").execute(migration).await.unwrap();
    let error = store
        .execute_clear_bank_job(claimed, lease)
        .await
        .unwrap_err();
    assert_eq!(error, holotes_application::identity::Error::Unavailable);
    let rollback_state: (i64,i64,i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions),(SELECT coalesce(sum(signed_amount_minor),0)::bigint FROM holotes.bank_transactions),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$1),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=(SELECT request_id FROM holotes.background_jobs WHERE id=$2))")
        .bind(rollback_key).bind(rollback_id).fetch_one(migration).await.unwrap();
    assert_eq!(rollback_state, (1, 987, 0, 0));
    let rollback_job_state: (String, Uuid, Uuid, Option<String>) = sqlx::query_as(
        "SELECT status,actor_id,session_id,request_id FROM holotes.background_jobs WHERE id=$1",
    )
    .bind(rollback_id)
    .fetch_one(concurrent_migration)
    .await
    .unwrap();
    assert_eq!(rollback_job_state.0, "running");
    assert_eq!(
        (rollback_job_state.1, rollback_job_state.2),
        (pair.user_id, pair.session_id)
    );
    assert!(
        rollback_job_state
            .3
            .as_deref()
            .is_some_and(|request| request.len() == 32)
    );
    assert_eq!(
        (
            rollback_job_state.1,
            rollback_job_state.2,
            rollback_job_state.3
        ),
        rollback_binding
    );
    sqlx::query("ALTER TABLE holotes.audit_events DROP CONSTRAINT test_clear_reject_audit")
        .execute(migration)
        .await
        .unwrap();
    store
        .finish_rule_job_failure(claimed, lease, error)
        .await
        .unwrap();
    let (reclaimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(reclaimed, rollback_id);
    store
        .execute_clear_bank_job(reclaimed, lease)
        .await
        .unwrap();
    assert_eq!(count(migration).await, 0);
    let other_job = clear_request(
        router,
        &other,
        (other_pair, &other_csrf),
        ("DELETE", "/transactions/all"),
        Uuid::new_v4(),
        &command(revision + 1),
        (ORIGIN, None),
    )
    .await;
    assert_eq!(other_job.0, StatusCode::ACCEPTED);
    let other_id = Uuid::parse_str(other_job.1["id"].as_str().unwrap()).unwrap();
    let (claimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, other_id);
    sqlx::query(
        "UPDATE holotes.users SET role='viewer',security_version=security_version+1 WHERE id=$1",
    )
    .bind(other_pair.user_id)
    .execute(migration)
    .await
    .unwrap();
    let error = store
        .execute_clear_bank_job(claimed, lease)
        .await
        .unwrap_err();
    assert_eq!(error, holotes_application::identity::Error::Forbidden);
    store
        .finish_rule_job_failure(claimed, lease, error)
        .await
        .unwrap();
    let state: (String, Option<String>) =
        sqlx::query_as("SELECT status,error_code FROM holotes.background_jobs WHERE id=$1")
            .bind(other_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(state, ("failed".into(), Some("permission_revoked".into())));
    for mode in ["inactive", "security"] {
        let login = format!("clear-{mode}-admin");
        create(router, admin, &login, "administrator").await;
        let cookie = sign_in(router, &login, PASSWORD)
            .await
            .cookie("__Host-holotes_session");
        let expected = expected(router, &cookie).await;
        let (_, proof) = proof(router, &cookie).await;
        let queued = clear_request(
            router,
            &cookie,
            (expected, &proof),
            ("DELETE", "/transactions/all"),
            Uuid::new_v4(),
            &command(revision + 1),
            (ORIGIN, None),
        )
        .await;
        assert_eq!(queued.0, StatusCode::ACCEPTED);
        let id = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
        let (claimed, token, _) = store.claim_background_job().await.unwrap().unwrap();
        assert_eq!(claimed, id);
        if mode == "inactive" {
            sqlx::query("UPDATE holotes.users SET active=false WHERE id=$1")
                .bind(expected.user_id)
                .execute(migration)
                .await
                .unwrap();
        } else {
            sqlx::query("UPDATE holotes.sessions SET revoked_at=clock_timestamp(),revocation_reason='security' WHERE id=$1").bind(expected.session_id).execute(migration).await.unwrap();
        }
        let error = store
            .execute_clear_bank_job(claimed, token)
            .await
            .unwrap_err();
        assert_eq!(error, holotes_application::identity::Error::Forbidden);
        store
            .finish_rule_job_failure(claimed, token, error)
            .await
            .unwrap();
        let state: (String, Option<String>) =
            sqlx::query_as("SELECT status,error_code FROM holotes.background_jobs WHERE id=$1")
                .bind(id)
                .fetch_one(migration)
                .await
                .unwrap();
        assert_eq!(state, ("failed".into(), Some("permission_revoked".into())));
    }
    let rule_job = json_with_key(
        router,
        admin,
        "POST",
        "/rules/apply",
        &json!({}),
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(rule_job.0, StatusCode::ACCEPTED);
    let rule_id = Uuid::parse_str(rule_job.1["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        call(
            "GET",
            format!("/transactions/clear-jobs/{rule_id}"),
            Uuid::new_v4(),
            String::new(),
            ORIGIN,
            None,
            pair
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let clear_job = call(
        "DELETE",
        "/transactions/all".into(),
        Uuid::new_v4(),
        command(revision + 1),
        ORIGIN,
        None,
        pair,
    )
    .await;
    assert_eq!(clear_job.0, StatusCode::ACCEPTED);
    let clear_id = Uuid::parse_str(clear_job.1["id"].as_str().unwrap()).unwrap();
    let (a, b) = tokio::join!(store.claim_background_job(), store.claim_background_job());
    let claims: Vec<_> = [a.unwrap(), b.unwrap()].into_iter().flatten().collect();
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0].0, rule_id);
    assert_eq!(
        claims[0].2,
        holotes_application::banking::BackgroundJobKind::ApplyClassificationRules
    );
    store.execute_rule_job(rule_id, claims[0].1).await.unwrap();
    let (claimed, lease, kind) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(
        (claimed, kind),
        (
            clear_id,
            holotes_application::banking::BackgroundJobKind::ClearBank
        )
    );
    store.execute_clear_bank_job(claimed, lease).await.unwrap();
    let deadline_job = call(
        "DELETE",
        "/transactions/all".into(),
        Uuid::new_v4(),
        command(revision + 1),
        ORIGIN,
        None,
        pair,
    )
    .await;
    assert_eq!(deadline_job.0, StatusCode::ACCEPTED);
    let deadline_id = Uuid::parse_str(deadline_job.1["id"].as_str().unwrap()).unwrap();
    sqlx::query("UPDATE holotes.background_jobs SET deadline_at=clock_timestamp()-interval '1 second' WHERE id=$1").bind(deadline_id).execute(migration).await.unwrap();
    assert!(store.claim_background_job().await.unwrap().is_none());
    let deadline: (String, Option<String>) =
        sqlx::query_as("SELECT status,error_code FROM holotes.background_jobs WHERE id=$1")
            .bind(deadline_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(deadline, ("failed".into(), Some("deadline".into())));
    let deadline_transaction: i64 = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) VALUES (repeat('8',64),'2024-01-01','RUB',444,444,'{}') RETURNING id").fetch_one(migration).await.unwrap();
    let deadline_key = Uuid::new_v4();
    let deadline_job = call(
        "DELETE",
        "/transactions/all".into(),
        deadline_key,
        command(revision + 1),
        ORIGIN,
        None,
        pair,
    )
    .await;
    assert_eq!(deadline_job.0, StatusCode::ACCEPTED);
    let deadline_id = Uuid::parse_str(deadline_job.1["id"].as_str().unwrap()).unwrap();
    let (claimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, deadline_id);
    sqlx::query("UPDATE holotes.background_jobs SET deadline_at=clock_timestamp()+interval '1 second' WHERE id=$1").bind(deadline_id).execute(migration).await.unwrap();
    sqlx::query("CREATE FUNCTION holotes.test_clear_deadline_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN LOOP EXIT WHEN clock_timestamp()>=(SELECT deadline_at FROM holotes.background_jobs WHERE actor_id=NEW.actor_id AND kind='clear_bank' AND idempotency_key=NEW.idempotency_key); PERFORM pg_sleep(0.01); END LOOP; RETURN NEW; END $$").execute(migration).await.unwrap();
    sqlx::query("CREATE TRIGGER test_clear_deadline_barrier BEFORE INSERT ON holotes.command_receipts FOR EACH ROW WHEN (NEW.operation='clear_bank') EXECUTE FUNCTION holotes.test_clear_deadline_barrier()").execute(migration).await.unwrap();
    let error = store
        .execute_clear_bank_job(claimed, lease)
        .await
        .unwrap_err();
    assert_eq!(error, holotes_application::identity::Error::Unavailable);
    sqlx::query("DROP TRIGGER test_clear_deadline_barrier ON holotes.command_receipts")
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION holotes.test_clear_deadline_barrier()")
        .execute(migration)
        .await
        .unwrap();
    let deadline_unchanged: (i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions WHERE id=$1),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$2)").bind(deadline_transaction).bind(deadline_key).fetch_one(migration).await.unwrap();
    assert_eq!(deadline_unchanged, (1, 0));
    store
        .finish_rule_job_failure(claimed, lease, error)
        .await
        .unwrap();
    let deadline_status: (String, Option<String>) =
        sqlx::query_as("SELECT status,error_code FROM holotes.background_jobs WHERE id=$1")
            .bind(deadline_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(deadline_status, ("failed".into(), Some("deadline".into())));
    sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=$1")
        .bind(deadline_transaction)
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) SELECT 'a036a4' || lpad(to_hex(n),58,'0'),'2024-01-01','RUB',1,1,jsonb_build_object('reject',n=2001) FROM generate_series(1,2001) n").execute(migration).await.unwrap();
    let chunk_key = Uuid::new_v4();
    let chunk_job = call(
        "DELETE",
        "/transactions/all".into(),
        chunk_key,
        command(revision + 1),
        ORIGIN,
        None,
        pair,
    )
    .await;
    assert_eq!(chunk_job.0, StatusCode::ACCEPTED);
    let chunk_id = Uuid::parse_str(chunk_job.1["id"].as_str().unwrap()).unwrap();
    let (claimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, chunk_id);
    sqlx::query("CREATE FUNCTION holotes.test_clear_chunk_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.source_fields->>'reject'='true' THEN RAISE EXCEPTION 'synthetic chunk failure'; END IF; RETURN OLD; END $$").execute(migration).await.unwrap();
    sqlx::query("CREATE TRIGGER test_clear_chunk_failure BEFORE DELETE ON holotes.bank_transactions FOR EACH ROW EXECUTE FUNCTION holotes.test_clear_chunk_failure()").execute(migration).await.unwrap();
    let error = store
        .execute_clear_bank_job(claimed, lease)
        .await
        .unwrap_err();
    assert_eq!(error, holotes_application::identity::Error::Unavailable);
    let unchanged: (i64,i64,i64) = sqlx::query_as("SELECT count(*),coalesce(sum(signed_amount_minor),0)::bigint,(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$1) FROM holotes.bank_transactions").bind(chunk_key).fetch_one(migration).await.unwrap();
    assert_eq!(unchanged, (2001, 2001, 0));
    sqlx::query("DROP TRIGGER test_clear_chunk_failure ON holotes.bank_transactions")
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION holotes.test_clear_chunk_failure()")
        .execute(migration)
        .await
        .unwrap();
    store
        .finish_rule_job_failure(claimed, lease, error)
        .await
        .unwrap();
    let (claimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, chunk_id);
    store.execute_clear_bank_job(claimed, lease).await.unwrap();
    create(router, admin, "clear-session-admin", "administrator").await;
    for logout in [true, false] {
        let session = sign_in(router, "clear-session-admin", PASSWORD)
            .await
            .cookie("__Host-holotes_session");
        let session_pair = expected(router, &session).await;
        let (_, session_csrf) = proof(router, &session).await;
        let queued = clear_request(
            router,
            &session,
            (session_pair, &session_csrf),
            ("DELETE", "/transactions/all"),
            Uuid::new_v4(),
            &command(revision + 1),
            (ORIGIN, None),
        )
        .await;
        assert_eq!(queued.0, StatusCode::ACCEPTED);
        let queued_id = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
        if logout {
            assert_eq!(
                modify(router, "POST", "/auth/logout", &session, Value::Null)
                    .await
                    .status,
                StatusCode::NO_CONTENT
            );
            assert_eq!(
                get(router, "/profile", &session).await.status,
                StatusCode::UNAUTHORIZED
            );
        } else {
            sqlx::query("UPDATE holotes.sessions SET created_at=clock_timestamp()-interval '1 day',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1").bind(session_pair.session_id).execute(migration).await.unwrap();
        }
        let (claimed, lease, _) = store.claim_background_job().await.unwrap().unwrap();
        assert_eq!(claimed, queued_id);
        store.execute_clear_bank_job(claimed, lease).await.unwrap();
        let status: String =
            sqlx::query_scalar("SELECT status FROM holotes.background_jobs WHERE id=$1")
                .bind(claimed)
                .fetch_one(migration)
                .await
                .unwrap();
        assert_eq!(status, "succeeded");
    }
    clear_identity_lock_contract(router, store, admin, migration, concurrent_migration).await;
    #[cfg(unix)]
    clear_process_recovery(router, store, admin, migration, concurrent_migration).await;
}

async fn clear_identity_lock_contract(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    admin: &str,
    migration: &Pool,
    observer: &Pool,
) {
    for after_lock in [false, true] {
        let name = if after_lock {
            "clear-lock-after"
        } else {
            "clear-lock-before"
        };
        let user = create(router, admin, name, "administrator").await;
        let cookie = sign_in(router, name, PASSWORD)
            .await
            .cookie("__Host-holotes_session");
        let pair = expected(router, &cookie).await;
        let (_, csrf) = proof(router, &cookie).await;
        let fact: i64 = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) VALUES (repeat('9',64),'2024-01-01','RUB',123,123,'{}') RETURNING id").fetch_one(migration).await.unwrap();
        let revision: i64 = sqlx::query_scalar(
            "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
        )
        .fetch_one(migration)
        .await
        .unwrap();
        let key = Uuid::new_v4();
        let queued = clear_request(
            router,
            &cookie,
            (pair, &csrf),
            ("DELETE", "/transactions/all"),
            key,
            &json!({"import_revision":revision.to_string()}).to_string(),
            (ORIGIN, None),
        )
        .await;
        assert_eq!(queued.0, StatusCode::ACCEPTED);
        let job = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
        let (claimed, token, _) = store.claim_background_job().await.unwrap().unwrap();
        assert_eq!(claimed, job);
        let mut barrier = migration.begin().await.unwrap();
        let lock = if after_lock {
            725619047199_i64
        } else {
            725619047114_i64
        };
        if after_lock {
            sqlx::query("CREATE FUNCTION holotes.test_identity_after_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(725619047199); RETURN NEW; END $$").execute(observer).await.unwrap();
            sqlx::query("CREATE TRIGGER test_identity_after_barrier BEFORE INSERT ON holotes.command_receipts FOR EACH ROW WHEN (NEW.operation='clear_bank') EXECUTE FUNCTION holotes.test_identity_after_barrier()").execute(observer).await.unwrap();
        }
        sqlx::query("SELECT pg_advisory_xact_lock($1)")
            .bind(lock)
            .execute(&mut *barrier)
            .await
            .unwrap();
        let worker_store = store.clone();
        let worker =
            tokio::spawn(async move { worker_store.execute_clear_bank_job(job, token).await });
        let wait_sql = "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=168 AND objid=($1::bigint % 4294967296)::oid AND NOT granted)";
        let mut waiting = false;
        for _ in 0..200 {
            waiting = sqlx::query_scalar(wait_sql)
                .bind(lock)
                .fetch_one(observer)
                .await
                .unwrap();
            if waiting {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(waiting, "worker did not reach the lock barrier");
        if after_lock {
            let other_router = router.clone();
            let other_admin = admin.to_owned();
            let path = format!("/users/{user}");
            let revoke = tokio::spawn(async move {
                modify(
                    &other_router,
                    "PATCH",
                    &path,
                    &other_admin,
                    json!({"version":1,"role":"viewer"}),
                )
                .await
                .status
            });
            let mut identity_waiting = false;
            for _ in 0..200 {
                identity_waiting = sqlx::query_scalar(wait_sql)
                    .bind(725619047113_i64)
                    .fetch_one(observer)
                    .await
                    .unwrap();
                if identity_waiting {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            assert!(
                identity_waiting && !revoke.is_finished(),
                "revocation did not wait for worker identity lock"
            );
            assert_eq!(count(observer).await, 1);
            barrier.rollback().await.unwrap();
            worker.await.unwrap().unwrap();
            assert_eq!(revoke.await.unwrap(), StatusCode::OK);
            assert_eq!(count(observer).await, 0);
            let committed: (String, i64) = sqlx::query_as("SELECT status,(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$2) FROM holotes.background_jobs WHERE id=$1")
                .bind(job).bind(key).fetch_one(observer).await.unwrap();
            assert_eq!(committed, ("succeeded".into(), 1));
            sqlx::query("DROP TRIGGER test_identity_after_barrier ON holotes.command_receipts")
                .execute(observer)
                .await
                .unwrap();
            sqlx::query("DROP FUNCTION holotes.test_identity_after_barrier()")
                .execute(observer)
                .await
                .unwrap();
        } else {
            assert_eq!(
                modify(
                    router,
                    "PATCH",
                    &format!("/users/{user}"),
                    admin,
                    json!({"version":1,"role":"viewer"})
                )
                .await
                .status,
                StatusCode::OK
            );
            barrier.rollback().await.unwrap();
            let error = worker.await.unwrap().unwrap_err();
            assert_eq!(error, holotes_application::identity::Error::Forbidden);
            store
                .finish_rule_job_failure(job, token, error)
                .await
                .unwrap();
            let unchanged: (i64, i64, i64, i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions WHERE id=$1),(SELECT coalesce(sum(signed_amount_minor),0)::bigint FROM holotes.bank_transactions WHERE id=$1),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$2),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=(SELECT request_id FROM holotes.background_jobs WHERE id=$3))").bind(fact).bind(key).bind(job).fetch_one(observer).await.unwrap();
            assert_eq!(unchanged, (1, 123, 0, 0));
            sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=$1")
                .bind(fact)
                .execute(migration)
                .await
                .unwrap();
        }
    }
}

#[cfg(unix)]
async fn clear_process_recovery(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    admin: &str,
    migration: &Pool,
    concurrent_migration: &Pool,
) {
    struct Child(std::process::Child);
    impl Drop for Child {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let transaction: i64 = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) VALUES (repeat('d',64),'2024-01-01','RUB',321,321,'{}') RETURNING id").fetch_one(migration).await.unwrap();
    let pair = expected(router, admin).await;
    let (_, csrf) = proof(router, admin).await;
    let revision: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(migration)
    .await
    .unwrap();
    let key = Uuid::new_v4();
    let accepted = clear_request(
        router,
        admin,
        (pair, &csrf),
        ("DELETE", "/transactions/all"),
        key,
        &json!({"import_revision":revision.to_string()}).to_string(),
        (ORIGIN, None),
    )
    .await;
    assert_eq!(accepted.0, StatusCode::ACCEPTED);
    let id = Uuid::parse_str(accepted.1["id"].as_str().unwrap()).unwrap();
    sqlx::query("CREATE FUNCTION holotes.test_clear_process_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(725619047199); RETURN NEW; END $$").execute(migration).await.unwrap();
    sqlx::query("CREATE TRIGGER test_clear_process_barrier BEFORE INSERT ON holotes.command_receipts FOR EACH ROW WHEN (NEW.operation='clear_bank') EXECUTE FUNCTION holotes.test_clear_process_barrier()").execute(migration).await.unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047199)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let mut child = Child(
        std::process::Command::new(env!("CARGO_BIN_EXE_holotes-server"))
            .arg("serve")
            .env("HOLOTES_DB_HOST", "127.0.0.1")
            .env(
                "HOLOTES_DB_PORT",
                std::env::var("HOLOTES_TEST_DB_PORT").unwrap(),
            )
            .env("HOLOTES_DB_NAME", crate::BANKING_TEST_DB)
            .env("HOLOTES_DB_TLS", "disable")
            .env("HOLOTES_PUBLIC_BIND", format!("127.0.0.1:{port}"))
            .env("HOLOTES_WEB_ORIGIN", ORIGIN)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut waiting = false;
    for _ in 0..1000 {
        waiting = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=168 AND objid=4064541471 AND NOT granted)").fetch_one(concurrent_migration).await.unwrap();
        if waiting {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(waiting, "child worker did not reach receipt barrier");
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    blocker.rollback().await.unwrap();
    let before: (i64,i64,i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions WHERE id=$1),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$2),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=(SELECT request_id FROM holotes.background_jobs WHERE id=$3))").bind(transaction).bind(key).bind(id).fetch_one(migration).await.unwrap();
    assert_eq!(before, (1, 0, 0));
    sqlx::query("DROP TRIGGER test_clear_process_barrier ON holotes.command_receipts")
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION holotes.test_clear_process_barrier()")
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(id).execute(migration).await.unwrap();
    let (claimed, token, _) = store.claim_background_job().await.unwrap().unwrap();
    assert_eq!(claimed, id);
    store.execute_clear_bank_job(claimed, token).await.unwrap();
    let after: (i64,i64,i64,String) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.bank_transactions WHERE id=$1),(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank' AND idempotency_key=$2),(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared' AND request_id=(SELECT request_id FROM holotes.background_jobs WHERE id=$3)),(SELECT status FROM holotes.background_jobs WHERE id=$3)").bind(transaction).bind(key).bind(id).fetch_one(migration).await.unwrap();
    assert_eq!(after, (0, 1, 1, "succeeded".into()));
}

// The writer pins one of the two runtime connections. On the other one,
// observe a completed receipt lookup, then borrow that same connection back.
// A replay has no parsing phase between this SELECT and the FIFO.
async fn receipt_reads(runtime: &Pool) -> (i32, i64) {
    sqlx::query_as(
        "SELECT pg_backend_pid(),coalesce(sum(generic_plans+custom_plans),0)::bigint
         FROM pg_prepared_statements
         WHERE statement LIKE 'SELECT request_hash,result FROM holotes.command_receipts%'",
    )
    .fetch_one(runtime)
    .await
    .unwrap()
}

async fn wait_for_import_lock(observer: &Pool, blocker: i32, preparing: bool) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let reached: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT FROM pg_locks w WHERE NOT w.granted
                 AND $1=ANY(pg_blocking_pids(w.pid)) AND CASE WHEN $2 THEN
                   w.locktype='relation' AND w.relation='holotes.original_files'::regclass
                   AND w.mode='AccessShareLock'
                 ELSE w.locktype='advisory' AND w.classid=168 AND w.objid=4064541471
                   AND EXISTS(SELECT FROM pg_locks b WHERE b.pid=w.pid AND b.granted
                     AND b.locktype='advisory' AND b.classid=168
                     AND b.objid=(725619047114::bigint % 4294967296)::oid)
                 END)",
            )
            .bind(blocker)
            .bind(preparing)
            .fetch_one(observer)
            .await
            .unwrap();
            if reached {
                break;
            }
        }
    })
    .await
    .expect("confirm did not reach the expected PostgreSQL barrier");
}

pub(super) async fn import_fifo_contract(
    router: &Router,
    admin: &str,
    runtime: &Pool,
    migration: &Pool,
    observer: &Pool,
) {
    create(router, admin, "fifo-editor", "editor").await;
    let editor = sign_in(router, "fifo-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let session = expected(router, &editor).await.session_id;
    let seed = preview(
        router,
        &editor,
        format!("{HEADER}\n1;Кредит;01.01.2026;1,23;643;fifo-seed").as_bytes(),
    )
    .await;
    let seed_key = Uuid::new_v4();
    let saved = confirm(router, &editor, &seed, seed_key).await;
    assert_eq!(saved.0, StatusCode::OK);
    assert_eq!(saved.1["inserted"], 1);
    let candidate = preview(
        router,
        admin,
        format!("{HEADER}\n1;Дебет;01.01.2026;4,56;643;fifo-write").as_bytes(),
    )
    .await;
    let key = Uuid::new_v4();
    let replay = || confirm(router, &editor, &seed, seed_key);
    let before = worker_state(observer).await;
    let revision: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(observer)
    .await
    .unwrap();
    sqlx::query(
        "CREATE FUNCTION holotes.test_import_gate() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(725619047199); RETURN NEW; END $$",
    )
    .execute(migration)
    .await
    .unwrap();

    for committing in [false, true] {
        let trigger = if committing {
            "CREATE CONSTRAINT TRIGGER test_import_gate AFTER INSERT ON holotes.audit_events
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.action='bank_import_confirmed')
             EXECUTE FUNCTION holotes.test_import_gate()"
        } else {
            "CREATE TRIGGER test_import_gate BEFORE INSERT ON holotes.audit_events
             FOR EACH ROW WHEN (NEW.action='bank_import_confirmed')
             EXECUTE FUNCTION holotes.test_import_gate()"
        };
        sqlx::query(trigger).execute(migration).await.unwrap();
        let mut gate = migration.begin().await.unwrap();
        let blocker: i32 =
            sqlx::query_scalar("SELECT pg_backend_pid() FROM pg_advisory_xact_lock(725619047199)")
                .fetch_one(&mut *gate)
                .await
                .unwrap();
        let mut writer = Box::pin(confirm(router, admin, &candidate, key));
        if !committing {
            // Arrival order is deliberately reversed: the later replay is ready first.
            let mut source = observer.begin().await.unwrap();
            sqlx::query("LOCK TABLE holotes.original_files IN ACCESS EXCLUSIVE MODE")
                .execute(&mut *source)
                .await
                .unwrap();
            let pid = sqlx::query_scalar("SELECT pg_backend_pid()")
                .fetch_one(&mut *source)
                .await
                .unwrap();
            tokio::select! {
                result = &mut writer => panic!("writer finished during preparation: {}", result.0),
                () = wait_for_import_lock(runtime, pid, true) => {}
            }
            assert_eq!(replay().await, saved);
            source.rollback().await.unwrap();
        }
        tokio::select! {
            result = &mut writer => panic!("writer missed audit barrier: {}", result.0),
            () = wait_for_import_lock(observer, blocker, false) => {}
        }
        let queue_replay = || async {
            let (pid, reads) = receipt_reads(runtime).await;
            let mut waiter = Box::pin(replay());
            tokio::select! {
                biased;
                result = &mut waiter => panic!("replay bypassed FIFO: {}", result.0),
                observed = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                    loop {
                        let (connection, now) = receipt_reads(runtime).await;
                        assert_eq!(connection, pid);
                        if now > reads {
                            assert_eq!(now, reads + 1);
                            break;
                        }
                    }
                }) => observed.expect("replay did not release its connection after lookup"),
            }
            (waiter,)
        };
        let full = || async {
            assert_eq!(
                confirm(router, &editor, &seed, Uuid::new_v4()).await,
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    json!({"code":"bank_capacity"})
                )
            );
        };
        let (cancelled,) = queue_replay().await;
        full().await;
        drop(cancelled);
        let (mut next,) = queue_replay().await;
        full().await;
        assert!(worker_state(observer).await == before);
        if committing {
            // The session passed preliminary authorization and has a valid receipt.
            assert_eq!(
                sqlx::query(
                    "UPDATE holotes.sessions SET created_at=clock_timestamp()-interval '1 day',
                expires_at=clock_timestamp()-interval '1 second' WHERE id=$1"
                )
                .bind(session)
                .execute(observer)
                .await
                .unwrap()
                .rows_affected(),
                1
            );
        }
        drop(writer);
        tokio::select! {
            biased;
            result = &mut next => panic!("queue released before transaction end: {}", result.0),
            () = async {
                full().await;
                assert!(worker_state(observer).await == before);
                let waiting: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted
                     AND classid=168 AND objid=(725619047114::bigint % 4294967296)::oid",
                ).fetch_one(observer).await.unwrap();
                assert_eq!(waiting, 0);
                wait_for_import_lock(observer, blocker, false).await;
            } => {}
        }
        gate.rollback().await.unwrap();
        if committing {
            assert_eq!(
                next.await,
                (StatusCode::UNAUTHORIZED, json!({"code":"unauthorized"}))
            );
        } else {
            assert_eq!(next.await, saved);
            assert!(worker_state(observer).await == before);
        }
        sqlx::query("DROP TRIGGER test_import_gate ON holotes.audit_events")
            .execute(migration)
            .await
            .unwrap();
    }
    sqlx::query("DROP FUNCTION holotes.test_import_gate()")
        .execute(migration)
        .await
        .unwrap();

    // Prove commit before retrying: replay must never repair a lost write.
    let results: Vec<Value> = sqlx::query_scalar(
        "SELECT r.result FROM holotes.command_receipts r
         JOIN holotes.import_batches b ON b.id::text=r.result->>'id'
         JOIN holotes.import_previews p ON p.id=b.preview_id AND p.actor_id=r.actor_id
         JOIN holotes.import_batch_operations l ON l.batch_id=b.id
         JOIN holotes.bank_transactions t ON t.id=l.transaction_id
         JOIN holotes.audit_events a ON a.bank_batch_id=b.id AND a.actor_id=r.actor_id
         WHERE r.operation='confirm_import' AND r.idempotency_key=$1 AND p.id=$2
           AND a.action='bank_import_confirmed' AND t.currency_code='RUB'
           AND t.amount_minor=456 AND t.signed_amount_minor=-456
           AND b.received=1 AND b.inserted=1 AND
           (SELECT import_revision FROM holotes.bank_import_revision WHERE singleton)=$3",
    )
    .bind(key)
    .bind(Uuid::parse_str(candidate["id"].as_str().unwrap()).unwrap())
    .bind(revision + 1)
    .fetch_all(observer)
    .await
    .unwrap();
    assert_eq!(results.len(), 1);
    let result = &results[0];
    let totals: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT count(*),sum(signed_amount_minor)::bigint,
         count(*) FILTER (WHERE currency_code='RUB' AND signed_amount_minor=123),
         (SELECT count(*) FROM holotes.import_batches),
         (SELECT count(*) FROM holotes.import_batch_operations)
         FROM holotes.bank_transactions",
    )
    .fetch_one(observer)
    .await
    .unwrap();
    assert_eq!(totals, (2, -333, 1, 2, 2));
    assert_eq!(
        result,
        &json!({"id":result["id"],"received":1,"inserted":1,"duplicates":0})
    );
    let committed = worker_state(observer).await;
    assert_eq!(
        confirm(router, admin, &candidate, key).await,
        (StatusCode::OK, result.clone())
    );
    assert!(worker_state(observer).await == committed);
}

async fn apply_job(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    actor: &str,
    key: Uuid,
) -> (StatusCode, Value) {
    let response = json_with_key(router, actor, "POST", "/rules/apply", &json!({}), key).await;
    if response.0 != StatusCode::ACCEPTED {
        return response;
    }
    let id = response.1["id"].as_str().unwrap();
    for _ in 0..200 {
        let state = get(router, &format!("/rules/jobs/{id}"), actor).await;
        if state.status != StatusCode::OK {
            return (state.status, state.body);
        }
        match state.body["status"].as_str().unwrap() {
            "succeeded" => return (StatusCode::OK, state.body["result"].clone()),
            "failed" => {
                return (
                    if state.body["error_code"] == "conflict" {
                        StatusCode::CONFLICT
                    } else {
                        StatusCode::SERVICE_UNAVAILABLE
                    },
                    state.body,
                );
            }
            _ => {}
        }
        if let Some((claimed, token)) = store.claim_rule_job().await.unwrap() {
            if let Err(error) = store.execute_rule_job(claimed, token).await {
                store
                    .finish_rule_job_failure(claimed, token, error)
                    .await
                    .unwrap();
            }
        } else {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
    panic!("job did not reach a terminal state");
}

pub(super) async fn snapshot_job_contract(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    admin: &str,
    migration: &Pool,
) {
    let rule = json!({"name":"job-snapshot-rule","priority":99,"is_active":true,"direction_filter":"any","match_field":"description","match_type":"contains","match_value":"job-snapshot","amount_operator":"any","amount_value_minor":null,"amount_value_to_minor":null,"pnl_include":false,"pnl_category_id":null,"cf_include":false,"cf_category_id":null});
    let created = modify(router, "POST", "/rules", admin, rule.clone()).await;
    assert_eq!(created.status, StatusCode::CREATED);
    let rule_id = created.body["id"].as_str().unwrap();
    let mut ids: Vec<i64> = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) SELECT lpad(to_hex(n),64,'f'),'2024-01-01','RUB',1,1,jsonb_build_object('description','job-snapshot','direction','Кредит') FROM generate_series(1,3) n RETURNING id")
        .fetch_all(migration).await.unwrap();
    ids.sort_unstable();
    let bank_totals =
        "SELECT count(*),sum(signed_amount_minor)::bigint FROM holotes.bank_transactions";
    let before: (i64, i64) = sqlx::query_as(bank_totals)
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(before, (3, 3));
    let admission_key = Uuid::new_v4();
    let queued = json_with_key(
        router,
        admin,
        "POST",
        "/rules/apply",
        &json!({}),
        admission_key,
    )
    .await;
    assert_eq!(queued.0, StatusCode::ACCEPTED);
    assert_eq!(
        json_with_key(
            router,
            admin,
            "POST",
            "/rules/apply",
            &json!({}),
            admission_key
        )
        .await,
        queued
    );
    assert_eq!(
        json_with_key(
            router,
            admin,
            "POST",
            "/rules/apply",
            &json!({"different":true}),
            admission_key
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let job = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
    create(router, admin, "job-other-editor", "editor").await;
    let other = sign_in(router, "job-other-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    assert_eq!(
        get(router, &format!("/rules/jobs/{job}"), &other)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let (claimed, first) = store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, job);
    store.capture_rule_job_snapshot(job, first).await.unwrap();

    // The fixture pool observes commits independently of the HTTP and worker pool.
    let snapshot = "SELECT status, snapshot_at IS NOT NULL,
                    ARRAY(SELECT transaction_id FROM holotes.classification_job_candidates
                          WHERE job_id=$1 ORDER BY transaction_id)
                    FROM holotes.background_jobs WHERE id=$1";
    let saved: (String, bool, Vec<i64>) = sqlx::query_as(snapshot)
        .bind(job)
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(saved, ("running".to_owned(), true, ids.clone()));
    let revision_sql = "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton";
    let revision: i64 = sqlx::query_scalar(revision_sql)
        .fetch_one(migration)
        .await
        .unwrap();
    let pending = preview(
        router,
        admin,
        format!("{HEADER}\n1;Дебет;01.01.2026;123.45;643;job-snapshot-import").as_bytes(),
    )
    .await;
    let preview_id = Uuid::parse_str(pending["id"].as_str().unwrap()).unwrap();
    let import_key = Uuid::new_v4();
    let pair = expected(router, admin).await;
    let (_, csrf) = proof(router, admin).await;
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/v1/imports/previews/{preview_id}/confirm"))
                .header("cookie", admin)
                .header("origin", ORIGIN)
                .header("x-csrf-token", csrf)
                .header("x-expected-user-id", pair.user_id.to_string())
                .header("x-expected-session-id", pair.session_id.to_string())
                .header("idempotency-key", import_key.to_string())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let request_id = response.headers()["x-request-id"]
        .to_str()
        .unwrap()
        .to_owned();
    let imported: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(status, StatusCode::OK, "{imported}");
    let batch = Uuid::parse_str(imported["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        imported,
        json!({"id":batch,"received":1,"inserted":1,"duplicates":0})
    );
    let persisted_batch: (Uuid, i32, i32) = sqlx::query_as(
        "SELECT preview_id, received, inserted FROM holotes.import_batches WHERE id=$1",
    )
    .bind(batch)
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(persisted_batch, (preview_id, 1, 1));
    let operations: Vec<(i64, String, i64, i64, String)> = sqlx::query_as(
        "SELECT t.id, t.currency_code, t.amount_minor, t.signed_amount_minor,
                t.source_fields->>'description'
         FROM holotes.import_batch_operations b
         JOIN holotes.bank_transactions t ON t.id=b.transaction_id WHERE b.batch_id=$1",
    )
    .bind(batch)
    .fetch_all(migration)
    .await
    .unwrap();
    assert_eq!(operations.len(), 1);
    let (new_id, currency, amount, signed_amount, description) = &operations[0];
    let new_id = *new_id;
    assert!(!saved.2.contains(&new_id));
    assert_eq!(
        (currency.as_str(), *amount, *signed_amount),
        ("RUB", 12_345, -12_345)
    );
    assert_eq!(description, "job-snapshot-import");
    let receipt: Value = sqlx::query_scalar(
        "SELECT result FROM holotes.command_receipts
         WHERE actor_id=$1 AND operation='confirm_import' AND idempotency_key=$2",
    )
    .bind(pair.user_id)
    .bind(import_key)
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(receipt, imported);
    let audit: Vec<(Option<Uuid>, Option<String>)> = sqlx::query_as(
        "SELECT actor_id, request_id FROM holotes.audit_events
         WHERE action='bank_import_confirmed' AND bank_batch_id=$1",
    )
    .bind(batch)
    .fetch_all(migration)
    .await
    .unwrap();
    assert_eq!(audit, vec![(Some(pair.user_id), Some(request_id))]);
    let imported_revision: i64 = sqlx::query_scalar(revision_sql)
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(imported_revision, revision + 1);
    let after_import: (i64, i64) = sqlx::query_as(bank_totals)
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(after_import, (4, -12_342));

    let manual = json!({"version":0,"pnl_include":false,"pnl_category_id":null,"cf_include":false,"cf_category_id":null,"comment":"manual after snapshot"});
    assert_eq!(
        classify_with_key(
            router,
            admin,
            &format!("/classifications/{}", ids[0]),
            &manual,
            Uuid::new_v4()
        )
        .await
        .0,
        StatusCode::OK
    );
    sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=$1")
        .bind(ids[1])
        .execute(migration)
        .await
        .unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let stale_store = store.clone();
    let stale = tokio::spawn(async move { stale_store.execute_rule_job(job, first).await });
    let mut waiting = false;
    for _ in 0..100 {
        waiting = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted)",
        )
        .fetch_one(&store.0)
        .await
        .unwrap();
        if waiting {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(waiting, "stale worker did not reach the bank lock");
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(job).execute(&store.0).await.unwrap();
    let (reclaimed, second) = store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(reclaimed, job);
    assert_ne!(first, second);
    blocker.rollback().await.unwrap();
    assert!(matches!(
        stale.await.unwrap(),
        Err(holotes_application::identity::Error::Conflict)
    ));
    store.execute_rule_job(job, second).await.unwrap();
    let state = get(router, &format!("/rules/jobs/{job}"), admin).await;
    assert_eq!(state.status, StatusCode::OK);
    assert_eq!(state.body["status"], "succeeded");
    assert_eq!(state.body["result"]["checked"], 3);
    assert_eq!(state.body["result"]["matched"], 1);
    assert_eq!(state.body["result"]["unmatched"], 0);
    assert_eq!(state.body["result"]["skipped_changed"], 1);
    assert_eq!(state.body["result"]["skipped_deleted"], 1);
    let finished: (String, bool, Vec<i64>) = sqlx::query_as(snapshot)
        .bind(job)
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(finished, ("succeeded".to_owned(), true, ids.clone()));
    let final_totals: (i64, i64) = sqlx::query_as(bank_totals)
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(final_totals, (3, -12_343));
    let manual_source: String =
        sqlx::query_scalar("SELECT source FROM holotes.classifications WHERE transaction_id=$1")
            .bind(ids[0])
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(manual_source, "manual");
    let new_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1")
            .bind(new_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(new_count, 0);
    let applied_rule = rule_id.parse::<i64>().unwrap();
    let classification: (String, Option<i64>, Option<i64>) = sqlx::query_as(
        "SELECT source, applied_rule_id, applied_rule_version FROM holotes.classifications
         WHERE transaction_id=$1",
    )
    .bind(ids[2])
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(
        classification,
        ("rule".to_owned(), Some(applied_rule), Some(1))
    );
    let history: Vec<(i64, i64, i64)> = sqlx::query_as(
        "SELECT transaction_id, rule_id, rule_version FROM holotes.classification_rule_applications
         WHERE rule_id=$1 OR transaction_id=$2",
    )
    .bind(applied_rule)
    .bind(new_id)
    .fetch_all(migration)
    .await
    .unwrap();
    assert_eq!(history, vec![(ids[2], applied_rule, 1)]);
    let conflict = json_with_key(
        router,
        admin,
        "POST",
        "/rules/apply",
        &json!({}),
        Uuid::new_v4(),
    )
    .await;
    let conflict_id = Uuid::parse_str(conflict.1["id"].as_str().unwrap()).unwrap();
    let (claimed, lease) = store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, conflict_id);
    let before = worker_state(migration).await;
    sqlx::query("UPDATE holotes.system_metadata SET schema_version=schema_version+1")
        .execute(migration)
        .await
        .unwrap();
    let denied = store.capture_rule_job_snapshot(claimed, lease).await;
    sqlx::query("UPDATE holotes.system_metadata SET schema_version=schema_version-1")
        .execute(migration)
        .await
        .unwrap();
    assert_eq!(
        denied.unwrap_err(),
        holotes_application::identity::Error::Unavailable
    );
    assert!(worker_state(migration).await == before);
    let prepared = store.prepare_rule_job(claimed, lease).await.unwrap();
    let captured = worker_state(migration).await;
    sqlx::query("REVOKE SELECT ON holotes.system_metadata FROM holotes_runtime")
        .execute(migration)
        .await
        .unwrap();
    let denied = store.complete_rule_job(prepared).await;
    sqlx::query("GRANT SELECT ON holotes.system_metadata TO holotes_runtime")
        .execute(migration)
        .await
        .unwrap();
    assert_eq!(
        denied.unwrap_err(),
        holotes_application::identity::Error::Unavailable
    );
    assert!(worker_state(migration).await == captured);
    store
        .capture_rule_job_snapshot(claimed, lease)
        .await
        .unwrap();
    let mut changed_rule = rule.clone();
    changed_rule["name"] = json!("changed-after-snapshot");
    assert_eq!(
        modify(
            router,
            "PUT",
            &format!("/rules/{rule_id}"),
            admin,
            json!({"version":1,"rule":changed_rule})
        )
        .await
        .status,
        StatusCode::OK
    );
    let error = store.execute_rule_job(claimed, lease).await.unwrap_err();
    assert_eq!(error, holotes_application::identity::Error::Conflict);
    store
        .finish_rule_job_failure(claimed, lease, error)
        .await
        .unwrap();
    let state = get(router, &format!("/rules/jobs/{claimed}"), admin).await;
    assert_eq!(state.body["status"], "failed");
    assert_eq!(state.body["error_code"], "conflict");
    let new_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1")
            .bind(new_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(new_count, 0);
    let lock_user = create(router, admin, "job-lock-order-editor", "editor").await;
    let lock_cookie = sign_in(router, "job-lock-order-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let lock_job = json_with_key(
        router,
        &lock_cookie,
        "POST",
        "/rules/apply",
        &json!({}),
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(lock_job.0, StatusCode::ACCEPTED);
    let lock_job = Uuid::parse_str(lock_job.1["id"].as_str().unwrap()).unwrap();
    let (claimed, lease) = store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, lock_job);
    store
        .capture_rule_job_snapshot(claimed, lease)
        .await
        .unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let waiting_store = store.clone();
    let worker = tokio::spawn(async move { waiting_store.execute_rule_job(claimed, lease).await });
    let mut waiting = false;
    for _ in 0..100 {
        waiting = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted)",
        )
        .fetch_one(&store.0)
        .await
        .unwrap();
        if waiting {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(waiting, "worker did not wait for bank lock");
    assert_eq!(
        modify(
            router,
            "PATCH",
            &format!("/users/{lock_user}"),
            admin,
            json!({"version":1,"role":"viewer"})
        )
        .await
        .status,
        StatusCode::OK
    );
    blocker.rollback().await.unwrap();
    worker.await.unwrap().unwrap();
    let state = get(router, &format!("/rules/jobs/{lock_job}"), admin).await;
    assert_eq!(
        (
            state.body["status"].as_str(),
            state.body["error_code"].as_str()
        ),
        (Some("failed"), Some("permission_revoked"))
    );
    let untouched: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1")
            .bind(new_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(untouched, 0);
    #[cfg(unix)]
    restart_worker_before_commit(router, store, admin, migration, new_id).await;
    sqlx::query("DELETE FROM holotes.import_batches WHERE id=$1")
        .bind(batch)
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=ANY($1)")
        .bind(&[ids[0], ids[2], new_id][..])
        .execute(migration)
        .await
        .unwrap();
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("/rules/{rule_id}?version=2"),
            admin,
            json!({})
        )
        .await
        .status,
        StatusCode::OK
    );
    snapshot_size_contract(router, store, admin, migration).await;
}

async fn snapshot_size_contract(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    admin: &str,
    migration: &Pool,
) {
    const LIMIT: i64 = 67_108_864;
    assert_eq!(count(migration).await, 0);
    let rule = json!({"name":"snapshot-size","priority":99,"is_active":true,"direction_filter":"any","match_field":"description","match_type":"contains","match_value":"size-fixture","amount_operator":"any","amount_value_minor":null,"amount_value_to_minor":null,"pnl_include":false,"pnl_category_id":null,"cf_include":false,"cf_category_id":null});
    let rule = modify(router, "POST", "/rules", admin, rule).await;
    assert_eq!(rule.status, StatusCode::CREATED);
    let rule_id = rule.body["id"].as_str().unwrap();
    for over in [false, true] {
        // 501 facts force two chunks; the JSONB text overhead is calculated by PostgreSQL.
        let ids: Vec<i64> = sqlx::query_scalar("WITH sizes AS (SELECT octet_length(jsonb_build_object('description','size-fixture','padding','')::text) AS base), facts AS (SELECT n, ($1::bigint-501*base)/501 + CASE WHEN n <= ($1::bigint-501*base)%501 THEN 1 ELSE 0 END + CASE WHEN $2 AND n=501 THEN 1 ELSE 0 END AS padding FROM generate_series(1,501) n CROSS JOIN sizes) INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) SELECT CASE WHEN $2 THEN 'a036b6' ELSE 'a036b5' END || lpad(to_hex(n),58,'0'),'2024-01-01','RUB',1,1,jsonb_build_object('description','size-fixture','padding',repeat('x',padding::int)) FROM facts RETURNING id")
            .bind(LIMIT).bind(over).fetch_all(migration).await.unwrap();
        let bytes: i64 = sqlx::query_scalar("SELECT sum(octet_length(source_fields::text))::bigint FROM holotes.bank_transactions WHERE id=ANY($1)")
            .bind(&ids).fetch_one(migration).await.unwrap();
        assert_eq!(bytes, LIMIT + i64::from(over));
        let queued = json_with_key(
            router,
            admin,
            "POST",
            "/rules/apply",
            &json!({}),
            Uuid::new_v4(),
        )
        .await;
        assert_eq!(queued.0, StatusCode::ACCEPTED);
        let job = Uuid::parse_str(queued.1["id"].as_str().unwrap()).unwrap();
        let (claimed, lease) = store.claim_rule_job().await.unwrap().unwrap();
        assert_eq!(claimed, job);
        let captured = store.capture_rule_job_snapshot(job, lease).await;
        if over {
            assert_eq!(
                captured.unwrap_err(),
                holotes_application::identity::Error::BankCapacity
            );
            let state: (bool, i64, i64, i64) = sqlx::query_as("SELECT snapshot_at IS NOT NULL,(SELECT count(*) FROM holotes.classification_job_candidates WHERE job_id=$1),(SELECT count(*) FROM holotes.classifications WHERE transaction_id=ANY($2)),(SELECT coalesce(sum(signed_amount_minor),0)::bigint FROM holotes.bank_transactions WHERE id=ANY($2)) FROM holotes.background_jobs WHERE id=$1")
                .bind(job).bind(&ids).fetch_one(migration).await.unwrap();
            assert_eq!(state, (false, 0, 0, 501));
            store
                .finish_rule_job_failure(
                    job,
                    lease,
                    holotes_application::identity::Error::BankCapacity,
                )
                .await
                .unwrap();
        } else {
            captured.unwrap();
            // Repeat at the exact limit through the restored-snapshot branch.
            store.capture_rule_job_snapshot(job, lease).await.unwrap();
            // A restored snapshot must still enforce the budget and retain its original IDs.
            sqlx::query("UPDATE holotes.bank_transactions SET source_fields=jsonb_set(source_fields,'{padding}',to_jsonb((source_fields->>'padding') || 'x')) WHERE id=$1").bind(ids[0]).execute(migration).await.unwrap();
            assert_eq!(
                store
                    .capture_rule_job_snapshot(job, lease)
                    .await
                    .unwrap_err(),
                holotes_application::identity::Error::BankCapacity
            );
            let saved: (bool, i64) = sqlx::query_as("SELECT snapshot_at IS NOT NULL,(SELECT count(*) FROM holotes.classification_job_candidates WHERE job_id=$1) FROM holotes.background_jobs WHERE id=$1").bind(job).fetch_one(migration).await.unwrap();
            assert_eq!(saved, (true, 501));
            sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=$1")
                .bind(ids[1])
                .execute(migration)
                .await
                .unwrap();
            store.capture_rule_job_snapshot(job, lease).await.unwrap();
            store.execute_rule_job(job, lease).await.unwrap();
            let state = get(router, &format!("/rules/jobs/{job}"), admin).await;
            assert_eq!(state.body["status"], "succeeded");
            assert_eq!(state.body["result"]["checked"], 501);
            assert_eq!(state.body["result"]["matched"], 500);
            assert_eq!(state.body["result"]["skipped_deleted"], 1);
            let totals: (i64, i64) = sqlx::query_as("SELECT count(*),coalesce(sum(t.signed_amount_minor),0)::bigint FROM holotes.bank_transactions t JOIN holotes.classifications c ON c.transaction_id=t.id WHERE t.id=ANY($1)").bind(&ids).fetch_one(migration).await.unwrap();
            assert_eq!(totals, (500, 500));
        }
        sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=ANY($1)")
            .bind(&ids)
            .execute(migration)
            .await
            .unwrap();
    }
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("/rules/{rule_id}?version=1"),
            admin,
            json!({})
        )
        .await
        .status,
        StatusCode::OK
    );
}

#[cfg(unix)]
async fn restart_worker_before_commit(
    router: &Router,
    store: &holotes_postgres::identity::IdentityStore,
    admin: &str,
    migration: &Pool,
    transaction_id: i64,
) {
    struct Server(std::process::Child);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    fn start_server() -> Server {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let child = std::process::Command::new(env!("CARGO_BIN_EXE_holotes-server"))
            .arg("serve")
            .env("HOLOTES_DB_HOST", "127.0.0.1")
            .env(
                "HOLOTES_DB_PORT",
                std::env::var("HOLOTES_TEST_DB_PORT").unwrap(),
            )
            .env("HOLOTES_DB_NAME", crate::BANKING_TEST_DB)
            .env("HOLOTES_DB_TLS", "disable")
            .env("HOLOTES_PUBLIC_BIND", format!("127.0.0.1:{port}"))
            .env("HOLOTES_WEB_ORIGIN", ORIGIN)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        Server(child)
    }
    let response = json_with_key(
        router,
        admin,
        "POST",
        "/rules/apply",
        &json!({}),
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(response.0, StatusCode::ACCEPTED);
    let id = Uuid::parse_str(response.1["id"].as_str().unwrap()).unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let server = start_server();
    let mut captured = false;
    for _ in 0..100 {
        let state: Option<(String, bool)> = sqlx::query_as(
            "SELECT status,snapshot_at IS NOT NULL FROM holotes.background_jobs WHERE id=$1",
        )
        .bind(id)
        .fetch_optional(&store.0)
        .await
        .unwrap();
        if state == Some(("running".to_owned(), true)) {
            captured = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(captured, "worker did not capture the job");
    drop(server); // SIGKILL before the bank lock can be acquired.
    blocker.rollback().await.unwrap();
    let before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1")
            .bind(transaction_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(before, 0);
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(id).execute(migration).await.unwrap();
    let restarted = start_server();
    let mut status = String::new();
    for _ in 0..200 {
        status = sqlx::query_scalar("SELECT status FROM holotes.background_jobs WHERE id=$1")
            .bind(id)
            .fetch_one(migration)
            .await
            .unwrap();
        if status == "succeeded" || status == "failed" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(status, "succeeded");
    let applied: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1 AND source='rule'",
    )
    .bind(transaction_id)
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(applied, 1);
    drop(restarted);
    let after_commit = start_server();
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let persisted: String =
        sqlx::query_scalar("SELECT status FROM holotes.background_jobs WHERE id=$1")
            .bind(id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(persisted, "succeeded");
    let history: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM holotes.classification_rule_applications WHERE transaction_id=$1",
    )
    .bind(transaction_id)
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(history, 1);
    drop(after_commit);

    let response = json_with_key(
        router,
        admin,
        "POST",
        "/rules/apply",
        &json!({}),
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(response.0, StatusCode::ACCEPTED);
    let graceful_id = Uuid::parse_str(response.1["id"].as_str().unwrap()).unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let mut graceful = start_server();
    let mut captured = false;
    for _ in 0..100 {
        let state: Option<(String, bool)> = sqlx::query_as(
            "SELECT status,snapshot_at IS NOT NULL FROM holotes.background_jobs WHERE id=$1",
        )
        .bind(graceful_id)
        .fetch_optional(&store.0)
        .await
        .unwrap();
        if state == Some(("running".to_owned(), true)) {
            captured = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(captured, "worker did not capture the shutdown fixture");
    let signal = std::process::Command::new("sh")
        .arg("-c")
        .arg("kill -TERM \"$1\"")
        .arg("sh")
        .arg(graceful.0.id().to_string())
        .status()
        .unwrap();
    assert!(signal.success());
    blocker.rollback().await.unwrap();
    let mut exit = None;
    for _ in 0..200 {
        exit = graceful.0.try_wait().unwrap();
        if exit.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        exit.is_some_and(|status| status.success()),
        "graceful worker shutdown did not finish"
    );
    let state: String =
        sqlx::query_scalar("SELECT status FROM holotes.background_jobs WHERE id=$1")
            .bind(graceful_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(state, "succeeded");
}

pub(super) async fn exercise(router: &Router, admin: &str, migration: &Pool, runtime: &Pool) {
    let job_store = holotes_postgres::identity::IdentityStore(runtime.clone());
    let editor_id = create(router, admin, "bank-editor", "editor").await;
    let editor = sign_in(router, "bank-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    create(router, admin, "bank-viewer", "viewer").await;
    let viewer = sign_in(router, "bank-viewer", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    import_size::check(router, &editor, &viewer, migration).await;
    for path in ["/transactions", "/imports"] {
        assert_eq!(get(router, path, &viewer).await.status, 403);
    }
    assert_eq!(
        request(
            router,
            &viewer,
            "POST",
            "/imports/previews",
            None,
            DEMO.to_vec()
        )
        .await
        .0,
        403
    );
    assert_eq!(
        clear_bank(router, &job_store, migration, &editor, Uuid::new_v4())
            .await
            .0,
        403
    );

    let invalid = preview(
        router,
        admin,
        format!("{HEADER}\n1;Дебет;01.01.2026;1e3;643;test").as_bytes(),
    )
    .await;
    assert_eq!(invalid["errors"][0]["code"], "amount_invalid");
    assert_eq!(
        confirm(router, admin, &invalid, Uuid::new_v4()).await.0,
        409
    );
    for (currency, code) in [
        ("", "currency_missing"),
        ("840", "currency_unsupported"),
        ("ZYZ", "currency_unsupported"),
    ] {
        let candidate = preview(
            router,
            admin,
            format!("{HEADER}\n1;Дебет;01.01.2026;1;{currency};test").as_bytes(),
        )
        .await;
        assert_eq!(candidate["errors"][0]["code"], code);
        assert_eq!(candidate["received"], 0);
        assert_eq!(
            confirm(router, admin, &candidate, Uuid::new_v4()).await.0,
            409
        );
    }

    let sample = preview(router, admin, DEMO).await;
    assert_eq!(sample["received"], 877);
    assert_eq!(sample["raw_rows"], 877);
    assert_eq!(sample["errors"], json!([]));
    assert_eq!(sample["rows"].as_array().unwrap().len(), 20);
    assert_eq!(
        confirm(router, &editor, &sample, Uuid::new_v4()).await.0,
        409
    );
    let bad_origin = Request::builder()
        .method("POST")
        .uri("/api/v1/imports/previews")
        .header("cookie", admin)
        .header("origin", "https://incorrect.test")
        .header("content-type", "application/octet-stream")
        .body(Body::from(DEMO))
        .unwrap();
    assert_eq!(
        router.clone().oneshot(bad_origin).await.unwrap().status(),
        403
    );
    assert_eq!(count(migration).await, 0);
    let first_key = Uuid::new_v4();
    let (status, first) = confirm(router, admin, &sample, first_key).await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(
        (&first["received"], &first["inserted"], &first["duplicates"]),
        (&json!(877), &json!(877), &json!(0))
    );
    let sample_id = Uuid::parse_str(sample["id"].as_str().unwrap()).unwrap();
    sqlx::query(
        "UPDATE holotes.import_previews SET created_at=clock_timestamp()-interval '2 hours',
        expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1",
    )
    .bind(sample_id)
    .execute(migration)
    .await
    .unwrap();
    assert_eq!(confirm(router, admin, &sample, first_key).await.1, first);
    assert_eq!(confirm(router, admin, &sample, Uuid::new_v4()).await.0, 409);
    let different_preview = preview(router, admin, DEMO).await;
    assert_eq!(
        confirm(router, admin, &different_preview, first_key)
            .await
            .0,
        409
    );
    let (status, second) = confirm(router, admin, &different_preview, Uuid::new_v4()).await;
    assert_eq!(status, 200, "{second}");
    assert_eq!(second["inserted"], 0);
    assert_eq!(second["duplicates"], 877);
    let categories = get(router, "/categories", &editor).await;
    assert_eq!(categories.status, 200);
    assert_eq!(categories.body.as_array().unwrap().len(), 28);
    let custom = modify(
        router,
        "POST",
        "/categories",
        &editor,
        json!({"report_kind":"pnl","name":"Своя категория"}),
    )
    .await;
    assert_eq!(custom.status, 201);
    assert_eq!(custom.body["custom_name"], "Своя категория");
    assert_eq!(
        modify(
            router,
            "POST",
            "/categories",
            &viewer,
            json!({"report_kind":"pnl","name":"Запрещено"})
        )
        .await
        .status,
        403
    );
    assert_eq!(get(router, "/categories", &viewer).await.status, 403);
    let queue = get(router, "/classifications?size=25", &editor).await;
    assert_eq!(queue.status, 200, "{:?}", queue.body);
    assert_eq!(queue.body["metrics"]["count"], "877");
    // Python v0.2.3 build_unclassified_summary on the synthetic demo statement.
    assert_eq!(queue.body["metrics"]["inflow"], "2539614286");
    assert_eq!(queue.body["metrics"]["outflow"], "2322281353");
    assert_eq!(queue.body["metrics"]["net"], "217332933");
    let rule = json!({"name":"Synthetic rule","priority":10,"is_active":true,
        "direction_filter":"any","match_field":"description","match_type":"contains",
        "match_value":"test","amount_operator":"any","amount_value_minor":null,
        "amount_value_to_minor":null,"pnl_include":false,"pnl_category_id":null,
        "cf_include":false,"cf_category_id":null});
    assert_eq!(
        modify(router, "POST", "/rules", &viewer, rule.clone())
            .await
            .status,
        403
    );
    let rule_key = Uuid::new_v4();
    let created = json_with_key(router, &editor, "POST", "/rules", &rule, rule_key).await;
    assert_eq!(created.0, 201, "{:?}", created.1);
    assert_eq!(
        json_with_key(router, &editor, "POST", "/rules", &rule, rule_key).await,
        created
    );
    let mut different_rule = rule.clone();
    different_rule["name"] = json!("different");
    assert_eq!(
        json_with_key(router, &editor, "POST", "/rules", &different_rule, rule_key)
            .await
            .0,
        409
    );
    let rule_id = created.1["id"].as_str().unwrap();
    assert_eq!(get(router, "/rules", &viewer).await.status, 403);
    assert_eq!(
        get(router, "/rules", &editor)
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let exported = get(router, "/rules/config", &editor).await;
    assert_eq!(exported.status, 200);
    assert_eq!(exported.body["schema_version"], 2);
    let bytes = serde_json::to_vec(&exported.body).unwrap();
    let mut boundary = bytes.clone();
    boundary.resize(1_048_576, b' ');
    let path = "/rules/config/previews";
    let original_sha = holotes_application::banking::sha256(&boundary);
    let (status, without_length) =
        request(router, &editor, "POST", path, None, boundary.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    let response = request_with_content_length(router, &editor, path, boundary.clone()).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    let with_length: Value = serde_json::from_slice(&body).unwrap();
    assert_ne!(without_length["id"], with_length["id"]);
    for preview in [without_length, with_length] {
        let id = Uuid::parse_str(preview["id"].as_str().unwrap()).unwrap();
        assert_eq!(preview["sha256"], original_sha);
        let stored: (Uuid, String) = sqlx::query_as(
            "SELECT actor_id, original_sha FROM holotes.rule_config_previews WHERE id=$1",
        )
        .bind(id)
        .fetch_one(migration)
        .await
        .unwrap();
        assert_eq!(
            stored,
            (Uuid::parse_str(&editor_id).unwrap(), original_sha.clone())
        );
    }

    let before_rejections = rule_import_state(migration).await;
    boundary.push(b' ');
    assert_eq!(
        request(router, &editor, "POST", path, None, boundary.clone())
            .await
            .0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(rule_import_state(migration).await, before_rejections);
    assert_eq!(
        request_with_content_length(router, &editor, path, boundary)
            .await
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(rule_import_state(migration).await, before_rejections);
    assert_eq!(
        request(router, &viewer, "POST", path, None, bytes.clone())
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(rule_import_state(migration).await, before_rejections);
    let (_, csrf) = proof(router, &editor).await;
    let failing_stream = futures_util::stream::once(async {
        Err::<axum::body::Bytes, _>(std::io::Error::other("synthetic body read failure"))
    });
    let failing_request = Request::builder()
        .method("POST")
        .uri("/api/v1/rules/config/previews")
        .header("cookie", &editor)
        .header("x-csrf-token", csrf)
        .header("origin", ORIGIN)
        .header("content-type", "application/octet-stream")
        .body(Body::from_stream(failing_stream))
        .unwrap();
    let response = router.clone().oneshot(failing_request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response_body = to_bytes(response.into_body(), 65536).await.unwrap();
    let response_json: Value = serde_json::from_slice(&response_body).unwrap();
    assert_eq!(response_json["code"], "invalid_input");
    assert_eq!(rule_import_state(migration).await, before_rejections);
    let _limited_id = create(router, admin, "rules-preview-limit", "editor").await;
    let limited_editor = sign_in(router, "rules-preview-limit", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let config_bytes = serde_json::to_vec(&exported.body).unwrap();
    for _ in 0..50 {
        assert_eq!(
            request(
                router,
                &limited_editor,
                "POST",
                "/rules/config/previews",
                None,
                config_bytes.clone()
            )
            .await
            .0,
            201
        );
    }
    assert_eq!(
        request(
            router,
            &limited_editor,
            "POST",
            "/rules/config/previews",
            None,
            config_bytes
        )
        .await
        .0,
        429
    );
    assert_eq!(get(router, "/rules/config", &viewer).await.status, 403);
    let preview_rules = request(
        router,
        &editor,
        "POST",
        "/rules/config/previews",
        None,
        bytes.clone(),
    )
    .await;
    assert_eq!(preview_rules.0, 201, "{:?}", preview_rules.1);
    assert_eq!(preview_rules.1["duplicates_in_database"], 1);
    let config_id = preview_rules.1["id"].as_str().unwrap();
    let confirm_path = format!("/rules/config/previews/{config_id}/confirm");
    let merge_key = Uuid::new_v4();
    let merge = json_with_key(
        router,
        &editor,
        "POST",
        &confirm_path,
        &json!({"mode":"merge"}),
        merge_key,
    )
    .await;
    assert_eq!(merge.0, 200, "{:?}", merge.1);
    assert_eq!(merge.1["inserted"], 0);
    assert_eq!(merge.1["skipped_duplicates"], 1);
    assert_eq!(
        json_with_key(
            router,
            &editor,
            "POST",
            &confirm_path,
            &json!({"mode":"merge"}),
            merge_key
        )
        .await,
        merge
    );
    // A receipt key binds the preview as well as the mode, and previews are private.
    let another_preview = request(
        router,
        &editor,
        "POST",
        "/rules/config/previews",
        None,
        bytes.clone(),
    )
    .await;
    assert_eq!(another_preview.0, 201);
    let another_path = format!(
        "/rules/config/previews/{}/confirm",
        another_preview.1["id"].as_str().unwrap()
    );
    assert_eq!(
        json_with_key(
            router,
            &editor,
            "POST",
            &another_path,
            &json!({"mode":"merge"}),
            merge_key
        )
        .await
        .0,
        409
    );
    assert_eq!(
        json_with_key(
            router,
            admin,
            "POST",
            &another_path,
            &json!({"mode":"merge"}),
            Uuid::new_v4()
        )
        .await
        .0,
        404
    );
    sqlx::query("UPDATE holotes.rule_config_previews SET created_at=clock_timestamp()-interval '2 hours', expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1")
        .bind(Uuid::parse_str(another_preview.1["id"].as_str().unwrap()).unwrap())
        .execute(migration).await.unwrap();
    assert_eq!(
        json_with_key(
            router,
            &editor,
            "POST",
            &another_path,
            &json!({"mode":"merge"}),
            Uuid::new_v4()
        )
        .await
        .0,
        404
    );
    assert_eq!(
        json_with_key(
            router,
            &editor,
            "POST",
            &confirm_path,
            &json!({"mode":"replace"}),
            merge_key
        )
        .await
        .0,
        403
    );
    let mut invalid_config = exported.body.clone();
    invalid_config["unexpected"] = json!(true);
    assert_eq!(
        request(
            router,
            &editor,
            "POST",
            "/rules/config/previews",
            None,
            serde_json::to_vec(&invalid_config).unwrap()
        )
        .await
        .0,
        400
    );
    let stale_preview = request(
        router,
        &editor,
        "POST",
        "/rules/config/previews",
        None,
        bytes,
    )
    .await;
    assert_eq!(stale_preview.0, 201);
    let rule_path = format!("/rules/{rule_id}");
    let update = modify(
        router,
        "PUT",
        &rule_path,
        &editor,
        json!({"version":1,"rule":rule}),
    )
    .await;
    assert_eq!(update.status, 200, "{:?}", update.body);
    assert_eq!(update.body["version"], 2);
    let stale_path = format!(
        "/rules/config/previews/{}/confirm",
        stale_preview.1["id"].as_str().unwrap()
    );
    assert_eq!(
        json_with_key(
            router,
            &editor,
            "POST",
            &stale_path,
            &json!({"mode":"merge"}),
            Uuid::new_v4()
        )
        .await
        .0,
        409
    );
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("{rule_path}?version=2"),
            &viewer,
            json!({})
        )
        .await
        .status,
        403
    );
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("{rule_path}?version=2"),
            &editor,
            json!({})
        )
        .await
        .status,
        200
    );
    let category_preview = request(
        router,
        &editor,
        "POST",
        "/rules/config/previews",
        None,
        serde_json::to_vec(&exported.body).unwrap(),
    )
    .await;
    assert_eq!(category_preview.0, 201);
    let category_path = format!(
        "/rules/config/previews/{}/confirm",
        category_preview.1["id"].as_str().unwrap()
    );
    let duplicate_category = modify(
        router,
        "POST",
        "/categories",
        &editor,
        json!({"report_kind":"pnl","name":"Выручка"}),
    )
    .await;
    assert_eq!(duplicate_category.status, 201);
    assert_eq!(
        json_with_key(
            router,
            &editor,
            "POST",
            &category_path,
            &json!({"mode":"merge"}),
            Uuid::new_v4()
        )
        .await
        .0,
        409
    );
    let mut ambiguous_config = exported.body.clone();
    ambiguous_config["rules"][0]["pnl_action"] = json!("Включить");
    ambiguous_config["rules"][0]["pnl_category"] = json!("Выручка");
    assert_eq!(
        request(
            router,
            &editor,
            "POST",
            "/rules/config/previews",
            None,
            serde_json::to_vec(&ambiguous_config).unwrap()
        )
        .await
        .0,
        409
    );
    let transaction_id = queue.body["items"][0]["id"].as_str().unwrap();
    let path = format!("/classifications/{transaction_id}");
    let classification_path = path.clone();
    let input = json!({"version":0,"pnl_include":true,"pnl_category_id":1,
        "cf_include":false,"cf_category_id":null,"comment":"synthetic"});
    assert_eq!(
        modify(router, "PUT", &path, &viewer, input.clone())
            .await
            .status,
        403
    );
    let (a, b) = tokio::join!(
        modify(router, "PUT", &path, &editor, input.clone()),
        modify(router, "PUT", &path, admin, input.clone())
    );
    assert!(matches!(
        (a.status.as_u16(), b.status.as_u16()),
        (200, 409) | (409, 200)
    ));
    let stored: (Option<bool>, Option<bool>, String, i64) = sqlx::query_as(
        "SELECT pnl_include,cf_include,comment,version FROM holotes.classifications WHERE transaction_id=$1",
    ).bind(transaction_id.parse::<i64>().unwrap()).fetch_one(migration).await.unwrap();
    assert_eq!(stored, (Some(true), Some(false), "synthetic".into(), 1));
    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM holotes.audit_events WHERE action='classification_changed' AND bank_transaction_id=$1",
    ).bind(transaction_id.parse::<i64>().unwrap()).fetch_one(migration).await.unwrap();
    assert_eq!(audit_count, 1);
    assert_eq!(
        get(router, "/classifications?size=25", &editor).await.body["metrics"]["count"],
        "876"
    );
    assert_eq!(
        modify(
            router,
            "PUT",
            &path,
            &editor,
            json!({"version":1,"pnl_include":true,"pnl_category_id":null,
          "cf_include":false,"cf_category_id":null,"comment":""})
        )
        .await
        .status,
        400
    );
    let update = json!({"version":1,"pnl_include":false,"pnl_category_id":null,
        "cf_include":true,"cf_category_id":14,"comment":"revised"});
    sqlx::query("CREATE FUNCTION holotes.reject_classification_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='classification_changed' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$")
        .execute(migration).await.unwrap();
    sqlx::query("CREATE TRIGGER reject_classification_audit BEFORE INSERT ON holotes.audit_events FOR EACH ROW EXECUTE FUNCTION holotes.reject_classification_audit()")
        .execute(migration).await.unwrap();
    assert_eq!(
        modify(router, "PUT", &path, &editor, update.clone())
            .await
            .status,
        503
    );
    let version: i64 =
        sqlx::query_scalar("SELECT version FROM holotes.classifications WHERE transaction_id=$1")
            .bind(transaction_id.parse::<i64>().unwrap())
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(version, 1);
    sqlx::query("DROP TRIGGER reject_classification_audit ON holotes.audit_events")
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION holotes.reject_classification_audit()")
        .execute(migration)
        .await
        .unwrap();
    let replay_key = Uuid::new_v4();
    let accepted = classify_with_key(router, &editor, &path, &update, replay_key).await;
    assert_eq!(accepted.0, 200);
    assert_eq!(
        classify_with_key(router, &editor, &path, &update, replay_key).await,
        accepted
    );
    let changed = json!({"version":1,"pnl_include":false,"pnl_category_id":null,
        "cf_include":true,"cf_category_id":14,"comment":"changed"});
    assert_eq!(
        classify_with_key(router, &editor, &path, &changed, replay_key)
            .await
            .0,
        409
    );
    let racer_id = create(router, admin, "classification-racer", "editor").await;
    let racer = sign_in(router, "classification-racer", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let new_input = json!({"version":2,"pnl_include":false,"pnl_category_id":null,
        "cf_include":false,"cf_category_id":null,"comment":"race"});
    let racer_path = format!("/users/{racer_id}");
    let (change, save) = tokio::join!(
        modify(
            router,
            "PATCH",
            &racer_path,
            admin,
            json!({"version":1,"role":"viewer"})
        ),
        classify_with_key(router, &racer, &path, &new_input, Uuid::new_v4()),
    );
    assert_eq!(change.status, 200);
    assert!(matches!(save.0.as_u16(), 200 | 403));
    assert_eq!(
        classify_with_key(router, &racer, &path, &new_input, Uuid::new_v4())
            .await
            .0,
        403
    );
    let totals = get(router, "/transactions?size=25", admin).await;
    assert_eq!(totals.status, 200, "{:?}", totals.body);
    assert_eq!(totals.body["total"], 877);
    assert_eq!(totals.body["income"]["minor_units"], "2539614286");
    assert_eq!(totals.body["expense"]["minor_units"], "2322281353");
    assert_eq!(totals.body["net"]["minor_units"], "217332933");
    assert_eq!(totals.body["balance"], totals.body["net"]);
    assert_eq!(totals.body["net"]["currency"], "RUB");
    let distribution: (i64, i64, String, String) = sqlx::query_as(
        "SELECT count(*) FILTER(WHERE signed_amount_minor>0), count(*) FILTER(WHERE signed_amount_minor<0),
           min(posted_at::date)::text,max(posted_at::date)::text FROM holotes.bank_transactions",
    ).fetch_one(migration).await.unwrap();
    assert_eq!(
        distribution,
        (357, 520, "2024-08-01".into(), "2026-07-31".into())
    );
    assert_eq!(totals.body["items"].as_array().unwrap().len(), 25);
    let page_two = get(router, "/transactions?page=2&size=25", admin).await;
    assert_eq!(page_two.body["net"], totals.body["net"]);
    assert_ne!(
        page_two.body["items"][0]["id"],
        totals.body["items"][0]["id"]
    );
    let period = get(
        router,
        "/transactions?start=2024-08-01&end=2024-08-01",
        admin,
    )
    .await;
    assert_eq!(period.body["total"], 1);
    assert_eq!(period.body["income"]["minor_units"], "12500000");
    assert_eq!(period.body["balance"], totals.body["balance"]);
    let batches = get(router, "/imports", admin).await;
    assert_eq!(batches.body["total"], 2);
    let distinct_originals: i64 = sqlx::query_scalar(
        "SELECT count(DISTINCT p.original_sha) FROM holotes.import_batches b
         JOIN holotes.import_previews p ON p.id=b.preview_id",
    )
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(distinct_originals, 1);
    for batch in [&first, &second] {
        let id = batch["id"].as_str().unwrap();
        let links = get(router, &format!("/imports/{id}/transactions"), &editor).await;
        assert_eq!(links.body["total"], 877);
        assert_eq!(
            get(router, &format!("/imports/{id}/transactions"), &viewer)
                .await
                .status,
            403
        );
    }
    let first_id = first["id"].as_str().unwrap();
    let original = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/v1/imports/{first_id}/original"))
                .header("cookie", &editor)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(original.status(), 200);
    assert!(
        original.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .starts_with("attachment;")
    );
    assert_eq!(
        to_bytes(original.into_body(), DEMO.len())
            .await
            .unwrap()
            .as_ref(),
        DEMO
    );
    let delete_key = Uuid::new_v4();
    let path = format!("/imports/{first_id}");
    let deletion = remove(router, admin, &path, delete_key).await;
    assert_eq!(deletion.0, 200);
    assert_eq!(deletion.1["transactions"], 0);
    assert_eq!(count(migration).await, 877);
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.classifications")
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(remaining, 1);
    assert_eq!(remove(router, admin, &path, delete_key).await, deletion);
    assert_eq!(confirm(router, admin, &sample, first_key).await.1, first);
    let current_version: i64 =
        sqlx::query_scalar("SELECT version FROM holotes.classifications WHERE transaction_id=$1")
            .bind(transaction_id.parse::<i64>().unwrap())
            .fetch_one(migration)
            .await
            .unwrap();
    let simultaneous = json!({"version":current_version,"pnl_include":false,"pnl_category_id":null,
        "cf_include":false,"cf_category_id":null,"comment":"delete race"});
    let last_path = format!("/imports/{}", second["id"].as_str().unwrap());
    let (last, concurrent_save) = tokio::join!(
        remove(router, admin, &last_path, Uuid::new_v4()),
        classify_with_key(
            router,
            admin,
            &classification_path,
            &simultaneous,
            Uuid::new_v4()
        )
    );
    assert!(matches!(concurrent_save.0.as_u16(), 200 | 404));
    assert_eq!(last.1["transactions"], 877);
    assert_eq!(count(migration).await, 0);
    assert_eq!(
        classify_with_key(router, &editor, &classification_path, &update, replay_key).await,
        accepted
    );
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.classifications")
        .fetch_one(migration)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
    let retained_audit: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.audit_events WHERE action='classification_changed' AND bank_transaction_id=$1")
        .bind(transaction_id.parse::<i64>().unwrap()).fetch_one(migration).await.unwrap();
    assert!(retained_audit >= 2);

    let left =
        format!("{HEADER}\n1;Кредит;01.01.2026;11;643;left\n2;Кредит;01.01.2026;12;643;common\n");
    let right =
        format!("{HEADER}\n2;Кредит;01.01.2026;12;643;common\n3;Дебет;02.01.2026;13;643;right\n");
    let one = preview(router, admin, left.as_bytes()).await;
    let two = preview(router, admin, right.as_bytes()).await;
    let stale = preview(router, admin, left.as_bytes()).await;
    sqlx::query("UPDATE holotes.import_previews SET parser_version=parser_version+1 WHERE id=$1")
        .bind(Uuid::parse_str(stale["id"].as_str().unwrap()).unwrap())
        .execute(migration)
        .await
        .unwrap();
    assert_eq!(confirm(router, admin, &stale, Uuid::new_v4()).await.0, 409);
    let corrupted = preview(router, admin, left.as_bytes()).await;
    sqlx::query("UPDATE holotes.import_previews SET result_sha=repeat('0',64) WHERE id=$1")
        .bind(Uuid::parse_str(corrupted["id"].as_str().unwrap()).unwrap())
        .execute(migration)
        .await
        .unwrap();
    assert_eq!(
        confirm(router, admin, &corrupted, Uuid::new_v4()).await.0,
        409
    );
    let extra = format!("{HEADER}\n4;Кредит;02.01.2026;14;643;bytes-only\n");
    let changed_bytes = preview(router, admin, extra.as_bytes()).await;
    sqlx::query(
        "UPDATE holotes.original_files SET content=set_byte(content,size-1,13) WHERE sha256=$1",
    )
    .bind(changed_bytes["sha256"].as_str().unwrap())
    .execute(migration)
    .await
    .unwrap();
    assert_eq!(
        confirm(router, admin, &changed_bytes, Uuid::new_v4())
            .await
            .0,
        409
    );
    let (x, y) = tokio::join!(
        confirm(router, admin, &one, Uuid::new_v4()),
        confirm(router, admin, &two, Uuid::new_v4())
    );
    assert_eq!((x.0, y.0), (StatusCode::OK, StatusCode::OK), "{x:?} {y:?}");
    assert_eq!(
        x.1["inserted"].as_u64().unwrap() + y.1["inserted"].as_u64().unwrap(),
        3
    );
    let x_path = format!("/imports/{}", x.1["id"].as_str().unwrap());
    let (removed, retry) = tokio::join!(
        remove(router, admin, &x_path, Uuid::new_v4()),
        confirm(router, admin, &two, Uuid::new_v4()),
    );
    assert_eq!((removed.0, retry.0), (StatusCode::OK, StatusCode::OK));
    assert_eq!(count(migration).await, 2);

    sqlx::query(
        "INSERT INTO holotes.bank_transactions
        (source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields)
        VALUES (repeat('f',64),'2024-01-01','RUB',0,0,'{}')",
    )
    .execute(migration)
    .await
    .unwrap();
    let unlinked = remove(router, admin, "/transactions/unlinked", Uuid::new_v4()).await;
    assert_eq!(unlinked.0, 200);
    assert_eq!(unlinked.1["transactions"], 1);
    assert_eq!(count(migration).await, 2);

    let pending = preview(router, &editor, left.as_bytes()).await;
    let role = modify(
        router,
        "PATCH",
        &format!("/users/{editor_id}"),
        admin,
        json!({"role":"viewer","version":1}),
    )
    .await;
    assert_eq!(role.status, 200);
    assert_eq!(
        confirm(router, &editor, &pending, Uuid::new_v4()).await.0,
        403
    );

    sqlx::query("ALTER TABLE holotes.audit_events ADD CONSTRAINT fixture_reject_bank CHECK (action<>'bank_import_confirmed') NOT VALID")
        .execute(migration).await.unwrap();
    let retry_key = Uuid::new_v4();
    assert_eq!(confirm(router, admin, &one, retry_key).await.0, 503);
    assert_eq!(count(migration).await, 2);
    sqlx::query("ALTER TABLE holotes.audit_events DROP CONSTRAINT fixture_reject_bank")
        .execute(migration)
        .await
        .unwrap();
    assert_eq!(
        confirm(router, admin, &one, retry_key).await.1["inserted"],
        1
    );
    let rows = get(router, "/classifications?size=25", admin).await;
    let right_id = rows.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["source_fields"]["description"] == "right")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let left_id = rows.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["source_fields"]["description"] == "left")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let manual_path = format!("/classifications/{right_id}");
    assert_eq!(
        modify(
            router,
            "PUT",
            &manual_path,
            admin,
            json!({"version":0,"pnl_include":false,
        "pnl_category_id":null,"cf_include":null,"cf_category_id":null,"comment":"manual partial"})
        )
        .await
        .status,
        200
    );
    let high = json!({"name":"high","priority":10,"is_active":true,"direction_filter":"any",
        "match_field":"description","match_type":"contains","match_value":"common",
        "amount_operator":"between","amount_value_minor":"1200","amount_value_to_minor":"1200",
        "pnl_include":true,"pnl_category_id":1,"cf_include":false,"cf_category_id":null});
    let low = json!({"name":"low","priority":1,"is_active":true,"direction_filter":"any",
        "match_field":"description","match_type":"contains","match_value":"common",
        "amount_operator":"any","amount_value_minor":null,"amount_value_to_minor":null,
        "pnl_include":false,"pnl_category_id":null,"cf_include":false,"cf_category_id":null});
    let high_created = modify(router, "POST", "/rules", admin, high.clone()).await;
    assert_eq!(high_created.status, 201);
    let high_id = high_created.body["id"].as_str().unwrap();
    assert_eq!(
        modify(router, "POST", "/rules", admin, low).await.status,
        201
    );
    assert_eq!(
        json_with_key(
            router,
            &viewer,
            "POST",
            "/rules/apply",
            &json!({}),
            Uuid::new_v4()
        )
        .await
        .0,
        403
    );
    sqlx::query("ALTER TABLE holotes.audit_events ADD CONSTRAINT fixture_reject_rules CHECK (action<>'rules_applied') NOT VALID").execute(migration).await.unwrap();
    let apply_key = Uuid::new_v4();
    assert_eq!(apply_job(router, &job_store, admin, apply_key).await.0, 503);
    let unmatched_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.classifications WHERE source='rule'")
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(unmatched_before, 0);
    let history_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.classification_rule_applications")
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(history_before, 0);
    let failed_jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.background_jobs WHERE idempotency_key=$1 AND status='failed' AND error_code='unavailable'").bind(apply_key).fetch_one(migration).await.unwrap();
    assert_eq!(failed_jobs, 1);
    sqlx::query("ALTER TABLE holotes.audit_events DROP CONSTRAINT fixture_reject_rules")
        .execute(migration)
        .await
        .unwrap();
    let apply_key = Uuid::new_v4();
    let competing_key = Uuid::new_v4();
    let manual_left = format!("/classifications/{left_id}");
    let manual_left_input = json!({"version":0,"pnl_include":false,"pnl_category_id":null,"cf_include":false,"cf_category_id":null,"comment":"concurrent manual"});
    let (applied, concurrent, manual_during) = tokio::join!(
        apply_job(router, &job_store, admin, apply_key),
        apply_job(router, &job_store, admin, competing_key),
        classify_with_key(
            router,
            admin,
            &manual_left,
            &manual_left_input,
            Uuid::new_v4()
        )
    );
    assert_eq!((applied.0, concurrent.0), (StatusCode::OK, StatusCode::OK));
    assert_eq!(manual_during.0, StatusCode::OK);
    let preserved_manual: (String, String) = sqlx::query_as(
        "SELECT source,comment FROM holotes.classifications WHERE transaction_id=$1",
    )
    .bind(left_id.parse::<i64>().unwrap())
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(
        preserved_manual,
        ("manual".into(), "concurrent manual".into())
    );
    let rule_racer_id = create(router, admin, "rules-racer", "editor").await;
    let rule_racer = sign_in(router, "rules-racer", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let role_path = format!("/users/{rule_racer_id}");
    let (role_change, role_apply) = tokio::join!(
        modify(
            router,
            "PATCH",
            &role_path,
            admin,
            json!({"version":1,"role":"viewer"})
        ),
        apply_job(router, &job_store, &rule_racer, Uuid::new_v4())
    );
    assert_eq!(role_change.status, 200);
    assert!(matches!(role_apply.0.as_u16(), 200 | 403));
    assert_eq!(
        apply_job(router, &job_store, &rule_racer, Uuid::new_v4())
            .await
            .0,
        403
    );
    assert_eq!(
        applied.1["matched"].as_u64().unwrap() + concurrent.1["matched"].as_u64().unwrap(),
        1
    );
    assert_eq!(
        apply_job(router, &job_store, admin, apply_key).await,
        applied
    );
    type AppliedDecision = (
        Option<bool>,
        Option<bool>,
        Option<String>,
        Option<i64>,
        Option<i64>,
    );
    let common: AppliedDecision = sqlx::query_as("SELECT c.pnl_include,c.cf_include,c.source,c.applied_rule_id,c.applied_rule_version FROM holotes.classifications c JOIN holotes.bank_transactions t ON t.id=c.transaction_id WHERE t.source_fields->>'description'='common'")
        .fetch_one(migration).await.unwrap();
    assert_eq!(
        common,
        (
            Some(true),
            Some(false),
            Some("rule".into()),
            Some(high_id.parse().unwrap()),
            Some(1)
        )
    );
    let high_path = format!("/rules/{high_id}");
    assert_eq!(
        modify(
            router,
            "PUT",
            &high_path,
            admin,
            json!({"version":1,"rule":high})
        )
        .await
        .status,
        200
    );
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("{high_path}?version=2"),
            admin,
            json!({})
        )
        .await
        .status,
        200
    );
    let retained_decision: (Option<bool>, Option<i64>, Option<i64>) = sqlx::query_as("SELECT c.pnl_include,c.applied_rule_id,c.applied_rule_version FROM holotes.classifications c JOIN holotes.bank_transactions t ON t.id=c.transaction_id WHERE t.source_fields->>'description'='common'")
        .fetch_one(migration).await.unwrap();
    assert_eq!(
        retained_decision,
        (Some(true), Some(high_id.parse().unwrap()), Some(1))
    );
    let manual: (String, String) = sqlx::query_as(
        "SELECT source,comment FROM holotes.classifications WHERE transaction_id=$1",
    )
    .bind(right_id.parse::<i64>().unwrap())
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(manual, ("manual".into(), "manual partial".into()));
    let purge_key = Uuid::new_v4();
    assert_eq!(
        clear_bank(router, &job_store, migration, admin, purge_key)
            .await
            .1["transactions"],
        3
    );
    assert_eq!(count(migration).await, 0);
    assert_eq!(
        get(router, "/rules", admin)
            .await
            .body
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let history: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.classification_rule_applications WHERE rule_id=$1 AND rule_version=1")
        .bind(high_id.parse::<i64>().unwrap()).fetch_one(migration).await.unwrap();
    assert_eq!(history, 1);
    let exported_v2 = get(router, "/rules/config", admin).await;
    assert_eq!(exported_v2.status, 200);
    let mut legacy_v1 = exported_v2.body.clone();
    legacy_v1["schema_version"] = json!(1);
    let record = legacy_v1["rules"][0].as_object_mut().unwrap();
    record.remove("amount_operator");
    record.remove("amount_value_kopecks");
    record.remove("amount_value_to_kopecks");
    let duplicate = legacy_v1["rules"][0].clone();
    legacy_v1["rules"].as_array_mut().unwrap().push(duplicate);
    let config_preview = request(
        router,
        admin,
        "POST",
        "/rules/config/previews",
        None,
        serde_json::to_vec(&legacy_v1).unwrap(),
    )
    .await;
    assert_eq!(config_preview.0, 201, "{:?}", config_preview.1);
    assert_eq!(config_preview.1["duplicates_in_file"], 1);
    let config_path = format!(
        "/rules/config/previews/{}/confirm",
        config_preview.1["id"].as_str().unwrap()
    );
    assert_eq!(
        json_with_key(
            router,
            &viewer,
            "POST",
            &config_path,
            &json!({"mode":"replace"}),
            Uuid::new_v4()
        )
        .await
        .0,
        403
    );
    let replace_key = Uuid::new_v4();
    let before_failed_replace = rule_import_state(migration).await;
    sqlx::query("ALTER TABLE holotes.audit_events ADD CONSTRAINT fixture_reject_rules_import CHECK (action<>'rules_imported') NOT VALID")
        .execute(migration).await.unwrap();
    assert_eq!(
        json_with_key(
            router,
            admin,
            "POST",
            &config_path,
            &json!({"mode":"replace"}),
            replace_key
        )
        .await
        .0,
        503
    );
    assert_eq!(rule_import_state(migration).await, before_failed_replace);
    sqlx::query("ALTER TABLE holotes.audit_events DROP CONSTRAINT fixture_reject_rules_import")
        .execute(migration)
        .await
        .unwrap();
    let replaced = json_with_key(
        router,
        admin,
        "POST",
        &config_path,
        &json!({"mode":"replace"}),
        replace_key,
    )
    .await;
    assert_eq!(replaced.0, 200, "{:?}", replaced.1);
    assert_eq!(replaced.1["inserted"], 1);
    assert_eq!(replaced.1["skipped_duplicates"], 1);
    assert_eq!(
        json_with_key(
            router,
            admin,
            "POST",
            &config_path,
            &json!({"mode":"replace"}),
            replace_key
        )
        .await,
        replaced
    );
    assert_eq!(
        get(router, "/rules/config", admin).await.body["rules"],
        exported_v2.body["rules"]
    );
    let race_data = format!(
        "{HEADER}\n9;Кредит;01.01.2026;21;643;race-one\n10;Кредит;01.01.2026;22;643;race-two\n"
    );
    let race_preview = preview(router, admin, race_data.as_bytes()).await;
    let race_batch = confirm(router, admin, &race_preview, Uuid::new_v4()).await;
    assert_eq!(race_batch.0, 200);
    let race_rule = json!({"name":"snapshot race","priority":100,"is_active":true,"direction_filter":"any",
        "match_field":"description","match_type":"equals","match_value":"race-one","amount_operator":"any",
        "amount_value_minor":null,"amount_value_to_minor":null,"pnl_include":false,"pnl_category_id":null,
        "cf_include":false,"cf_category_id":null});
    let created_race_rule = modify(router, "POST", "/rules", admin, race_rule.clone()).await;
    assert_eq!(created_race_rule.status, 201);
    let race_rule_id = created_race_rule.body["id"].as_str().unwrap();
    let race_rule_path = format!("/rules/{race_rule_id}");
    let mut modified_race_rule = race_rule.clone();
    modified_race_rule["pnl_include"] = json!(true);
    modified_race_rule["pnl_category_id"] = json!(1);
    let snapshot_key = Uuid::new_v4();
    let (snapshot_apply, snapshot_update) = tokio::join!(
        apply_job(router, &job_store, admin, snapshot_key),
        modify(
            router,
            "PUT",
            &race_rule_path,
            admin,
            json!({"version":1,"rule":modified_race_rule.clone()})
        )
    );
    assert_eq!(snapshot_update.status, 200, "{:?}", snapshot_update.body);
    if snapshot_apply.0 == StatusCode::CONFLICT {
        let absent: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.classifications c JOIN holotes.bank_transactions t ON t.id=c.transaction_id WHERE t.source_fields->>'description'='race-one'").fetch_one(migration).await.unwrap();
        assert_eq!(absent, 0);
        let retry = apply_job(router, &job_store, admin, Uuid::new_v4()).await;
        assert_eq!(retry.0, StatusCode::OK);
        assert_eq!(retry.1["matched"], 1);
    } else {
        assert_eq!(snapshot_apply.0, StatusCode::OK, "{:?}", snapshot_apply.1);
        assert_eq!(snapshot_apply.1["matched"], 1);
    }
    let snapshot: (Option<bool>, Option<i64>) = sqlx::query_as("SELECT c.pnl_include,c.applied_rule_version FROM holotes.classifications c JOIN holotes.bank_transactions t ON t.id=c.transaction_id WHERE t.source_fields->>'description'='race-one'")
        .fetch_one(migration).await.unwrap();
    assert!(matches!(
        snapshot,
        (Some(false), Some(1)) | (Some(true), Some(2))
    ));
    modified_race_rule["match_value"] = json!("race-two");
    assert_eq!(
        modify(
            router,
            "PUT",
            &race_rule_path,
            admin,
            json!({"version":2,"rule":modified_race_rule})
        )
        .await
        .status,
        200
    );
    let race_batch_path = format!("/imports/{}", race_batch.1["id"].as_str().unwrap());
    let (during_delete, deleted_batch) = tokio::join!(
        apply_job(router, &job_store, admin, Uuid::new_v4()),
        remove(router, admin, &race_batch_path, Uuid::new_v4())
    );
    assert_eq!(
        (during_delete.0, deleted_batch.0),
        (StatusCode::OK, StatusCode::OK)
    );
    assert!(matches!(during_delete.1["matched"].as_u64(), Some(0 | 1)));
    assert_eq!(count(migration).await, 0);
    let durable_history: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM holotes.classification_rule_applications WHERE rule_id=$1",
    )
    .bind(race_rule_id.parse::<i64>().unwrap())
    .fetch_one(migration)
    .await
    .unwrap();
    assert_eq!(
        durable_history,
        1 + during_delete.1["matched"].as_i64().unwrap()
    );
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("{race_rule_path}?version=3"),
            admin,
            json!({})
        )
        .await
        .status,
        200
    );
    // All 16 independent report-decision combinations; constants are the
    // actual v0.2.3 build_unclassified_summary results for this fixture.
    let states = [
        (None, false),
        (Some(false), false),
        (Some(true), true),
        (Some(true), false),
    ];
    for index in 0..16 {
        let (pnl, pnl_category) = states[index / 4];
        let (cf, cf_category) = states[index % 4];
        let amount = i64::try_from(index + 1).unwrap() * 100;
        let signed = if index % 2 == 0 { amount } else { -amount };
        let id: i64 = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) VALUES ($1,$2::text::timestamp,'RUB',$3,$4,'{}') RETURNING id")
            .bind(format!("{index:064x}")).bind(if index < 8 { "2024-01-01" } else { "2025-01-01" })
            .bind(amount).bind(signed).fetch_one(migration).await.unwrap();
        sqlx::query("INSERT INTO holotes.classifications(transaction_id,pnl_include,pnl_category_id,cf_include,cf_category_id,status) VALUES ($1,$2,$3,$4,$5,'partial')")
            .bind(id).bind(pnl).bind(pnl_category.then_some(1_i64)).bind(cf).bind(cf_category.then_some(14_i64))
            .execute(migration).await.unwrap();
    }
    for pending_only in [true, false] {
        let data = get(
            router,
            &format!("/classifications?size=25&pending_only={pending_only}"),
            admin,
        )
        .await;
        assert_eq!(data.status, 200);
        assert_eq!(
            data.body["metrics"],
            json!({"count":"12","inflow":"4600","outflow":"5600","net":"-1000","currency":"RUB"})
        );
        assert_eq!(
            data.body["items"].as_array().unwrap().len(),
            if pending_only { 12 } else { 16 }
        );
    }
    for (query, expected, total) in [
        (
            "start=2024-01-01&end=2024-01-01&direction=income",
            json!({"count":"3","inflow":"900","outflow":"0","net":"900","currency":"RUB"}),
            4_usize,
        ),
        (
            "start=2024-01-01&end=2024-01-01&direction=expense",
            json!({"count":"3","inflow":"0","outflow":"1400","net":"-1400","currency":"RUB"}),
            4,
        ),
        (
            "start=2025-01-01&end=2025-01-01",
            json!({"count":"6","inflow":"3700","outflow":"4200","net":"-500","currency":"RUB"}),
            8,
        ),
    ] {
        for pending_only in [true, false] {
            let data = get(
                router,
                &format!("/classifications?size=25&pending_only={pending_only}&{query}"),
                admin,
            )
            .await;
            assert_eq!(data.status, 200, "{:?}", data.body);
            assert_eq!(data.body["metrics"], expected);
            assert_eq!(
                data.body["items"].as_array().unwrap().len(),
                if pending_only {
                    expected["count"]
                        .as_str()
                        .unwrap()
                        .parse::<usize>()
                        .unwrap()
                } else {
                    total
                }
            );
        }
    }
    for bad in [
        "start=2024-02-30",
        "start=2025-01-02&end=2025-01-01",
        "direction=invalid",
    ] {
        assert_eq!(
            get(router, &format!("/classifications?{bad}"), admin)
                .await
                .status,
            400
        );
    }
    let summary = "SELECT count(*)::bigint,coalesce(sum(CASE WHEN t.signed_amount_minor>0 THEN t.signed_amount_minor ELSE 0 END),0)::bigint,coalesce(-sum(CASE WHEN t.signed_amount_minor<0 THEN t.signed_amount_minor ELSE 0 END),0)::bigint FROM holotes.bank_transactions t JOIN holotes.classifications c ON c.transaction_id=t.id WHERE (c.pnl_include IS NULL OR (c.pnl_include AND c.pnl_category_id IS NULL) OR c.cf_include IS NULL OR (c.cf_include AND c.cf_category_id IS NULL))";
    for (condition, expected) in [
        ("t.signed_amount_minor>0", (6_i64, 4600_i64, 0_i64)),
        ("t.signed_amount_minor<0", (6, 0, 5600)),
        ("t.posted_at<'2025-01-01'", (6, 900, 1400)),
        ("t.posted_at>='2025-01-01'", (6, 3700, 4200)),
    ] {
        // Both fragments are fixed test literals, never user input.
        let actual: (i64, i64, i64) =
            sqlx::query_as(sqlx::AssertSqlSafe(format!("{summary} AND {condition}")))
                .fetch_one(migration)
                .await
                .unwrap();
        assert_eq!(actual, expected);
    }
    sqlx::query("DELETE FROM holotes.bank_transactions WHERE source_hash ~ '^0{62}[0-9a-f]{2}$'")
        .execute(migration)
        .await
        .unwrap();
    let retained: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.original_files")
        .fetch_one(migration)
        .await
        .unwrap();
    assert!(retained >= 4);

    if std::env::var("HOLOTES_BANK_BENCH").as_deref() == Ok("1") {
        for size in [10_000, 100_000] {
            let mut input = format!("{HEADER}\n");
            for index in 0..size {
                use std::fmt::Write as _;
                writeln!(input, "{index};Кредит;01.01.2026;1;643;synthetic-{index}").unwrap();
            }
            let t = Instant::now();
            let candidate = preview(router, admin, input.as_bytes()).await;
            let preview_ms = t.elapsed().as_millis();
            let t = Instant::now();
            let confirmed = confirm(router, admin, &candidate, Uuid::new_v4()).await;
            let confirm_ms = t.elapsed().as_millis();
            assert_eq!(confirmed.0, 200, "{confirmed:?}");
            assert_eq!(confirmed.1["inserted"], size);
            let t = Instant::now();
            let page = get(router, "/transactions?size=50", admin).await;
            let page_ms = t.elapsed().as_millis();
            assert_eq!(page.body["total"], size);
            let plan: Value = sqlx::query_scalar(
                "EXPLAIN (ANALYZE, FORMAT JSON) SELECT id,posted_at FROM holotes.bank_transactions ORDER BY posted_at DESC,id DESC LIMIT 50",
            ).fetch_one(migration).await.unwrap();
            let aggregation: Value = sqlx::query_scalar(
                "EXPLAIN (ANALYZE, FORMAT JSON) SELECT count(*),sum(signed_amount_minor) FROM holotes.bank_transactions",
            ).fetch_one(migration).await.unwrap();
            println!(
                "bank SQL rows={size} indexed_page_ms={} aggregate_ms={}",
                plan[0]["Execution Time"], aggregation[0]["Execution Time"]
            );
            println!(
                "bank benchmark rows={size} preview_ms={preview_ms} confirm_ms={confirm_ms} indexed_page_with_totals_ms={page_ms}"
            );
            assert_eq!(
                clear_bank(router, &job_store, migration, admin, Uuid::new_v4())
                    .await
                    .0,
                202
            );
        }
    }
}
