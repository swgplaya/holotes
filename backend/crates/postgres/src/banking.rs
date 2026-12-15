// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::identity::{Access, IdentityStore};
use holotes_application::{
    banking::{BankRow, PARSER_VERSION, PreparedStatement, business_date, sha256},
    identity::{Error, Permission},
};
use serde_json::{Value, json};
use sqlx::{PgConnection, Postgres, Row, Transaction};
use std::{collections::HashMap, time::Instant};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Error>;
const FACT_ROWS: usize = 384;
const FACT_BYTES: usize = 256 * 1024;
// Fixed-width IDs, with a separate cap for the two FK checks per link.
const LINK_ROWS: usize = 384;
const LINK_BYTES: usize = 4 * 1024;

fn db(error: sqlx::Error) -> Error {
    bank_db_error("statement")(error)
}

fn bank_db_error(stage: &'static str) -> impl FnOnce(sqlx::Error) -> Error {
    move |error| {
        let kind = match error {
            sqlx::Error::PoolTimedOut => "pool_timeout",
            sqlx::Error::PoolClosed => "pool_closed",
            sqlx::Error::Database(_) => "statement_error",
            sqlx::Error::Io(_) => "transport",
            _ => "other",
        };
        let sqlstate = error.as_database_error().and_then(|error| error.code());
        tracing::warn!(
            stage,
            kind,
            sqlstate = sqlstate.as_deref().unwrap_or("-"),
            "bank database failure"
        );
        if stage == "bank_lock" && sqlstate.as_deref() == Some("57014") {
            Error::BankBusy
        } else {
            Error::Unavailable
        }
    }
}

pub struct PreviewSource {
    pub content: Vec<u8>,
    pub result_sha: String,
}

#[derive(Clone, Copy)]
pub enum Removal {
    Batch(Uuid),
    Unlinked,
}

impl Removal {
    fn names(self) -> (&'static str, &'static str, Option<Uuid>) {
        match self {
            Self::Batch(id) => ("delete_batch", "bank_batch_deleted", Some(id)),
            Self::Unlinked => ("delete_unlinked", "bank_unlinked_deleted", None),
        }
    }
}

#[derive(Clone, Copy)]
pub struct Page {
    pub index: i64,
    pub size: i64,
}

impl Page {
    pub fn offset(self) -> Result<i64> {
        if self.index < 1 || ![25, 50, 100, 250].contains(&self.size) {
            return Err(Error::Invalid);
        }
        (self.index - 1)
            .checked_mul(self.size)
            .ok_or(Error::Invalid)
    }
}

async fn audit(
    conn: &mut PgConnection,
    actor: Uuid,
    request: Option<&str>,
    action: &str,
    batch: Option<Uuid>,
) -> Result<()> {
    sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id,bank_batch_id) VALUES ($1,$2,$3,$4)")
        .bind(action).bind(actor).bind(request).bind(batch).execute(conn).await.map_err(db)?;
    Ok(())
}

async fn receipt(
    conn: &mut PgConnection,
    actor: Uuid,
    operation: &str,
    key: Uuid,
    hash: &str,
) -> Result<Option<Value>> {
    let result: Option<(String, Value)> = sqlx::query_as(
        "SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation=$2 AND idempotency_key=$3",
    ).bind(actor).bind(operation).bind(key).fetch_optional(conn).await.map_err(db)?;
    match result {
        Some((stored, value)) if stored == hash => Ok(Some(value)),
        Some(_) => Err(Error::Conflict),
        None => Ok(None),
    }
}

async fn save_receipt(
    conn: &mut PgConnection,
    actor: Uuid,
    operation: &str,
    key: Uuid,
    hash: &str,
    value: &Value,
) -> Result<()> {
    sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,$2,$3,$4,$5)")
        .bind(actor).bind(operation).bind(key).bind(hash).bind(value).execute(conn).await.map_err(db)?;
    Ok(())
}

