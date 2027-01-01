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

// Test-only seed phase for a disposable database managed by the P1.6 harness.
// SQLx itself creates and validates the migration ledger; no manual ledger writes.
#[tokio::test]
#[ignore = "requires an explicitly provisioned disposable P1.6 PostgreSQL database"]
async fn c2_p16_prepare_v9() {
    assert_eq!(std::env::var("HOLOTES_C2_PREPARE_V9").as_deref(), Ok("1"));
    let port: u16 = std::env::var("HOLOTES_TEST_DB_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let config = DatabaseConfig {
        host: "127.0.0.1".into(),
        port,
        database: "holotes_dev".into(),
        password: std::env::var("HOLOTES_DB_MIGRATOR_PASSWORD").unwrap(),
        tls: DatabaseTls::Disabled,
        max_connections: 1,
        acquire_timeout: Duration::from_secs(2),
        statement_timeout: Duration::from_secs(2),
    };
    let pool = config.pool(DatabaseRole::Migrator);
    let fresh: bool = sqlx::query_scalar("SELECT to_regclass('holotes._sqlx_migrations') IS NULL")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(fresh, "P1.6 database must be fresh");
    let migrator = sqlx::migrate!("../postgres/migrations");
    migrator.run_to(9, &pool).await.unwrap();
    let actual: Vec<(i64, Vec<u8>, bool)> = sqlx::query_as(
        "SELECT version,checksum,success FROM holotes._sqlx_migrations ORDER BY version",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let expected: Vec<(i64, Vec<u8>, bool)> = migrator
        .iter()
        .filter(|entry| entry.version <= 9)
        .map(|entry| (entry.version, entry.checksum.to_vec(), true))
        .collect();
    assert_eq!(actual, expected);
    assert_eq!(actual.last().map(|row| row.0), Some(9));
    let marker: i64 =
        sqlx::query_scalar("SELECT schema_version FROM holotes.system_metadata WHERE singleton")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(marker, 9);
    pool.close().await;
}

fn assert_upgrade_business_state(expected: &serde_json::Value, actual: &serde_json::Value) {
    assert_eq!(actual, expected, "upgrade changed preserved business rows");
}

#[test]
fn c2_r04_03_business_oracle_rejects_row_and_relationship_corruption() {
    let expected = serde_json::json!({
        "transactions": [{"id": 71, "signed_amount_minor": -12345, "currency_code": "RUB"}],
        "links": [{"batch_id": "batch-a", "transaction_id": 71}],
        "jobs": [{"id": "job-a", "status": "running", "request_id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],
        "receipts": [{"idempotency_key": "receipt-a", "actor_id": "user-a"}],
        "audit": [{"id": 11, "action": "bank_import_confirmed"}]
    });
    let mut variants = Vec::new();
    let mut state = expected.clone();
    state["transactions"] = serde_json::json!([]);
    variants.push(state);
    let mut state = expected.clone();
    state["transactions"][0]["signed_amount_minor"] = serde_json::json!(-12344);
    variants.push(state);
    let mut state = expected.clone();
    state["links"][0]["transaction_id"] = serde_json::json!(72);
    variants.push(state);
    let mut state = expected.clone();
    state["jobs"][0]["status"] = serde_json::json!("failed");
    variants.push(state);
    let mut state = expected.clone();
    state["receipts"] = serde_json::json!([]);
    variants.push(state);
    let mut state = expected.clone();
    state["audit"][0]["action"] = serde_json::json!("logout");
    variants.push(state);
    let mut state = expected.clone();
    state["transactions"][0]["id"] = serde_json::json!(72);
    variants.push(state);
    let mut state = expected.clone();
    state["jobs"][0]["request_id"] = serde_json::Value::Null;
    variants.push(state);
    let mut state = expected.clone();
    state["jobs"][0]
        .as_object_mut()
        .unwrap()
        .remove("request_id");
    variants.push(state);
    let mut state = expected.clone();
    state["jobs"][0]["request_id"] = serde_json::json!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    variants.push(state);
    for actual in variants {
        assert!(
            std::panic::catch_unwind(|| assert_upgrade_business_state(&expected, &actual)).is_err()
        );
    }
}

fn database(role: DatabaseRole) -> DatabaseConfig {
    database_in(role, "holotes_foundation_test")
}

const IDENTITY_TEST_DB: &str = "holotes_identity_test";
const BANKING_TEST_DB: &str = "holotes_banking_test";

fn database_in(role: DatabaseRole, name: &str) -> DatabaseConfig {
    let port: u16 = std::env::var("HOLOTES_TEST_DB_PORT")
        .expect("explicit test port")
        .parse()
        .unwrap();
    DatabaseConfig {
        host: "127.0.0.1".into(),
        port,
        database: name.into(),
        password: std::env::var(match role {
            DatabaseRole::Runtime => "HOLOTES_DB_RUNTIME_PASSWORD",
            DatabaseRole::Migrator => "HOLOTES_DB_MIGRATOR_PASSWORD",
        })
        .expect("disposable test password"),
        tls: DatabaseTls::Disabled,
        max_connections: 2,
        acquire_timeout: Duration::from_secs(2),
        statement_timeout: Duration::from_secs(2),
    }
}

// The browser pair checks deployment and data separation. Here we exercise
// the profile handler's principal lookup with synthetic, non-secret DB fixtures.
#[tokio::test]
#[ignore = "requires two fresh loopback test clusters, HOLOTES_TEST_DB_PORT and HOLOTES_TEST_PEER_PORT"]
async fn paired_session_isolation() {
    use holotes_application::identity::Error;
    use holotes_postgres::identity::{Access, IdentityStore};

    async fn installation(port: u16) -> IdentityStore {
        let pool = |role| {
            DatabaseConfig {
                port,
                ..database(role)
            }
            .pool(role)
        };
        let db = pool(DatabaseRole::Migrator);
        migrate(&db).await.unwrap();
        identity::assert_empty(&db).await;
        IdentityStore(db)
            .bootstrap(
                "Fixture",
                "Europe/Moscow",
                "fixture-admin",
                "synthetic-hash",
            )
            .await
            .unwrap();
        IdentityStore(pool(DatabaseRole::Runtime))
    }

    let port = database(DatabaseRole::Runtime).port;
    let peer = std::env::var("HOLOTES_TEST_PEER_PORT")
        .unwrap()
        .parse()
        .unwrap();
    assert_ne!(port, peer);
    let b = installation(port).await;
    let c = installation(peer).await;
    async fn login(store: &IdentityStore, token_hash: &'static [u8]) -> Access<'static> {
        let credentials = store.credentials("fixture-admin").await.unwrap().unwrap();
        let user = store
            .login(credentials, token_hash, None, 3600, None)
            .await
            .unwrap();
        let access = Access {
            token_hash,
            idle: 1800,
            request: None,
        };
        assert_eq!(store.principal(&access).await.unwrap().user.id, user.id);
        access
    }

    let local = login(&b, &[1; 32]).await;
    let initial = login(&c, &[2; 32]).await;
    assert!(matches!(
        b.principal(&initial).await,
        Err(Error::Unauthorized)
    ));
    c.revoke(&initial, None).await.unwrap();
    let renewed = login(&c, &[3; 32]).await;
    for (store, absent) in [(&b, &renewed), (&c, &local), (&c, &initial)] {
        assert!(matches!(
            store.principal(absent).await,
            Err(Error::Unauthorized)
        ));
    }
    b.principal(&local).await.unwrap();
    c.principal(&renewed).await.unwrap();
}

fn test_http_config() -> HttpConfig {
    HttpConfig {
        public: "127.0.0.1:8080".parse().unwrap(),
        internal: None,
        max_body_bytes: 4096,
        request_timeout: Duration::from_secs(8),
        readiness_timeout: Duration::from_secs(3),
        shutdown_timeout: Duration::from_secs(1),
    }
}

#[tokio::test]
#[ignore = "requires a freshly bootstrapped disposable loopback PostgreSQL cluster"]
async fn postgres_foundation() {
    let config = test_http_config();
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

    let up_to_banking = sqlx::migrate!("../postgres/migrations");
    up_to_banking
        .run_to(3, &migration)
        .await
        .expect("create banking v3");
    sqlx::query("INSERT INTO holotes.audit_events(action) VALUES ('login_failed')")
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    up_to_banking
        .run_to(7, &migration)
        .await
        .expect("create schema v7");
    let migration_user = uuid::Uuid::from_u128(0x10000000000040008000000000000001);
    sqlx::query("INSERT INTO holotes.users(id,login,password_hash,role) VALUES ($1,'migration-session-fixture','synthetic-hash','viewer')")
        .bind(migration_user).execute(&migration).await.unwrap();
    let migration_session = uuid::Uuid::from_u128(0x10000000000040008000000000000002);
    sqlx::query("INSERT INTO holotes.sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES ($1,$2,decode(repeat('11',32),'hex'),clock_timestamp()+interval '1 hour',clock_timestamp()),($3,$2,decode(repeat('22',32),'hex'),clock_timestamp()+interval '1 hour',NULL)")
        .bind(uuid::Uuid::from_u128(0x10000000000040008000000000000003)).bind(migration_user).bind(migration_session).execute(&migration).await.unwrap();
    up_to_banking
        .run_to(9, &migration)
        .await
        .expect("create schema v9");
    let migration_preview = uuid::Uuid::from_u128(0x10000000000040008000000000000004);
    let migration_batch = uuid::Uuid::from_u128(0x10000000000040008000000000000005);
    sqlx::query("INSERT INTO holotes.original_files(sha256,size,content) VALUES (repeat('a',64),1,decode('aa','hex'))")
        .execute(&migration).await.unwrap();
    sqlx::query("INSERT INTO holotes.import_previews(id,actor_id,original_sha,filename,parser_version,result_sha,valid) VALUES ($1,$2,repeat('a',64),'migration.csv',1,repeat('b',64),true)")
        .bind(migration_preview).bind(migration_user).execute(&migration).await.unwrap();
    sqlx::query("INSERT INTO holotes.import_batches(id,preview_id,received,inserted,warnings) VALUES ($1,$2,1,1,'[]')")
        .bind(migration_batch).bind(migration_preview).execute(&migration).await.unwrap();
    let migration_transaction: i64 = sqlx::query_scalar("INSERT INTO holotes.bank_transactions(id,source_hash,posted_at,currency_code,amount_minor,signed_amount_minor,source_fields) OVERRIDING SYSTEM VALUE VALUES (42001,repeat('c',64),'2024-01-01','RUB',12345,-12345,'{}') RETURNING id")
        .fetch_one(&migration).await.unwrap();
    sqlx::query(
        "INSERT INTO holotes.import_batch_operations(batch_id,transaction_id) VALUES ($1,$2)",
    )
    .bind(migration_batch)
    .bind(migration_transaction)
    .execute(&migration)
    .await
    .unwrap();
    let migration_job = uuid::Uuid::from_u128(0x10000000000040008000000000000006);
    sqlx::query("INSERT INTO holotes.background_jobs(id,kind,actor_id,session_id,security_version,idempotency_key,request_hash,parameter_version,parameters,status,lease_token,lease_until,deadline_at) VALUES ($1,'apply_classification_rules',$2,$3,1,$4,repeat('a',64),1,'{}','running',$5,clock_timestamp()+interval '1 minute',clock_timestamp()+interval '10 minutes')")
        .bind(migration_job).bind(migration_user).bind(migration_session).bind(uuid::Uuid::from_u128(0x10000000000040008000000000000007)).bind(uuid::Uuid::from_u128(0x10000000000040008000000000000008)).execute(&migration).await.unwrap();
    // C2-R04-02: the oracle is independent of migrate() and retains full rows.
    sqlx::query("INSERT INTO holotes.company_settings(name,time_zone) VALUES ('Synthetic upgrade fixture','Europe/Moscow')")
        .execute(&migration).await.unwrap();
    let receipt_key = uuid::Uuid::from_u128(0x10000000000040008000000000000009);
    sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'confirm_import',$2,repeat('d',64),jsonb_build_object('batch_id',$3::text))")
        .bind(migration_user).bind(receipt_key).bind(migration_batch).execute(&migration).await.unwrap();
    let fixture_audit: i64 = sqlx::query_scalar("INSERT INTO holotes.audit_events(id,action,actor_id,bank_batch_id,request_id) OVERRIDING SYSTEM VALUE VALUES (42002,'bank_import_confirmed',$1,$2,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') RETURNING id")
        .bind(migration_user).bind(migration_batch).fetch_one(&migration).await.unwrap();
    let state_query = "SELECT jsonb_build_object(\
        'company',(SELECT jsonb_agg(to_jsonb(c) ORDER BY c.singleton) FROM holotes.company_settings c),\
        'users',(SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM holotes.users u),\
        'sessions',(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM holotes.sessions s),\
        'files',(SELECT jsonb_agg(to_jsonb(f) ORDER BY f.sha256) FROM holotes.original_files f),\
        'previews',(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM holotes.import_previews p),\
        'batches',(SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM holotes.import_batches b),\
        'transactions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM holotes.bank_transactions t),\
        'links',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.batch_id,l.transaction_id) FROM holotes.import_batch_operations l),\
        'jobs',(SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM holotes.background_jobs j),\
        'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.actor_id,r.operation,r.idempotency_key) FROM holotes.command_receipts r),\
        'audit',(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM holotes.audit_events a))";
    let mut before_state: serde_json::Value = sqlx::query_scalar(state_query)
        .fetch_one(&migration)
        .await
        .unwrap();
    let before_ledger: Vec<(i64, Vec<u8>, bool)> = sqlx::query_as(
        "SELECT version,checksum,success FROM holotes._sqlx_migrations ORDER BY version",
    )
    .fetch_all(&migration)
    .await
    .unwrap();
    assert_eq!(
        before_state["transactions"][0]["signed_amount_minor"],
        -12345
    );
    assert_eq!(
        before_state["links"][0]["batch_id"],
        migration_batch.to_string()
    );
    assert_eq!(before_state["jobs"][0]["status"], "running");
    assert_eq!(
        before_state["jobs"][0]["actor_id"],
        migration_user.to_string()
    );
    assert_eq!(
        before_state["receipts"][0]["idempotency_key"],
        receipt_key.to_string()
    );
    // Migration 0010 adds nullable request_id with no default or backfill.
    before_state["jobs"][0]["request_id"] = serde_json::Value::Null;
    up_to_banking.run_to(11, &migration).await.unwrap();
    assert_schema(&migration, &runtime, 11).await;
    let at_11: serde_json::Value = sqlx::query_scalar(state_query)
        .fetch_one(&migration)
        .await
        .unwrap();
    assert_upgrade_business_state(&before_state, &at_11);
    migrate(&migration).await.expect("upgrade banking");
    assert_catalog(&migration, &runtime).await;
    let after_state: serde_json::Value = sqlx::query_scalar(state_query)
        .fetch_one(&migration)
        .await
        .unwrap();
    assert!(after_state["jobs"][0].get("request_id").is_some());
    assert_eq!(
        after_state["jobs"][0]["request_id"],
        serde_json::Value::Null
    );
    assert_upgrade_business_state(&before_state, &after_state);
    assert_eq!(at_11, after_state);
    let after_ledger: Vec<(i64, Vec<u8>, bool)> = sqlx::query_as(
        "SELECT version,checksum,success FROM holotes._sqlx_migrations ORDER BY version",
    )
    .fetch_all(&migration)
    .await
    .unwrap();
    assert!(after_ledger.starts_with(&before_ledger));
    assert!(after_ledger.iter().all(|(_, _, success)| *success));
    let expected_ledger: Vec<(i64, Vec<u8>, bool)> = up_to_banking
        .iter()
        .map(|entry| (entry.version, entry.checksum.to_vec(), true))
        .collect();
    assert_eq!(after_ledger, expected_ledger);
    let schema_marker: i64 =
        sqlx::query_scalar("SELECT schema_version FROM holotes.system_metadata WHERE singleton")
            .fetch_one(&migration)
            .await
            .unwrap();
    assert_eq!(schema_marker, expected_ledger.last().unwrap().0);
    assert_eq!(schema_marker, 12);
    let bank: (i64, i64, i64, i64) = sqlx::query_as("SELECT (SELECT count(*) FROM holotes.import_batches WHERE id=$1), (SELECT count(*) FROM holotes.import_batch_operations WHERE batch_id=$1 AND transaction_id=$2), (SELECT signed_amount_minor FROM holotes.bank_transactions WHERE id=$2), (SELECT count(*) FROM holotes.original_files WHERE sha256=repeat('a',64) AND content=decode('aa','hex'))")
        .bind(migration_batch).bind(migration_transaction).fetch_one(&migration).await.unwrap();
    assert_eq!(bank, (1, 1, -12345, 1));
    let mut runtime_tx = runtime.begin().await.unwrap();
    sqlx::query("UPDATE holotes.bank_import_revision SET import_revision=1 WHERE singleton")
        .execute(&mut *runtime_tx)
        .await
        .unwrap();
    runtime_tx.rollback().await.unwrap();
    let preserved_job: (String, String, serde_json::Value) =
        sqlx::query_as("SELECT kind,status,parameters FROM holotes.background_jobs WHERE id=$1")
            .bind(migration_job)
            .fetch_one(&migration)
            .await
            .unwrap();
    assert_eq!(
        preserved_job,
        (
            "apply_classification_rules".into(),
            "running".into(),
            serde_json::json!({})
        )
    );
    let revision: i64 = sqlx::query_scalar(
        "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
    )
    .fetch_one(&runtime)
    .await
    .unwrap();
    assert_eq!(revision, 0);
    let insert_clear = "INSERT INTO holotes.background_jobs(id,kind,actor_id,session_id,security_version,idempotency_key,request_hash,parameter_version,parameters,status,lease_token,lease_until,deadline_at) VALUES ($1,'clear_bank',$2,$3,1,$4,repeat('b',64),1,jsonb_build_object('import_revision',$5::text),$6,$7,CASE WHEN $7::uuid IS NULL THEN NULL ELSE clock_timestamp()+interval '1 minute' END,clock_timestamp()+interval '10 minutes')";
    let second_running = sqlx::query(insert_clear)
        .bind(uuid::Uuid::new_v4())
        .bind(migration_user)
        .bind(migration_session)
        .bind(uuid::Uuid::new_v4())
        .bind("0")
        .bind("running")
        .bind(Some(uuid::Uuid::new_v4()))
        .execute(&migration)
        .await
        .unwrap_err();
    assert_eq!(
        second_running
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23505")
    );
    for (revision, valid) in [
        ("0", true),
        ("9223372036854775807", true),
        ("9223372036854775808", false),
        ("01", false),
        ("-1", false),
    ] {
        let mut tx = migration.begin().await.unwrap();
        let result = sqlx::query(insert_clear)
            .bind(uuid::Uuid::new_v4())
            .bind(migration_user)
            .bind(migration_session)
            .bind(uuid::Uuid::new_v4())
            .bind(revision)
            .bind("queued")
            .bind(Option::<uuid::Uuid>::None)
            .execute(&mut *tx)
            .await;
        assert_eq!(result.is_ok(), valid, "revision {revision}");
        tx.rollback().await.unwrap();
    }
    // Reclaim the actual migrated job, whose original actor is a viewer.
    let mut single = database(DatabaseRole::Runtime);
    single.max_connections = 1;
    let worker = holotes_postgres::identity::IdentityStore(single.pool(DatabaseRole::Runtime));
    sqlx::query("UPDATE holotes.background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1")
        .bind(migration_job).execute(&migration).await.unwrap();
    // A real query timeout (55P03), independently of checksum and ACL errors.
    sqlx::query("SET lock_timeout='250ms'")
        .execute(&worker.0)
        .await
        .unwrap();
    let mut blocker = migration.begin().await.unwrap();
    sqlx::query("LOCK TABLE holotes._sqlx_migrations IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *blocker)
        .await
        .unwrap();
    let refused = tokio::time::timeout(Duration::from_secs(3), worker.claim_rule_job()).await;
    blocker.rollback().await.unwrap();
    assert_eq!(
        refused.unwrap().unwrap_err(),
        holotes_application::identity::Error::Unavailable
    );
    sqlx::query("RESET lock_timeout")
        .execute(&worker.0)
        .await
        .unwrap();
    let (claimed, token) = worker.claim_rule_job().await.unwrap().unwrap();
    assert_eq!(claimed, migration_job);
    let obsolete = uuid::Uuid::from_u128(0x10000000000040008000000000000008);
    assert_ne!(token, obsolete);
    assert_eq!(
        worker
            .capture_rule_job_snapshot(claimed, obsolete)
            .await
            .unwrap_err(),
        holotes_application::identity::Error::Conflict
    );
    let prepared = worker.prepare_rule_job(claimed, token).await.unwrap();
    let pid = prepared.snapshot_pid();
    let reused: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&worker.0)
        .await
        .unwrap();
    assert_eq!(pid, reused);
    let idle: bool = sqlx::query_scalar(
        "SELECT state='idle' AND xact_start IS NULL
        AND NOT EXISTS(SELECT FROM pg_locks WHERE pid=$1 AND granted)
        FROM pg_stat_activity WHERE pid=$1 AND datname=current_database()",
    )
    .bind(pid)
    .fetch_one(&runtime)
    .await
    .unwrap();
    assert!(idle);
    worker.complete_rule_job(prepared).await.unwrap();
    let rejected: bool = sqlx::query_scalar(
        "SELECT status='failed' AND error_code='permission_revoked'
        AND result IS NULL AND request_id IS NULL AND attempts=1 AND lease_token IS NULL
        AND lease_until IS NULL AND finished_at IS NOT NULL AND snapshot_at IS NOT NULL
        AND NOT EXISTS(SELECT FROM holotes.audit_events WHERE action='rules_applied')
        AND NOT EXISTS(SELECT FROM holotes.classifications)
        AND NOT EXISTS(SELECT FROM holotes.classification_rule_applications)
        FROM holotes.background_jobs WHERE id=$1",
    )
    .bind(claimed)
    .fetch_one(&migration)
    .await
    .unwrap();
    assert!(rejected);
    assert!(worker.claim_rule_job().await.unwrap().is_none());
    worker.0.close().await;
    sqlx::query("DELETE FROM holotes.classification_job_candidates WHERE job_id=$1")
        .bind(claimed)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.background_jobs WHERE id=$1")
        .bind(migration_job)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.command_receipts WHERE actor_id=$1 AND idempotency_key=$2")
        .bind(migration_user)
        .bind(receipt_key)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.audit_events WHERE id=$1")
        .bind(fixture_audit)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.company_settings WHERE singleton")
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.import_batches WHERE id=$1")
        .bind(migration_batch)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.bank_transactions WHERE id=$1")
        .bind(migration_transaction)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.import_previews WHERE id=$1")
        .bind(migration_preview)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.original_files WHERE sha256=repeat('a',64)")
        .execute(&migration)
        .await
        .unwrap();
    let migrated_reasons: Vec<Option<String>> = sqlx::query_scalar("SELECT revocation_reason FROM holotes.sessions WHERE user_id=$1 ORDER BY revoked_at NULLS FIRST")
        .bind(migration_user).fetch_all(&migration).await.unwrap();
    assert_eq!(migrated_reasons, vec![None, Some("security".to_owned())]);
    let migrated_security: i64 =
        sqlx::query_scalar("SELECT security_version FROM holotes.users WHERE id=$1")
            .bind(migration_user)
            .fetch_one(&migration)
            .await
            .unwrap();
    assert_eq!(migrated_security, 1);
    sqlx::query("DELETE FROM holotes.sessions WHERE user_id=$1")
        .bind(migration_user)
        .execute(&migration)
        .await
        .unwrap();
    sqlx::query("DELETE FROM holotes.users WHERE id=$1")
        .bind(migration_user)
        .execute(&migration)
        .await
        .unwrap();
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
    assert_eq!(count, i64::try_from(up_to_banking.iter().count()).unwrap());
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
        "DELETE FROM holotes.bank_import_revision",
        "INSERT INTO holotes.bank_import_revision(singleton,import_revision) VALUES (false,0)",
        "UPDATE holotes.bank_import_revision SET singleton=false",
        "UPDATE holotes.categories SET builtin_code=builtin_code",
        "DELETE FROM holotes.categories",
        "DELETE FROM holotes.classifications",
        "UPDATE holotes.classification_rule_applications SET rule_id=1",
        "DELETE FROM holotes.classification_rule_applications",
        "UPDATE holotes.rule_config_previews SET original_sha=original_sha",
        "DELETE FROM holotes.rule_config_previews",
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
    let expected_version = up_to_banking.iter().last().unwrap().version;
    sqlx::query("UPDATE holotes.system_metadata SET schema_version = $1")
        .bind(expected_version)
        .execute(&migration)
        .await
        .unwrap();
    // C2-R05-03: exercise readiness against committed ledger faults, restoring
    // each row before the next case so every failure has a distinct cause.
    let removed: serde_json::Value = sqlx::query_scalar(
        "DELETE FROM holotes._sqlx_migrations WHERE version=$1 RETURNING to_jsonb(_sqlx_migrations)",
    )
    .bind(expected_version)
    .fetch_one(&migration)
    .await
    .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    sqlx::query("INSERT INTO holotes._sqlx_migrations SELECT * FROM jsonb_populate_record(NULL::holotes._sqlx_migrations,$1)")
        .bind(removed).execute(&migration).await.unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::OK
    );
    sqlx::query("UPDATE holotes._sqlx_migrations SET success=false WHERE version=$1")
        .bind(expected_version)
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    sqlx::query("UPDATE holotes._sqlx_migrations SET success=true WHERE version=$1")
        .bind(expected_version)
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::OK
    );
    sqlx::query("INSERT INTO holotes._sqlx_migrations(version,description,success,checksum,execution_time) SELECT version+100000,description,true,checksum,execution_time FROM holotes._sqlx_migrations WHERE version=$1")
        .bind(expected_version).execute(&migration).await.unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    sqlx::query("DELETE FROM holotes._sqlx_migrations WHERE version=$1+100000")
        .bind(expected_version)
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::OK
    );
    sqlx::query("UPDATE holotes._sqlx_migrations SET checksum = decode('ff', 'hex')")
        .execute(&migration)
        .await
        .unwrap();
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    for (version, checksum, _) in &expected_ledger {
        sqlx::query("UPDATE holotes._sqlx_migrations SET checksum=$2 WHERE version=$1")
            .bind(version)
            .bind(checksum)
            .execute(&migration)
            .await
            .unwrap();
    }
    assert_eq!(
        response("/health/ready").await.unwrap().status(),
        StatusCode::OK
    );
}

