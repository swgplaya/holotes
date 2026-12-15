// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::identity::{Access, IdentityStore, user};
use holotes_application::{
    identity::{Error, Permission, Principal},
    rules::RuleInput,
};
use holotes_domain::identity::Role;
use holotes_domain::rules::{
    AmountCondition, DirectionFilter, MatchConditions, MatchField, TextComparison, TransactionText,
};
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

struct MatchingRule {
    id: i64,
    version: i64,
    input: RuleInput,
    direction: DirectionFilter,
    field: MatchField,
    comparison: TextComparison,
    amount: AmountCondition,
    normalized_expected: String,
}

impl MatchingRule {
    fn new(id: i64, version: i64, input: RuleInput) -> Result<Self, Error> {
        input.validate()?;
        let direction = match input.direction_filter.as_str() {
            "any" => DirectionFilter::Any,
            "income" => DirectionFilter::Income,
            "expense" => DirectionFilter::Expense,
            _ => return Err(Error::Invalid),
        };
        let field = match input.match_field.as_str() {
            "all_text" => MatchField::AllText,
            "counterparty_name" => MatchField::CounterpartyName,
            "counterparty_inn" => MatchField::CounterpartyInn,
            "bank_category" => MatchField::BankCategory,
            "description" => MatchField::Description,
            "payment_purpose" => MatchField::PaymentPurpose,
            "mcc" => MatchField::Mcc,
            "tax_code" => MatchField::TaxCode,
            _ => return Err(Error::Invalid),
        };
        let comparison = match input.match_type.as_str() {
            "contains" => TextComparison::Contains,
            "equals" => TextComparison::Equals,
            "starts_with" => TextComparison::StartsWith,
            _ => return Err(Error::Invalid),
        };
        let lower = input
            .amount_value_minor
            .as_deref()
            .map(str::parse::<u64>)
            .transpose()
            .map_err(|_| Error::Invalid)?
            .unwrap_or(0);
        let upper = input
            .amount_value_to_minor
            .as_deref()
            .map(str::parse::<u64>)
            .transpose()
            .map_err(|_| Error::Invalid)?
            .unwrap_or(0);
        let amount = match input.amount_operator.as_str() {
            "any" => AmountCondition::Any,
            "gt" => AmountCondition::GreaterThan(lower),
            "gte" => AmountCondition::AtLeast(lower),
            "lt" => AmountCondition::LessThan(lower),
            "lte" => AmountCondition::AtMost(lower),
            "eq" => AmountCondition::Equal(lower),
            "between" => AmountCondition::Between { lower, upper },
            _ => return Err(Error::Invalid),
        };
        let normalized_expected = holotes_domain::rules::normalize_legacy_text(&input.match_value);
        Ok(Self {
            id,
            version,
            input,
            direction,
            field,
            comparison,
            amount,
            normalized_expected,
        })
    }
    fn matches(&self, transaction: &TransactionText<'_>) -> bool {
        MatchConditions {
            direction: self.direction,
            field: self.field,
            comparison: self.comparison,
            expected: &self.input.match_value,
            amount: self.amount,
        }
        .matches_prepared(transaction, &self.normalized_expected)
    }
}

struct Candidate {
    id: i64,
    amount: i64,
    fields: Value,
}
struct JobCandidate {
    id: i64,
    version: i64,
    amount: i64,
    fields: Value,
}
struct RuleJobSnapshot {
    snapshot_pid: i32,
    rules_sha: String,
    rules: Vec<MatchingRule>,
    candidates: Vec<JobCandidate>,
}
/// Owns the committed snapshot for one worker attempt.
pub struct PreparedRuleJob {
    job_id: Uuid,
    token: Uuid,
    snapshot: RuleJobSnapshot,
    attempt_deadline: std::time::Instant,
}

impl PreparedRuleJob {
    pub fn snapshot_pid(&self) -> i32 {
        self.snapshot.snapshot_pid
    }