impl IdentityStore {
    pub(crate) async fn bank_write(
        &self,
        access: &Access<'_>,
        permission: Permission,
        serialize: bool,
    ) -> Result<(Transaction<'_, Postgres>, Uuid)> {
        let started = Instant::now();
        let mut tx = self.0.begin().await.map_err(bank_db_error("begin"))?;
        let actor = Self::bank_write_on(&mut tx, access, permission, serialize, started).await?;
        Ok((tx, actor))
    }

    async fn bank_write_on(
        tx: &mut PgConnection,
        access: &Access<'_>,
        permission: Permission,
        serialize: bool,
        started: Instant,
    ) -> Result<Uuid> {
        let begin_ms = started.elapsed().as_millis() as u64;
        // All banking mutations acquire the bank lock before user and session rows.
        // Lock the user before the session, matching credential/role administration.
        if serialize {
            let lock_started = Instant::now();
            let lock = sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
                .execute(&mut *tx)
                .await;
            let lock_wait_ms = lock_started.elapsed().as_millis() as u64;
            if let Err(error) = lock {
                tracing::warn!(begin_ms, lock_wait_ms, "bank write lock failed");
                return Err(bank_db_error("bank_lock")(error));
            }
            tracing::info!(begin_ms, lock_wait_ms, "bank write acquired");
        }
        sqlx::query_scalar::<_, Uuid>("SELECT u.id FROM holotes.users u JOIN holotes.sessions s ON s.user_id=u.id WHERE s.token_hash=$1 FOR SHARE OF u")
            .bind(access.token_hash).fetch_optional(&mut *tx).await.map_err(db)?
            .ok_or(Error::Unauthorized)?;
        let principal = Self::principal_on(tx, access).await?;
        principal.user.require(permission)?;
        Ok(principal.user.id)
    }

