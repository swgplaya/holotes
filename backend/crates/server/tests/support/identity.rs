// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use holotes_application::identity::{Error, ExpectedSession, SessionPolicy};
use holotes_postgres::{Pool, PostgresReadiness, identity::IdentityStore};
use holotes_server::{identity::Identity, password::Passwords, product_router};
use serde_json::{Value, json};
use std::sync::Arc;
use tower::ServiceExt;

#[path = "banking.rs"]
mod banking;
const ORIGIN: &str = "https://holotes.test";
const PASSWORD: &str = "test-fixture-passphrase";
const NEW_PASSWORD: &str = "updated-fixture-passphrase";

struct Response {
    status: StatusCode,
    body: Value,
    cookies: Vec<String>,
}

async fn send(
    router: &Router,
    method: &str,
    path: &str,
    cookie: &str,
    csrf: &str,
    origin: &str,
    body: Value,
) -> Response {
    let path = format!("/api/v1{path}");
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("cookie", cookie)
        .header("x-csrf-token", csrf)
        .header("origin", origin)
        .header("content-type", "application/json")
        .header("idempotency-key", uuid::Uuid::new_v4().to_string())
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    assert_eq!(
        response
            .headers()
            .get("x-request-id")
            .unwrap()
            .as_bytes()
            .len(),
        32
    );
    let cookies = response
        .headers()
        .get_all("set-cookie")
        .iter()
        .map(|value| value.to_str().unwrap().to_owned())
        .collect();
    let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Response {
        status,
        body,
        cookies,
    }
}

impl Response {
    fn cookie(&self, name: &str) -> String {
        let header = self
            .cookies
            .iter()
            .find(|x| x.starts_with(name))
            .expect("expected Set-Cookie");
        for attribute in ["; Secure", "; HttpOnly", "; SameSite=Lax", "; Path=/"] {
            assert!(header.contains(attribute));
        }
        assert!(!header.contains("Domain="));
        header.split(';').next().unwrap().to_owned()
    }
}

async fn proof(router: &Router, cookie: &str) -> (String, String) {
    let response = send(router, "GET", "/auth/csrf", cookie, "", ORIGIN, Value::Null).await;
    assert_eq!(response.status, 200);
    let cookie = if cookie.is_empty() {
        response.cookie("__Host-holotes_csrf")
    } else {
        cookie.to_owned()
    };
    (
        cookie,
        response.body["csrf_token"].as_str().unwrap().to_owned(),
    )
}

async fn sign_in(router: &Router, login: &str, password: &str) -> Response {
    let (cookie, csrf) = proof(router, "").await;
    send(
        router,
        "POST",
        "/auth/login",
        &cookie,
        &csrf,
        ORIGIN,
        json!({"login":login,"password":password}),
    )
    .await
}

async fn expected(router: &Router, cookie: &str) -> ExpectedSession {
    let profile = send(router, "GET", "/profile", cookie, "", ORIGIN, Value::Null).await;
    assert_eq!(profile.status, StatusCode::OK);
    ExpectedSession {
        user_id: uuid::Uuid::parse_str(profile.body["id"].as_str().unwrap()).unwrap(),
        session_id: uuid::Uuid::parse_str(profile.body["current_session_id"].as_str().unwrap())
            .unwrap(),
    }
}

async fn get(router: &Router, path: &str, cookie: &str) -> Response {
    if path.starts_with("/rules/jobs/") {
        let pair = expected(router, cookie).await;
        let request = Request::builder()
            .uri(format!("/api/v1{path}"))
            .header("cookie", cookie)
            .header("x-expected-user-id", pair.user_id.to_string())
            .header("x-expected-session-id", pair.session_id.to_string())
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
        return Response {
            status,
            body: serde_json::from_slice(&bytes).unwrap(),
            cookies: vec![],
        };
    }
    send(router, "GET", path, cookie, "", ORIGIN, Value::Null).await
}

async fn modify(router: &Router, method: &str, path: &str, cookie: &str, body: Value) -> Response {
    let (_, csrf) = proof(router, cookie).await;
    send(router, method, path, cookie, &csrf, ORIGIN, body).await
}

