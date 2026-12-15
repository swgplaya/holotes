// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

//! Each ignored test owns a fresh disposable foundation database. Run separately.
use super::worker_state;
use crate::{DatabaseRole, database, migrate};
use holotes_application::{
    banking::{BankRow, PreparedStatement, prepare_statement, sha256},
    identity::Error,
};
use holotes_postgres::{
    Pool,
    identity::{Access, IdentityStore},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fmt::Write,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use tracing::{
    Event, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{
    Layer,
    layer::{Context, SubscriberExt},
};
use uuid::Uuid;

const ACTOR: Uuid = Uuid::from_u128(27);
const ACCESS: Access<'static> = Access {
    token_hash: &[27; 32],
    idle: 1800,
    request: Some("00000000000000000000000000000027"),
};
const CAP: usize = 256 * 1024;
const HEADER: &str = "Номер счета;Дебет/Кредит;Дата проведения;Сумма в валюте счета;Валюта счета;Описание операции;Дата транзакции;Номер платежа;Тип операции;Категория операции;Вид операции;Статус;Назначение платежа;ИНН контрагента;Наименование контрагента;MCC;КБК\n";

async fn fresh() -> (IdentityStore, Pool) {
    let db = database(DatabaseRole::Migrator).pool(DatabaseRole::Migrator);
    assert!(sqlx::query_scalar::<_,bool>("SELECT to_regclass('holotes._sqlx_migrations') IS NULL AND to_regclass('holotes.users') IS NULL").fetch_one(&db).await.unwrap(),"requires a fresh database");
    migrate(&db).await.unwrap();
    sqlx::query("INSERT INTO holotes.users(id,login,password_hash,role) VALUES ($1,'bulk-editor','synthetic','editor')").bind(ACTOR).execute(&db).await.unwrap();
    sqlx::query("INSERT INTO holotes.sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')").bind(Uuid::from_u128(28)).bind(ACTOR).bind(ACCESS.token_hash).execute(&db).await.unwrap();
    (
        IdentityStore(database(DatabaseRole::Runtime).pool(DatabaseRole::Runtime)),
        db,
    )
}

fn fixture(
    tag: &str,
    indices: impl Iterator<Item = usize>,
    padding: impl Fn(usize) -> String,
) -> String {
    let mut csv = HEADER.to_owned();
    for i in indices {
        let (direction, amount, currency, date) = match i % 4 {
            0 => ("Кредит", "0,01", "643", ""),
            1 => ("Дебет", "90071992547409,93", "RUB", "31.12.2025 23:59:58"),
            2 => ("Кредит", "92233720368547758,07", "RUB", ""),
            _ => ("Дебет", "0,00", "643", "01.01.2026"),
        };
        let extra = if tag == "oversize" && i == 1 {
            format!(";{}", "\\".repeat(16384)).repeat(9)
        } else {
            ";".repeat(9)
        };
        writeln!(
            csv,
            "1;{direction};01.01.2026;{amount};{currency};{tag}-{};{date};{i:06}{extra}",
            padding(i)
        )
        .unwrap();
    }
    csv
}

fn size(row: &BankRow) -> usize {
    serde_json::to_vec(row).unwrap().len()
        + 64
        + 19
        + 19 * usize::from(row.transaction_at.is_some())
        + 16
}

struct Input {
    preview: Uuid,
    key: Uuid,
    data: PreparedStatement,
}
impl Input {
    async fn save(store: &IdentityStore, csv: String, n: usize) -> Self {
        let data = prepare_statement(csv.as_bytes()).unwrap();
        assert!(data.parsed.errors.is_empty());
        assert_eq!(data.parsed.rows.len(), n);
        let value = store
            .save_preview(&ACCESS, "bulk.csv", csv.as_bytes(), &data)
            .await
            .unwrap();
        Self {
            preview: serde_json::from_value(value["id"].clone()).unwrap(),
            key: Uuid::new_v4(),
            data,
        }
    }
    async fn write(&self, store: &IdentityStore) -> Result<Value, Error> {
        let (tx, _live) = oneshot::channel();
        store
            .confirm_import(&ACCESS, self.preview, self.key, Some(&self.data), tx)
            .await
    }
}

#[derive(Default)]
struct Fields(HashMap<&'static str, Value>);
impl Visit for Fields {
    fn record_debug(&mut self, _: &Field, _: &dyn std::fmt::Debug) {}
    fn record_str(&mut self, f: &Field, v: &str) {
        self.0.insert(f.name(), json!(v));
    }
    fn record_u64(&mut self, f: &Field, v: u64) {
        self.0.insert(f.name(), json!(v));
    }
    fn record_bool(&mut self, f: &Field, v: bool) {
        self.0.insert(f.name(), json!(v));
    }
}

#[derive(Default)]
struct Report {
    start: Option<Instant>,
    bank_us: Option<u128>,
    commit_ms: Option<u64>,
    chunks: Vec<HashMap<&'static str, Value>>,
    cancelled: Option<String>,
}
#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Report>>);
impl<S: Subscriber> Layer<S> for Capture {
    fn on_event(&self, event: &Event<'_>, _: Context<'_, S>) {
        if !event.metadata().target().ends_with("::banking") {
            return;
        }
        let mut fields = Fields::default();
        event.record(&mut fields);
        let f = fields.0;
        let mut r = self.0.lock().unwrap();
        if f.contains_key("lock_wait_ms") {
            r.start = Some(Instant::now());
        }
        if f.get("committed") == Some(&json!(true)) {
            r.bank_us = Some(r.start.unwrap().elapsed().as_micros());
            r.commit_ms = f["commit_ms"].as_u64();
        }
        if f.get("sqlstate") == Some(&json!("57014")) {
            r.cancelled = Some(f["stage"].as_str().unwrap().to_owned());
        }
        if f.contains_key("chunk_no") {
            r.chunks.push(f);
        }
    }
}

impl Capture {
    fn listen(&self) -> tracing::subscriber::DefaultGuard {
        tracing::subscriber::set_default(tracing_subscriber::registry().with(self.clone()))
    }
    fn take(&self) -> Report {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

type Ids = HashMap<String, i64>;
impl Report {
    fn check(&self, rows: &[BankRow], old: &Ids) {
        assert!(self.bank_us.is_some());
        let mut actual = self.chunks.iter();
        let mut expect = |stage: &str, no: usize, n: usize, bytes: usize| {
            let c = actual.next().expect("missing chunk");
            assert_eq!(c["stage"], stage);
            assert_eq!(c["chunk_no"], no);
            assert_eq!(c["rows"], n);
            assert_eq!(c["payload_bytes"], bytes);
            assert!(c["elapsed_us"].is_u64());
            assert_eq!(c["ok"], true);
        };
        let mut start = 0;
        let mut no = 0;
        while start < rows.len() {
            no += 1;
            let mut end = start;
            let mut bytes = 0;
            while end < rows.len() && end - start < 384 {
                let next = size(&rows[end]);
                if end != start && bytes + next > CAP {
                    break;
                }
                bytes += next;
                end += 1;
            }
            expect("prepare", no, end - start, bytes);
            expect("facts", no, end - start, bytes);
            let skipped = rows[start..end]
                .iter()
                .filter(|r| old.contains_key(&r.source_hash))
                .count();
            if skipped > 0 {
                expect("conflicts", no, skipped, 64 * skipped);
            }
            start = end;
        }
        for (i, c) in rows.chunks(384).enumerate() {
            expect("links", i + 1, c.len(), 8 * c.len());
        }
        assert!(actual.next().is_none());
    }
}

async fn revision(db: &Pool) -> i64 {
    sqlx::query_scalar("SELECT import_revision FROM holotes.bank_import_revision WHERE singleton")
        .fetch_one(db)
        .await
        .unwrap()
}

async fn verify(db: &Pool, input: &Input, result: &Value, ids: &mut Ids, rev: i64) {
    let rows = &input.data.parsed.rows;
    let inserted = rows
        .iter()
        .filter(|r| !ids.contains_key(&r.source_hash))
        .count();
    let batch: Uuid = serde_json::from_value(result["id"].clone()).unwrap();
    assert_eq!(
        result,
        &json!({"id":batch,"received":rows.len(),"inserted":inserted,"duplicates":rows.len()-inserted})
    );
    assert_eq!(revision(db).await, rev + 1);
    let counts: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM holotes.bank_transactions),
 (SELECT count(*) FROM holotes.import_batch_operations WHERE batch_id=$1),
 (SELECT count(*) FROM holotes.import_batches),
 (SELECT count(*) FROM holotes.command_receipts),
 (SELECT count(*) FROM holotes.audit_events)",
    )
    .bind(batch)
    .fetch_one(db)
    .await
    .unwrap();
    assert_eq!(
        counts,
        (
            (ids.len() + inserted) as i64,
            rows.len() as i64,
            rev + 1,
            rev + 1,
            rev + 1
        )
    );
    let matches:i64=sqlx::query_scalar(
 "SELECT count(*) FROM holotes.import_batches b
 JOIN holotes.audit_events a ON a.bank_batch_id=b.id AND a.action='bank_import_confirmed'
 JOIN holotes.command_receipts c ON c.actor_id=a.actor_id AND c.operation='confirm_import'
 WHERE b.id=$1 AND b.preview_id=$2 AND b.received=$3 AND b.inserted=$4 AND a.actor_id=$5
 AND a.request_id=$6 AND c.idempotency_key=$7 AND c.request_hash=$8 AND c.result=$9 AND b.warnings=$10")
 .bind(batch).bind(input.preview).bind(rows.len() as i32).bind(inserted as i32).bind(ACTOR)
 .bind(ACCESS.request).bind(input.key).bind(sha256(input.preview.as_bytes())).bind(result)
 .bind(json!(input.data.parsed.warnings)).fetch_one(db).await.unwrap();
    assert_eq!(matches, 1);
    let mut last = ids.values().copied().max().unwrap_or_default();
    for part in rows.chunks(1000) {
        let hashes: Vec<_> = part.iter().map(|r| r.source_hash.as_str()).collect();
        let found = sqlx::query_as::<_, (String, i64, i64, i64, Value, bool)>(
            "SELECT t.source_hash,t.id,t.amount_minor,t.signed_amount_minor,t.source_fields,
 t.currency_code='RUB' AND t.hash_version=1 AND t.posted_at=(source_fields->>'posted_at')::timestamp
 AND t.transaction_at IS NOT DISTINCT FROM (source_fields->>'transaction_at')::timestamp
 FROM holotes.bank_transactions t JOIN holotes.import_batch_operations l ON t.id=l.transaction_id
 WHERE l.batch_id=$1 AND t.source_hash=ANY($2::text[])",
        )
        .bind(batch)
        .bind(hashes)
        .fetch_all(db)
        .await
        .unwrap();
        let mut by_hash: HashMap<_, _> = found
            .into_iter()
            .map(|(h, id, a, s, v, ok)| (h, (id, a, s, v, ok)))
            .collect();
        for r in part {
            let (id, amount, signed, fields, valid) = by_hash.remove(&r.source_hash).unwrap();
            assert!(valid && fields == json!(r));
            let index = r.payment_number.parse::<usize>().unwrap();
            let golden = [1, -9_007_199_254_740_993, i64::MAX, 0][index % 4];
            assert_eq!((amount, signed), (golden.abs(), golden));
            if let Some(previous) = ids.insert(r.source_hash.clone(), id) {
                assert_eq!(previous, id);
            } else {
                assert!(id > last, "new IDs must follow input order");
                last = id;
            }
        }
        assert!(by_hash.is_empty());
    }
}

async fn checked(store: &IdentityStore, db: &Pool, input: &Input, ids: &mut Ids) {
    let rev = revision(db).await;
    let capture = Capture::default();
    let _scope = capture.listen();
    let result = input.write(store).await.unwrap();
    capture.take().check(&input.data.parsed.rows, ids);
    verify(db, input, &result, ids, rev).await;
    let after = worker_state(db).await;
    let (tx, _live) = oneshot::channel();
    assert_eq!(
        store
            .confirm_import(&ACCESS, input.preview, input.key, None, tx)
            .await
            .unwrap(),
        result
    );
    let (tx, _live) = oneshot::channel();
    assert!(matches!(
        store
            .confirm_import(&ACCESS, Uuid::new_v4(), input.key, None, tx)
            .await,
        Err(Error::Conflict)
    ));
    assert!(capture.take().chunks.is_empty());
    assert!(worker_state(db).await == after);
}

#[tokio::test]
#[ignore = "fresh disposable foundation database"]
async fn bulk_contract() {
    let (store, db) = fresh().await;
    let mut ids = Ids::new();
    for n in [383, 384, 385] {
        let csv = fixture(&format!("row{n}"), (0..n).rev(), |_| String::new());
        let input = Input::save(&store, csv, n).await;
        assert!(
            input
                .data
                .parsed
                .rows
                .iter()
                .take(384)
                .map(size)
                .sum::<usize>()
                < CAP
        );
        checked(&store, &db, &input, &mut ids).await;
    }
    for target in [CAP - 1, CAP, CAP + 1] {
        let tag = format!("byte{target}");
        let base = fixture(&tag, 0..17, |_| "я".repeat(7200));
        let bytes = prepare_statement(base.as_bytes())
            .unwrap()
            .parsed
            .rows
            .iter()
            .map(size)
            .sum::<usize>();
        let delta = target.checked_sub(bytes).unwrap();
        let csv = fixture(&tag, 0..17, |i| {
            format!(
                "{}{}",
                "я".repeat(7200),
                "x".repeat(delta / 17 + usize::from(i < delta % 17))
            )
        });
        let input = Input::save(&store, csv, 17).await;
        assert_eq!(
            input.data.parsed.rows.iter().map(size).sum::<usize>(),
            target
        );
        checked(&store, &db, &input, &mut ids).await;
    }
    let input = Input::save(&store, fixture("oversize", 0..3, |_| String::new()), 3).await;
    assert!(size(&input.data.parsed.rows[1]) > CAP);
    checked(&store, &db, &input, &mut ids).await;
    let seed = Input::save(
        &store,
        fixture("mix", (0..769).step_by(2), |_| String::new()),
        385,
    )
    .await;
    checked(&store, &db, &seed, &mut ids).await;
    // Observe physical insertion order only in the functional test. A set comparison
    // alone misses an ID moved from one link statement to another.
    sqlx::query("CREATE TABLE holotes.bulk_order(seq bigint GENERATED ALWAYS AS IDENTITY, transaction_id bigint)")
        .execute(&db).await.unwrap();
    sqlx::query("GRANT INSERT ON holotes.bulk_order TO holotes_runtime")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "CREATE FUNCTION holotes.record_link() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO holotes.bulk_order(transaction_id) VALUES (NEW.transaction_id);
        RETURN NEW; END $$",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER record_link BEFORE INSERT ON holotes.import_batch_operations
        FOR EACH ROW EXECUTE FUNCTION holotes.record_link()",
    )
    .execute(&db)
    .await
    .unwrap();
    let mut expected = Vec::new();
    for _ in 0..2 {
        let input = Input::save(
            &store,
            fixture("mix", (0..769).rev(), |_| String::new()),
            769,
        )
        .await;
        checked(&store, &db, &input, &mut ids).await;
        for chunk in input.data.parsed.rows.chunks(384) {
            let mut chunk_ids: Vec<_> = chunk.iter().map(|r| ids[&r.source_hash]).collect();
            chunk_ids.sort_unstable();
            expected.extend(chunk_ids);
        }
        let actual: Vec<i64> =
            sqlx::query_scalar("SELECT transaction_id FROM holotes.bulk_order ORDER BY seq")
                .fetch_all(&db)
                .await
                .unwrap();
        assert_eq!(actual, expected);
    }
    sqlx::query("DROP TRIGGER record_link ON holotes.import_batch_operations")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION holotes.record_link()")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("DROP TABLE holotes.bulk_order")
        .execute(&db)
        .await
        .unwrap();
}

// Gate the second INSERT statement, after the first chunk has succeeded.
// Only the conflict SELECT sees the RLS barrier. The sole existing hash is in chunk 2.
async fn install(db: &Pool, stage: &str) {
    let ddl = match stage {
        "facts" => {
            "CREATE TRIGGER bulk_gate AFTER INSERT ON holotes.bank_transactions FOR EACH STATEMENT EXECUTE FUNCTION holotes.bulk_pause()"
        }
        "links" => {
            "CREATE TRIGGER bulk_gate AFTER INSERT ON holotes.import_batch_operations FOR EACH STATEMENT EXECUTE FUNCTION holotes.bulk_pause()"
        }
        "conflicts" => {
            "CREATE POLICY bulk_gate ON holotes.bank_transactions USING (holotes.bulk_lookup()) WITH CHECK (true)"
        }
        _ => unreachable!(),
    };
    sqlx::query(ddl).execute(db).await.unwrap();
    if stage == "conflicts" {
        sqlx::query("ALTER TABLE holotes.bank_transactions ENABLE ROW LEVEL SECURITY")
            .execute(db)
            .await
            .unwrap();
    }
}

async fn uninstall(db: &Pool, stage: &str) {
    let ddl = match stage {
        "facts" => "DROP TRIGGER bulk_gate ON holotes.bank_transactions",
        "links" => "DROP TRIGGER bulk_gate ON holotes.import_batch_operations",
        "conflicts" => {
            sqlx::query("ALTER TABLE holotes.bank_transactions DISABLE ROW LEVEL SECURITY")
                .execute(db)
                .await
                .unwrap();
            "DROP POLICY bulk_gate ON holotes.bank_transactions"
        }
        _ => unreachable!(),
    };
    sqlx::query(ddl).execute(db).await.unwrap();
}

async fn blocked(runtime: &Pool, blocker: i32, stage: &str) -> i32 {
    let prefix = match stage {
        "facts" => "INSERT INTO holotes.bank_transactions%",
        "conflicts" => "SELECT source_hash,id FROM holotes.bank_transactions%",
        "links" => "INSERT INTO holotes.import_batch_operations%",
        _ => unreachable!(),
    };
    loop {
        let pid: Option<i32> = sqlx::query_scalar(
            "SELECT a.pid FROM pg_stat_activity a
 JOIN pg_locks b ON b.pid=a.pid AND b.granted AND b.locktype='advisory'
 AND (b.classid::bigint<<32)+b.objid::bigint=725619047114 AND b.objsubid=1
 WHERE a.datname=current_database() AND a.usename=current_user AND a.state='active'
 AND a.query LIKE $1 AND $2=ANY(pg_blocking_pids(a.pid))",
        )
        .bind(prefix)
        .bind(blocker)
        .fetch_optional(runtime)
        .await
        .unwrap();
        if let Some(pid) = pid {
            return pid;
        }
    }
}

#[tokio::test]
#[ignore = "fresh disposable foundation database"]
async fn bulk_rollback() {
    let (store, db) = fresh().await;
    let gate_pool = database(DatabaseRole::Migrator).pool(DatabaseRole::Migrator);
    sqlx::query(
        "CREATE FUNCTION holotes.bulk_pause() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
 IF current_setting('bulk.seen',true)='yes' THEN PERFORM pg_advisory_xact_lock(725619047127);
 ELSE PERFORM set_config('bulk.seen','yes',true); END IF;
 RETURN NULL; END $$",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "CREATE FUNCTION holotes.bulk_lookup() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
 BEGIN IF current_query() LIKE 'SELECT source_hash,id FROM holotes.bank_transactions%'
 THEN PERFORM pg_advisory_xact_lock(725619047127); END IF; RETURN true; END $$",
    )
    .execute(&db)
    .await
    .unwrap();
    let mut ids = Ids::new();
    for stage in ["facts", "conflicts", "links"] {
        let seed = Input::save(&store, fixture(stage, 384..385, |_| String::new()), 1).await;
        checked(&store, &db, &seed, &mut ids).await;
        let input = Input::save(&store, fixture(stage, 0..386, |_| String::new()), 386).await;
        let before = worker_state(&db).await;
        install(&db, stage).await;
        for disconnect in [false, true] {
            let mut gate = gate_pool.begin().await.unwrap();
            let blocker = sqlx::query_scalar(
                "SELECT pg_backend_pid() FROM pg_advisory_xact_lock(725619047127)",
            )
            .fetch_one(&mut *gate)
            .await
            .unwrap();
            let capture = Capture::default();
            let _scope = capture.listen();
            let (tx, rx) = oneshot::channel();
            let mut writer = Box::pin(store.confirm_import(
                &ACCESS,
                input.preview,
                input.key,
                Some(&input.data),
                tx,
            ));
            let pid = tokio::select! {
            _=&mut writer=>panic!("missed {stage} barrier"),
            pid=tokio::time::timeout(Duration::from_secs(2),blocked(&store.0,blocker,stage))=>pid.expect("no blocked Bank owner")
            };
            assert!(worker_state(&db).await == before);
            if disconnect {
                drop(rx);
                // Poll cancellation while the SQL is still blocked, then let rollback drain it.
                tokio::select! {
                biased;
                _=&mut writer=>panic!("rollback finished before gate release"),
                ()=std::future::ready(())=>{}
                }
            } else {
                assert!(
                    sqlx::query_scalar::<_, bool>("SELECT pg_cancel_backend($1)")
                        .bind(pid)
                        .fetch_one(&store.0)
                        .await
                        .unwrap()
                );
            }
            if disconnect {
                gate.rollback().await.unwrap();
            }
            assert!(matches!(writer.await, Err(Error::Unavailable)));
            let report = capture.take();
            if !disconnect {
                assert_eq!(
                    report.cancelled.as_deref(),
                    Some(match stage {
                        "facts" => "insert_bank_facts",
                        "links" => "link_batch_rows",
                        _ => "resolve_bank_facts",
                    })
                );
                let last = report.chunks.last().unwrap();
                assert_eq!(last["stage"], stage);
                assert_eq!(last["chunk_no"], 2);
                assert_eq!(last["ok"], false);
            }
            assert!(report.bank_us.is_none());
            assert!(worker_state(&db).await == before);
        }
        uninstall(&db, stage).await;
        checked(&store, &db, &input, &mut ids).await;
    }
    sqlx::query("DROP FUNCTION holotes.bulk_lookup()")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("DROP FUNCTION holotes.bulk_pause()")
        .execute(&db)
        .await
        .unwrap();
}

// Reconstruct the two pre-LOAD.26 statements from LOAD.24's PostgreSQL log.
// Only for the known valid synthetic editor, fresh key and saved preview.
async fn legacy(store: &IdentityStore, input: &Input) -> Result<Value, Error> {
    let mut tx = store.0.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
        .execute(&mut *tx)
        .await
        .unwrap();
    tracing::info!(target:"bulk::banking",lock_wait_ms=0_u64,"bank write acquired");
    let actor:Uuid=sqlx::query_scalar("SELECT u.id FROM holotes.users u JOIN holotes.sessions s ON s.user_id=u.id WHERE s.token_hash=$1 FOR SHARE OF u")
 .bind(ACCESS.token_hash).fetch_one(&mut *tx).await.unwrap();
    assert_eq!(actor, ACTOR);
    let user: Uuid = sqlx::query_scalar(
        "UPDATE holotes.sessions s SET last_seen_at=GREATEST(s.last_seen_at,clock_timestamp())
 FROM holotes.users u WHERE u.id=s.user_id AND u.active AND u.role='editor'
 AND s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
 AND s.last_seen_at+make_interval(secs => $2::bigint::double precision)>clock_timestamp()
 RETURNING s.user_id",
    )
    .bind(ACCESS.token_hash)
    .bind(ACCESS.idle)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(user, actor);
    let hash = sha256(input.preview.as_bytes());
    assert!(sqlx::query("SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation='confirm_import' AND idempotency_key=$2")
 .bind(actor).bind(input.key).fetch_optional(&mut *tx).await.unwrap().is_none());
    assert!(sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM holotes.import_previews WHERE id=$1 AND actor_id=$2
 AND parser_version=$3 AND result_sha=$4 AND original_sha=$5 AND valid AND expires_at>clock_timestamp())")
 .bind(input.preview).bind(actor).bind(holotes_application::banking::PARSER_VERSION).bind(&input.data.result_sha).bind(&input.data.original_sha)
 .fetch_one(&mut *tx).await.unwrap());
    let batch = Uuid::new_v4();
    let rows = &input.data.parsed.rows;
    let mut inserted = 0;
    for (i, c) in rows.chunks(500).enumerate() {
        let start = Instant::now();
        let json = serde_json::to_value(c).unwrap();
        // JSON payload lengths are populated outside the timed transaction.
        sample("prepare", i, c.len(), 0, start, true);
        let start = Instant::now();
        let result=sqlx::query("INSERT INTO holotes.bank_transactions(source_hash,posted_at,transaction_at,currency_code,amount_minor,signed_amount_minor,source_fields)
 SELECT item->>'source_hash',(item->>'posted_at')::timestamp,(item->>'transaction_at')::timestamp,
 'RUB',(item->>'amount_kopecks')::bigint,(item->>'signed_amount_kopecks')::bigint,item
 FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS source(item,ordinal)
 ORDER BY ordinal ON CONFLICT (source_hash) DO NOTHING")
 .bind(json).execute(&mut *tx).await;
        sample("facts", i, c.len(), 0, start, result.is_ok());
        inserted += result.map_err(|_| Error::Unavailable)?.rows_affected() as i32;
    }
    let received = rows.len() as i32;
    sqlx::query("INSERT INTO holotes.import_batches(id,preview_id,received,inserted,warnings) VALUES ($1,$2,$3,$4,$5)")
 .bind(batch).bind(input.preview).bind(received).bind(inserted).bind(json!(input.data.parsed.warnings)).execute(&mut *tx).await.unwrap();
    for (i, c) in rows.chunks(500).enumerate() {
        let start = Instant::now();
        let hashes: Vec<_> = c.iter().map(|r| r.source_hash.as_str()).collect();
        let result = sqlx::query(
            "INSERT INTO holotes.import_batch_operations(batch_id,transaction_id)
 SELECT $1,t.id FROM unnest($2::text[]) AS keys(source_hash)
 CROSS JOIN LATERAL (
 SELECT id FROM holotes.bank_transactions b
 WHERE b.source_hash=keys.source_hash LIMIT 1
 ) t ORDER BY t.id",
        )
        .bind(batch)
        .bind(hashes)
        .execute(&mut *tx)
        .await;
        sample("links", i, c.len(), 64 * c.len(), start, result.is_ok());
        assert_eq!(
            result.map_err(|_| Error::Unavailable)?.rows_affected(),
            c.len() as u64
        );
    }
    assert_eq!(sqlx::query("UPDATE holotes.bank_import_revision SET import_revision=import_revision+1 WHERE singleton").execute(&mut *tx).await.unwrap().rows_affected(),1);
    let result =
        json!({"id":batch,"received":received,"inserted":inserted,"duplicates":received-inserted});
    sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'confirm_import',$2,$3,$4)")
 .bind(actor).bind(input.key).bind(hash).bind(&result).execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id,bank_batch_id) VALUES ('bank_import_confirmed',$1,$2,$3)")
 .bind(actor).bind(ACCESS.request).bind(batch).execute(&mut *tx).await.unwrap();
    let commit = Instant::now();
    tx.commit().await.unwrap();
    tracing::info!(target:"bulk::banking",commit_ms=commit.elapsed().as_millis() as u64,committed=true,"bank import commit");
    Ok(result)
}

