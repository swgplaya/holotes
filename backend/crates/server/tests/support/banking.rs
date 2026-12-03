// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use super::{
    Body, ORIGIN, PASSWORD, Pool, Request, Router, ServiceExt, StatusCode, create, get, modify,
    proof, sign_in, to_bytes,
};
use serde_json::{Value, json};
use std::time::Instant;
use uuid::Uuid;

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
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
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

pub(super) async fn exercise(router: &Router, admin: &str, migration: &Pool) {
    let editor_id = create(router, admin, "bank-editor", "editor").await;
    let editor = sign_in(router, "bank-editor", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
    create(router, admin, "bank-viewer", "viewer").await;
    let viewer = sign_in(router, "bank-viewer", PASSWORD)
        .await
        .cookie("__Host-holotes_session");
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
        remove(router, &editor, "/transactions/all", Uuid::new_v4())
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
    assert_eq!(remove(router, admin, &path, delete_key).await, deletion);
    assert_eq!(confirm(router, admin, &sample, first_key).await.1, first);
    let last = remove(
        router,
        admin,
        &format!("/imports/{}", second["id"].as_str().unwrap()),
        Uuid::new_v4(),
    )
    .await;
    assert_eq!(last.1["transactions"], 877);
    assert_eq!(count(migration).await, 0);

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
    let purge_key = Uuid::new_v4();
    assert_eq!(
        remove(router, admin, "/transactions/all", purge_key)
            .await
            .1["transactions"],
        3
    );
    assert_eq!(count(migration).await, 0);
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
                remove(router, admin, "/transactions/all", Uuid::new_v4())
                    .await
                    .0,
                200
            );
        }
    }
}