#[tokio::test]
#[ignore = "requires a fresh holotes_identity_test database on a disposable loopback cluster"]
async fn postgres_identity() {
    let runtime = database_in(DatabaseRole::Runtime, IDENTITY_TEST_DB).pool(DatabaseRole::Runtime);
    let migrator = database_in(DatabaseRole::Migrator, IDENTITY_TEST_DB);
    let migration = migrator.pool(DatabaseRole::Migrator);
    migrate(&migration)
        .await
        .expect("initialize identity schema");
    identity::exercise(
        runtime,
        migration,
        migrator.pool(DatabaseRole::Migrator),
        migrator.pool(DatabaseRole::Migrator),
    )
    .await;
}

#[tokio::test]
#[ignore = "requires a fresh holotes_banking_test database on a disposable loopback cluster"]
async fn postgres_banking() {
    let runtime = database_in(DatabaseRole::Runtime, BANKING_TEST_DB).pool(DatabaseRole::Runtime);
    let migrator = database_in(DatabaseRole::Migrator, BANKING_TEST_DB);
    let migration = migrator.pool(DatabaseRole::Migrator);
    migrate(&migration)
        .await
        .expect("initialize banking schema");
    identity::exercise_banking(runtime, migration, migrator.pool(DatabaseRole::Migrator)).await;
}