    pub async fn save_preview(
        &self,
        access: &Access<'_>,
        name: &str,
        bytes: &[u8],
        statement: &PreparedStatement,
    ) -> Result<Value> {
        let hash = &statement.original_sha;
        let parsed = &statement.parsed;
        let size = i32::try_from(bytes.len()).map_err(|_| Error::Invalid)?;
        let id = Uuid::new_v4();
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, false).await?;
        #[cfg(feature = "baseline-x100")]
        if parsed.errors.is_empty() && !parsed.rows.is_empty() {
            crate::baseline::validated();
        }
        sqlx::query("INSERT INTO holotes.original_files(sha256,size,content) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
            .bind(hash).bind(size).bind(bytes).execute(&mut *tx).await.map_err(db)?;
        sqlx::query("INSERT INTO holotes.import_previews(id,actor_id,original_sha,filename,parser_version,result_sha,valid)
            VALUES ($1,$2,$3,$4,$5,$6,$7)")
            .bind(id).bind(actor).bind(hash).bind(name).bind(PARSER_VERSION).bind(&statement.result_sha)
            .bind(parsed.errors.is_empty()).execute(&mut *tx).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(json!({
            "id":id, "name":name, "sha256":hash, "size":size, "parser_version":PARSER_VERSION,
            "raw_rows":parsed.raw_rows, "received":parsed.rows.len(), "warnings":parsed.warnings,
            "errors":parsed.errors, "rows":parsed.rows.iter().take(holotes_application::banking::PREVIEW_ROWS).collect::<Vec<_>>(),
        }))
    }

    pub async fn preview_source(
        &self,
        access: &Access<'_>,
        id: Uuid,
        key: Uuid,
    ) -> Result<Option<PreviewSource>> {
        let principal = self.principal(access).await?;
        principal.user.require(Permission::EditData)?;
        if receipt(
            &mut *self
                .0
                .acquire()
                .await
                .map_err(bank_db_error("receipt_pool"))?,
            principal.user.id,
            "confirm_import",
            key,
            &sha256(id.as_bytes()),
        )
        .await?
        .is_some()
        {
            return Ok(None);
        }
        let row: (Vec<u8>, String) = sqlx::query_as(
            "SELECT o.content,p.result_sha FROM holotes.import_previews p
             JOIN holotes.original_files o ON o.sha256=p.original_sha
             WHERE p.id=$1 AND p.actor_id=$2 AND p.valid AND p.parser_version=$3 AND p.expires_at>clock_timestamp()",
        ).bind(id).bind(principal.user.id).bind(PARSER_VERSION)
            .fetch_optional(&self.0).await.map_err(db)?.ok_or(Error::Conflict)?;
        Ok(Some(PreviewSource {
            content: row.0,
            result_sha: row.1,
        }))
    }

    pub async fn confirm_import(
        &self,
        access: &Access<'_>,
        id: Uuid,
        key: Uuid,
        prepared: Option<&PreparedStatement>,
        mut cancelled: tokio::sync::oneshot::Sender<()>,
    ) -> Result<Value> {
        if cancelled.is_closed() {
            return Err(Error::Unavailable);
        }
        // Let BEGIN finish so cancellation can always await an explicit rollback.
        let started = Instant::now();
        let mut tx = self.0.begin().await.map_err(bank_db_error("begin"))?;
        // Keep ownership outside the cancellable work so even a failed lock
        // or authorization is rolled back before handing off to the next writer.
        let result = tokio::select! {
            biased;
            _ = cancelled.closed() => Err(Error::Unavailable),
            result = Self::confirm_on(&mut tx, access, id, key, prepared, started) => result,
        };
        if result.is_err() || cancelled.is_closed() {
            if let Err(error) = tx.rollback().await {
                bank_db_error("import_rollback")(error);
            }
            return Err(result.err().unwrap_or(Error::Unavailable));
        }
        let commit = Instant::now();
        let committed = tx.commit().await;
        tracing::info!(
            commit_ms = commit.elapsed().as_millis() as u64,
            committed = committed.is_ok(),
            "bank import commit"
        );
        committed.map_err(bank_db_error("import_commit"))?;
        result
    }

    async fn confirm_on(
        tx: &mut PgConnection,
        access: &Access<'_>,
        id: Uuid,
        key: Uuid,
        prepared: Option<&PreparedStatement>,
        started: Instant,
    ) -> Result<Value> {
        let actor = Self::bank_write_on(tx, access, Permission::EditData, true, started).await?;
        let request_hash = sha256(id.as_bytes());
        if let Some(result) = receipt(tx, actor, "confirm_import", key, &request_hash).await? {
            return Ok(result);
        }
        let prepared = prepared.ok_or(Error::Conflict)?;
        let parsed = &prepared.parsed;
        if !parsed.errors.is_empty() || parsed.rows.is_empty() {
            return Err(Error::Conflict);
        }
        let found: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM holotes.import_previews WHERE id=$1 AND actor_id=$2
             AND parser_version=$3 AND result_sha=$4 AND original_sha=$5 AND valid AND expires_at>clock_timestamp())",
        ).bind(id).bind(actor).bind(PARSER_VERSION).bind(&prepared.result_sha).bind(&prepared.original_sha)
            .fetch_one(&mut *tx).await.map_err(db)?;
        if !found {
            return Err(Error::Conflict);
        }
        crate::baseline::validated();
        let batch = Uuid::new_v4();
        let received = i32::try_from(parsed.rows.len()).map_err(|_| Error::Invalid)?;
        #[cfg(feature = "baseline-x100")]
        {
            // Refuse unknown settings. Keep lock waits within the old statement cap.
            let expected: bool = sqlx::query_scalar(
                "SELECT current_setting('statement_timeout')::interval = interval '3 seconds'
                    AND current_setting('lock_timeout') = '0'",
            )
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
            if !expected {
                return Err(Error::Unavailable);
            }
            sqlx::query("SET LOCAL lock_timeout = '3s'")
                .execute(&mut *tx)
                .await
                .map_err(db)?;
        }
        let facts = Instant::now();
        let (inserted, ids) = insert_facts(tx, &parsed.rows).await?;
        tracing::info!(
            facts_ms = facts.elapsed().as_millis() as u64,
            "bank import facts"
        );
        sqlx::query("INSERT INTO holotes.import_batches(id,preview_id,received,inserted,warnings) VALUES ($1,$2,$3,$4,$5)")
            .bind(batch).bind(id).bind(received).bind(inserted).bind(json!(parsed.warnings))
            .execute(&mut *tx).await.map_err(db)?;
        // Link statements include two FK checks per row. Keep their batch size
        // independent from fact insertion to stay within the SQL time budget.
        let links = Instant::now();
        let mut total = 0;
        let limit = LINK_ROWS.min(LINK_BYTES / size_of::<i64>());
        for (index, chunk) in ids.chunks(limit).enumerate() {
            #[cfg(feature = "baseline-x100")]
            crate::baseline::bulk(tx).await?;
            #[cfg(not(feature = "baseline-x100"))]
            crate::baseline::import_bulk(tx).await?;
            let started = Instant::now();
            let result = sqlx::query(
                "INSERT INTO holotes.import_batch_operations(batch_id,transaction_id)
                 SELECT $1,id FROM unnest($2::bigint[]) AS links(id) ORDER BY id",
            )
            .bind(batch)
            .bind(chunk)
            .execute(&mut *tx)
            .await;
            log_chunk(
                "links",
                index + 1,
                chunk.len(),
                size_of_val(chunk),
                started,
                result.is_ok(),
            );
            let linked = result
                .map_err(bank_db_error("link_batch_rows"))?
                .rows_affected();
            if linked != chunk.len() as u64 {
                return Err(Error::Conflict);
            }
            total += linked;
            sqlx::query("SET LOCAL statement_timeout = '3s'")
                .execute(&mut *tx)
                .await
                .map_err(db)?;
        }
        if total != received as u64 {
            return Err(Error::Conflict);
        }
        #[cfg(feature = "baseline-x100")]
        sqlx::query(
            "SELECT set_config('statement_timeout','3s',true), set_config('lock_timeout','0',true)",
        )
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        tracing::info!(
            links_ms = links.elapsed().as_millis() as u64,
            "bank import links"
        );
        let revision_updated = sqlx::query("UPDATE holotes.bank_import_revision SET import_revision=import_revision+1 WHERE singleton")
            .execute(&mut *tx).await.map_err(db)?.rows_affected();
        if revision_updated != 1 {
            return Err(Error::Unavailable);
        }
        let result = json!({"id":batch,"received":received,"inserted":inserted,"duplicates":received-inserted});
        save_receipt(tx, actor, "confirm_import", key, &request_hash, &result).await?;
        audit(
            tx,
            actor,
            access.request,
            "bank_import_confirmed",
            Some(batch),
        )
        .await?;
        Ok(result)
    }

    pub async fn bank_batches(&self, access: &Access<'_>, page: Page) -> Result<Value> {
        self.principal(access)
            .await?
            .user
            .require(Permission::ReadData)?;
        sqlx::query_scalar(
            "WITH selected AS (
                SELECT b.id,b.imported_at,b.received,b.inserted,b.received-b.inserted AS duplicates,
                       b.warnings,p.filename AS name,p.parser_version,o.size,o.sha256
                FROM holotes.import_batches b JOIN holotes.import_previews p ON p.id=b.preview_id
                JOIN holotes.original_files o ON o.sha256=p.original_sha
                ORDER BY b.imported_at DESC,b.id DESC LIMIT $1 OFFSET $2
             ) SELECT jsonb_build_object('total',(SELECT count(*) FROM holotes.import_batches),
                   'items',coalesce(jsonb_agg(to_jsonb(selected) ORDER BY imported_at DESC,id DESC),'[]')) FROM selected",
        ).bind(page.size).bind(page.offset()?).fetch_one(&self.0).await.map_err(db)
    }

    pub async fn bank_original(&self, access: &Access<'_>, id: Uuid) -> Result<(String, Vec<u8>)> {
        let (mut tx, actor) = self.bank_write(access, Permission::ReadData, false).await?;
        let original = sqlx::query_as(
            "SELECT p.filename,o.content FROM holotes.import_batches b
             JOIN holotes.import_previews p ON p.id=b.preview_id JOIN holotes.original_files o ON o.sha256=p.original_sha
             WHERE b.id=$1",
        ).bind(id).fetch_optional(&mut *tx).await.map_err(db)?.ok_or(Error::NotFound)?;
        audit(
            &mut tx,
            actor,
            access.request,
            "bank_original_downloaded",
            Some(id),
        )
        .await?;
        tx.commit().await.map_err(db)?;
        Ok(original)
    }

    pub async fn bank_batch(&self, access: &Access<'_>, id: Uuid) -> Result<Value> {
        self.principal(access)
            .await?
            .user
            .require(Permission::ReadData)?;
        sqlx::query_scalar(
            "SELECT to_jsonb(batch) FROM (
                SELECT b.id,b.imported_at,b.received,b.inserted,b.received-b.inserted AS duplicates,
                       b.warnings,p.filename AS name,p.parser_version,o.size,o.sha256
                FROM holotes.import_batches b JOIN holotes.import_previews p ON p.id=b.preview_id
                JOIN holotes.original_files o ON o.sha256=p.original_sha WHERE b.id=$1
            ) batch",
        )
        .bind(id)
        .fetch_optional(&self.0)
        .await
        .map_err(db)?
        .ok_or(Error::NotFound)
    }

    pub async fn bank_transactions(
        &self,
        access: &Access<'_>,
        page: Page,
        start: Option<&str>,
        end: Option<&str>,
        batch: Option<Uuid>,
    ) -> Result<Value> {
        self.principal(access)
            .await?
            .user
            .require(Permission::ReadData)?;
        if start.is_some_and(|date| business_date(date).is_none())
            || end.is_some_and(|date| business_date(date).is_none())
            || start.zip(end).is_some_and(|(start, end)| start > end)
        {
            return Err(Error::Invalid);
        }
        let row = sqlx::query(
            "WITH filtered AS NOT MATERIALIZED (
               SELECT t.* FROM holotes.bank_transactions t
               WHERE ($1::text IS NULL OR posted_at >= $1::date)
                 AND ($2::text IS NULL OR posted_at < $2::date + interval '1 day')
                 AND ($3::uuid IS NULL OR EXISTS (SELECT FROM holotes.import_batch_operations l
                    WHERE l.transaction_id=t.id AND l.batch_id=$3))
             ), totals AS (
               SELECT count(*) AS total,
                 coalesce(sum(signed_amount_minor) FILTER (WHERE signed_amount_minor>0),0) AS income,
                 coalesce(-sum(signed_amount_minor) FILTER (WHERE signed_amount_minor<0),0) AS expense,
                 coalesce(sum(signed_amount_minor),0) AS net FROM filtered
             ), page AS (
               SELECT id,posted_at,source_fields || jsonb_build_object('id',id::text,'amount',
                  jsonb_build_object('minor_units',signed_amount_minor::text,'currency',currency_code)) AS item
               FROM filtered ORDER BY posted_at DESC,id DESC LIMIT $4 OFFSET $5
             )
             SELECT ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM holotes.import_batches WHERE id=$3)) AS found,
                 totals.total, income::text, expense::text, net::text,
                 (SELECT coalesce(sum(signed_amount_minor),0)::text FROM holotes.bank_transactions) AS balance,
                 (SELECT coalesce(jsonb_agg(item ORDER BY posted_at DESC,id DESC),'[]') FROM page) AS items
             FROM totals",
        ).bind(start).bind(end).bind(batch).bind(page.size).bind(page.offset()?)
            .fetch_one(&self.0).await.map_err(db)?;
        if !row.get::<bool, _>("found") {
            return Err(Error::NotFound);
        }
        let amount = |field| {
            let minor = row.get::<String, _>(field);
            minor.parse::<i64>().map_err(|_| Error::AmountOverflow)?;
            Ok(json!({"minor_units":minor,"currency":"RUB"}))
        };
        Ok(json!({
            "total":row.get::<i64,_>("total"), "items":row.get::<Value,_>("items"),
            "income":amount("income")?, "expense":amount("expense")?, "net":amount("net")?, "balance":amount("balance")?,
        }))
    }

    pub async fn remove_bank_data(
        &self,
        access: &Access<'_>,
        command: Removal,
        key: Uuid,
    ) -> Result<Value> {
        let (operation, action, batch) = command.names();
        let hash = sha256(
            batch
                .map_or_else(|| operation.to_owned(), |id| id.to_string())
                .as_bytes(),
        );
        let (mut tx, actor) = self
            .bank_write(access, Permission::AdministerFinancialData, true)
            .await?;
        if let Some(result) = receipt(&mut tx, actor, operation, key, &hash).await? {
            tx.commit().await.map_err(db)?;
            return Ok(result);
        }
        let (batches, transactions) = match command {
            Removal::Batch(id) => {
                let affected: Vec<i64> = sqlx::query_scalar(
                    "SELECT transaction_id FROM holotes.import_batch_operations WHERE batch_id=$1 ORDER BY transaction_id",
                ).bind(id).fetch_all(&mut *tx).await.map_err(db)?;
                let batches = sqlx::query("DELETE FROM holotes.import_batches WHERE id=$1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db)?
                    .rows_affected();
                let transactions = sqlx::query("DELETE FROM holotes.bank_transactions t WHERE t.id=ANY($1)
                    AND NOT EXISTS (SELECT FROM holotes.import_batch_operations l WHERE l.transaction_id=t.id)")
                    .bind(affected).execute(&mut *tx).await.map_err(db)?.rows_affected();
                (batches, transactions)
            }
            Removal::Unlinked => {
                let transactions = sqlx::query(
                    "DELETE FROM holotes.bank_transactions t WHERE NOT EXISTS
                    (SELECT FROM holotes.import_batch_operations l WHERE l.transaction_id=t.id)",
                )
                .execute(&mut *tx)
                .await
                .map_err(db)?
                .rows_affected();
                (0, transactions)
            }
        };
        let value = json!({"batches":batches,"transactions":transactions});
        save_receipt(&mut tx, actor, operation, key, &hash, &value).await?;
        audit(&mut tx, actor, access.request, action, batch).await?;
        tx.commit().await.map_err(db)?;
        Ok(value)
    }
}

fn log_chunk(
    stage: &'static str,
    chunk_no: usize,
    rows: usize,
    payload_bytes: usize,
    started: Instant,
    ok: bool,
) {
    tracing::info!(
        stage,
        chunk_no,
        rows,
        payload_bytes,
        elapsed_us = started.elapsed().as_micros() as u64,
        ok,
        "bank import chunk"
    );
}

async fn insert_facts(conn: &mut PgConnection, mut rows: &[BankRow]) -> Result<(i32, Vec<i64>)> {
    let mut ids = Vec::with_capacity(rows.len());
    let mut inserted = 0;
    let mut chunk_no = 0;
    let mut pending = None;
    while !rows.is_empty() {
        chunk_no += 1;
        let started = Instant::now();
        let mut fields = Vec::new();
        let mut bytes = 0;
        for row in rows.iter().take(FACT_ROWS) {
            let json = match pending.take() {
                Some(json) => json,
                None => serde_json::to_string(row).map_err(|_| Error::Unavailable)?,
            };
            // Count column payloads without protocol framing. An oversized but
            // valid row travels alone. Carry at most one encoded row forward.
            let size = json.len()
                + row.source_hash.len()
                + row.posted_at.len()
                + row.transaction_at.as_deref().map_or(0, str::len)
                + 2 * size_of::<i64>();
            if !fields.is_empty() && bytes + size > FACT_BYTES {
                pending = Some(json);
                break;
            }
            bytes += size;
            fields.push(json);
        }
        let (chunk, rest) = rows.split_at(fields.len());
        rows = rest;
        let hashes: Vec<_> = chunk.iter().map(|r| r.source_hash.as_str()).collect();
        let posted: Vec<_> = chunk.iter().map(|r| r.posted_at.as_str()).collect();
        let transactions: Vec<_> = chunk.iter().map(|r| r.transaction_at.as_deref()).collect();
        let amounts = chunk
            .iter()
            .map(|r| r.amount_kopecks.parse::<i64>())
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| Error::Unavailable)?;
        let signed = chunk
            .iter()
            .map(|r| r.signed_amount_kopecks.parse::<i64>())
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| Error::Unavailable)?;
        // Multi-array unnest pads shorter inputs with NULL.
        if [
            hashes.len(),
            posted.len(),
            transactions.len(),
            amounts.len(),
            signed.len(),
        ]
        .into_iter()
        .any(|len| len != fields.len())
        {
            return Err(Error::Unavailable);
        }
        log_chunk("prepare", chunk_no, chunk.len(), bytes, started, true);
        #[cfg(feature = "baseline-x100")]
        crate::baseline::bulk(conn).await?;
        #[cfg(not(feature = "baseline-x100"))]
        crate::baseline::import_bulk(conn).await?;
        let started = Instant::now();
        let result = sqlx::query_as::<_, (String, i64)>(
            "INSERT INTO holotes.bank_transactions(source_hash,posted_at,transaction_at,currency_code,amount_minor,signed_amount_minor,source_fields)
             SELECT hash,posted::timestamp,transacted::timestamp,'RUB',amount,signed_amount,fields::jsonb
             FROM unnest($1::text[],$2::text[],$3::text[],$4::bigint[],$5::bigint[],$6::text[])
             WITH ORDINALITY AS src(hash,posted,transacted,amount,signed_amount,fields,ordinal)
             ORDER BY ordinal ON CONFLICT (source_hash) DO NOTHING RETURNING source_hash,id",
        )
        .bind(&hashes).bind(posted).bind(transactions).bind(amounts).bind(signed).bind(fields)
        .fetch_all(&mut *conn).await;
        log_chunk(
            "facts",
            chunk_no,
            chunk.len(),
            bytes,
            started,
            result.is_ok(),
        );
        let new = result.map_err(bank_db_error("insert_bank_facts"))?;
        sqlx::query("SET LOCAL statement_timeout = '3s'")
            .execute(&mut *conn)
            .await
            .map_err(db)?;
        inserted += i32::try_from(new.len()).map_err(|_| Error::Unavailable)?;
        resolve_ids(conn, chunk_no, &hashes, new, &mut ids).await?;
    }
    Ok((inserted, ids))
}

