// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::identity::{Access, IdentityStore};
use holotes_application::{
    classification::ManualClassification,
    identity::{Error, Permission},
};
use holotes_domain::classification::{Classification, ReportDecision};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

#[derive(Serialize, serde::Deserialize)]
pub struct Category {
    id: i64,
    report_kind: String,
    builtin_code: Option<String>,
    custom_name: Option<String>,
}

pub struct QueueFilters<'a> {
    pub page: i64,
    pub size: i64,
    pub pending_only: bool,
    pub start: Option<&'a str>,
    pub end: Option<&'a str>,
    pub direction: Option<&'a str>,
}

impl IdentityStore {
    pub async fn create_category(
        &self,
        access: &Access<'_>,
        kind: &str,
        name: &str,
        key: Uuid,
    ) -> Result<Category, Error> {
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        let hash = holotes_application::banking::sha256(
            &serde_json::to_vec(&(kind, name)).map_err(|_| Error::Invalid)?,
        );
        let existing: Option<(String, Value)> = sqlx::query_as(
            "SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation='create_category' AND idempotency_key=$2",
        ).bind(actor).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((stored, result)) = existing {
            return if stored == hash {
                serde_json::from_value(result).map_err(|_| Error::Unavailable)
            } else {
                Err(Error::Conflict)
            };
        }
        if !matches!(kind, "pnl" | "cash_flow")
            || name.trim().is_empty()
            || name.chars().count() > 200
            || name.chars().any(char::is_control)
        {
            return Err(Error::Invalid);
        }
        let row = sqlx::query("INSERT INTO holotes.categories(report_kind,custom_name) VALUES ($1,$2) RETURNING id,report_kind,builtin_code,custom_name")
            .bind(kind).bind(name).fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let result = Category {
            id: row.get("id"),
            report_kind: row.get("report_kind"),
            builtin_code: row.get("builtin_code"),
            custom_name: row.get("custom_name"),
        };
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id) VALUES ('category_created',$1,$2)")
            .bind(actor).bind(access.request).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'create_category',$2,$3,$4)")
            .bind(actor).bind(key).bind(hash).bind(serde_json::to_value(&result).map_err(|_| Error::Unavailable)?)
            .execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }

    pub async fn classification_queue(
        &self,
        access: &Access<'_>,
        filters: QueueFilters<'_>,
    ) -> Result<Value, Error> {
        let QueueFilters {
            page,
            size,
            pending_only,
            start,
            end,
            direction,
        } = filters;
        let offset = crate::banking::Page { index: page, size }.offset()?;
        if start.is_some_and(|date| holotes_application::banking::business_date(date).is_none())
            || end.is_some_and(|date| holotes_application::banking::business_date(date).is_none())
            || start.zip(end).is_some_and(|(start, end)| start > end)
            || direction.is_some_and(|value| !matches!(value, "income" | "expense"))
        {
            return Err(Error::Invalid);
        }
        let (mut tx, _) = self.bank_write(access, Permission::ReadData, true).await?;
        let pending = "(c.pnl_include IS NULL OR (c.pnl_include AND c.pnl_category_id IS NULL) OR c.cf_include IS NULL OR (c.cf_include AND c.cf_category_id IS NULL))";
        let scope = "($1::text IS NULL OR t.posted_at >= $1::date) AND ($2::text IS NULL OR t.posted_at < $2::date + interval '1 day') AND ($3::text IS NULL OR ($3='income' AND t.signed_amount_minor>0) OR ($3='expense' AND t.signed_amount_minor<0))";
        let sql = format!("SELECT count(*)::text AS count,
            coalesce(sum(CASE WHEN t.signed_amount_minor > 0 THEN t.signed_amount_minor ELSE 0 END),0)::text AS inflow,
            coalesce(-sum(CASE WHEN t.signed_amount_minor < 0 THEN t.signed_amount_minor ELSE 0 END),0)::text AS outflow,
            coalesce(sum(t.signed_amount_minor),0)::text AS net
            FROM holotes.bank_transactions t LEFT JOIN holotes.classifications c ON c.transaction_id=t.id WHERE {scope} AND {pending}");
        let summary = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(start)
            .bind(end)
            .bind(direction)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        let metrics = json!({"count":summary.get::<String,_>("count"),"inflow":summary.get::<String,_>("inflow"),
            "outflow":summary.get::<String,_>("outflow"),"net":summary.get::<String,_>("net"),"currency":"RUB"});
        let sql = format!("SELECT t.id,t.posted_at::text AS posted_at,t.signed_amount_minor::text AS amount,
            t.source_fields,c.pnl_include,c.pnl_category_id,c.cf_include,c.cf_category_id,
            c.applied_rule_id::text AS applied_rule_id,c.applied_rule_version,
            coalesce(c.comment,'') AS comment,c.source,coalesce(c.status,'unclassified') AS status,
            coalesce(c.version,0) AS version
            FROM holotes.bank_transactions t LEFT JOIN holotes.classifications c ON c.transaction_id=t.id
            WHERE {scope} AND (NOT $4 OR {pending}) ORDER BY t.posted_at DESC,t.id DESC LIMIT $5 OFFSET $6");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(start)
            .bind(end)
            .bind(direction)
            .bind(pending_only)
            .bind(size)
            .bind(offset)
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| Error::Unavailable)?;
        let items: Vec<Value> = rows.iter().map(|r| json!({
            "id":r.get::<i64,_>("id").to_string(),"posted_at":r.get::<String,_>("posted_at"),
            "amount":{"minor_units":r.get::<String,_>("amount"),"currency":"RUB"},
            "source_fields":r.get::<Value,_>("source_fields"),"pnl_include":r.get::<Option<bool>,_>("pnl_include"),
            "pnl_category_id":r.get::<Option<i64>,_>("pnl_category_id"),
            "cf_include":r.get::<Option<bool>,_>("cf_include"),"cf_category_id":r.get::<Option<i64>,_>("cf_category_id"),
            "comment":r.get::<String,_>("comment"),"source":r.get::<Option<String>,_>("source"),
            "applied_rule_id":r.get::<Option<String>,_>("applied_rule_id"),
            "applied_rule_version":r.get::<Option<i64>,_>("applied_rule_version"),
            "status":r.get::<String,_>("status"),"version":r.get::<i64,_>("version")
        })).collect();
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(json!({"metrics":metrics,"items":items,"page":page,"size":size}))
    }

    pub async fn categories(&self, access: &Access<'_>) -> Result<Vec<Category>, Error> {
        let (mut tx, _) = self.bank_write(access, Permission::ReadData, false).await?;
        let rows = sqlx::query(
            "SELECT id,report_kind,builtin_code,custom_name FROM holotes.categories ORDER BY id",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        let result = rows
            .iter()
            .map(|row| Category {
                id: row.get("id"),
                report_kind: row.get("report_kind"),
                builtin_code: row.get("builtin_code"),
                custom_name: row.get("custom_name"),
            })
            .collect();
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }

    pub async fn save_classification(
        &self,
        access: &Access<'_>,
        id: i64,
        input: &ManualClassification,
        key: Uuid,
    ) -> Result<Value, Error> {
        let (mut tx, actor) = self.bank_write(access, Permission::EditData, true).await?;
        let payload = serde_json::to_vec(&(id, input)).map_err(|_| Error::Invalid)?;
        let hash = holotes_application::banking::sha256(&payload);
        let receipt: Option<(String, Value)> = sqlx::query_as(
            "SELECT request_hash,result FROM holotes.command_receipts WHERE actor_id=$1 AND operation='save_classification' AND idempotency_key=$2",
        ).bind(actor).bind(key).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if let Some((stored, result)) = receipt {
            return if stored == hash {
                Ok(result)
            } else {
                Err(Error::Conflict)
            };
        }
        input.validate(id)?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM holotes.bank_transactions WHERE id=$1)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| Error::Unavailable)?;
        if !exists {
            return Err(Error::NotFound);
        }
        let valid: bool = sqlx::query_scalar("SELECT
            ($1::bigint IS NULL OR EXISTS (SELECT 1 FROM holotes.categories WHERE id=$1 AND report_kind='pnl'))
            AND ($2::bigint IS NULL OR EXISTS (SELECT 1 FROM holotes.categories WHERE id=$2 AND report_kind='cash_flow'))")
            .bind(input.pnl_category_id).bind(input.cf_category_id)
            .fetch_one(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        if !valid {
            return Err(Error::Invalid);
        }
        let classification = Classification {
            pnl: ReportDecision::from_legacy(input.pnl_include, input.pnl_category_id.is_some()),
            cash_flow: ReportDecision::from_legacy(
                input.cf_include,
                input.cf_category_id.is_some(),
            ),
        };
        let status = classification.legacy_status();
        let source = (status != "unclassified").then_some("manual");
        let version: Option<i64> = sqlx::query_scalar("INSERT INTO holotes.classifications
            (transaction_id,pnl_include,pnl_category_id,cf_include,cf_category_id,comment,source,status)
            SELECT $1,$2,$3,$4,$5,$6,$9,$7 WHERE $8=0 OR EXISTS (SELECT 1 FROM holotes.classifications WHERE transaction_id=$1)
            ON CONFLICT (transaction_id) DO UPDATE SET
              pnl_include=$2,pnl_category_id=$3,cf_include=$4,cf_category_id=$5,
              comment=$6,source=$9,status=$7,applied_rule_id=NULL,applied_rule_version=NULL,version=holotes.classifications.version+1,updated_at=clock_timestamp()
            WHERE holotes.classifications.version=$8 RETURNING version")
            .bind(id).bind(input.pnl_include).bind(input.pnl_category_id)
            .bind(input.cf_include).bind(input.cf_category_id).bind(&input.comment)
            .bind(status).bind(input.version).bind(source).fetch_optional(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let version = version.ok_or(Error::ClassificationConflict)?;
        sqlx::query("INSERT INTO holotes.audit_events(action,actor_id,request_id,bank_transaction_id) VALUES ('classification_changed',$1,$2,$3)")
            .bind(actor).bind(access.request).bind(id).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        let result = json!({"transaction_id": id.to_string(), "version": version});
        sqlx::query("INSERT INTO holotes.command_receipts(actor_id,operation,idempotency_key,request_hash,result) VALUES ($1,'save_classification',$2,$3,$4)")
            .bind(actor).bind(key).bind(hash).bind(&result).execute(&mut *tx).await.map_err(|_| Error::Unavailable)?;
        tx.commit().await.map_err(|_| Error::Unavailable)?;
        Ok(result)
    }
}
