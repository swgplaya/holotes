// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use super::*;
use axum::body::Bytes;
use futures_util::stream;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::oneshot;

const LIMIT: usize = 48 * 1024 * 1024;
const OVER: usize = LIMIT + 1;

fn upload(actor: &str, csrf: &str, length: Option<usize>, body: Body) -> Request<Body> {
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/v1/imports/previews")
        .header("cookie", actor)
        .header("origin", ORIGIN)
        .header("x-csrf-token", csrf)
        .header("x-filename", "limit.csv")
        .header("content-type", "application/octet-stream");
    if let Some(size) = length {
        req = req.header("content-length", size);
    }
    req.body(body).unwrap()
}

async fn reply(router: &Router, req: Request<Body>, status: u16) -> Value {
    let response = router.clone().oneshot(req).await.unwrap();
    assert_eq!(response.status(), status);
    let headers = response.headers();
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(headers["content-type"], "application/json");
    let id = headers["x-request-id"].to_str().unwrap();
    assert_eq!(Uuid::parse_str(id).unwrap().simple().to_string(), id);
    serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap()
}

async fn state(db: &Pool) -> (Value, Value) {
    let uploads = sqlx::query_scalar(
        "SELECT jsonb_build_array(
            (SELECT jsonb_agg(p ORDER BY id) FROM holotes.import_previews p),
            (SELECT jsonb_agg(f ORDER BY sha256) FROM holotes.original_files f))",
    )
    .fetch_one(db)
    .await
    .unwrap();
    (worker_state(db).await, uploads)
}

// Suspend inside the body, after admission. The receiver proves cancellation drops the stream.
async fn hold(
    router: &Router,
    actor: &str,
    csrf: &str,
) -> (tokio::task::JoinHandle<()>, oneshot::Receiver<()>) {
    let (started, reading) = oneshot::channel();
    let (guard, dropped) = oneshot::channel::<()>();
    let body = Body::from_stream(stream::once(async move {
        started.send(()).unwrap();
        let frame = std::future::pending::<std::io::Result<Bytes>>().await;
        drop(guard);
        frame
    }));
    let request = upload(actor, csrf, Some(OVER), body);
    let router = router.clone();
    let task = tokio::spawn(async move {
        let response = router.oneshot(request).await.unwrap();
        panic!("upload returned early: {}", response.status());
    });
    reading.await.unwrap();
    (task, dropped)
}

pub(super) async fn check(router: &Router, editor: &str, viewer: &str, db: &Pool) {
    let session = expected(router, editor).await;
    let (_, csrf) = proof(router, editor).await;
    let (_, viewer_csrf) = proof(router, viewer).await;
    let (anonymous, nonce) = proof(router, "").await;
    let before = state(db).await;
    for (actor, token, status, code) in [
        (anonymous.as_str(), nonce.as_str(), 401, "unauthorized"),
        (viewer, viewer_csrf.as_str(), 403, "forbidden"),
        (editor, "invalid", 403, "csrf_rejected"),
    ] {
        let unread = Body::from_stream(stream::poll_fn(
            |_| -> std::task::Poll<Option<std::io::Result<Bytes>>> {
                panic!("body read before authorization")
            },
        ));
        let req = upload(actor, token, Some(OVER), unread);
        assert_eq!(reply(router, req, status).await, json!({"code":code}));
        assert!(state(db).await == before);
    }

    let rejected = json!({"code":"file_too_large"});
    let send = |length, body| upload(editor, &csrf, length, body);
    // Reuse a single allocation. Count polls including attempts to probe EOF.
    let chunk = Bytes::from(vec![0; 1024 * 1024]);
    for (length, actual, frame, reads) in [
        (Some(OVER), OVER, 64 * 1024, 769),
        (None, OVER, chunk.len(), 49),
        (Some(8 * LIMIT), 8 * LIMIT, chunk.len(), 49),
        (None, 8 * LIMIT, chunk.len(), 49),
        (Some(LIMIT), 8 * LIMIT, chunk.len(), 49),
        (Some(OVER), 17, 17, 2), // short EOF cannot undo the header rejection
    ] {
        let polls = Arc::new(AtomicUsize::new(0));
        let counter = polls.clone();
        let data = chunk.clone();
        let mut left = actual;
        let body = Body::from_stream(stream::poll_fn(move |_| {
            assert!(
                counter.fetch_add(1, Ordering::Relaxed) < reads,
                "extra poll"
            );
            let size = left.min(frame);
            left -= size;
            std::task::Poll::Ready((size > 0).then(|| Ok::<_, std::io::Error>(data.slice(..size))))
        }));
        assert_eq!(reply(router, send(length, body), 413).await, rejected);
        assert_eq!(polls.load(Ordering::Relaxed), reads);
        assert!(state(db).await == before);
    }

    let failed = Body::from_stream(stream::once(async {
        Err::<Bytes, _>(std::io::Error::other("synthetic read failure"))
    }));
    assert_eq!(reply(router, send(Some(OVER), failed), 413).await, rejected);
    assert!(state(db).await == before);

    let first = hold(router, editor, &csrf).await;
    let second = hold(router, editor, &csrf).await;
    let short = || send(Some(OVER), Body::empty());
    assert_eq!(
        reply(router, short(), 429).await,
        json!({"code":"bank_capacity"})
    );
    assert!(state(db).await == before);
    for (task, mut dropped) in [first, second] {
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(matches!(
            dropped.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert_eq!(reply(router, short(), 413).await, rejected);
        assert!(state(db).await == before);
    }
    let current = expected(router, editor).await;
    assert_eq!(current.user_id, session.user_id);
    assert_eq!(current.session_id, session.session_id);

    // At the inclusive limit NUL bytes reach the CSV parser.
    let result = reply(router, send(Some(LIMIT), Body::from(vec![0; LIMIT])), 201).await;
    assert_eq!(result["size"], LIMIT);
    assert_eq!(result["errors"][0]["code"], "csv_invalid");
    let id = Uuid::parse_str(result["id"].as_str().unwrap()).unwrap();
    let stored: i32 = sqlx::query_scalar(
        "SELECT octet_length(f.content) FROM holotes.import_previews p
         JOIN holotes.original_files f ON f.sha256=p.original_sha WHERE p.id=$1",
    )
    .bind(id)
    .fetch_one(db)
    .await
    .unwrap();
    assert_eq!(stored as usize, LIMIT);
    // Keep subsequent retention assertions independent of this extra preview.
    let sha: String = sqlx::query_scalar(
        "DELETE FROM holotes.import_previews WHERE id=$1 RETURNING original_sha",
    )
    .bind(id)
    .fetch_one(db)
    .await
    .unwrap();
    sqlx::query(
        "DELETE FROM holotes.original_files WHERE sha256=$1 AND NOT EXISTS
                (SELECT 1 FROM holotes.import_previews WHERE original_sha=$1)",
    )
    .bind(sha)
    .execute(db)
    .await
    .unwrap();
    assert!(state(db).await == before);
}