async fn resolve_ids(
    conn: &mut PgConnection,
    chunk_no: usize,
    hashes: &[&str],
    new: Vec<(String, i64)>,
    ids: &mut Vec<i64>,
) -> Result<()> {
    let mut resolved = HashMap::with_capacity(hashes.len());
    for (hash, id) in new {
        if resolved.insert(hash, id).is_some() {
            return Err(Error::Conflict);
        }
    }
    let missing: Vec<_> = hashes
        .iter()
        .copied()
        .filter(|hash| !resolved.contains_key(*hash))
        .collect();
    if !missing.is_empty() {
        // Separate statement under Bank, only for ON CONFLICT skips.
        #[cfg(feature = "baseline-x100")]
        crate::baseline::bulk(conn).await?;
        let started = Instant::now();
        let result = sqlx::query_as::<_, (String, i64)>(
            "SELECT source_hash,id FROM holotes.bank_transactions WHERE source_hash=ANY($1::text[])",
        ).bind(&missing).fetch_all(conn).await;
        log_chunk(
            "conflicts",
            chunk_no,
            missing.len(),
            missing.iter().map(|hash| hash.len()).sum(),
            started,
            result.is_ok(),
        );
        for (hash, id) in result.map_err(bank_db_error("resolve_bank_facts"))? {
            if resolved.insert(hash, id).is_some() {
                return Err(Error::Conflict);
            }
        }
    }
    // Neither RETURNING nor the lookup guarantees input order.
    for hash in hashes {
        ids.push(resolved.remove(*hash).ok_or(Error::Conflict)?);
    }
    if !resolved.is_empty() {
        return Err(Error::Conflict);
    }
    Ok(())
}
