// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::identity::{Access, IdentityStore, user};
use holotes_application::{
    banking::{ClearBankParametersV1, sha256},
    identity::{Error, ExpectedSession, Permission, Principal},
};
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

pub enum ClearAdmission {
    Job(Uuid),
    Receipt(Value),
}

fn revision(value: &str) -> Result<i64, Error> {
    let parsed = value.parse::<i64>().map_err(|_| Error::Invalid)?;
    if parsed < 0 || parsed.to_string() != value {
        return Err(Error::Invalid);
    }
    Ok(parsed)
}

fn hash(value: &str) -> Result<String, Error> {
    let parameters = ClearBankParametersV1 {
        import_revision: value.to_owned(),
    };
    Ok(sha256(
        &serde_json::to_vec(&(1, parameters)).map_err(|_| Error::Invalid)?,
    ))
}

// One statement supplies authorization and all optional data from the same MVCC snapshot.
async fn read(
    conn: &mut PgConnection,
    access: &Access<'_>,
    expected: ExpectedSession,
    key: Option<Uuid>,
    job_id: Option<Uuid>,
) -> Result<
    (
        i64,
        Option<(Uuid, String)>,
        Option<(String, Value)>,
        Option<Value>,
    ),
    Error,
> {
    let row = sqlx::query("SELECT u.id,u.login,u.role,u.active,u.locale,u.version,
        extract(epoch from u.created_at)::bigint AS created_at,
        extract(epoch from u.updated_at)::bigint AS updated_at,s.id AS session_id,
        r.import_revision, j.id AS existing_id,j.request_hash AS existing_hash,
        c.request_hash AS receipt_hash,c.result AS receipt_result,
        CASE WHEN status_job.id IS NOT NULL THEN jsonb_build_object('id',status_job.id,'type',status_job.kind,
            'status',status_job.status,'attempts',status_job.attempts,'created_at',status_job.created_at,
            'started_at',status_job.started_at,'finished_at',status_job.finished_at,
            'result',status_job.result,'error_code',status_job.error_code) END AS job
        FROM holotes.sessions s JOIN holotes.users u ON u.id=s.user_id
        CROSS JOIN holotes.bank_import_revision r
        LEFT JOIN holotes.background_jobs j ON j.actor_id=u.id AND j.kind='clear_bank' AND j.idempotency_key=$3
            AND u.role='administrator' AND u.id=$4 AND s.id=$5
        LEFT JOIN holotes.command_receipts c ON c.actor_id=u.id AND c.operation='clear_bank' AND c.idempotency_key=$3
            AND u.role='administrator' AND u.id=$4 AND s.id=$5
        LEFT JOIN holotes.background_jobs status_job ON status_job.id=$6 AND status_job.kind='clear_bank'
            AND u.role='administrator' AND u.id=$4 AND s.id=$5
        WHERE r.singleton AND s.token_hash=$1 AND u.active AND s.revoked_at IS NULL
            AND s.expires_at>statement_timestamp()
            AND s.last_seen_at+make_interval(secs => $2::bigint::double precision)>statement_timestamp()")
        .bind(access.token_hash).bind(access.idle).bind(key).bind(expected.user_id)
        .bind(expected.session_id).bind(job_id).fetch_optional(conn).await
        .map_err(|_| Error::Unavailable)?.ok_or(Error::Unauthorized)?;
    let principal = Principal {
        user: user(&row),
        session_id: row.get("session_id"),
    };
    principal
        .user
        .require(Permission::AdministerFinancialData)?;
    expected.require_match(&principal)?;
    let job = row
        .get::<Option<Uuid>, _>("existing_id")
        .zip(row.get::<Option<String>, _>("existing_hash"));
    let receipt = row
        .get::<Option<String>, _>("receipt_hash")
        .zip(row.get::<Option<Value>, _>("receipt_result"));
    Ok((row.get("import_revision"), job, receipt, row.get("job")))
}

fn replay(
    job: Option<(Uuid, String)>,
    receipt: Option<(String, Value)>,
    requested: Option<&str>,
) -> Result<Option<ClearAdmission>, Error> {
    if let Some((id, stored)) = job {
        return if requested.map(hash).transpose()?.as_deref() == Some(stored.as_str()) {
            Ok(Some(ClearAdmission::Job(id)))
        } else {
            Err(Error::Conflict)
        };
    }
    if let Some((stored, result)) = receipt {
        return if requested.is_none() && stored == sha256(b"clear_bank") {
            Ok(Some(ClearAdmission::Receipt(result)))
        } else {
            Err(Error::Conflict)
        };
    }
    Ok(None)
}

impl IdentityStore {
    pub async fn execute_clear_bank_job(&self, id: Uuid, token: Uuid) -> Result<(), Error> {
        let started = std::time::Instant::now();
        let attempt_end = started + std::time::Duration::from_secs(105);
        let mut tx = self.0.begin().await.map_err(|_| Error::Unavailable)?;
        crate::worker_schema(&mut tx).await?;
        sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        sqlx::query("SELECT pg_advisory_xact_lock(725619047113)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        let locked = std::time::Instant::now();
        let binding: (Uuid, Uuid, i64) = sqlx::query_as("SELECT actor_id,session_id,security_version FROM holotes.background_jobs WHERE id=$1 AND kind='clear_bank'")
            .bind(id).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?.ok_or(Error::Conflict)?;
        let allowed: Option<bool> = sqlx::query_scalar("SELECT active AND role='administrator' AND security_version=$2 FROM holotes.users WHERE id=$1 FOR SHARE")
            .bind(binding.0).bind(binding.2).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        // Identity's transaction lock serializes session revocation and replacement.
        let session_allowed: Option<bool> = sqlx::query_scalar("SELECT revoked_at IS NULL OR revocation_reason='logout' FROM holotes.sessions WHERE id=$1 AND user_id=$2")
            .bind(binding.1).bind(binding.0).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let row = sqlx::query("SELECT parameter_version,parameters,idempotency_key,request_hash,request_id FROM holotes.background_jobs
            WHERE id=$1 AND kind='clear_bank' AND status='running' AND lease_token=$2
            AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp() FOR UPDATE")
            .bind(id).bind(token).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?.ok_or(Error::Conflict)?;
        if allowed != Some(true) || session_allowed != Some(true) {
            return Err(Error::Forbidden);
        }
        if row.get::<i32, _>("parameter_version") != 1 {
            return Err(Error::Unavailable);
        }
        let parameters: ClearBankParametersV1 =
            serde_json::from_value(row.get("parameters")).map_err(|_| Error::Unavailable)?;
        let requested_revision =
            revision(&parameters.import_revision).map_err(|_| Error::Unavailable)?;
        let request_hash: String = row.get("request_hash");
        if hash(&parameters.import_revision)? != request_hash {
            return Err(Error::Unavailable);
        }
        let current: i64 = sqlx::query_scalar(
            "SELECT import_revision FROM holotes.bank_import_revision WHERE singleton",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        if current != requested_revision {
            return Err(Error::Conflict);
        }
        let key: Uuid = row.get("idempotency_key");
        let request_id: Option<String> = row.get("request_id");
        let mut batches = 0_u64;
        loop {
            check_budget(&mut tx, id, token, attempt_end).await?;
            let batch: Option<Uuid> =
                sqlx::query_scalar("SELECT id FROM holotes.import_batches ORDER BY id LIMIT 1")
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|_| Error::Unavailable)?;
            let Some(batch) = batch else { break };
            batches += sqlx::query("DELETE FROM holotes.import_batches WHERE id=$1")
                .bind(batch)
                .execute(&mut *tx)
                .await
                .map_err(|_| Error::Unavailable)?
                .rows_affected();
        }
        let mut transactions = 0_u64;
        let mut start = i64::MIN;
        loop {
            check_budget(&mut tx, id, token, attempt_end).await?;
            let (count, last): (i64, Option<i64>) = sqlx::query_as("WITH boundary AS (
                SELECT id FROM holotes.bank_transactions WHERE id >= $1 ORDER BY id OFFSET 1999 LIMIT 1
                ), deleted AS (DELETE FROM holotes.bank_transactions
                WHERE id >= $1 AND id <= coalesce((SELECT id FROM boundary),9223372036854775807) RETURNING id)
                SELECT count(*),max(id) FROM deleted")
                .bind(start).fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            transactions += count as u64;
            let Some(next) = last.and_then(|v| v.checked_add(1)) else {
                break;
            };
            if count < 2000 {
                break;
            }
            start = next;
        }
        let result = json!({"batches":batches,"transactions":transactions});
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'clear_bank',$2,$3,$4)")
            .bind(binding.0).bind(key).bind(request_hash).bind(&result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id) VALUES ('bank_cleared',$1,$2)")
            .bind(binding.0).bind(request_id).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        check_budget(&mut tx, id, token, attempt_end).await?;
        let updated = sqlx::query("UPDATE holotes.background_jobs SET status='succeeded',result=$3,finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL
            WHERE id=$1 AND kind='clear_bank' AND status='running' AND lease_token=$2 AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()")
            .bind(id).bind(token).bind(result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?.rows_affected();
        if updated != 1 {
            return Err(Error::Unavailable);
        }
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        tracing::info!(
            job_id = %id,
            setup_and_lock_ms = locked.duration_since(started).as_millis() as u64,
            locked_to_commit_ms = locked.elapsed().as_millis() as u64,
            "bank clear committed"
        );
        Ok(())
    }

    pub async fn clear_scope(
        &self,
        access: &Access<'_>,
        expected: ExpectedSession,
    ) -> Result<Value, Error> {
        let mut conn = self.0.acquire().await.map_err(|_| Error::Unavailable)?;
        let (revision, _, _, _) = read(&mut conn, access, expected, None, None).await?;
        Ok(json!({"import_revision": revision.to_string()}))
    }

    pub async fn clear_job_status(
        &self,
        access: &Access<'_>,
        expected: ExpectedSession,
        id: Uuid,
    ) -> Result<Value, Error> {
        let mut conn = self.0.acquire().await.map_err(|_| Error::Unavailable)?;
        let (_, _, _, job) = read(&mut conn, access, expected, None, Some(id)).await?;
        job.ok_or(Error::NotFound)
    }

    pub async fn enqueue_clear_bank(
        &self,
        access: &Access<'_>,
        expected: ExpectedSession,
        key: Uuid,
        requested: Option<&str>,
    ) -> Result<ClearAdmission, Error> {
        if let Some(value) = requested {
            revision(value)?;
        }
        let mut conn = self.0.acquire().await.map_err(|_| Error::Unavailable)?;
        let (_, job, receipt, _) = read(&mut conn, access, expected, Some(key), None).await?;
        if let Some(existing) = replay(job, receipt, requested)? {
            return Ok(existing);
        }
        drop(conn);
        let requested = requested.ok_or(Error::Invalid)?;
        let mut tx = self.0.begin().await.map_err(|_| Error::Unavailable)?;
        let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(725619047114)")
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        if !locked {
            return Err(Error::BankBusy);
        }
        sqlx::query("SELECT pg_advisory_xact_lock(725619047113)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        sqlx::query_scalar::<_, Uuid>("SELECT u.id FROM holotes.users u JOIN holotes.sessions s ON s.user_id=u.id WHERE s.token_hash=$1 FOR SHARE OF u")
            .bind(access.token_hash).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?.ok_or(Error::Unauthorized)?;
        let principal = Self::principal_on(&mut tx, access).await?;
        principal
            .user
            .require(Permission::AdministerFinancialData)?;
        expected.require_match(&principal)?;
        sqlx::query("SELECT pg_advisory_xact_lock(725619047115)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        let (current, job, receipt, _) = read(&mut tx, access, expected, Some(key), None).await?;
        if let Some(existing) = replay(job, receipt, Some(requested))? {
            return Ok(existing);
        }
        if current != revision(requested)? {
            return Err(Error::Conflict);
        }
        let pending: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM holotes.background_jobs WHERE status IN ('queued','running')",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        if pending >= 20 {
            return Err(Error::BankCapacity);
        }
        let id = Uuid::new_v4();
        let parameters = serde_json::to_value(ClearBankParametersV1 {
            import_revision: requested.to_owned(),
        })
        .map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.background_jobs(id,kind,actor_id,session_id,security_version,idempotency_key,request_hash,parameter_version,parameters,request_id,status,deadline_at)
            SELECT $1,'clear_bank',id,$2,security_version,$3,$4,1,$5,$6,'queued',clock_timestamp()+interval '10 minutes' FROM holotes.users WHERE id=$7")
            .bind(id).bind(principal.session_id).bind(key).bind(hash(requested)?).bind(parameters)
            .bind(access.request).bind(principal.user.id).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(ClearAdmission::Job(id))
    }
}

async fn check_budget(
    conn: &mut PgConnection,
    id: Uuid,
    token: Uuid,
    end: std::time::Instant,
) -> Result<(), Error> {
    if std::time::Instant::now() >= end {
        return Err(Error::Unavailable);
    }
    let valid: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM holotes.background_jobs WHERE id=$1 AND kind='clear_bank'
        AND status='running' AND lease_token=$2 AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp())")
        .bind(id).bind(token).fetch_one(conn).await.map_err(|_| Error::Unavailable)?;
    if valid {
        Ok(())
    } else {
        Err(Error::Unavailable)
    }
}