async fn session_request(
    router: &Router,
    method: &str,
    path: &str,
    cookie: &str,
    csrf: &str,
    expected: (Option<&str>, Option<&str>),
    key: uuid::Uuid,
) -> (StatusCode, Value) {
    let (user, session) = expected;
    let mut request = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"))
        .header("cookie", cookie)
        .header("origin", ORIGIN)
        .header("x-csrf-token", csrf)
        .header("content-type", "application/json")
        .header("idempotency-key", key.to_string());
    if let Some(value) = user {
        request = request.header("x-expected-user-id", value);
    }
    if let Some(value) = session {
        request = request.header("x-expected-session-id", value);
    }
    let response = router
        .clone()
        .oneshot(request.body(Body::from("{}")).unwrap())
        .await
        .unwrap();
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn session_job_contract(router: &Router, admin: &str, migration: &Pool) {
    let user_id = create(router, admin, "session-job-contract", "editor").await;
    let first = sign_in(router, "session-job-contract", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let pair = expected(router, &first).await;
    let user = pair.user_id.to_string();
    let session = pair.session_id.to_string();
    let (_, csrf) = proof(router, &first).await;
    let key = uuid::Uuid::new_v4();
    let missing_key = uuid::Uuid::new_v4();
    for (u, sid, status) in [
        (None, None, StatusCode::BAD_REQUEST),
        (Some(user.as_str()), None, StatusCode::BAD_REQUEST),
        (None, Some(session.as_str()), StatusCode::BAD_REQUEST),
        (
            Some("invalid"),
            Some(session.as_str()),
            StatusCode::BAD_REQUEST,
        ),
        (
            Some(user.as_str()),
            Some("invalid"),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let result = session_request(
            router,
            "POST",
            "/rules/apply",
            &first,
            &csrf,
            (u, sid),
            missing_key,
        )
        .await;
        assert_eq!(result.0, status);
        assert_eq!(result.1, json!({"code":"invalid_input"}));
    }
    let wrong = uuid::Uuid::new_v4().to_string();
    for (u, sid) in [
        (wrong.as_str(), session.as_str()),
        (user.as_str(), wrong.as_str()),
    ] {
        let result = session_request(
            router,
            "POST",
            "/rules/apply",
            &first,
            &csrf,
            (Some(u), Some(sid)),
            missing_key,
        )
        .await;
        assert_eq!(
            result,
            (StatusCode::CONFLICT, json!({"code":"session_changed"}))
        );
        let protected = session_request(
            router,
            "GET",
            "/auth/csrf",
            &first,
            "",
            (Some(u), Some(sid)),
            key,
        )
        .await;
        assert_eq!(
            protected,
            (StatusCode::CONFLICT, json!({"code":"session_changed"}))
        );
    }
    let absent: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.background_jobs WHERE idempotency_key=$1")
            .bind(missing_key)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(absent, 0);
    let protected = session_request(
        router,
        "GET",
        "/auth/csrf",
        &first,
        "",
        (Some(&user), Some(&session)),
        key,
    )
    .await;
    assert_eq!(protected.0, StatusCode::OK);
    let created = session_request(
        router,
        "POST",
        "/rules/apply",
        &first,
        &csrf,
        (Some(&user), Some(&session)),
        key,
    )
    .await;
    assert_eq!(created.0, StatusCode::ACCEPTED);
    let path = format!("/rules/jobs/{}", created.1["id"].as_str().unwrap());
    for (u, sid) in [
        (None, None),
        (Some(user.as_str()), None),
        (Some("invalid"), Some(session.as_str())),
    ] {
        let denied = session_request(router, "GET", &path, &first, "", (u, sid), key).await;
        assert_eq!(
            denied,
            (StatusCode::BAD_REQUEST, json!({"code":"invalid_input"}))
        );
    }
    let denied = session_request(
        router,
        "GET",
        &path,
        &first,
        "",
        (Some(&user), Some(&wrong)),
        key,
    )
    .await;
    assert_eq!(
        denied,
        (StatusCode::CONFLICT, json!({"code":"session_changed"}))
    );
    let second = sign_in(router, "session-job-contract", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let changed = session_request(
        router,
        "POST",
        "/rules/apply",
        &second,
        &csrf,
        (Some(&user), Some(&session)),
        missing_key,
    )
    .await;
    assert_eq!(changed.0, StatusCode::FORBIDDEN);
    let (_, csrf2) = proof(router, &second).await;
    let mismatch = session_request(
        router,
        "POST",
        "/rules/apply",
        &second,
        &csrf2,
        (Some(&user), Some(&session)),
        missing_key,
    )
    .await;
    assert_eq!(
        mismatch,
        (StatusCode::CONFLICT, json!({"code":"session_changed"}))
    );
    let second_pair = expected(router, &second).await;
    let second_session = second_pair.session_id.to_string();
    let repeated = session_request(
        router,
        "POST",
        "/rules/apply",
        &second,
        &csrf2,
        (Some(&user), Some(&second_session)),
        key,
    )
    .await;
    assert_eq!(repeated, created);
    assert_eq!(
        modify(router, "POST", "/auth/logout", &second, Value::Null)
            .await
            .status,
        StatusCode::NO_CONTENT
    );
    let revoked = session_request(
        router,
        "GET",
        &path,
        &second,
        "",
        (Some(&user), Some(&second_session)),
        key,
    )
    .await;
    assert_eq!(revoked.0, StatusCode::UNAUTHORIZED);
    assert_eq!(revoked.1, json!({"code":"unauthorized"}));
    let revoked_post = session_request(
        router,
        "POST",
        "/rules/apply",
        &second,
        &csrf2,
        (Some(&user), Some(&second_session)),
        missing_key,
    )
    .await;
    assert_eq!(
        revoked_post,
        (StatusCode::UNAUTHORIZED, json!({"code":"unauthorized"}))
    );
    assert_eq!(
        modify(
            router,
            "PATCH",
            &format!("/users/{user_id}"),
            admin,
            json!({"version":1,"role":"viewer"})
        )
        .await
        .status,
        StatusCode::OK
    );
    let viewer = sign_in(router, "session-job-contract", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let viewer_pair = expected(router, &viewer).await;
    let viewer_session = viewer_pair.session_id.to_string();
    let (_, viewer_csrf) = proof(router, &viewer).await;
    for (method, path) in [("GET", path.as_str()), ("POST", "/rules/apply")] {
        let denied = session_request(
            router,
            method,
            path,
            &viewer,
            &viewer_csrf,
            (Some(&user), Some(&viewer_session)),
            missing_key,
        )
        .await;
        assert_eq!(denied, (StatusCode::FORBIDDEN, json!({"code":"forbidden"})));
    }
    let absent: i64 =
        sqlx::query_scalar("SELECT count(*) FROM holotes.background_jobs WHERE idempotency_key=$1")
            .bind(missing_key)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(absent, 0);
    sqlx::query("UPDATE holotes.background_jobs SET status='failed',error_code='unavailable',finished_at=clock_timestamp() WHERE id=$1::text::uuid").bind(created.1["id"].as_str().unwrap()).execute(migration).await.unwrap();
}

async fn independent_job_status_contract(
    router: &Router,
    admin: &str,
    migration: &Pool,
    concurrent_migration: &Pool,
) {
    let user_id = create(router, admin, "status-snapshot-editor", "editor").await;
    let cookie = sign_in(router, "status-snapshot-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let pair = expected(router, &cookie).await;
    let user = pair.user_id.to_string();
    let session = pair.session_id.to_string();
    let key = uuid::Uuid::new_v4();
    let (_, csrf) = proof(router, &cookie).await;
    let created = session_request(
        router,
        "POST",
        "/rules/apply",
        &cookie,
        &csrf,
        (Some(&user), Some(&session)),
        key,
    )
    .await;
    assert_eq!(created.0, StatusCode::ACCEPTED);
    let job = uuid::Uuid::parse_str(created.1["id"].as_str().unwrap()).unwrap();
    let path = format!("/rules/jobs/{job}");
    let read = || {
        session_request(
            router,
            "GET",
            &path,
            &cookie,
            "",
            (Some(&user), Some(&session)),
            key,
        )
    };
    let store = IdentityStore(migration.clone());
    let (claimed, _) = store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, job);
    let before: String =
        sqlx::query_scalar("SELECT last_seen_at::text FROM holotes.sessions WHERE id=$1")
            .bind(pair.session_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(read().await.0, StatusCode::OK);
    assert_eq!(read().await.0, StatusCode::OK);
    create(router, admin, "status-other-editor", "editor").await;
    let other = sign_in(router, "status-other-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let other_pair = expected(router, &other).await;
    let other_user = other_pair.user_id.to_string();
    let other_session = other_pair.session_id.to_string();
    assert_eq!(
        session_request(
            router,
            "GET",
            &path,
            &other,
            "",
            (Some(&other_user), Some(&other_session)),
            key
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let after: String =
        sqlx::query_scalar("SELECT last_seen_at::text FROM holotes.sessions WHERE id=$1")
            .bind(pair.session_id)
            .fetch_one(migration)
            .await
            .unwrap();
    assert_eq!(before, after);
    let revoked_cookie = sign_in(router, "status-snapshot-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let revoked_pair = expected(router, &revoked_cookie).await;
    let revoked_user = revoked_pair.user_id.to_string();
    let revoked_session = revoked_pair.session_id.to_string();
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("/sessions/{revoked_session}"),
            &cookie,
            Value::Null
        )
        .await
        .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        session_request(
            router,
            "GET",
            &path,
            &revoked_cookie,
            "",
            (Some(&revoked_user), Some(&revoked_session)),
            key
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let wrong = uuid::Uuid::new_v4().to_string();
    for (u, s) in [(&wrong, &session), (&user, &wrong)] {
        assert_eq!(
            session_request(router, "GET", &path, &cookie, "", (Some(u), Some(s)), key).await,
            (StatusCode::CONFLICT, json!({"code":"session_changed"}))
        );
    }
    assert_eq!(
        session_request(
            router,
            "GET",
            &path,
            "",
            "",
            (Some(&user), Some(&session)),
            key
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let unknown = format!("/rules/jobs/{}", uuid::Uuid::new_v4());
    assert_eq!(
        session_request(
            router,
            "GET",
            &unknown,
            &cookie,
            "",
            (Some(&user), Some(&session)),
            key
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    for expiry in [
        "UPDATE holotes.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        "UPDATE holotes.sessions SET last_seen_at=clock_timestamp()-interval '31 minutes' WHERE id=$1",
    ] {
        sqlx::query(expiry)
            .bind(pair.session_id)
            .execute(migration)
            .await
            .unwrap();
        assert_eq!(read().await.0, StatusCode::UNAUTHORIZED);
        sqlx::query("UPDATE holotes.sessions SET expires_at=clock_timestamp()+interval '1 hour', last_seen_at=clock_timestamp() WHERE id=$1").bind(pair.session_id).execute(migration).await.unwrap();
    }
    let transaction_id: i64 = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) VALUES (repeat('a',64),'2024-01-01','RUB',1,1,'{}') RETURNING id").fetch_one(migration).await.unwrap();
    for commit in [false, true] {
        let mut tx = migration.begin().await.unwrap();
        for lock in [725619047114_i64, 725619047113_i64] {
            sqlx::query("SELECT pg_advisory_xact_lock($1)")
                .bind(lock)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        sqlx::query("SELECT id FROM holotes.users WHERE id=$1 FOR SHARE")
            .bind(pair.user_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT id FROM holotes.sessions WHERE id=$1 FOR SHARE")
            .bind(pair.session_id)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("UPDATE holotes.background_jobs SET status='succeeded',result='{}',finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=$1").bind(job).execute(&mut *tx).await.unwrap();
        sqlx::query(
            "INSERT INTO holotes.classifications(transaction_id,source) VALUES ($1,'manual')",
        )
        .bind(transaction_id)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query("INSERT INTO holotes.classification_rule_applications(transaction_id,rule_id,rule_version,actor_id) VALUES ($1,1,1,$2)").bind(transaction_id).bind(pair.user_id).execute(&mut *tx).await.unwrap();
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,bank_transaction_id) VALUES ('classification_changed',$1,$2)").bind(pair.user_id).bind(transaction_id).execute(&mut *tx).await.unwrap();
        let visible = tokio::time::timeout(std::time::Duration::from_secs(1), read())
            .await
            .expect("status blocked by worker locks");
        assert_eq!(visible.0, StatusCode::OK);
        assert_eq!(visible.1["status"], "running");
        assert!(visible.1["result"].is_null());
        for sql in [
            "SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1",
            "SELECT count(*) FROM holotes.classification_rule_applications WHERE transaction_id=$1",
            "SELECT count(*) FROM holotes.audit_events WHERE bank_transaction_id=$1",
        ] {
            let count: i64 = sqlx::query_scalar(sql)
                .bind(transaction_id)
                .fetch_one(concurrent_migration)
                .await
                .unwrap();
            assert_eq!(count, 0);
        }
        if commit {
            tx.commit().await.unwrap();
        } else {
            tx.rollback().await.unwrap();
        }
        let visible = read().await;
        assert_eq!(
            visible.1["status"],
            if commit { "succeeded" } else { "running" }
        );
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM holotes.classifications WHERE transaction_id=$1",
        )
        .bind(transaction_id)
        .fetch_one(migration)
        .await
        .unwrap();
        assert_eq!(count, i64::from(commit));
        for sql in [
            "SELECT count(*) FROM holotes.classification_rule_applications WHERE transaction_id=$1",
            "SELECT count(*) FROM holotes.audit_events WHERE bank_transaction_id=$1",
        ] {
            let count: i64 = sqlx::query_scalar(sql)
                .bind(transaction_id)
                .fetch_one(migration)
                .await
                .unwrap();
            assert_eq!(count, i64::from(commit));
        }
    }
    // Both changes commit together: a concurrent GET sees the old role and old job;
    // the next GET sees the new role and cannot expose the new job state.
    let mut tx = migration.begin().await.unwrap();
    sqlx::query("UPDATE holotes.users SET role='viewer' WHERE id=$1")
        .bind(pair.user_id)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE holotes.background_jobs SET result=$2 WHERE id=$1")
        .bind(job)
        .bind(json!({"revision":2}))
        .execute(&mut *tx)
        .await
        .unwrap();
    let old = read().await;
    assert_eq!(old.0, StatusCode::OK);
    assert_eq!(old.1["result"], json!({}));
    tx.commit().await.unwrap();
    assert_eq!(
        read().await,
        (StatusCode::FORBIDDEN, json!({"code":"forbidden"}))
    );
    let admin_pair = expected(router, admin).await;
    let admin_user = admin_pair.user_id.to_string();
    let admin_session = admin_pair.session_id.to_string();
    let observed = session_request(
        router,
        "GET",
        &path,
        admin,
        "",
        (Some(&admin_user), Some(&admin_session)),
        key,
    )
    .await;
    assert_eq!(observed.0, StatusCode::OK);
    assert_eq!(observed.1["result"], json!({"revision":2}));
    sqlx::query("DELETE FROM holotes.classification_rule_applications WHERE transaction_id=$1")
        .bind(transaction_id)
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.audit_events WHERE bank_transaction_id=$1")
        .bind(transaction_id)
        .execute(migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=$1")
        .bind(transaction_id)
        .execute(migration)
        .await
        .unwrap();
    let changed = modify(
        router,
        "POST",
        "/profile/password",
        &cookie,
        json!({"current_password":PASSWORD,"new_password":NEW_PASSWORD}),
    )
    .await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT);
    assert_eq!(read().await.0, StatusCode::UNAUTHORIZED);
    let rotated = changed.cookie("__Host-holotes_session");
    let rotated_pair = expected(router, &rotated).await;
    let rotated_user = rotated_pair.user_id.to_string();
    let rotated_session = rotated_pair.session_id.to_string();
    assert_eq!(
        modify(
            router,
            "POST",
            &format!("/users/{user_id}/password"),
            admin,
            json!({"version":2,"password":PASSWORD})
        )
        .await
        .status,
        StatusCode::OK
    );
    assert_eq!(
        session_request(
            router,
            "GET",
            &path,
            &rotated,
            "",
            (Some(&rotated_user), Some(&rotated_session)),
            key
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let active = sign_in(router, "status-snapshot-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let active_pair = expected(router, &active).await;
    let active_user = active_pair.user_id.to_string();
    let active_session = active_pair.session_id.to_string();
    assert_eq!(
        modify(
            router,
            "PATCH",
            &format!("/users/{user_id}"),
            admin,
            json!({"version":3,"active":false})
        )
        .await
        .status,
        StatusCode::OK
    );
    assert_eq!(
        session_request(
            router,
            "GET",
            &path,
            &active,
            "",
            (Some(&active_user), Some(&active_session)),
            key
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
}

async fn create(router: &Router, admin: &str, login: &str, role: &str) -> String {
    let result = modify(
        router,
        "POST",
        "/users",
        admin,
        json!({"login":login,"password":PASSWORD,"role":role}),
    )
    .await;
    assert_eq!(result.status, 201, "{:?}", result.body);
    result.body["id"].as_str().unwrap().to_owned()
}

async fn concurrent_identity_contract(router: &Router, admin: &str, migration: &Pool) {
    let password_path = "/profile/password";
    let login = "concurrent-user";
    let user_id = create(router, admin, login, "viewer").await;
    let (a, b) = tokio::join!(
        sign_in(router, login, PASSWORD),
        sign_in(router, login, PASSWORD)
    );
    assert_eq!(a.status, 200);
    assert_eq!(b.status, 200);
    let first = a.cookie("__Host-holotes_session");
    let second = b.cookie("__Host-holotes_session");
    assert_ne!(first, second);
    let active = get(router, "/sessions", &second).await.body;
    let session_id = active
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["current"] == true)
        .unwrap()["id"]
        .as_str()
        .unwrap();
    assert_eq!(
        modify(
            router,
            "DELETE",
            &format!("/sessions/{session_id}"),
            admin,
            Value::Null
        )
        .await
        .status,
        404
    );
    assert_eq!(get(router, "/profile", &second).await.status, 200);

    let (_, old_proof) = proof(router, &first).await;
    let (updated, racing_login) = tokio::join!(
        modify(
            router,
            "POST",
            password_path,
            &first,
            json!({"current_password":PASSWORD,"new_password":NEW_PASSWORD})
        ),
        sign_in(router, login, PASSWORD)
    );
    assert_eq!(updated.status, 204);
    assert_eq!(get(router, "/profile", &first).await.status, 401);
    assert_eq!(get(router, "/profile", &second).await.status, 401);
    if racing_login.status == 200 {
        let issued = racing_login.cookie("__Host-holotes_session");
        assert_eq!(get(router, "/profile", &issued).await.status, 401);
    } else {
        assert_eq!(racing_login.status, 401);
    }
    let first = updated.cookie("__Host-holotes_session");
    let change = json!({"version":2,"locale":"en"});
    let previous_proof = send(
        router,
        "PATCH",
        "/profile",
        &first,
        &old_proof,
        ORIGIN,
        change.clone(),
    )
    .await;
    assert_eq!(previous_proof.status, 403);
    assert_eq!(previous_proof.body["code"], "csrf_rejected");
    let (_, new_proof) = proof(router, &first).await;
    assert_ne!(old_proof, new_proof);
    assert_eq!(
        send(
            router, "PATCH", "/profile", &first, &new_proof, ORIGIN, change
        )
        .await
        .status,
        200
    );
    let second = sign_in(router, login, NEW_PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let (a, b) = tokio::join!(
        modify(
            router,
            "POST",
            password_path,
            &first,
            json!({"current_password":NEW_PASSWORD,"new_password":PASSWORD})
        ),
        modify(
            router,
            "POST",
            password_path,
            &second,
            json!({"current_password":NEW_PASSWORD,"new_password":"alternate-concurrent-fixture"})
        )
    );
    for rejected in [a.status, b.status]
        .into_iter()
        .filter(|status| *status != 204)
    {
        assert!(matches!(rejected.as_u16(), 401 | 403 | 409), "{rejected}");
    }
    assert_eq!(
        usize::from(a.status == 204) + usize::from(b.status == 204),
        1
    );
    let winner = if a.status == 204 { a } else { b };
    let winning_cookie = winner.cookie("__Host-holotes_session");
    assert_eq!(get(router, "/profile", &winning_cookie).await.status, 200);
    assert_eq!(get(router, "/profile", &first).await.status, 401);
    assert_eq!(get(router, "/profile", &second).await.status, 401);
    let audit_changes: i64 = sqlx::query_scalar("SELECT count(*) FROM holotes.audit_events WHERE action='password_changed' AND target_id=$1::text::uuid")
        .bind(user_id).fetch_one(migration).await.unwrap();
    assert_eq!(audit_changes, 2);

    let temporary_id = create(router, admin, "temporary-admin", "administrator").await;
    let temporary = sign_in(router, "temporary-admin", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let change_path = format!("/users/{temporary_id}");
    let (change, during) = tokio::join!(
        modify(
            router,
            "PATCH",
            &change_path,
            admin,
            json!({"version":1,"role":"editor"})
        ),
        get(router, "/audit", &temporary)
    );
    assert_eq!(change.status, 200);
    assert!(matches!(during.status.as_u16(), 200 | 403));
    assert_eq!(get(router, "/audit", &temporary).await.status, 403);
    let profile = get(router, "/profile", &temporary).await;
    assert_eq!(profile.body["role"], "editor");

    let (revoked, during) = tokio::join!(
        modify(router, "POST", "/auth/logout", &temporary, Value::Null),
        get(router, "/profile", &temporary)
    );
    assert_eq!(revoked.status, 204);
    assert!(matches!(during.status.as_u16(), 200 | 401));
    assert_eq!(get(router, "/profile", &temporary).await.status, 401);
}

async fn admin_changes_during_login(router: &Router, admin: &str) {
    let login = "admin-change-user";
    let id = create(router, admin, login, "viewer").await;
    let user_path = format!("/users/{id}");
    let password_path = format!("{user_path}/password");
    let original = sign_in(router, login, PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let (reset, during) = tokio::join!(
        modify(
            router,
            "POST",
            &password_path,
            admin,
            json!({"version":1,"password":NEW_PASSWORD})
        ),
        sign_in(router, login, PASSWORD)
    );
    assert_eq!(reset.status, 200);
    assert_eq!(get(router, "/profile", &original).await.status, 401);
    assert_login_no_longer_valid(router, during).await;
    assert_eq!(sign_in(router, login, PASSWORD).await.status, 401);

    let session = sign_in(router, login, NEW_PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let (_, old_proof) = proof(router, &session).await;
    let switched = send(
        router,
        "POST",
        "/auth/login",
        &session,
        &old_proof,
        ORIGIN,
        json!({"login":login,"password":NEW_PASSWORD}),
    )
    .await;
    let rotated = switched.cookie("__Host-holotes_session");
    let previous_session = send(
        router,
        "POST",
        "/auth/logout",
        &session,
        &old_proof,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(previous_session.status, 401);
    let previous_proof = send(
        router,
        "POST",
        "/auth/logout",
        &rotated,
        &old_proof,
        ORIGIN,
        Value::Null,
    )
    .await;
    assert_eq!(previous_proof.status, 403);
    assert_eq!(previous_proof.body["code"], "csrf_rejected");

    create(router, admin, "switch-account-user", "viewer").await;
    let before_switch = sign_in(router, "switch-account-user", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let (_, switch_proof) = proof(router, &before_switch).await;
    let switched_account = send(
        router,
        "POST",
        "/auth/login",
        &before_switch,
        &switch_proof,
        ORIGIN,
        json!({"login":login,"password":NEW_PASSWORD}),
    )
    .await;
    let switched_account_cookie = switched_account.cookie("__Host-holotes_session");
    assert_eq!(get(router, "/profile", &before_switch).await.status, 401);
    assert_eq!(
        get(router, "/profile", &switched_account_cookie).await.body["login"],
        login
    );

    let (deactivated, during) = tokio::join!(
        modify(
            router,
            "PATCH",
            &user_path,
            admin,
            json!({"version":2,"active":false})
        ),
        sign_in(router, login, NEW_PASSWORD)
    );
    assert_eq!(deactivated.status, 200);
    assert_eq!(get(router, "/profile", &rotated).await.status, 401);
    assert_eq!(
        get(router, "/profile", &switched_account_cookie)
            .await
            .status,
        401
    );
    assert_login_no_longer_valid(router, during).await;
    assert_eq!(sign_in(router, login, NEW_PASSWORD).await.status, 401);
}

async fn assert_login_no_longer_valid(router: &Router, response: Response) {
    if response.status == 200 {
        let token = response.cookie("__Host-holotes_session");
        assert_eq!(get(router, "/profile", &token).await.status, 401);
    } else {
        assert_eq!(response.status, 401);
    }
}

pub(super) async fn assert_empty(db: &Pool) {
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM holotes.company_settings),
                (SELECT count(*) FROM holotes.users),
                (SELECT count(*) FROM holotes.audit_events WHERE action='company_initialized')",
    )
    .fetch_one(db)
    .await
    .unwrap();
    assert_eq!(counts, (0, 0, 0));
}

async fn bootstrap_failures(store: &IdentityStore, observer: &Pool, hash: &str) {
    let attempt = |zone: &'static str| store.bootstrap("Fixture company", zone, "root-user", hash);
    for zone in ["europe/moscow", "+03:00"] {
        let absent: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS(SELECT FROM holotes.time_zone_names WHERE name=$1)",
        )
        .bind(zone)
        .fetch_one(observer)
        .await
        .unwrap();
        assert!(absent);
        assert_eq!(attempt(zone).await, Err(Error::Invalid));
        assert_empty(observer).await;
    }

    for (setup, restore) in [
        (
            "ALTER MATERIALIZED VIEW holotes.time_zone_names RENAME TO hidden_zones",
            "ALTER MATERIALIZED VIEW holotes.hidden_zones RENAME TO time_zone_names",
        ),
        (
            "ALTER TABLE holotes.audit_events ADD CONSTRAINT refuse_init CHECK(action<>'company_initialized')",
            "ALTER TABLE holotes.audit_events DROP CONSTRAINT refuse_init",
        ),
    ] {
        sqlx::query(setup).execute(observer).await.unwrap();
        assert_eq!(attempt("Europe/Moscow").await, Err(Error::Unavailable));
        assert_empty(observer).await;
        if setup.starts_with("ALTER MATERIALIZED") {
            sqlx::query("CREATE MATERIALIZED VIEW holotes.time_zone_names AS SELECT name FROM holotes.hidden_zones WHERE false")
                .execute(observer).await.unwrap();
            assert_eq!(attempt("Europe/Moscow").await, Err(Error::Unavailable));
            assert_empty(observer).await;
            sqlx::query("DROP MATERIALIZED VIEW holotes.time_zone_names")
                .execute(observer)
                .await
                .unwrap();
        }
        sqlx::query(restore).execute(observer).await.unwrap();
    }

    // Cancel the actual INSERT only once the independent session sees it blocked.
    let mut blocker = observer.begin().await.unwrap();
    sqlx::query("LOCK TABLE holotes.company_settings IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let cancel = async {
        loop {
            let cancelled: Option<bool> = sqlx::query_scalar(
                "SELECT pg_cancel_backend(pid) FROM pg_locks WHERE NOT granted
                 AND relation='holotes.company_settings'::regclass AND mode='RowExclusiveLock'
                 AND pg_backend_pid()=ANY(pg_blocking_pids(pid))",
            )
            .fetch_optional(&mut *blocker)
            .await
            .unwrap();
            if let Some(sent) = cancelled {
                assert!(sent);
                break;
            }
        }
    };
    let (result, observed) = tokio::join!(
        attempt("Europe/Moscow"),
        tokio::time::timeout(std::time::Duration::from_secs(2), cancel)
    );
    observed.expect("bootstrap INSERT did not block");
    blocker.rollback().await.unwrap();
    assert_eq!(result, Err(Error::Unavailable));
    assert_empty(observer).await;
}

async fn router(runtime: &Pool) -> Router {
    let config = crate::test_http_config();
    let identity = Identity::new(
        IdentityStore(runtime.clone()),
        SessionPolicy {
            absolute_seconds: 43_200,
            idle_seconds: 1_800,
        },
        ORIGIN.into(),
        2,
    )
    .await
    .unwrap();
    product_router(
        &config,
        Arc::new(PostgresReadiness {
            pool: runtime.clone(),
            timeout: config.readiness_timeout,
        }),
        identity,
    )
}

pub async fn exercise(runtime: Pool, migration: Pool, concurrent_migration: Pool, observer: Pool) {
    let router = router(&runtime).await;
    let store = IdentityStore(migration.clone());
    assert_eq!(
        get(&router, "/auth/status", "").await.body,
        json!({"initialized":false})
    );
    assert_eq!(get(&router, "/profile", "").await.status, 401);
    let hash = Passwords::new(1).hash(PASSWORD.into()).await.unwrap();
    assert_eq!(
        store
            .bootstrap("Fixture company", "Invalid/Zone", "root-user", &hash)
            .await,
        Err(Error::Invalid)
    );
    assert_empty(&observer).await;
    bootstrap_failures(&store, &observer, &hash).await;
    let concurrent_store = IdentityStore(concurrent_migration);
    let mut gate = observer.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047113)")
        .execute(&mut *gate)
        .await
        .unwrap();
    let release = async {
        loop {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(DISTINCT pid) FROM pg_locks WHERE locktype='advisory'
                 AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                 AND (classid::bigint << 32) + objid::bigint=725619047113 AND objsubid=1 AND NOT granted"
            ).fetch_one(&mut *gate).await.unwrap();
            if waiting == 2 {
                break;
            }
        }
        gate.commit().await.unwrap();
    };
    let (first, second, overlap) = tokio::join!(
        store.bootstrap("Fixture company", "Europe/Moscow", "root-user", &hash),
        concurrent_store.bootstrap("Fixture company", "Europe/Moscow", "root-user", &hash),
        tokio::time::timeout(std::time::Duration::from_secs(2), release)
    );
    overlap.expect("two distinct bootstrap sessions must wait on the Identity lock");
    assert!(matches!(
        (first, second),
        (Ok(()), Err(Error::Conflict)) | (Err(Error::Conflict), Ok(()))
    ));
    assert_eq!(
        store
            .bootstrap("Other", "Invalid/Zone", "other-admin", &hash)
            .await,
        Err(Error::Conflict)
    );
    let persisted: (i64, i64, i64) = sqlx::query_as(
        "SELECT
        (SELECT count(*) FROM holotes.company_settings),
        (SELECT count(*) FROM holotes.users WHERE active AND role='administrator'),
        (SELECT count(*) FROM holotes.audit_events WHERE action='company_initialized')",
    )
    .fetch_one(&migration)
    .await
    .unwrap();
    assert_eq!(persisted, (1, 1, 1));
    let linked: bool = sqlx::query_scalar(
        "SELECT count(*)=1 AND (SELECT count(*) FROM holotes.users)=1
         FROM holotes.company_settings c CROSS JOIN holotes.users u
         JOIN holotes.audit_events a ON a.target_id=u.id
         WHERE c.name='Fixture company' AND c.time_zone='Europe/Moscow'
         AND u.login='root-user' AND a.action='company_initialized'",
    )
    .fetch_one(&observer)
    .await
    .unwrap();
    assert!(linked);
    observer.close().await;
    assert_eq!(
        get(&router, "/auth/status", "").await.body,
        json!({"initialized":true})
    );
    let (cookie, csrf) = proof(&router, "").await;
    let input = json!({"login":"root-user","password":PASSWORD});
    assert_eq!(
        send(
            &router,
            "POST",
            "/auth/login",
            &cookie,
            "",
            ORIGIN,
            input.clone()
        )
        .await
        .status,
        403
    );
    assert_eq!(
        send(
            &router,
            "POST",
            "/auth/login",
            &cookie,
            &csrf,
            "https://other.invalid",
            input
        )
        .await
        .status,
        403
    );

    let invalid = sign_in(&router, "root-user", "incorrect-plaintext").await;
    let missing = sign_in(&router, "missing-user", "incorrect-plaintext").await;
    assert_eq!(invalid.status, 401);
    assert_eq!(missing.status, 401);
    assert_eq!(invalid.body, missing.body);
    let login = sign_in(&router, " ROOT-USER ", PASSWORD).await;
    assert_eq!(login.status, 200, "{:?}", login.body);
    assert!(login.body.get("password_hash").is_none());
    let owner_id = login.body["id"].as_str().unwrap().to_owned();
    let owner = login.cookie("__Host-holotes_session");
    let other = sign_in(&router, "root-user", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    assert_ne!(owner, other);

    let sessions = get(&router, "/sessions", &owner).await.body;
    let sessions = sessions.as_array().unwrap();
    assert_eq!(sessions.len(), 2);
    let other_id = sessions
        .iter()
        .find(|session| session["current"] == false)
        .unwrap()["id"]
        .as_str()
        .unwrap();
    assert_eq!(
        modify(
            &router,
            "DELETE",
            &format!("/sessions/{other_id}"),
            &owner,
            Value::Null
        )
        .await
        .status,
        204
    );
    assert_eq!(get(&router, "/profile", &other).await.status, 401);

    let viewer_id = create(&router, &owner, "viewer-user", "viewer").await;
    let viewer = sign_in(&router, "viewer-user", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let editor_id = create(&router, &owner, "editor-user", "editor").await;
    let editor = sign_in(&router, "editor-user", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    for prohibited in [&viewer, &editor] {
        assert_eq!(get(&router, "/users", prohibited).await.status, 403);
        assert_eq!(get(&router, "/audit", prohibited).await.status, 403);
        assert_eq!(
            modify(
                &router,
                "PATCH",
                &format!("/users/{viewer_id}"),
                prohibited,
                json!({"version":1,"role":"administrator"})
            )
            .await
            .status,
            403
        );
    }
    let promoted = modify(
        &router,
        "PATCH",
        &format!("/users/{editor_id}"),
        &owner,
        json!({"version":1,"role":"administrator"}),
    )
    .await;
    assert_eq!(promoted.status, 200);
    assert_eq!(get(&router, "/users", &editor).await.status, 200);
    let owner_path = format!("/users/{owner_id}");
    let editor_path = format!("/users/{editor_id}");
    let (a, b) = tokio::join!(
        modify(
            &router,
            "PATCH",
            &owner_path,
            &owner,
            json!({"version":1,"active":false})
        ),
        modify(
            &router,
            "PATCH",
            &editor_path,
            &editor,
            json!({"version":2,"role":"editor"})
        )
    );
    assert!(matches!(
        (a.status.as_u16(), b.status.as_u16()),
        (200, 409) | (409, 200)
    ));
    let (admin, admin_login) = if a.status == 200 {
        (&editor, "editor-user")
    } else {
        (&owner, "root-user")
    };
    if a.status == 200 {
        assert_eq!(get(&router, "/profile", &owner).await.status, 401);
    }
    if b.status == 200 {
        assert_eq!(get(&router, "/users", &editor).await.status, 403);
    }

    let viewer_path = format!("/users/{viewer_id}/password");
    assert_eq!(
        modify(
            &router,
            "POST",
            &viewer_path,
            admin,
            json!({"version":1,"password":NEW_PASSWORD})
        )
        .await
        .status,
        200
    );
    assert_eq!(get(&router, "/profile", &viewer).await.status, 401);
    let viewer = sign_in(&router, "viewer-user", NEW_PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let changed = modify(
        &router,
        "POST",
        "/profile/password",
        &viewer,
        json!({"current_password":NEW_PASSWORD,"new_password":PASSWORD}),
    )
    .await;
    assert_eq!(changed.status, 204);
    assert_eq!(get(&router, "/profile", &viewer).await.status, 401);
    let viewer = changed.cookie("__Host-holotes_session");
    let updated = modify(
        &router,
        "PATCH",
        "/profile",
        &viewer,
        json!({"version":3,"locale":"en"}),
    )
    .await;
    assert_eq!(updated.status, 200);
    assert_eq!(updated.body["locale"], "en");
    assert_eq!(
        modify(
            &router,
            "PATCH",
            "/profile",
            &viewer,
            json!({"version":3,"locale":"ru"})
        )
        .await
        .status,
        409
    );

    sqlx::query("UPDATE holotes.sessions SET last_seen_at=clock_timestamp()-interval '31 minutes' WHERE user_id=$1::text::uuid")
        .bind(&viewer_id).execute(&migration).await.unwrap();
    assert_eq!(get(&router, "/profile", &viewer).await.status, 401);
    let viewer = sign_in(&router, "viewer-user", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    sqlx::query("UPDATE holotes.sessions SET created_at=clock_timestamp()-interval '2 hours', expires_at=clock_timestamp()-interval '1 minute'
        WHERE user_id=$1::text::uuid").bind(&viewer_id).execute(&migration).await.unwrap();
    assert_eq!(get(&router, "/profile", &viewer).await.status, 401);
    let viewer = sign_in(&router, "viewer-user", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    assert_eq!(
        modify(&router, "POST", "/auth/logout", &viewer, Value::Null)
            .await
            .status,
        204
    );
    assert_eq!(get(&router, "/profile", &viewer).await.status, 401);

    let subject_id = create(&router, admin, "session-reason-fixture", "editor").await;
    let first = sign_in(&router, "session-reason-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let second = sign_in(&router, "session-reason-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let sessions = get(&router, "/sessions", &first).await.body;
    let second_id = sessions
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["current"] == false)
        .unwrap()["id"]
        .as_str()
        .unwrap();
    assert_eq!(
        modify(
            &router,
            "DELETE",
            &format!("/sessions/{second_id}"),
            &first,
            Value::Null
        )
        .await
        .status,
        204
    );
    assert_eq!(
        modify(&router, "POST", "/auth/logout", &first, Value::Null)
            .await
            .status,
        204
    );
    assert_eq!(get(&router, "/profile", &second).await.status, 401);
    let reasons: Vec<String> = sqlx::query_scalar("SELECT revocation_reason FROM holotes.sessions WHERE user_id=$1::text::uuid ORDER BY revocation_reason")
        .bind(&subject_id).fetch_all(&migration).await.unwrap();
    assert_eq!(reasons, ["logout", "security"]);
    let security_before: i64 =
        sqlx::query_scalar("SELECT security_version FROM holotes.users WHERE id=$1::text::uuid")
            .bind(&subject_id)
            .fetch_one(&migration)
            .await
            .unwrap();
    assert_eq!(
        modify(
            &router,
            "PATCH",
            &format!("/users/{subject_id}"),
            admin,
            json!({"version":1,"role":"viewer"})
        )
        .await
        .status,
        200
    );
    let security_after: i64 =
        sqlx::query_scalar("SELECT security_version FROM holotes.users WHERE id=$1::text::uuid")
            .bind(&subject_id)
            .fetch_one(&migration)
            .await
            .unwrap();
    assert_eq!(security_after, security_before + 1);

    session_job_contract(&router, admin, &migration).await;
    independent_job_status_contract(&router, admin, &migration, &concurrent_store.0).await;
    let job_store = IdentityStore(runtime.clone());
    let job_editor_id = create(&router, admin, "job-editor-fixture", "editor").await;
    let job_editor = sign_in(&router, "job-editor-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let job_viewer_id = create(&router, admin, "job-viewer-fixture", "viewer").await;
    let job_viewer = sign_in(&router, "job-viewer-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let job_token_hash = holotes_server::password::digest(job_editor.split_once('=').unwrap().1);
    let access = holotes_postgres::identity::Access {
        token_hash: &job_token_hash,
        idle: 1800,
        request: None,
    };
    let key = uuid::Uuid::new_v4();
    let first_job = job_store
        .enqueue_rule_job(
            &access,
            expected(&router, &job_editor).await,
            key,
            json!({}),
        )
        .await
        .unwrap();
    assert_eq!(
        job_store
            .enqueue_rule_job(
                &access,
                expected(&router, &job_editor).await,
                key,
                json!({})
            )
            .await
            .unwrap(),
        first_job
    );
    assert!(matches!(
        job_store
            .enqueue_rule_job(
                &access,
                expected(&router, &job_editor).await,
                key,
                json!({"changed":true})
            )
            .await,
        Err(Error::Conflict)
    ));
    assert_eq!(
        job_store
            .rule_job_status(&access, expected(&router, &job_editor).await, first_job)
            .await
            .unwrap()["status"],
        "queued"
    );
    let viewer_hash = holotes_server::password::digest(job_viewer.split_once('=').unwrap().1);
    let viewer_access = holotes_postgres::identity::Access {
        token_hash: &viewer_hash,
        idle: 1800,
        request: None,
    };
    assert!(matches!(
        job_store
            .rule_job_status(
                &viewer_access,
                expected(&router, &job_viewer).await,
                first_job
            )
            .await,
        Err(Error::Forbidden)
    ));
    let (a, b) = tokio::join!(job_store.claim_rule_job(), job_store.claim_rule_job());
    let claims = [a.unwrap(), b.unwrap()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0].0, first_job);
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(first_job).execute(&migration).await.unwrap();
    let reclaimed = job_store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(reclaimed.0, first_job);
    assert_ne!(reclaimed.1, claims[0].1);
    assert!(matches!(
        job_store.execute_rule_job(first_job, claims[0].1).await,
        Err(Error::Conflict)
    ));
    assert_eq!(
        modify(&router, "POST", "/auth/logout", &job_editor, Value::Null)
            .await
            .status,
        204
    );
    job_store
        .execute_rule_job(first_job, reclaimed.1)
        .await
        .unwrap();
    let admin_hash = holotes_server::password::digest(admin.split_once('=').unwrap().1);
    let admin_access = holotes_postgres::identity::Access {
        token_hash: &admin_hash,
        idle: 1800,
        request: None,
    };
    let finished = job_store
        .rule_job_status(&admin_access, expected(&router, admin).await, first_job)
        .await
        .unwrap();
    assert_eq!(finished["status"], "succeeded");
    assert_ne!(job_editor_id, job_viewer_id);

    let expiry_id = create(&router, admin, "job-expiry-fixture", "editor").await;
    let expiry_cookie = sign_in(&router, "job-expiry-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let expiry_hash = holotes_server::password::digest(expiry_cookie.split_once('=').unwrap().1);
    let expiry_access = holotes_postgres::identity::Access {
        token_hash: &expiry_hash,
        idle: 1800,
        request: None,
    };
    let expiry_job = job_store
        .enqueue_rule_job(
            &expiry_access,
            expected(&router, &expiry_cookie).await,
            uuid::Uuid::new_v4(),
            json!({}),
        )
        .await
        .unwrap();
    let (claimed, lease) = job_store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, expiry_job);
    job_store
        .capture_rule_job_snapshot(claimed, lease)
        .await
        .unwrap();
    sqlx::query("UPDATE holotes.sessions SET created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 minute' WHERE user_id=$1::text::uuid")
        .bind(&expiry_id).execute(&migration).await.unwrap();
    job_store.execute_rule_job(claimed, lease).await.unwrap();
    assert_eq!(
        job_store
            .rule_job_status(&admin_access, expected(&router, admin).await, claimed)
            .await
            .unwrap()["status"],
        "succeeded"
    );

    let security_id = create(&router, admin, "job-security-fixture", "editor").await;
    let security_cookie = sign_in(&router, "job-security-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let security_hash =
        holotes_server::password::digest(security_cookie.split_once('=').unwrap().1);
    let security_access = holotes_postgres::identity::Access {
        token_hash: &security_hash,
        idle: 1800,
        request: None,
    };
    let security_job = job_store
        .enqueue_rule_job(
            &security_access,
            expected(&router, &security_cookie).await,
            uuid::Uuid::new_v4(),
            json!({}),
        )
        .await
        .unwrap();
    let (claimed, lease) = job_store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, security_job);
    job_store
        .capture_rule_job_snapshot(claimed, lease)
        .await
        .unwrap();
    assert_eq!(
        modify(
            &router,
            "PATCH",
            &format!("/users/{security_id}"),
            admin,
            json!({"version":1,"role":"viewer"})
        )
        .await
        .status,
        200
    );
    job_store.execute_rule_job(claimed, lease).await.unwrap();
    let denied = job_store
        .rule_job_status(&admin_access, expected(&router, admin).await, claimed)
        .await
        .unwrap();
    assert_eq!(
        (denied["status"].as_str(), denied["error_code"].as_str()),
        (Some("failed"), Some("permission_revoked"))
    );
    for (login, disable) in [
        ("job-disable-fixture", true),
        ("job-password-fixture", false),
    ] {
        let subject = create(&router, admin, login, "editor").await;
        let cookie = sign_in(&router, login, PASSWORD)
            .await
            .cookie("__Host-holotes_session");
        let token_hash = holotes_server::password::digest(cookie.split_once('=').unwrap().1);
        let access = holotes_postgres::identity::Access {
            token_hash: &token_hash,
            idle: 1800,
            request: None,
        };
        let id = job_store
            .enqueue_rule_job(
                &access,
                expected(&router, &cookie).await,
                uuid::Uuid::new_v4(),
                json!({}),
            )
            .await
            .unwrap();
        let (claimed, lease) = job_store.claim_rule_job().await.unwrap().unwrap();
        assert_eq!(claimed, id);
        job_store
            .capture_rule_job_snapshot(id, lease)
            .await
            .unwrap();
        assert_eq!(
            modify(&router, "POST", "/auth/logout", &cookie, Value::Null)
                .await
                .status,
            204
        );
        let response = if disable {
            modify(
                &router,
                "PATCH",
                &format!("/users/{subject}"),
                admin,
                json!({"version":1,"active":false}),
            )
            .await
        } else {
            modify(
                &router,
                "POST",
                &format!("/users/{subject}/password"),
                admin,
                json!({"version":1,"password":NEW_PASSWORD}),
            )
            .await
        };
        assert_eq!(response.status, 200);
        job_store.execute_rule_job(id, lease).await.unwrap();
        let state = job_store
            .rule_job_status(&admin_access, expected(&router, admin).await, id)
            .await
            .unwrap();
        assert_eq!(
            (state["status"].as_str(), state["error_code"].as_str()),
            (Some("failed"), Some("permission_revoked"))
        );
    }
    let _forced_id = create(&router, admin, "job-forced-fixture", "editor").await;
    let forced = sign_in(&router, "job-forced-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let other = sign_in(&router, "job-forced-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let sessions = get(&router, "/sessions", &other).await.body;
    let target_session = sessions
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["current"] == false)
        .unwrap()["id"]
        .as_str()
        .unwrap();
    let forced_hash = holotes_server::password::digest(forced.split_once('=').unwrap().1);
    let forced_access = holotes_postgres::identity::Access {
        token_hash: &forced_hash,
        idle: 1800,
        request: None,
    };
    let forced_job = job_store
        .enqueue_rule_job(
            &forced_access,
            expected(&router, &forced).await,
            uuid::Uuid::new_v4(),
            json!({}),
        )
        .await
        .unwrap();
    let (claimed, lease) = job_store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, forced_job);
    job_store
        .capture_rule_job_snapshot(claimed, lease)
        .await
        .unwrap();
    assert_eq!(
        modify(
            &router,
            "DELETE",
            &format!("/sessions/{target_session}"),
            &other,
            Value::Null
        )
        .await
        .status,
        204
    );
    job_store.execute_rule_job(claimed, lease).await.unwrap();
    let state = job_store
        .rule_job_status(&admin_access, expected(&router, admin).await, claimed)
        .await
        .unwrap();
    assert_eq!(
        (state["status"].as_str(), state["error_code"].as_str()),
        (Some("failed"), Some("permission_revoked"))
    );
    let queue_cookie = sign_in(&router, "job-expiry-fixture", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    let queue_hash = holotes_server::password::digest(queue_cookie.split_once('=').unwrap().1);
    let queue_access = holotes_postgres::identity::Access {
        token_hash: &queue_hash,
        idle: 1800,
        request: None,
    };
    let first_queue_key = uuid::Uuid::new_v4();
    let mut queued = vec![
        job_store
            .enqueue_rule_job(
                &queue_access,
                expected(&router, &queue_cookie).await,
                first_queue_key,
                json!({}),
            )
            .await
            .unwrap(),
    ];
    for _ in 0..19 {
        queued.push(
            job_store
                .enqueue_rule_job(
                    &queue_access,
                    expected(&router, &queue_cookie).await,
                    uuid::Uuid::new_v4(),
                    json!({}),
                )
                .await
                .unwrap(),
        );
    }
    assert_eq!(
        job_store
            .enqueue_rule_job(
                &queue_access,
                expected(&router, &queue_cookie).await,
                first_queue_key,
                json!({})
            )
            .await
            .unwrap(),
        queued[0]
    );
    assert!(matches!(
        job_store
            .enqueue_rule_job(
                &queue_access,
                expected(&router, &queue_cookie).await,
                uuid::Uuid::new_v4(),
                json!({})
            )
            .await,
        Err(Error::BankCapacity)
    ));
    sqlx::query("UPDATE holotes.background_jobs SET status='failed',error_code='unavailable',finished_at=clock_timestamp() WHERE id=ANY($1)")
        .bind(&queued).execute(&migration).await.unwrap();
    let deadline_job = job_store
        .enqueue_rule_job(
            &queue_access,
            expected(&router, &queue_cookie).await,
            uuid::Uuid::new_v4(),
            json!({}),
        )
        .await
        .unwrap();
    sqlx::query("UPDATE holotes.background_jobs SET deadline_at=clock_timestamp()-interval '1 second' WHERE id=$1").bind(deadline_job).execute(&migration).await.unwrap();
    assert!(job_store.claim_rule_job().await.unwrap().is_none());
    let deadline_state = job_store
        .rule_job_status(&admin_access, expected(&router, admin).await, deadline_job)
        .await
        .unwrap();
    assert_eq!(
        (
            deadline_state["status"].as_str(),
            deadline_state["error_code"].as_str()
        ),
        (Some("failed"), Some("deadline"))
    );
    let exhausted = job_store
        .enqueue_rule_job(
            &queue_access,
            expected(&router, &queue_cookie).await,
            uuid::Uuid::new_v4(),
            json!({}),
        )
        .await
        .unwrap();
    let (claimed, _) = job_store.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, exhausted);
    sqlx::query("UPDATE holotes.background_jobs SET attempts=3,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1").bind(exhausted).execute(&migration).await.unwrap();
    assert!(job_store.claim_rule_job().await.unwrap().is_none());
    let exhausted_state = job_store
        .rule_job_status(&admin_access, expected(&router, admin).await, exhausted)
        .await
        .unwrap();
    assert_eq!(
        (
            exhausted_state["status"].as_str(),
            exhausted_state["error_code"].as_str()
        ),
        (Some("failed"), Some("unavailable"))
    );

    concurrent_identity_contract(&router, admin, &migration).await;
    admin_changes_during_login(&router, admin).await;

    sqlx::query("ALTER TABLE holotes.audit_events ADD CHECK (action <> 'user_created') NOT VALID")
        .execute(&migration)
        .await
        .unwrap();
    let rollback = modify(
        &router,
        "POST",
        "/users",
        admin,
        json!({"login":"rolled-back","role":"viewer","password":PASSWORD}),
    )
    .await;
    assert_eq!(rollback.status, 503);
    assert!(store.credentials("rolled-back").await.unwrap().is_none());
    let page = get(&router, "/audit?limit=2", admin).await;
    assert_eq!(page.status, 200);
    assert_eq!(page.body["events"].as_array().unwrap().len(), 2);
    assert!(page.body["next_before"].is_number());
    let mut before: Option<i64> = None;
    let mut ids = std::collections::HashSet::new();
    let mut previous_id = i64::MAX;
    let mut found_login_failed = false;
    let mut found_password_reset = false;
    let mut exhausted = false;
    for _ in 0..100 {
        let path = before.map_or_else(
            || "/audit?limit=100".to_owned(),
            |cursor| format!("/audit?limit=100&before={cursor}"),
        );
        let page = get(&router, &path, admin).await;
        assert_eq!(page.status, 200);
        let audit = page.body.to_string();
        for secret in [
            PASSWORD,
            NEW_PASSWORD,
            "incorrect-plaintext",
            "$argon2id",
            "__Host-holotes_session",
        ] {
            assert!(!audit.contains(secret));
        }
        let events = page.body["events"].as_array().unwrap();
        for event in events {
            let id = event["id"].as_i64().unwrap();
            assert!(id < previous_id);
            assert!(ids.insert(id));
            previous_id = id;
            found_login_failed |= event["action"] == "login_failed";
            found_password_reset |=
                event["action"] == "password_reset" && event["target_id"] == viewer_id;
        }
        if page.body["next_before"].is_null() {
            exhausted = true;
            break;
        }
        let cursor = page.body["next_before"].as_i64().unwrap();
        assert_eq!(
            Some(cursor),
            events.last().and_then(|event| event["id"].as_i64())
        );
        assert!(before.is_none_or(|old| cursor < old));
        before = Some(cursor);
    }
    assert!(exhausted, "audit pagination exceeded its bound");
    assert!(found_login_failed);
    assert!(found_password_reset);

    for _ in 0..10 {
        assert_eq!(sign_in(&router, "limited-user", "wrong").await.status, 401);
    }
    assert_eq!(sign_in(&router, "limited-user", "wrong").await.status, 429);
    // Test the atomic admission boundary without issuing a flood of requests.
    sqlx::query("UPDATE holotes.login_attempts SET attempts=119, window_started_at=clock_timestamp() WHERE bucket=0")
        .execute(&migration).await.unwrap();
    let (a, b) = tokio::join!(
        sign_in(&router, "global-limiter-a", "wrong"),
        sign_in(&router, "global-limiter-b", "wrong")
    );
    assert!(matches!(
        (a.status.as_u16(), b.status.as_u16()),
        (401, 429) | (429, 401)
    ));
    sqlx::query("UPDATE holotes.login_attempts SET window_started_at=clock_timestamp()-interval '61 seconds' WHERE bucket=0")
        .execute(&migration).await.unwrap();
    assert_eq!(
        sign_in(&router, "global-limiter-a", "wrong").await.status,
        401
    );
    store.recover(admin_login, &hash).await.unwrap();
    assert_eq!(get(&router, "/profile", admin).await.status, 401);
}

pub async fn exercise_banking(runtime: Pool, migration: Pool, concurrent_migration: Pool) {
    let hash = Passwords::new(1).hash(PASSWORD.into()).await.unwrap();
    IdentityStore(migration.clone())
        .bootstrap("Fixture company", "Europe/Moscow", "bank-admin", &hash)
        .await
        .unwrap();
    let router = router(&runtime).await;
    let login = sign_in(&router, "bank-admin", PASSWORD).await;
    assert_eq!(login.status, 200);
    let admin = &login.cookie("__Host-holotes_session");
    let job_store = IdentityStore(runtime.clone());

    banking::exercise(&router, admin, &migration, &runtime).await;
    banking::snapshot_job_contract(&router, &job_store, admin, &migration).await;
    banking::clear_job_contract(
        &router,
        &job_store,
        admin,
        &migration,
        &concurrent_migration,
    )
    .await;
    banking::import_fifo_contract(&router, admin, &runtime, &migration, &concurrent_migration)
        .await;
}
