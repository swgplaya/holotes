// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::identity::{Access, IdentityStore};
use holotes_application::{
    banking::{BankRow, PARSER_VERSION, PreparedStatement, business_date, sha256},
    identity::{Error, Permission},
};
use serde_json::{Value, json};
use sqlx::{PgConnection, Postgres, Row, Transaction};
use std::time::Instant;
use uuid::Uuid;

type Result<T> = std::result::Result<T, Error>;
const BANK_WRITE_ROWS: usize = 500;
const BANK_CLEAR_ROWS: i64 = 2_000;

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
    All,
}

impl Removal {
    fn names(self) -> (&'static str, &'static str, Option<Uuid>) {
        match self {
            Self::Batch(id) => ("delete_batch", "bank_batch_deleted", Some(id)),
            Self::Unlinked => ("delete_unlinked", "bank_unlinked_deleted", None),
            Self::All => ("clear_bank", "bank_cleared", None),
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
    async fn bank_write(
        &self,
        access: &Access<'_>,
        permission: Permission,
        serialize: bool,
    ) -> Result<(Transaction<'_, Postgres>, Uuid)> {
        let started = Instant::now();
        let mut tx = self.0.begin().await.map_err(bank_db_error("begin"))?;
        let begin_ms = started.elapsed().as_millis() as u64;
        // All banking mutations acquire the bank lock before user and session rows.
        // Lock the user before the session, matching credential/role administration.
        if serialize {
            let lock_started = Instant::now();
            sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
                .execute(&mut *tx)
                .await
                .map_err(bank_db_error("bank_lock"))?;
            tracing::info!(
                begin_ms,
                lock_wait_ms = lock_started.elapsed().as_millis() as u64,
                "bank write acquired"
            );
        }
        sqlx::query_scalar::<_, Uuid>("SELECT u.id FROM holotes.users u JOIN holotes.sessions s ON s.user_id=u.id WHERE s.token_hash=$1 FOR SHARE OF u")
            .bind(access.token_hash).fetch_optional(&mut *tx).await.map_err(db)?
            .ok_or(Error::Unauthorized)?;
        let principal = Self::principal_on(&mut tx, access).await?;
        principal.user.require(permission)?;
        Ok((tx, principal.user.id))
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
    ) -> Result<Value> {
        let request_hash = sha256(id.as_bytes());
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        if let Some(result) = receipt(&mut tx, actor, "confirm_import", key, &request_hash).await? {
            tx.commit().await.map_err(db)?;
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
        let batch = Uuid::new_v4();
        let received = i32::try_from(parsed.rows.len()).map_err(|_| Error::Invalid)?;
        let mut inserted = 0_i32;
        for rows in parsed.rows.chunks(BANK_WRITE_ROWS) {
            inserted += insert_rows(&mut tx, rows).await?;
        }
        sqlx::query("INSERT INTO holotes.import_batches(id,preview_id,received,inserted,warnings) VALUES ($1,$2,$3,$4,$5)")
            .bind(batch).bind(id).bind(received).bind(inserted).bind(json!(parsed.warnings))
            .execute(&mut *tx).await.map_err(db)?;
        // Link statements include two FK checks per row. Keep their batch size
        // independent from fact insertion to stay within the SQL time budget.
        for rows in parsed.rows.chunks(BANK_WRITE_ROWS) {
            let hashes: Vec<_> = rows.iter().map(|row| row.source_hash.as_str()).collect();
            let linked = sqlx::query(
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
            .await
            .map_err(bank_db_error("link_batch_rows"))?
            .rows_affected();
            if linked != rows.len() as u64 {
                return Err(Error::Conflict);
            }
        }
        let result = json!({"id":batch,"received":received,"inserted":inserted,"duplicates":received-inserted});
        save_receipt(
            &mut tx,
            actor,
            "confirm_import",
            key,
            &request_hash,
            &result,
        )
        .await?;
        audit(
            &mut tx,
            actor,
            access.request,
            "bank_import_confirmed",
            Some(batch),
        )
        .await?;
        tx.commit().await.map_err(db)?;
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
            Removal::All => {
                let batches = sqlx::query("DELETE FROM holotes.import_batches")
                    .execute(&mut *tx)
                    .await
                    .map_err(bank_db_error("clear_batches"))?
                    .rows_affected();
                let transactions = clear_transactions(&mut tx).await?;
                (batches, transactions)
            }
        };
        let value = json!({"batches":batches,"transactions":transactions});
        save_receipt(&mut tx, actor, operation, key, &hash, &value).await?;
        audit(&mut tx, actor, access.request, action, batch).await?;
        tx.commit().await.map_err(db)?;
        Ok(value)
    }
}

async fn clear_transactions(conn: &mut PgConnection) -> Result<u64> {
    let mut start = i64::MIN;
    let mut total = 0;
    loop {
        let (count, last): (i64, Option<i64>) = sqlx::query_as(
            "WITH boundary AS (
                SELECT id FROM holotes.bank_transactions WHERE id >= $1 ORDER BY id OFFSET ($2::bigint - 1) LIMIT 1
             ), deleted AS (
                DELETE FROM holotes.bank_transactions
                WHERE id >= $1 AND id <= coalesce((SELECT id FROM boundary), 9223372036854775807)
                RETURNING id
             )
             SELECT count(*), max(id) FROM deleted",
        )
        .bind(start)
        .bind(BANK_CLEAR_ROWS)
        .fetch_one(&mut *conn)
        .await
        .map_err(bank_db_error("clear_transactions"))?;
        total += count.unsigned_abs();
        let Some(next) = last.and_then(|id| id.checked_add(1)) else {
            return Ok(total);
        };
        if count < BANK_CLEAR_ROWS {
            return Ok(total);
        }
        start = next;
    }
}

async fn insert_rows(conn: &mut PgConnection, rows: &[BankRow]) -> Result<i32> {
    let data = serde_json::to_value(rows).map_err(|_| Error::Unavailable)?;
    let inserted = sqlx::query(
        "INSERT INTO holotes.bank_transactions(source_hash,posted_at,transaction_at,currency_code,amount_minor,signed_amount_minor,source_fields)
         SELECT item->>'source_hash',(item->>'posted_at')::timestamp,(item->>'transaction_at')::timestamp,
             'RUB',(item->>'amount_kopecks')::bigint,(item->>'signed_amount_kopecks')::bigint,item
         FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS source(item,ordinal)
         ORDER BY ordinal ON CONFLICT (source_hash) DO NOTHING",
    ).bind(data).execute(conn).await.map_err(bank_db_error("insert_bank_facts"))?.rows_affected();
    i32::try_from(inserted).map_err(|_| Error::Unavailable)
}