async fn assert_schema(db: &sqlx::PgPool, runtime: &sqlx::PgPool, version: i64) {
    use holotes_application::{ReadinessError, ReadinessProbe, Version};
    let actual: Vec<(i64, Vec<u8>, bool)> = sqlx::query_as(
        "SELECT version,checksum,success FROM holotes._sqlx_migrations ORDER BY version",
    )
    .fetch_all(db)
    .await
    .unwrap();
    let migrations = sqlx::migrate!("../postgres/migrations");
    let expected: Vec<_> = migrations
        .iter()
        .filter(|m| m.version <= version)
        .map(|m| (m.version, m.checksum.to_vec(), true))
        .collect();
    assert_eq!(actual, expected);
    assert_eq!(i64::try_from(actual.len()).unwrap(), version);
    let marker: i64 =
        sqlx::query_scalar("SELECT schema_version FROM holotes.system_metadata WHERE singleton")
            .fetch_one(db)
            .await
            .unwrap();
    assert_eq!(marker, version);
    let probe = PostgresReadiness {
        pool: runtime.clone(),
        timeout: Duration::from_secs(3),
    };
    assert_eq!(
        probe.check().await,
        match version {
            11 => Err(ReadinessError::SchemaIncompatible),
            12 => Ok(Version(12)),
            _ => unreachable!(),
        }
    );
}

