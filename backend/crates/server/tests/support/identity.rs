// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use holotes_application::identity::{Error, SessionPolicy};
use holotes_postgres::{Pool, PostgresReadiness, identity::IdentityStore};
use holotes_server::{config::HttpConfig, identity::Identity, password::Passwords, product_router};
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

async fn get(router: &Router, path: &str, cookie: &str) -> Response {
    send(router, "GET", path, cookie, "", ORIGIN, Value::Null).await
}

async fn modify(router: &Router, method: &str, path: &str, cookie: &str, body: Value) -> Response {
    let (_, csrf) = proof(router, cookie).await;
    send(router, method, path, cookie, &csrf, ORIGIN, body).await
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

pub async fn exercise(
    config: &HttpConfig,
    runtime: Pool,
    migration: Pool,
    concurrent_migration: Pool,
) {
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
    let router = product_router(
        config,
        Arc::new(PostgresReadiness {
            pool: runtime.clone(),
            timeout: config.readiness_timeout,
        }),
        identity,
    );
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
    let concurrent_store = IdentityStore(concurrent_migration);
    let (first, second) = tokio::join!(
        store.bootstrap("Fixture company", "Europe/Moscow", "root-user", &hash),
        concurrent_store.bootstrap("Fixture company", "Europe/Moscow", "root-user", &hash)
    );
    assert!(matches!(
        (first, second),
        (Ok(()), Err(Error::Conflict)) | (Err(Error::Conflict), Ok(()))
    ));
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

    concurrent_identity_contract(&router, admin, &migration).await;
    admin_changes_during_login(&router, admin).await;
    banking::exercise(&router, admin, &migration).await;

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
    let audit = get(&router, "/audit?limit=100", admin)
        .await
        .body
        .to_string();
    for secret in [
        PASSWORD,
        NEW_PASSWORD,
        "incorrect-plaintext",
        "$argon2id",
        "__Host-holotes_session",
    ] {
        assert!(!audit.contains(secret));
    }
    assert!(audit.contains("login_failed"));
    assert!(audit.contains("password_reset"));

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