    pub fn attempt_deadline(&self) -> std::time::Instant {
        self.attempt_deadline
    }
}
struct Matched {
    id: i64,
    rule_id: i64,
    rule_version: i64,
    pnl: Option<bool>,
    pnl_category: Option<i64>,
    cf: Option<bool>,
    cf_category: Option<i64>,
    status: &'static str,
}
struct JobMatched {
    value: Matched,
    version: i64,
}
struct CancelOnDrop(std::sync::Arc<std::sync::atomic::AtomicBool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

#[derive(serde::Serialize)]
struct CategoryLabel {
    id: i64,
    report_kind: String,
    name: String,
}

async fn config_snapshot(
    conn: &mut PgConnection,
) -> Result<(Value, Vec<CategoryLabel>, String, String), Error> {
    let rows = sqlx::query(
        "SELECT id,report_kind,builtin_code,custom_name FROM holotes.categories ORDER BY id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| Error::Unavailable)?;
    let categories = {
        let mut bundle =
            fluent_bundle::FluentBundle::new(vec!["ru".parse().map_err(|_| Error::Unavailable)?]);
        let resource = fluent_bundle::FluentResource::try_new(
            include_str!("../../../../locales/ru/frontend.ftl").into(),
        )
        .map_err(|_| Error::Unavailable)?;
        bundle
            .add_resource(resource)
            .map_err(|_| Error::Unavailable)?;
        let mut values = Vec::with_capacity(rows.len());
        for row in rows {
            let builtin: Option<String> = row.get("builtin_code");
            let name = match builtin {
                Some(code) => {
                    let key = format!("category-{}", code.replace('_', "-"));
                    let pattern = bundle
                        .get_message(&key)
                        .and_then(|v| v.value())
                        .ok_or(Error::Unavailable)?;
                    let mut errors = Vec::new();
                    let result = bundle
                        .format_pattern(pattern, None, &mut errors)
                        .into_owned();
                    if !errors.is_empty() {
                        return Err(Error::Unavailable);
                    }
                    result
                }
                None => row
                    .get::<Option<String>, _>("custom_name")
                    .ok_or(Error::Unavailable)?,
            };
            values.push(CategoryLabel {
                id: row.get("id"),
                report_kind: row.get("report_kind"),
                name,
            });
        }
        values
    };
    let rules: Value = sqlx::query_scalar("SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.priority DESC,r.id ASC),'[]'::jsonb) FROM holotes.classification_rules r")
        .fetch_one(&mut *conn).await.map_err(|_| Error::Unavailable)?;
    let rules_sha = holotes_application::banking::sha256(
        &serde_json::to_vec(&rules).map_err(|_| Error::Unavailable)?,
    );
    let categories_sha = holotes_application::banking::sha256(
        &serde_json::to_vec(&categories).map_err(|_| Error::Unavailable)?,
    );
    Ok((rules, categories, rules_sha, categories_sha))
}

fn fingerprint_for_input(input: &RuleInput, categories: &[CategoryLabel]) -> Result<String, Error> {
    let find = |id: Option<i64>, kind: &str| -> Result<Option<&str>, Error> {
        id.map(|id| {
            categories
                .iter()
                .find(|c| c.id == id && c.report_kind == kind)
                .map(|c| c.name.as_str())
                .ok_or(Error::Unavailable)
        })
        .transpose()
    };
    holotes_application::rules::legacy_fingerprint(
        input,
        find(input.pnl_category_id, "pnl")?,
        find(input.cf_category_id, "cash_flow")?,
    )
}

fn snapshot_inputs(rules: &Value) -> Result<Vec<RuleInput>, Error> {
    rules.as_array().ok_or(Error::Unavailable)?.iter().map(|r| {
        let value = json!({
            "name":r["name"],"priority":r["priority"],"is_active":r["is_active"],
            "direction_filter":r["direction_filter"],"match_field":r["match_field"],
            "match_type":r["match_type"],"match_value":r["match_value"],"amount_operator":r["amount_operator"],
            "amount_value_minor":r["amount_value_minor"].as_i64().map(|v| v.to_string()),
            "amount_value_to_minor":r["amount_value_to_minor"].as_i64().map(|v| v.to_string()),
            "pnl_include":r["pnl_include"],"pnl_category_id":r["pnl_category_id"],
            "cf_include":r["cf_include"],"cf_category_id":r["cf_category_id"]
        });
        serde_json::from_value(value).map_err(|_| Error::Unavailable)
    }).collect()
}

impl IdentityStore {
    /// Commits the immutable candidate set before CPU work. Exposed as a
    /// separate worker stage so recovery and concurrent changes can be tested.
    pub async fn capture_rule_job_snapshot(&self, id: Uuid, token: Uuid) -> Result<(), Error> {
        self.snapshot_rule_job(id, token).await.map(|_| ())
    }

    pub async fn finish_rule_job_failure(
        &self,
        id: Uuid,
        token: Uuid,
        error: Error,
    ) -> Result<(), Error> {
        let code = match error {
            Error::Conflict => "conflict",
            Error::BankCapacity => "capacity",
            Error::Forbidden | Error::Unauthorized => "permission_revoked",
            _ => "unavailable",
        };
        let mut tx = self.0.begin().await.map_err(|_| Error::Unavailable)?;
        crate::worker_schema(&mut tx).await?;
        sqlx::query("SELECT id FROM holotes.background_jobs WHERE id=$1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        sqlx::query("WITH decision AS MATERIALIZED (SELECT id, clock_timestamp() AS now FROM holotes.background_jobs WHERE id=$1 AND status='running' AND lease_token=$2), outcome AS (SELECT id, now, ($3='unavailable' AND attempts<3 AND deadline_at>now) AS retry, (kind='clear_bank' AND deadline_at<=now) AS expired FROM decision JOIN holotes.background_jobs USING(id) WHERE lease_until>now) UPDATE holotes.background_jobs j SET status=CASE WHEN o.retry THEN 'queued' ELSE 'failed' END,error_code=CASE WHEN o.retry THEN NULL WHEN o.expired THEN 'deadline' ELSE $3 END,finished_at=CASE WHEN o.retry THEN NULL ELSE o.now END,lease_token=NULL,lease_until=NULL FROM outcome o WHERE j.id=o.id")
            .bind(id).bind(token).bind(code).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(())
    }

    /// Performs computation without a database connection, then fences the
    /// token and records the result together with classifications and audit.
    pub async fn execute_rule_job(&self, id: Uuid, token: Uuid) -> Result<(), Error> {
        let prepared = self.prepare_rule_job(id, token).await?;
        self.complete_rule_job(prepared).await
    }

    pub async fn prepare_rule_job(
        &self,
        job_id: Uuid,
        token: Uuid,
    ) -> Result<PreparedRuleJob, Error> {
        let started = std::time::Instant::now();
        let attempt_deadline = started + std::time::Duration::from_secs(105);
        let snapshot = self.snapshot_rule_job(job_id, token).await?;
        tracing::info!(
            %job_id,
            snapshot_pid = snapshot.snapshot_pid,
            prepare_ms = started.elapsed().as_millis() as u64,
            "rule snapshot committed"
        );
        Ok(PreparedRuleJob {
            job_id,
            token,
            snapshot,
            attempt_deadline,
        })
    }

    pub async fn complete_rule_job(&self, prepared: PreparedRuleJob) -> Result<(), Error> {
        let PreparedRuleJob {
            job_id: id,
            token,
            snapshot,
            attempt_deadline,
        } = prepared;
        if std::time::Instant::now() >= attempt_deadline {
            return Err(Error::Unavailable);
        }
        let computing = std::time::Instant::now();
        let rules_sha = snapshot.rules_sha;
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let _cancel_on_drop = CancelOnDrop(cancelled.clone());
        let matched = tokio::task::spawn_blocking(move || {
            let mut output = Vec::new();
            for candidate in snapshot.candidates {
                if cancelled.load(std::sync::atomic::Ordering::Relaxed)
                    || std::time::Instant::now() >= attempt_deadline
                {
                    return Err(Error::Unavailable);
                }
                let field = |name| {
                    candidate
                        .fields
                        .get(name)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                };
                let transaction = TransactionText {
                    direction: field("direction"),
                    counterparty_name: field("counterparty_name"),
                    counterparty_inn: field("counterparty_inn"),
                    bank_category: field("bank_category"),
                    description: field("description"),
                    payment_purpose: field("payment_purpose"),
                    mcc: field("mcc"),
                    tax_code: field("tax_code"),
                    amount_minor: candidate.amount,
                };
                let mut selected = None;
                for rule in &snapshot.rules {
                    if cancelled.load(std::sync::atomic::Ordering::Relaxed)
                        || std::time::Instant::now() >= attempt_deadline
                    {
                        return Err(Error::Unavailable);
                    }
                    if rule.matches(&transaction) {
                        selected = Some(rule);
                        break;
                    }
                }
                if let Some(rule) = selected {
                    output.push(JobMatched {
                        version: candidate.version,
                        value: Matched {
                            id: candidate.id,
                            rule_id: rule.id,
                            rule_version: rule.version,
                            pnl: rule.input.pnl_include,
                            pnl_category: rule.input.pnl_category_id,
                            cf: rule.input.cf_include,
                            cf_category: rule.input.cf_category_id,
                            status: if rule.input.pnl_include.is_some()
                                && rule.input.cf_include.is_some()
                            {
                                "classified"
                            } else {
                                "partial"
                            },
                        },
                    });
                }
            }
            Ok(output)
        })
        .await
        .map_err(|_| Error::Unavailable)??;

        let writing = std::time::Instant::now();
        let mut tx = self.0.begin().await.map_err(|_| Error::Unavailable)?;
        crate::worker_schema(&mut tx).await?;
        sqlx::query("SELECT pg_advisory_xact_lock(725619047114)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        // Identity mutations take this lock before touching sessions or users.
        // Acquire it before either row to avoid inversions with password/role changes.
        sqlx::query("SELECT pg_advisory_xact_lock(725619047113)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        let binding: Option<(Uuid, Uuid, i64)> = sqlx::query_as(
            "SELECT actor_id,session_id,security_version FROM holotes.background_jobs WHERE id=$1 AND kind='apply_classification_rules'",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        let (actor, session, security_version) = binding.ok_or(Error::NotFound)?;
        // Lock user before session, matching role and credential mutations.
        // A joined FOR SHARE does not guarantee tuple-lock acquisition order.
        let user_allowed: Option<bool> = sqlx::query_scalar("SELECT active AND role IN ('administrator','editor') AND security_version=$2 FROM holotes.users WHERE id=$1 FOR SHARE")
            .bind(actor).bind(security_version).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let session_allowed: Option<bool> = sqlx::query_scalar("SELECT revoked_at IS NULL OR revocation_reason='logout' FROM holotes.sessions WHERE id=$1 AND user_id=$2 FOR SHARE")
            .bind(session).bind(actor).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let fenced: Option<String> = sqlx::query_scalar("SELECT rules_sha FROM holotes.background_jobs WHERE id=$1 AND kind='apply_classification_rules' AND status='running' AND lease_token=$2 AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp() FOR UPDATE")
            .bind(id).bind(token).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if fenced.as_deref() != Some(&rules_sha) {
            return Err(Error::Conflict);
        }
        let (_, _, current_sha, _) = config_snapshot(&mut tx).await?;
        if user_allowed != Some(true) || session_allowed != Some(true) || current_sha != rules_sha {
            let code = if user_allowed != Some(true) || session_allowed != Some(true) {
                "permission_revoked"
            } else {
                "conflict"
            };
            sqlx::query("UPDATE holotes.background_jobs SET status='failed',error_code=$3,finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=$1 AND lease_token=$2")
                .bind(id).bind(token).bind(code).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            tx.commit().await.map_err(|_| Error::Unavailable)?;
            return Ok(());
        }
        let (checked, deleted, changed): (i64,i64,i64) = sqlx::query_as("SELECT count(*)::bigint,count(*) FILTER (WHERE t.id IS NULL)::bigint,count(*) FILTER (WHERE t.id IS NOT NULL AND (COALESCE(c.version,0)<>j.classification_version OR (c.status IS NOT NULL AND c.status<>'unclassified') OR c.source IS NOT NULL))::bigint FROM holotes.classification_job_candidates j LEFT JOIN holotes.bank_transactions t ON t.id=j.transaction_id LEFT JOIN holotes.classifications c ON c.transaction_id=j.transaction_id WHERE j.job_id=$1")
            .bind(id).fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let mut written = 0_u64;
        for chunk in matched.chunks(500) {
            if std::time::Instant::now() >= attempt_deadline {
                return Err(Error::Unavailable);
            }
            let ids: Vec<i64> = chunk.iter().map(|m| m.value.id).collect();
            let versions: Vec<i64> = chunk.iter().map(|m| m.version).collect();
            let pnl: Vec<Option<bool>> = chunk.iter().map(|m| m.value.pnl).collect();
            let pnl_categories: Vec<Option<i64>> =
                chunk.iter().map(|m| m.value.pnl_category).collect();
            let cf: Vec<Option<bool>> = chunk.iter().map(|m| m.value.cf).collect();
            let cf_categories: Vec<Option<i64>> =
                chunk.iter().map(|m| m.value.cf_category).collect();
            let statuses: Vec<&str> = chunk.iter().map(|m| m.value.status).collect();
            let rule_ids: Vec<i64> = chunk.iter().map(|m| m.value.rule_id).collect();
            let rule_versions: Vec<i64> = chunk.iter().map(|m| m.value.rule_version).collect();
            let result = sqlx::query("WITH input AS (SELECT * FROM unnest($1::bigint[],$2::bigint[],$3::boolean[],$4::bigint[],$5::boolean[],$6::bigint[],$7::text[],$8::bigint[],$9::bigint[]) AS x(id,version,pnl,pnl_category,cf,cf_category,status,rule_id,rule_version)), eligible AS (SELECT x.* FROM input x JOIN holotes.bank_transactions t ON t.id=x.id LEFT JOIN holotes.classifications c ON c.transaction_id=x.id WHERE COALESCE(c.version,0)=x.version AND (c.status IS NULL OR c.status='unclassified') AND c.source IS NULL), applied AS (INSERT INTO holotes.classifications(transaction_id,pnl_include,pnl_category_id,cf_include,cf_category_id,status,source,applied_rule_id,applied_rule_version) SELECT id,pnl,pnl_category,cf,cf_category,status,'rule',rule_id,rule_version FROM eligible ON CONFLICT(transaction_id) DO UPDATE SET pnl_include=excluded.pnl_include,pnl_category_id=excluded.pnl_category_id,cf_include=excluded.cf_include,cf_category_id=excluded.cf_category_id,status=excluded.status,source='rule',applied_rule_id=excluded.applied_rule_id,applied_rule_version=excluded.applied_rule_version,version=holotes.classifications.version+1,updated_at=clock_timestamp() RETURNING transaction_id) INSERT INTO holotes.classification_rule_applications(transaction_id,rule_id,rule_version,actor_id) SELECT e.id,e.rule_id,e.rule_version,$10 FROM eligible e JOIN applied a ON a.transaction_id=e.id")
                .bind(ids).bind(versions).bind(pnl).bind(pnl_categories).bind(cf).bind(cf_categories).bind(statuses).bind(rule_ids).bind(rule_versions).bind(actor)
                .execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            written += result.rows_affected();
        }
        let matched_count = i64::try_from(written).map_err(|_| Error::Unavailable)?;
        let result = json!({"checked":checked,"matched":matched_count,"unmatched":checked-deleted-changed-matched_count,"skipped_deleted":deleted,"skipped_changed":changed});
        sqlx::query(
            "INSERT INTO holotes.audit_events(action,actor_id) VALUES ('rules_applied',$1)",
        )
        .bind(actor)
        .execute(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        let completed = sqlx::query("UPDATE holotes.background_jobs SET status='succeeded',result=$3,finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=$1 AND status='running' AND lease_token=$2 AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()")
            .bind(id).bind(token).bind(result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if completed.rows_affected() != 1 {
            return Err(Error::Conflict);
        }
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        tracing::info!(
            job_id = %id,
            compute_ms = writing.duration_since(computing).as_millis() as u64,
            write_ms = writing.elapsed().as_millis() as u64,
            "rule result committed"
        );
        Ok(())
    }

    /// Captures the candidate IDs and their classification versions in one
    /// PostgreSQL snapshot. Bank facts themselves are immutable; deleted facts
    /// remain represented by IDs without a foreign key.
    async fn snapshot_rule_job(&self, id: Uuid, token: Uuid) -> Result<RuleJobSnapshot, Error> {
        let mut tx = self.0.begin().await.map_err(|_| Error::Unavailable)?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        crate::worker_schema(&mut tx).await?;
        let prior: Option<(Option<String>, i32)> = sqlx::query_as("SELECT rules_sha,pg_backend_pid() FROM holotes.background_jobs WHERE id=$1 AND kind='apply_classification_rules' AND status='running' AND lease_token=$2 AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp() FOR UPDATE")
            .bind(id).bind(token).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let (prior, snapshot_pid) = prior.ok_or(Error::Conflict)?;
        let (rules_json, _, rules_sha, _) = config_snapshot(&mut tx).await?;
        if prior.as_ref().is_some_and(|sha| sha != &rules_sha) {
            return Err(Error::Conflict);
        }
        let inputs = snapshot_inputs(&rules_json)?;
        let rules = rules_json
            .as_array()
            .ok_or(Error::Unavailable)?
            .iter()
            .zip(inputs)
            .filter(|(_, input)| input.is_active)
            .map(|(row, input)| {
                MatchingRule::new(
                    row["id"].as_i64().ok_or(Error::Unavailable)?,
                    row["version"].as_i64().ok_or(Error::Unavailable)?,
                    input,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        let candidate_ids: Vec<i64> = if prior.is_none() {
            let rows = sqlx::query("SELECT t.id,COALESCE(c.version,0) AS version FROM holotes.bank_transactions t LEFT JOIN holotes.classifications c ON c.transaction_id=t.id WHERE (c.status IS NULL OR c.status='unclassified') AND c.source IS NULL ORDER BY t.id LIMIT 100001")
                .fetch_all(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            if rows.len() > 100_000 {
                return Err(Error::BankCapacity);
            }
            for chunk in rows.chunks(500) {
                let ids: Vec<i64> = chunk.iter().map(|r| r.get("id")).collect();
                let versions: Vec<i64> = chunk.iter().map(|r| r.get("version")).collect();
                sqlx::query("INSERT INTO holotes.classification_job_candidates(job_id,transaction_id,classification_version) SELECT $1,x.id,x.version FROM unnest($2::bigint[],$3::bigint[]) AS x(id,version)")
                    .bind(id).bind(ids).bind(versions).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            }
            let updated = sqlx::query("UPDATE holotes.background_jobs SET snapshot_at=clock_timestamp(),rules_sha=$3 WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND deadline_at>clock_timestamp()")
                .bind(id).bind(token).bind(&rules_sha).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            if updated.rows_affected() != 1 {
                return Err(Error::Conflict);
            }
            rows.iter().map(|r| r.get("id")).collect()
        } else {
            sqlx::query_scalar("SELECT transaction_id FROM holotes.classification_job_candidates WHERE job_id=$1 ORDER BY transaction_id")
                .bind(id).fetch_all(&mut *tx).await.map_err(|_| Error::Unavailable)?
        };
        // Bound memory independently of the number of fields within each fact.
        // This is the serialized source-field budget, not an RSS guarantee.
        let mut source_bytes = 0_i64;
        for chunk in candidate_ids.chunks(500) {
            let chunk_bytes: i64 = sqlx::query_scalar("SELECT COALESCE(sum(octet_length(t.source_fields::text)::bigint),0)::bigint FROM holotes.bank_transactions t WHERE t.id=ANY($1::bigint[])")
                .bind(chunk).fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
            source_bytes = source_bytes
                .checked_add(chunk_bytes)
                .ok_or(Error::BankCapacity)?;
            if source_bytes > 64 * 1024 * 1024 {
                return Err(Error::BankCapacity);
            }
        }
        let rows = sqlx::query("SELECT j.transaction_id,j.classification_version,t.amount_minor,t.source_fields FROM holotes.classification_job_candidates j JOIN holotes.bank_transactions t ON t.id=j.transaction_id WHERE j.job_id=$1 ORDER BY j.transaction_id")
            .bind(id).fetch_all(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let candidates = rows
            .into_iter()
            .map(|r| JobCandidate {
                id: r.get("transaction_id"),
                version: r.get("classification_version"),
                amount: r.get("amount_minor"),
                fields: r.get("source_fields"),
            })
            .collect();
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(RuleJobSnapshot {
            snapshot_pid,
            rules_sha,
            rules,
            candidates,
        })
    }

    pub async fn rule_job_status(
        &self,
        access: &Access<'_>,
        expected: holotes_application::identity::ExpectedSession,
        id: Uuid,
    ) -> Result<Value, Error> {
        // Derive the SQL access filter from the same policy used below.
        let allowed_roles: Vec<&str> = [Role::Administrator, Role::Editor, Role::Viewer]
            .into_iter()
            .filter(|role| Permission::EditData.allows(*role))
            .map(Role::name)
            .collect();
        let row = sqlx::query("SELECT u.id, u.login, u.role, u.active, u.locale, u.version,
                extract(epoch from u.created_at)::bigint AS created_at,
                extract(epoch from u.updated_at)::bigint AS updated_at, s.id AS session_id,
                CASE WHEN j.id IS NOT NULL THEN jsonb_build_object('id',j.id,'type',j.kind,'status',j.status,'attempts',j.attempts,'created_at',j.created_at,'started_at',j.started_at,'finished_at',j.finished_at,'result',j.result,'error_code',j.error_code) END AS job
            FROM holotes.sessions s JOIN holotes.users u ON u.id=s.user_id
            LEFT JOIN holotes.background_jobs j ON j.id=$3 AND j.kind='apply_classification_rules' AND u.id=$4 AND s.id=$5
                AND u.role=ANY($6) AND (j.actor_id=u.id OR u.role='administrator')
            WHERE s.token_hash=$1 AND u.active AND s.revoked_at IS NULL
                AND s.expires_at>statement_timestamp()
                AND s.last_seen_at+make_interval(secs => $2::bigint::double precision)>statement_timestamp()")
            .bind(access.token_hash).bind(access.idle).bind(id)
            .bind(expected.user_id).bind(expected.session_id).bind(&allowed_roles)
            .fetch_optional(&self.0).await.map_err(|_| Error::Unavailable)?
            .ok_or(Error::Unauthorized)?;
        let principal = Principal {
            user: user(&row),
            session_id: row.get("session_id"),
        };
        principal.user.require(Permission::EditData)?;
        expected.require_match(&principal)?;
        row.get::<Option<Value>, _>("job").ok_or(Error::NotFound)
    }

    /// Atomically claims at most one installation-wide job. Each attempt gets
    /// a fresh token; a worker must fence its final transaction against it.
    pub async fn claim_rule_job(&self) -> Result<Option<(Uuid, Uuid)>, Error> {
        Ok(self
            .claim_background_job()
            .await?
            .map(|(id, token, _)| (id, token)))
    }

    pub async fn claim_background_job(
        &self,
    ) -> Result<Option<(Uuid, Uuid, holotes_application::banking::BackgroundJobKind)>, Error> {
        let mut tx = self.0.begin().await.map_err(|_| Error::Unavailable)?;
        sqlx::query("SELECT pg_advisory_xact_lock(725619047115)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        crate::worker_schema(&mut tx).await?;
        sqlx::query("UPDATE holotes.background_jobs SET status='failed',error_code=CASE WHEN deadline_at<=clock_timestamp() THEN 'deadline' ELSE 'unavailable' END,finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE status IN ('queued','running') AND (deadline_at<=clock_timestamp() OR (status='running' AND lease_until<=clock_timestamp() AND attempts>=3))")
            .execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let running: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM holotes.background_jobs WHERE status='running' AND lease_until>clock_timestamp())")
            .fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if running {
            tx.commit().await.map_err(|_| Error::Unavailable)?;
            return Ok(None);
        }
        let job: Option<(Uuid, String)> = sqlx::query_as("SELECT id,kind FROM holotes.background_jobs WHERE status='queued' OR (status='running' AND lease_until<=clock_timestamp()) ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END,created_at,id LIMIT 1 FOR UPDATE")
            .fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let Some((id, kind)) = job else {
            tx.commit().await.map_err(|_| Error::Unavailable)?;
            return Ok(None);
        };
        let token = Uuid::new_v4();
        sqlx::query("UPDATE holotes.background_jobs SET status='running',attempts=attempts+1,lease_token=$2,lease_until=LEAST(deadline_at,clock_timestamp()+interval '2 minutes'),started_at=COALESCE(started_at,clock_timestamp()) WHERE id=$1")
            .bind(id).bind(token).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        let kind = match kind.as_str() {
            "apply_classification_rules" => {
                holotes_application::banking::BackgroundJobKind::ApplyClassificationRules
            }
            "clear_bank" => holotes_application::banking::BackgroundJobKind::ClearBank,
            _ => return Err(Error::Unavailable),
        };
        Ok(Some((id, token, kind)))
    }

    /// Persists admission independently of HTTP response delivery. This is not
    /// exposed by the router until the worker and recovery contract are ready.
    pub async fn enqueue_rule_job(
        &self,
        access: &Access<'_>,
        expected: holotes_application::identity::ExpectedSession,
        key: Uuid,
        parameters: Value,
    ) -> Result<Uuid, Error> {
        let hash = holotes_application::banking::sha256(
            &serde_json::to_vec(&(1, &parameters)).map_err(|_| Error::Invalid)?,
        );
        let mut tx = self.write().await?;
        let principal = Self::principal_on(&mut tx, access).await?;
        principal.user.require(Permission::EditData)?;
        expected.require_match(&principal)?;
        let actor = principal.user.id;
        sqlx::query("SELECT pg_advisory_xact_lock(725619047115)")
            .execute(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        let existing: Option<(Uuid, String)> = sqlx::query_as("SELECT id,request_hash FROM holotes.background_jobs WHERE actor_id=$1 AND kind='apply_classification_rules' AND idempotency_key=$2")
            .bind(actor).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((id, stored_hash)) = existing {
            return if stored_hash == hash {
                Ok(id)
            } else {
                Err(Error::Conflict)
            };
        }
        if parameters != json!({}) {
            return Err(Error::Invalid);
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
        sqlx::query("INSERT INTO holotes.background_jobs(id,kind,actor_id,session_id,security_version,idempotency_key,request_hash,parameter_version,parameters,status,deadline_at) SELECT $1,'apply_classification_rules',id,$2,security_version,$3,$4,1,$5,'queued',clock_timestamp()+interval '10 minutes' FROM holotes.users WHERE id=$6")
            .bind(id).bind(principal.session_id).bind(key).bind(hash).bind(parameters).bind(actor)
            .execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(id)
    }

    pub async fn export_rule_config(&self, access: &Access<'_>) -> Result<Value, Error> {
        let (mut tx, _) = self.bank_write(access, Permission::ReadData, true).await?;
        let (rules, categories, _, _) = config_snapshot(&mut tx).await?;
        let inputs = snapshot_inputs(&rules)?;
        let label = |id: Option<i64>, kind: &str| -> Result<String, Error> {
            id.map(|id| {
                categories
                    .iter()
                    .find(|c| c.id == id && c.report_kind == kind)
                    .map(|c| c.name.clone())
                    .ok_or(Error::Unavailable)
            })
            .transpose()
            .map(|name| name.unwrap_or_default())
        };
        let action = |value: Option<bool>| match value {
            Some(true) => "Включить",
            Some(false) => "Исключить",
            None => "Не определено",
        };
        let mut output = Vec::with_capacity(inputs.len());
        for rule in inputs {
            let pnl_category = label(rule.pnl_category_id, "pnl")?;
            let cf_category = label(rule.cf_category_id, "cash_flow")?;
            let lower = rule
                .amount_value_minor
                .as_deref()
                .map(str::parse::<i64>)
                .transpose()
                .map_err(|_| Error::Unavailable)?;
            let upper = rule
                .amount_value_to_minor
                .as_deref()
                .map(str::parse::<i64>)
                .transpose()
                .map_err(|_| Error::Unavailable)?;
            output.push(json!({"name":rule.name,"priority":rule.priority,"is_active":rule.is_active,
                "direction_filter":rule.direction_filter,"match_field":rule.match_field,"match_type":rule.match_type,"match_value":rule.match_value,
                "amount_operator":rule.amount_operator,"amount_value_kopecks":lower,"amount_value_to_kopecks":upper,
                "pnl_action":action(rule.pnl_include),"pnl_category":pnl_category,"cf_action":action(rule.cf_include),"cf_category":cf_category}));
        }
        let exported_at: String = sqlx::query_scalar(
            "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(json!({"schema_version":2,"exported_at":exported_at,"rules":output}))
    }

    pub async fn preview_rule_config(
        &self,
        access: &Access<'_>,
        config: holotes_application::rules::LegacyRuleConfig,
        source_sha: &str,
    ) -> Result<Value, Error> {
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        let (rules, categories, rules_sha, categories_sha) = config_snapshot(&mut tx).await?;
        let pnl = categories
            .iter()
            .filter(|c| c.report_kind == "pnl")
            .map(|c| (c.id, c.name.clone()))
            .collect::<Vec<_>>();
        let cf = categories
            .iter()
            .filter(|c| c.report_kind == "cash_flow")
            .map(|c| (c.id, c.name.clone()))
            .collect::<Vec<_>>();
        let (resolved, duplicates_in_file) =
            holotes_application::rules::prepare_legacy_rules(&config, &pnl, &cf)?;
        #[cfg(feature = "baseline-x100")]
        crate::baseline::validated();
        let existing = snapshot_inputs(&rules)?
            .iter()
            .map(|r| fingerprint_for_input(r, &categories))
            .collect::<Result<std::collections::HashSet<_>, _>>()?;
        let duplicates_in_database = resolved
            .iter()
            .map(|r| fingerprint_for_input(r, &categories))
            .collect::<Result<Vec<_>, _>>()?
            .iter()
            .filter(|fingerprint| existing.contains(*fingerprint))
            .count();
        let preview_id = Uuid::new_v4();
        let inserted = sqlx::query("INSERT INTO holotes.rule_config_previews(id,actor_id,original_sha,ruleset_sha,categories_sha,resolved_rules,received,duplicates_in_file) SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE (SELECT count(*) FROM holotes.rule_config_previews WHERE actor_id=$2 AND expires_at>clock_timestamp())<50")
            .bind(preview_id).bind(actor).bind(source_sha).bind(&rules_sha).bind(&categories_sha)
            .bind(serde_json::to_value(&resolved).map_err(|_| Error::Invalid)?)
            .bind(i32::try_from(config.rules.len()).map_err(|_| Error::Invalid)?)
            .bind(i32::try_from(duplicates_in_file).map_err(|_| Error::Invalid)?)
            .execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if inserted.rows_affected() != 1 {
            return Err(Error::BankCapacity);
        }
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(
            json!({"id":preview_id,"sha256":source_sha,"received":config.rules.len(),"valid_unique":resolved.len(),"duplicates_in_file":duplicates_in_file,"duplicates_in_database":duplicates_in_database}),
        )
    }

    pub async fn confirm_rule_config(
        &self,
        access: &Access<'_>,
        preview_id: Uuid,
        mode: &str,
        key: Uuid,
    ) -> Result<Value, Error> {
        let permission = match mode {
            "merge" => Permission::EditData,
            "replace" => Permission::AdministerFinancialData,
            _ => return Err(Error::Invalid),
        };
        let (mut tx, actor) = self.bank_write(access, permission, true).await?;
        let hash = holotes_application::banking::sha256(
            &serde_json::to_vec(&(preview_id, mode)).map_err(|_| Error::Invalid)?,
        );
        let receipt: Option<(String, Value)> = sqlx::query_as("SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation='import_rules' AND idempotency_key=$2")
            .bind(actor).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((stored, result)) = receipt {
            return if stored == hash {
                Ok(result)
            } else {
                Err(Error::Conflict)
            };
        }
        let preview = sqlx::query("SELECT ruleset_sha,categories_sha,resolved_rules,received,duplicates_in_file FROM holotes.rule_config_previews WHERE id=$1 AND actor_id=$2 AND expires_at>clock_timestamp()")
            .bind(preview_id).bind(actor).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?.ok_or(Error::NotFound)?;
        let (existing, categories, rules_sha, categories_sha) = config_snapshot(&mut tx).await?;
        if preview.get::<String, _>("ruleset_sha") != rules_sha
            || preview.get::<String, _>("categories_sha") != categories_sha
        {
            return Err(Error::Conflict);
        }
        let incoming: Vec<RuleInput> = serde_json::from_value(preview.get("resolved_rules"))
            .map_err(|_| Error::Unavailable)?;
        let previous = snapshot_inputs(&existing)?;
        let mut fingerprints = if mode == "merge" {
            previous
                .iter()
                .map(|r| fingerprint_for_input(r, &categories))
                .collect::<Result<std::collections::HashSet<_>, _>>()?
        } else {
            std::collections::HashSet::new()
        };
        let mut unique = Vec::new();
        let mut skipped = usize::try_from(preview.get::<i32, _>("duplicates_in_file"))
            .map_err(|_| Error::Unavailable)?;
        for rule in incoming {
            rule.validate()?;
            if fingerprints.insert(fingerprint_for_input(&rule, &categories)?) {
                unique.push(rule);
            } else {
                skipped += 1;
            }
        }
        if (if mode == "merge" { previous.len() } else { 0 }) + unique.len() > 1000 {
            return Err(Error::BankCapacity);
        }
        #[cfg(feature = "baseline-x100")]
        crate::baseline::validated();
        let deleted = if mode == "replace" {
            sqlx::query("DELETE FROM holotes.classification_rules")
                .execute(&mut *tx)
                .await
                .map_err(|_| Error::Unavailable)?
                .rows_affected()
        } else {
            0
        };
        for chunk in unique.chunks(100) {
            let names: Vec<&str> = chunk.iter().map(|r| r.name.as_str()).collect();
            let priorities: Vec<i64> = chunk.iter().map(|r| r.priority).collect();
            let active: Vec<bool> = chunk.iter().map(|r| r.is_active).collect();
            let directions: Vec<&str> = chunk.iter().map(|r| r.direction_filter.as_str()).collect();
            let fields: Vec<&str> = chunk.iter().map(|r| r.match_field.as_str()).collect();
            let comparisons: Vec<&str> = chunk.iter().map(|r| r.match_type.as_str()).collect();
            let values: Vec<&str> = chunk.iter().map(|r| r.match_value.as_str()).collect();
            let operators: Vec<&str> = chunk.iter().map(|r| r.amount_operator.as_str()).collect();
            let lower: Vec<Option<i64>> = chunk
                .iter()
                .map(|r| r.amount_value_minor.as_deref().map(str::parse).transpose())
                .collect::<Result<_, _>>()
                .map_err(|_| Error::Invalid)?;
            let upper: Vec<Option<i64>> = chunk
                .iter()
                .map(|r| {
                    r.amount_value_to_minor
                        .as_deref()
                        .map(str::parse)
                        .transpose()
                })
                .collect::<Result<_, _>>()
                .map_err(|_| Error::Invalid)?;
            let pnl: Vec<Option<bool>> = chunk.iter().map(|r| r.pnl_include).collect();
            let pnl_categories: Vec<Option<i64>> =
                chunk.iter().map(|r| r.pnl_category_id).collect();
            let cf: Vec<Option<bool>> = chunk.iter().map(|r| r.cf_include).collect();
            let cf_categories: Vec<Option<i64>> = chunk.iter().map(|r| r.cf_category_id).collect();
            sqlx::query("INSERT INTO holotes.classification_rules(name,priority,is_active,direction_filter,match_field,match_type,match_value,amount_operator,amount_value_minor,amount_value_to_minor,pnl_include,pnl_category_id,cf_include,cf_category_id) SELECT x.name,x.priority,x.active,x.direction,x.field,x.comparison,x.value,x.operator,x.lower_amount,x.upper_amount,x.pnl,x.pnl_category,x.cf,x.cf_category FROM unnest($1::text[],$2::bigint[],$3::boolean[],$4::text[],$5::text[],$6::text[],$7::text[],$8::text[],$9::bigint[],$10::bigint[],$11::boolean[],$12::bigint[],$13::boolean[],$14::bigint[]) WITH ORDINALITY AS x(name,priority,active,direction,field,comparison,value,operator,lower_amount,upper_amount,pnl,pnl_category,cf,cf_category,ord) ORDER BY x.ord")
                .bind(names).bind(priorities).bind(active).bind(directions).bind(fields).bind(comparisons).bind(values).bind(operators).bind(lower).bind(upper).bind(pnl).bind(pnl_categories).bind(cf).bind(cf_categories)
                .execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        }
        let result = json!({"mode":mode,"received":preview.get::<i32,_>("received"),"inserted":unique.len(),"skipped_duplicates":skipped,"deleted_existing":deleted});
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id) VALUES ('rules_imported',$1,$2)").bind(actor).bind(access.request).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'import_rules',$2,$3,$4)").bind(actor).bind(key).bind(hash).bind(&result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }

    pub async fn apply_rules(
        &self,
        access: &Access<'_>,
        key: Uuid,
        permit: tokio::sync::OwnedSemaphorePermit,
    ) -> Result<Value, Error> {
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        let hash = holotes_application::banking::sha256(b"apply_rules:v1");
        let receipt: Option<(String, Value)> = sqlx::query_as("SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation='apply_rules' AND idempotency_key=$2")
            .bind(actor).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((stored, result)) = receipt {
            return if stored == hash {
                Ok(result)
            } else {
                Err(Error::Conflict)
            };
        }
        let rules = sqlx::query("SELECT id,version,name,priority,is_active,direction_filter,match_field,match_type,match_value,amount_operator,amount_value_minor::text AS amount_value_minor,amount_value_to_minor::text AS amount_value_to_minor,pnl_include,pnl_category_id,cf_include,cf_category_id FROM holotes.classification_rules WHERE is_active ORDER BY priority DESC,id ASC LIMIT 1000")
            .fetch_all(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let rules: Vec<MatchingRule> = rules
            .iter()
            .map(|r| {
                MatchingRule::new(
                    r.get("id"),
                    r.get("version"),
                    RuleInput {
                        name: r.get("name"),
                        priority: r.get("priority"),
                        is_active: r.get("is_active"),
                        direction_filter: r.get("direction_filter"),
                        match_field: r.get("match_field"),
                        match_type: r.get("match_type"),
                        match_value: r.get("match_value"),
                        amount_operator: r.get("amount_operator"),
                        amount_value_minor: r.get("amount_value_minor"),
                        amount_value_to_minor: r.get("amount_value_to_minor"),
                        pnl_include: r.get("pnl_include"),
                        pnl_category_id: r.get("pnl_category_id"),
                        cf_include: r.get("cf_include"),
                        cf_category_id: r.get("cf_category_id"),
                    },
                )
            })
            .collect::<Result<_, _>>()?;
        let candidates = sqlx::query("SELECT t.id,t.amount_minor,t.source_fields FROM holotes.bank_transactions t LEFT JOIN holotes.classifications c ON c.transaction_id=t.id WHERE (c.status IS NULL OR c.status='unclassified') AND c.source IS NULL ORDER BY t.posted_at ASC,t.id ASC LIMIT 100001")
            .fetch_all(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if candidates.len() > 100_000 {
            return Err(Error::BankCapacity);
        }
        let candidates: Vec<Candidate> = candidates
            .into_iter()
            .map(|r| Candidate {
                id: r.get("id"),
                amount: r.get("amount_minor"),
                fields: r.get("source_fields"),
            })
            .collect();
        let checked = candidates.len();
        let matched = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let mut matched = Vec::new();
            for candidate in candidates {
                let field = |name| {
                    candidate
                        .fields
                        .get(name)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                };
                let transaction = TransactionText {
                    direction: field("direction"),
                    counterparty_name: field("counterparty_name"),
                    counterparty_inn: field("counterparty_inn"),
                    bank_category: field("bank_category"),
                    description: field("description"),
                    payment_purpose: field("payment_purpose"),
                    mcc: field("mcc"),
                    tax_code: field("tax_code"),
                    amount_minor: candidate.amount,
                };
                if let Some(rule) = rules.iter().find(|rule| rule.matches(&transaction)) {
                    matched.push(Matched {
                        id: candidate.id,
                        rule_id: rule.id,
                        rule_version: rule.version,
                        pnl: rule.input.pnl_include,
                        pnl_category: rule.input.pnl_category_id,
                        cf: rule.input.cf_include,
                        cf_category: rule.input.cf_category_id,
                        status: if rule.input.pnl_include.is_some()
                            && rule.input.cf_include.is_some()
                        {
                            "classified"
                        } else {
                            "partial"
                        },
                    });
                }
            }
            matched
        })
        .await
        .map_err(|_| Error::Unavailable)?;
        for chunk in matched.chunks(500) {
            let ids: Vec<i64> = chunk.iter().map(|v| v.id).collect();
            let pnl: Vec<Option<bool>> = chunk.iter().map(|v| v.pnl).collect();
            let pnl_categories: Vec<Option<i64>> = chunk.iter().map(|v| v.pnl_category).collect();
            let cf: Vec<Option<bool>> = chunk.iter().map(|v| v.cf).collect();
            let cf_categories: Vec<Option<i64>> = chunk.iter().map(|v| v.cf_category).collect();
            let statuses: Vec<&str> = chunk.iter().map(|v| v.status).collect();
            let rule_ids: Vec<i64> = chunk.iter().map(|v| v.rule_id).collect();
            let rule_versions: Vec<i64> = chunk.iter().map(|v| v.rule_version).collect();
            sqlx::query("WITH applied AS (INSERT INTO holotes.classifications(transaction_id,pnl_include,pnl_category_id,cf_include,cf_category_id,status,source,applied_rule_id,applied_rule_version) SELECT x.id,x.pnl,x.pnl_category,x.cf,x.cf_category,x.status,'rule',x.rule_id,x.rule_version FROM unnest($1::bigint[],$2::boolean[],$3::bigint[],$4::boolean[],$5::bigint[],$6::text[],$7::bigint[],$8::bigint[]) AS x(id,pnl,pnl_category,cf,cf_category,status,rule_id,rule_version) ON CONFLICT(transaction_id) DO UPDATE SET pnl_include=excluded.pnl_include,pnl_category_id=excluded.pnl_category_id,cf_include=excluded.cf_include,cf_category_id=excluded.cf_category_id,status=excluded.status,source='rule',applied_rule_id=excluded.applied_rule_id,applied_rule_version=excluded.applied_rule_version,version=holotes.classifications.version+1,updated_at=clock_timestamp() RETURNING transaction_id) INSERT INTO holotes.classification_rule_applications(transaction_id,rule_id,rule_version,actor_id,request_id) SELECT x.id,x.rule_id,x.rule_version,$9,$10 FROM unnest($1::bigint[],$7::bigint[],$8::bigint[]) AS x(id,rule_id,rule_version) JOIN applied a ON a.transaction_id=x.id")
                .bind(ids).bind(pnl).bind(pnl_categories).bind(cf).bind(cf_categories).bind(statuses).bind(rule_ids).bind(rule_versions).bind(actor).bind(access.request).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        }
        let result =
            json!({"checked":checked,"matched":matched.len(),"unmatched":checked-matched.len()});
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id) VALUES ('rules_applied',$1,$2)")
            .bind(actor).bind(access.request).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'apply_rules',$2,$3,$4)")
            .bind(actor).bind(key).bind(hash).bind(&result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }

    pub async fn delete_rule(
        &self,
        access: &Access<'_>,
        id: i64,
        version: i64,
        key: Uuid,
    ) -> Result<Value, Error> {
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        let hash = holotes_application::banking::sha256(
            &serde_json::to_vec(&(id, version)).map_err(|_| Error::Invalid)?,
        );
        let receipt: Option<(String, Value)> = sqlx::query_as("SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation='delete_rule' AND idempotency_key=$2")
            .bind(actor).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((stored, result)) = receipt {
            return if stored == hash {
                Ok(result)
            } else {
                Err(Error::Conflict)
            };
        }
        if id <= 0 || version <= 0 {
            return Err(Error::Invalid);
        }
        let deleted =
            sqlx::query("DELETE FROM holotes.classification_rules WHERE id=$1 AND version=$2")
                .bind(id)
                .bind(version)
                .execute(&mut *tx)
                .await
                .map_err(|_| Error::Unavailable)?;
        if deleted.rows_affected() != 1 {
            return Err(Error::Conflict);
        }
        let result = json!({"id":id.to_string()});
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id) VALUES ('rule_deleted',$1,$2)")
            .bind(actor).bind(access.request).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'delete_rule',$2,$3,$4)")
            .bind(actor).bind(key).bind(hash).bind(&result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }

    pub async fn list_rules(&self, access: &Access<'_>) -> Result<Vec<Value>, Error> {
        let (mut tx, _) = self.bank_write(access, Permission::ReadData, false).await?;
        let rows = sqlx::query("SELECT id::text AS id, name, priority, is_active, direction_filter, match_field, match_type, match_value, amount_operator, amount_value_minor::text AS amount_value_minor, amount_value_to_minor::text AS amount_value_to_minor, pnl_include, pnl_category_id, cf_include, cf_category_id, version FROM holotes.classification_rules ORDER BY priority DESC, id ASC LIMIT 1000")
            .fetch_all(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let result = rows.iter().map(|r| json!({
            "id":r.get::<String,_>("id"), "name":r.get::<String,_>("name"),
            "priority":r.get::<i64,_>("priority"), "is_active":r.get::<bool,_>("is_active"),
            "direction_filter":r.get::<String,_>("direction_filter"), "match_field":r.get::<String,_>("match_field"),
            "match_type":r.get::<String,_>("match_type"), "match_value":r.get::<String,_>("match_value"),
            "amount_operator":r.get::<String,_>("amount_operator"),
            "amount_value_minor":r.get::<Option<String>,_>("amount_value_minor"),
            "amount_value_to_minor":r.get::<Option<String>,_>("amount_value_to_minor"),
            "pnl_include":r.get::<Option<bool>,_>("pnl_include"), "pnl_category_id":r.get::<Option<i64>,_>("pnl_category_id"),
            "cf_include":r.get::<Option<bool>,_>("cf_include"), "cf_category_id":r.get::<Option<i64>,_>("cf_category_id"),
            "version":r.get::<i64,_>("version")
        })).collect();
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }

    pub async fn save_rule(
        &self,
        access: &Access<'_>,
        id: Option<i64>,
        version: Option<i64>,
        input: &RuleInput,
        key: Uuid,
    ) -> Result<Value, Error> {
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        let operation = if id.is_some() {
            "update_rule"
        } else {
            "create_rule"
        };
        let hash = holotes_application::banking::sha256(
            &serde_json::to_vec(&(id, version, input)).map_err(|_| Error::Invalid)?,
        );
        let receipt: Option<(String, Value)> = sqlx::query_as("SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation=$2 AND idempotency_key=$3")
            .bind(actor).bind(operation).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((stored, result)) = receipt {
            return if stored == hash {
                Ok(result)
            } else {
                Err(Error::Conflict)
            };
        }
        input.validate()?;
        if id.is_some_and(|v| v <= 0)
            || id.is_some() != version.is_some()
            || version.is_some_and(|v| v <= 0)
        {
            return Err(Error::Invalid);
        }
        let valid: bool = sqlx::query_scalar("SELECT ($1::bigint IS NULL OR EXISTS (SELECT 1 FROM holotes.categories WHERE id=$1 AND report_kind='pnl')) AND ($2::bigint IS NULL OR EXISTS (SELECT 1 FROM holotes.categories WHERE id=$2 AND report_kind='cash_flow'))")
            .bind(input.pnl_category_id).bind(input.cf_category_id).fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if !valid {
            return Err(Error::Invalid);
        }
        let lower = input
            .amount_value_minor
            .as_ref()
            .map(|v| v.parse::<i64>())
            .transpose()
            .map_err(|_| Error::Invalid)?;
        let upper = input
            .amount_value_to_minor
            .as_ref()
            .map(|v| v.parse::<i64>())
            .transpose()
            .map_err(|_| Error::Invalid)?;
        let sql = if id.is_some() {
            "UPDATE holotes.classification_rules SET name=$1,priority=$2,is_active=$3,direction_filter=$4,match_field=$5,match_type=$6,match_value=$7,amount_operator=$8,amount_value_minor=$9,amount_value_to_minor=$10,pnl_include=$11,pnl_category_id=$12,cf_include=$13,cf_category_id=$14,version=version+1,updated_at=clock_timestamp() WHERE id=$15 AND version=$16 RETURNING id,version"
        } else {
            "INSERT INTO holotes.classification_rules(name,priority,is_active,direction_filter,match_field,match_type,match_value,amount_operator,amount_value_minor,amount_value_to_minor,pnl_include,pnl_category_id,cf_include,cf_category_id) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 WHERE (SELECT count(*) FROM holotes.classification_rules)<1000 RETURNING id,version"
        };
        let mut query = sqlx::query(sql)
            .bind(input.name.trim())
            .bind(input.priority)
            .bind(input.is_active)
            .bind(&input.direction_filter)
            .bind(&input.match_field)
            .bind(&input.match_type)
            .bind(input.match_value.trim())
            .bind(&input.amount_operator)
            .bind(lower)
            .bind(upper)
            .bind(input.pnl_include)
            .bind(input.pnl_category_id)
            .bind(input.cf_include)
            .bind(input.cf_category_id);
        if let Some(id) = id {
            query = query.bind(id).bind(version);
        }
        let row = query
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?
            .ok_or(Error::Conflict)?;
        let result =
            json!({"id":row.get::<i64,_>("id").to_string(),"version":row.get::<i64,_>("version")});
        let action = if id.is_some() {
            "rule_changed"
        } else {
            "rule_created"
        };
        sqlx::query(
            "INSERT INTO holotes.audit_events(action,actor_id,request_id) VALUES ($1,$2,$3)",
        )
        .bind(action)
        .bind(actor)
        .bind(access.request)
        .execute(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,$2,$3,$4,$5)")
            .bind(actor).bind(operation).bind(key).bind(hash).bind(&result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }
}