async fn assert_catalog(db: &sqlx::PgPool, runtime: &sqlx::PgPool) {
    let complete: bool = sqlx::query_scalar(
        "WITH source AS MATERIALIZED (SELECT DISTINCT name FROM pg_catalog.pg_timezone_names)
         SELECT EXISTS (SELECT FROM holotes.time_zone_names)
         AND NOT EXISTS (SELECT FROM holotes.time_zone_names WHERE name IS NULL)
         AND NOT EXISTS (SELECT name FROM source EXCEPT SELECT name FROM holotes.time_zone_names)
         AND NOT EXISTS (SELECT name FROM holotes.time_zone_names EXCEPT SELECT name FROM source)",
    )
    .fetch_one(db)
    .await
    .unwrap();
    assert!(complete);
    let protected: bool = sqlx::query_scalar(
        "SELECT c.relkind='m' AND c.relowner='holotes_migrator'::regrole
         AND pg_get_viewdef(c.oid) LIKE '%pg_timezone_names%'
         AND (SELECT count(*) FROM pg_attribute WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped)=1
         AND NOT EXISTS (SELECT FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))
                         WHERE grantee IN (0,'holotes_runtime'::regrole::oid))
         AND EXISTS (SELECT FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid
                     JOIN pg_am am ON am.oid=idx.relam
                     WHERE i.indrelid=c.oid AND i.indisunique AND i.indisvalid
                     AND i.indpred IS NULL AND i.indnkeyatts=1 AND am.amname='btree'
                     AND pg_get_indexdef(i.indexrelid,1,true)='name')
         FROM pg_class c WHERE c.oid='holotes.time_zone_names'::regclass"
    ).fetch_one(db).await.unwrap();
    assert!(protected);
    for command in [
        "SELECT name FROM holotes.time_zone_names",
        "REFRESH MATERIALIZED VIEW holotes.time_zone_names",
    ] {
        let denial = sqlx::query(command).execute(runtime).await.unwrap_err();
        assert_eq!(
            denial.as_database_error().and_then(|e| e.code()).as_deref(),
            Some("42501")
        );
    }
}