fn sample(stage: &str, i: usize, rows: usize, payload_bytes: usize, start: Instant, ok: bool) {
    tracing::info!(target:"bulk::banking",stage,chunk_no=i+1,rows,payload_bytes,elapsed_us=start.elapsed().as_micros() as u64,ok,"bank import chunk");
}

impl Report {
    fn print(&self) {
        for c in &self.chunks {
            println!("{}", json!(c));
        }
        for stage in ["prepare", "facts", "conflicts", "links"] {
            let mut times: Vec<_> = self
                .chunks
                .iter()
                .filter(|c| c["stage"] == stage && c["ok"] == true)
                .map(|c| c["elapsed_us"].as_u64().unwrap())
                .collect();
            times.sort_unstable();
            let n = times.len();
            if n == 0 {
                continue;
            }
            let rank = |p: usize| times[(n * p).div_ceil(100) - 1];
            println!(
                "{}",
                json!({"stage":stage,"samples":n,"p95_us":rank(95),"p99_us":rank(99),"max_us":rank(100),"sum_us":times.iter().sum::<u64>()})
            );
        }
        println!(
            "{}",
            json!({"bank_us":self.bank_us,"commit_ms":self.commit_ms})
        );
    }
}

#[tokio::test]
#[ignore = "one release sample per fresh disposable foundation database"]
async fn bulk_comparison() {
    if cfg!(debug_assertions) {
        panic!("use release for both arms");
    }
    let engine = std::env::var("BULK_ENGINE").unwrap();
    let overlap = std::env::var("BULK_OVERLAP").unwrap();
    let width = std::env::var("BULK_WIDTH").unwrap();
    assert!(matches!(engine.as_str(), "legacy" | "current"));
    let padding = match width.as_str() {
        "narrow" => 0,
        "wide" => 290,
        _ => panic!("invalid width"),
    };
    let stride = match overlap.as_str() {
        "new" => None,
        "mixed" => Some(2),
        "repeat" => Some(1),
        _ => panic!("invalid overlap"),
    };
    let (store, db) = fresh().await;
    let n = 100_000;
    let pad = |_| "x".repeat(padding);
    // Same number and width of pre-existing rows even across overlap scenarios.
    let seed = Input::save(
        &store,
        fixture(
            "bench",
            (0..n).map(|i| {
                if stride.is_some_and(|s| i % s == 0) {
                    i
                } else {
                    i + n
                }
            }),
            pad,
        ),
        n,
    )
    .await;
    let result = seed.write(&store).await.unwrap();
    let mut ids = Ids::new();
    verify(&db, &seed, &result, &mut ids, 0).await;
    drop(seed);
    let input = Input::save(&store, fixture("bench", 0..n, pad), n).await;
    let timeout: String = sqlx::query_scalar("SHOW statement_timeout")
        .fetch_one(&store.0)
        .await
        .unwrap();
    println!(
        "{}",
        json!({"engine":engine,"overlap":overlap,"width":width,"rows":n,"seed":ids.len(),"sha256":input.data.original_sha,"statement_timeout":timeout})
    );
    let capture = Capture::default();
    let _scope = capture.listen();
    let result = if engine == "current" {
        input.write(&store).await
    } else {
        legacy(&store, &input).await
    };
    let mut report = capture.take();
    if engine == "legacy" {
        let sizes: Vec<_> = input
            .data
            .parsed
            .rows
            .chunks(500)
            .map(|c| serde_json::to_vec(c).unwrap().len())
            .collect();
        for c in &mut report.chunks {
            if c["stage"] != "links" {
                let i = c["chunk_no"].as_u64().unwrap() as usize - 1;
                c.insert("payload_bytes", json!(sizes[i]));
            }
        }
    }
    report.print();
    let result = result.unwrap();
    assert!(report.bank_us.is_some());
    if engine == "current" {
        report.check(&input.data.parsed.rows, &ids);
    } else {
        assert_eq!(report.chunks.len(), 3 * n.div_ceil(500));
    }
    verify(&db, &input, &result, &mut ids, 1).await;
}