fn tz_pools() -> (sqlx::PgPool, sqlx::PgPool) {
    let migrator = database(DatabaseRole::Migrator);
    assert_eq!(migrator.acquire_timeout, Duration::from_secs(2));
    assert_eq!(migrator.statement_timeout, Duration::from_secs(2));
    (
        migrator.pool(DatabaseRole::Migrator),
        database(DatabaseRole::Runtime).pool(DatabaseRole::Runtime),
    )
}

#[test]
fn bootstrap_timeout_contract() {
    let cli = holotes_server::config::Config::load(DatabaseRole::Migrator, |key| {
        Ok(match key {
            "HOLOTES_DB_MIGRATOR_PASSWORD" => Some("synthetic".into()),
            "HOLOTES_DB_TLS" => Some("disable".into()),
            _ => None,
        })
    })
    .unwrap();
    assert_eq!(cli.database.statement_timeout, Duration::from_millis(3000));
}

async fn timed<T, E: std::fmt::Debug>(
    phase: &str,
    operation: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    let start = std::time::Instant::now();
    let result = operation.await;
    println!(
        "R3.TZ {phase} elapsed_us={} error={:?}",
        start.elapsed().as_micros(),
        result.as_ref().err()
    );
    result
}

// PostgreSQL does not EXPLAIN REFRESH itself. Report the source SELECT plan
// separately, without running it before either cold operation.
async fn source_plan(db: &sqlx::PgPool) {
    let plan: serde_json::Value = sqlx::query_scalar(
        "EXPLAIN (FORMAT JSON) SELECT DISTINCT name FROM pg_catalog.pg_timezone_names",
    )
    .fetch_one(db)
    .await
    .unwrap();
    println!("R3.TZ catalog source plan={plan}");
}

#[tokio::test]
#[ignore = "isolated TimeZoneCase Fresh, phase 1"]
async fn tz_fresh() {
    let (db, runtime) = tz_pools();
    let settings: (String, String) = sqlx::query_as(
        "SELECT current_setting('server_version_num'), current_setting('statement_timeout')",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    println!("R3.TZ PostgreSQL and statement_timeout={settings:?}");
    assert_eq!(settings, ("190000".into(), "2s".into()));
    let fresh: bool = sqlx::query_scalar("SELECT to_regclass('holotes._sqlx_migrations') IS NULL")
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(fresh);
    timed("fresh", migrate(&db)).await.unwrap();
    let ns: i64 =
        sqlx::query_scalar("SELECT execution_time FROM holotes._sqlx_migrations WHERE version=12")
            .fetch_one(&db)
            .await
            .unwrap();
    println!("R3.TZ 0012 execution_ns={ns}");
    source_plan(&db).await;
    assert_schema(&db, &runtime, 12).await;
    assert_catalog(&db, &runtime).await;
}

#[tokio::test]
#[ignore = "isolated TimeZoneCase Upgrade"]
async fn tz_empty_upgrade() {
    let (db, runtime) = tz_pools();
    sqlx::migrate!("../postgres/migrations")
        .run_to(11, &db)
        .await
        .unwrap();
    assert_schema(&db, &runtime, 11).await;
    identity::assert_empty(&db).await;
    // Force failure after view and index creation. Discard the failed migrator session.
    sqlx::query(
        "ALTER TABLE holotes.system_metadata ADD CONSTRAINT stop_12 CHECK(schema_version=11)",
    )
    .execute(&db)
    .await
    .unwrap();
    let failure = migrate(&db).await.unwrap_err();
    assert!(failure.to_string().contains("stop_12"), "{failure}");
    db.close().await;
    let db = database(DatabaseRole::Migrator).pool(DatabaseRole::Migrator);
    assert_schema(&db, &runtime, 11).await;
    let absent: bool = sqlx::query_scalar("SELECT to_regclass('holotes.time_zone_names') IS NULL AND to_regclass('holotes.time_zone_names_name_idx') IS NULL")
        .fetch_one(&db).await.unwrap();
    assert!(absent);
    sqlx::query("ALTER TABLE holotes.system_metadata DROP CONSTRAINT stop_12")
        .execute(&db)
        .await
        .unwrap();
    migrate(&db).await.unwrap();
    assert_schema(&db, &runtime, 12).await;
    assert_catalog(&db, &runtime).await;
    identity::assert_empty(&db).await;
}

// Each phase starts in a new process after a PostgreSQL restart. Capture the
// actual cached INSERT from the single migrator connection, after timing it.
async fn cold_bootstrap(zone: &str, expected: Result<(), holotes_application::identity::Error>) {
    let (db, _) = tz_pools();
    let store = holotes_postgres::identity::IdentityStore(db.clone());
    let result = timed(
        zone,
        store.bootstrap("Cold fixture", zone, "cold-admin", "synthetic-hash"),
    )
    .await;
    assert_eq!(result, expected);
    if result.is_err() {
        identity::assert_empty(&db).await;
    } else {
        let saved: String =
            sqlx::query_scalar("SELECT time_zone FROM holotes.company_settings WHERE singleton")
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(saved, zone);
    }
    // Only the server-quoted statement identifier is interpolated.
    let explain: String = sqlx::query_scalar(
        "SELECT format('EXPLAIN (FORMAT JSON) EXECUTE %I(''Cold fixture'',%L)',name,$1::text)
         FROM pg_prepared_statements WHERE statement LIKE 'INSERT INTO holotes.company_settings %'",
    )
    .bind(zone)
    .fetch_one(&db)
    .await
    .unwrap();
    let plan: serde_json::Value = sqlx::query_scalar(sqlx::AssertSqlSafe(explain))
        .fetch_one(&db)
        .await
        .unwrap();
    println!("R3.TZ {zone} plan={plan}");
    let text = plan.to_string();
    assert!(text.contains("time_zone_names") && !text.contains("pg_timezone_names"));
}

#[tokio::test]
#[ignore = "isolated TimeZoneCase Fresh, phase 2"]
async fn tz_miss() {
    cold_bootstrap(
        "Invalid/Zone",
        Err(holotes_application::identity::Error::Invalid),
    )
    .await;
}

#[tokio::test]
#[ignore = "isolated TimeZoneCase Fresh, phase 3"]
async fn tz_success() {
    cold_bootstrap("US/Eastern", Ok(())).await;
}

async fn refresh(db: &sqlx::PgPool) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(725619047113)")
        .execute(&mut *tx)
        .await?;
    sqlx::query("REFRESH MATERIALIZED VIEW holotes.time_zone_names WITH DATA")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM holotes.time_zone_names)
           OR EXISTS (SELECT FROM holotes.time_zone_names WHERE name IS NULL) THEN
            RAISE EXCEPTION 'Invalid time zone name catalog';
        END IF;
        END $$",
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

#[tokio::test]
#[ignore = "isolated TimeZoneCase Fresh, phase 4"]
async fn tz_refresh() {
    let (db, runtime) = tz_pools();
    timed("refresh", refresh(&db)).await.unwrap();
    source_plan(&db).await;
    assert_catalog(&db, &runtime).await;
    // Simulate tzdata changes only in this disposable database. Keep the
    // real snapshot intact and restore it after the maintenance exercise.
    for sql in [
        "ALTER MATERIALIZED VIEW holotes.time_zone_names RENAME TO original_zones",
        "CREATE TABLE holotes.test_zones AS SELECT name FROM holotes.original_zones",
        "CREATE MATERIALIZED VIEW holotes.time_zone_names AS SELECT DISTINCT name FROM holotes.test_zones",
        "DELETE FROM holotes.test_zones WHERE name='US/Eastern'",
        "INSERT INTO holotes.test_zones VALUES ('Synthetic/Added')",
    ] {
        sqlx::query(sql).execute(&db).await.unwrap();
    }
    let snapshot = "SELECT array_agg(name ORDER BY name) FROM holotes.time_zone_names";
    let before: Vec<String> = sqlx::query_scalar(snapshot).fetch_one(&db).await.unwrap();
    assert!(before.iter().any(|zone| zone == "US/Eastern"));
    assert!(!before.iter().any(|zone| zone == "Synthetic/Added"));
    for corrupt in [
        "INSERT INTO holotes.test_zones VALUES(NULL)",
        "DELETE FROM holotes.test_zones",
    ] {
        sqlx::query(corrupt).execute(&db).await.unwrap();
        let err = refresh(&db).await.unwrap_err();
        assert_eq!(
            err.as_database_error().unwrap().message(),
            "Invalid time zone name catalog"
        );
        let retained: Vec<String> = sqlx::query_scalar(snapshot).fetch_one(&db).await.unwrap();
        assert_eq!(retained, before);
    }
    sqlx::query("INSERT INTO holotes.test_zones SELECT name FROM holotes.original_zones WHERE name<>'US/Eastern' UNION ALL SELECT 'Synthetic/Added'")
        .execute(&db).await.unwrap();
    refresh(&db).await.unwrap();
    let current: Vec<String> = sqlx::query_scalar(snapshot).fetch_one(&db).await.unwrap();
    let source: Vec<String> =
        sqlx::query_scalar("SELECT array_agg(name ORDER BY name) FROM holotes.test_zones")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(current, source);
    let missing: String = sqlx::query_scalar("SELECT time_zone FROM holotes.company_settings c WHERE NOT EXISTS (SELECT FROM holotes.time_zone_names WHERE name=c.time_zone)")
        .fetch_one(&db).await.unwrap();
    assert_eq!(missing, "US/Eastern");
    for sql in [
        "DROP MATERIALIZED VIEW holotes.time_zone_names",
        "DROP TABLE holotes.test_zones",
        "ALTER MATERIALIZED VIEW holotes.original_zones RENAME TO time_zone_names",
    ] {
        sqlx::query(sql).execute(&db).await.unwrap();
    }
    assert_catalog(&db, &runtime).await;
}
