// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use holotes_application::identity::{
    AuditEvent, Credentials, Error, Principal, Session, SessionPolicy, User,
};
use holotes_domain::identity::Role;
use sqlx::{PgConnection, PgPool, Postgres, Row, Transaction, postgres::PgRow};
use uuid::Uuid;

// Only fixed projection and assignment fragments are interpolated. All values are bound.
const USER_FIELDS: &str = "id, login, role, active, locale, version, extract(epoch from created_at)::bigint AS created_at, extract(epoch from updated_at)::bigint AS updated_at";

#[derive(Clone)]
pub struct IdentityStore(pub PgPool);

type Result<T> = std::result::Result<T, Error>;

fn database(error: sqlx::Error) -> Error {
    if error
        .as_database_error()
        .is_some_and(|db| db.is_unique_violation())
    {
        Error::Conflict
    } else {
        Error::Unavailable
    }
}

pub(crate) fn user(row: &PgRow) -> User {
    User {
        id: row.get("id"),
        login: row.get("login"),
        role: row.get("role"),
        active: row.get("active"),
        locale: row.get("locale"),
        version: row.get("version"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

async fn event(
    conn: &mut PgConnection,
    action: &str,
    actor: Option<Uuid>,
    target: Option<Uuid>,
    request: Option<&str>,
) -> Result<()> {
    sqlx::query("INSERT INTO holotes.audit_events (action, actor_id, target_id, request_id) VALUES ($1,$2,$3,$4)")
        .bind(action).bind(actor).bind(target).bind(request).execute(conn).await.map_err(database)?;
    Ok(())
}

async fn insert_user(conn: &mut PgConnection, login: &str, hash: &str, role: Role) -> Result<User> {
    let query = format!(
        "INSERT INTO holotes.users (id,login,password_hash,role) VALUES ($1,$2,$3,$4) RETURNING {USER_FIELDS}"
    );
    let row = sqlx::query(sqlx::AssertSqlSafe(query))
        .bind(Uuid::new_v4())
        .bind(login)
        .bind(hash)
        .bind(role.name())
        .fetch_one(conn)
        .await
        .map_err(database)?;
    Ok(user(&row))
}

async fn revoke_all(conn: &mut PgConnection, user: Uuid) -> Result<()> {
    sqlx::query("UPDATE holotes.sessions SET revoked_at=clock_timestamp(), revocation_reason='security' WHERE user_id=$1 AND revoked_at IS NULL")
        .bind(user).execute(conn).await.map_err(database)?;
    Ok(())
}

pub struct Access<'a> {
    pub token_hash: &'a [u8],
    pub idle: i64,
    pub request: Option<&'a str>,
}

pub enum UserChange<'a> {
    Role(Role),
    Active(bool),
    ResetPassword(&'a str),
}

impl IdentityStore {
    pub async fn company_name(&self) -> Result<String> {
        sqlx::query_scalar("SELECT name FROM holotes.company_settings WHERE singleton")
            .fetch_one(&self.0)
            .await
            .map_err(database)
    }

    pub(crate) async fn write(&self) -> Result<Transaction<'_, Postgres>> {
        let mut tx = self.0.begin().await.map_err(database)?;
        // A fixed installation-wide transaction lock covers bootstrap, recovery,
        // credential changes and the last-administrator invariant.
        sqlx::query("SELECT pg_advisory_xact_lock(725619047113)")
            .execute(&mut *tx)
            .await
            .map_err(database)?;
        Ok(tx)
    }

    pub async fn initialized(&self) -> Result<bool> {
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM holotes.company_settings)")
            .fetch_one(&self.0)
            .await
            .map_err(database)
    }

    pub async fn bootstrap(&self, name: &str, zone: &str, login: &str, hash: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let inserted = sqlx::query(
            "INSERT INTO holotes.company_settings (name,time_zone)
            SELECT $1,$2 WHERE EXISTS(SELECT 1 FROM holotes.time_zone_names WHERE name=$2)
            ON CONFLICT DO NOTHING",
        )
        .bind(name)
        .bind(zone)
        .execute(&mut *tx)
        .await
        .map_err(database)?;
        if inserted.rows_affected() != 1 {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM holotes.company_settings)")
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(database)?;
            if exists {
                return Err(Error::Conflict);
            }
            let populated: bool =
                sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM holotes.time_zone_names)")
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(database)?;
            return Err(if populated {
                Error::Invalid
            } else {
                Error::Unavailable
            });
        }
        let admin = insert_user(&mut tx, login, hash, Role::Administrator).await?;
        event(&mut tx, "company_initialized", None, Some(admin.id), None).await?;
        tx.commit().await.map_err(database)
    }

    pub async fn recover(&self, login: &str, hash: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let id = sqlx::query_scalar::<_, Uuid>("UPDATE holotes.users SET password_hash=$2, version=version+1, security_version=security_version+1,
            updated_at=clock_timestamp() WHERE login=$1 AND active AND role='administrator' RETURNING id")
            .bind(login).bind(hash).fetch_optional(&mut *tx).await.map_err(database)?.ok_or(Error::NotFound)?;
        revoke_all(&mut tx, id).await?;
        event(&mut tx, "administrator_recovered", None, Some(id), None).await?;
        tx.commit().await.map_err(database)
    }

    pub async fn reserve_attempt(&self, bucket: i32) -> Result<bool> {
        let mut tx = self.0.begin().await.map_err(database)?;
        for (bucket, limit) in [(0, 120), (bucket, 10)] {
            let attempts: Option<i32> = sqlx::query_scalar("INSERT INTO holotes.login_attempts VALUES ($1,clock_timestamp(),1)
                ON CONFLICT (bucket) DO UPDATE SET
                    attempts=CASE WHEN login_attempts.window_started_at <= clock_timestamp()-interval '1 minute'
                                  THEN 1 ELSE login_attempts.attempts+1 END,
                    window_started_at=CASE WHEN login_attempts.window_started_at <= clock_timestamp()-interval '1 minute'
                                  THEN clock_timestamp() ELSE login_attempts.window_started_at END
                WHERE login_attempts.attempts < $2 OR login_attempts.window_started_at <= clock_timestamp()-interval '1 minute'
                RETURNING attempts")
                .bind(bucket).bind(limit).fetch_optional(&mut *tx).await.map_err(database)?;
            if attempts.is_none() {
                tx.commit().await.map_err(database)?;
                return Ok(false);
            }
        }
        tx.commit().await.map_err(database)?;
        Ok(true)
    }

    pub async fn credentials(&self, login: &str) -> Result<Option<Credentials>> {
        let row: Option<(Uuid, String)> =
            sqlx::query_as("SELECT id,password_hash FROM holotes.users WHERE login=$1 AND active")
                .bind(login)
                .fetch_optional(&self.0)
                .await
                .map_err(database)?;
        Ok(row.map(|(id, password_hash)| Credentials { id, password_hash }))
    }

    pub async fn failed_login(&self, request: Option<&str>) -> Result<()> {
        let mut conn = self.0.acquire().await.map_err(database)?;
        event(&mut conn, "login_failed", None, None, request).await
    }

    pub async fn login(
        &self,
        credentials: Credentials,
        token: &[u8],
        previous: Option<&[u8]>,
        absolute: i64,
        request: Option<&str>,
    ) -> Result<User> {
        let mut tx = self.write().await?;
        let query = format!(
            "SELECT {USER_FIELDS} FROM holotes.users WHERE id=$1 AND active AND password_hash=$2"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(credentials.id)
            .bind(&credentials.password_hash)
            .fetch_optional(&mut *tx)
            .await
            .map_err(database)?
            .ok_or(Error::Unauthorized)?;
        let user = user(&row);
        if let Some(previous) = previous {
            sqlx::query(
                "UPDATE holotes.sessions SET revoked_at=clock_timestamp(), revocation_reason='security'
                WHERE token_hash=$1 AND revoked_at IS NULL",
            )
            .bind(previous)
            .execute(&mut *tx)
            .await
            .map_err(database)?;
        }
        Self::new_session(&mut tx, user.id, token, absolute).await?;
        event(
            &mut tx,
            "login_succeeded",
            Some(user.id),
            Some(user.id),
            request,
        )
        .await?;
        tx.commit().await.map_err(database)?;
        Ok(user)
    }

    async fn new_session(
        conn: &mut PgConnection,
        user: Uuid,
        token: &[u8],
        absolute: i64,
    ) -> Result<()> {
        sqlx::query("INSERT INTO holotes.sessions (id,user_id,token_hash,expires_at)
            VALUES ($1,$2,$3,clock_timestamp()+make_interval(secs => $4::bigint::double precision))")
            .bind(Uuid::new_v4()).bind(user).bind(token).bind(absolute)
            .execute(conn).await.map_err(database)?;
        Ok(())
    }

    pub(crate) async fn principal_on(
        conn: &mut PgConnection,
        access: &Access<'_>,
    ) -> Result<Principal> {
        let query = format!("WITH touched AS (
            UPDATE holotes.sessions s SET last_seen_at=GREATEST(s.last_seen_at,clock_timestamp())
            FROM holotes.users u WHERE u.id=s.user_id AND u.active
            AND s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
            AND s.last_seen_at+make_interval(secs => $2::bigint::double precision)>clock_timestamp()
            RETURNING s.id AS session_id,s.user_id
        ) SELECT {USER_FIELDS}, touched.session_id FROM holotes.users JOIN touched ON users.id=touched.user_id");
        let row = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(access.token_hash)
            .bind(access.idle)
            .fetch_optional(conn)
            .await
            .map_err(database)?
            .ok_or(Error::Unauthorized)?;
        Ok(Principal {
            user: user(&row),
            session_id: row.get("session_id"),
        })
    }

    pub async fn principal(&self, access: &Access<'_>) -> Result<Principal> {
        let mut conn = self.0.acquire().await.map_err(database)?;
        Self::principal_on(&mut conn, access).await
    }

    pub async fn principal_without_touch(&self, access: &Access<'_>) -> Result<Principal> {
        let query = format!(
            "SELECT {USER_FIELDS}, s.session_id FROM holotes.users JOIN (SELECT id AS session_id,user_id FROM holotes.sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>statement_timestamp() AND last_seen_at+make_interval(secs => $2::bigint::double precision)>statement_timestamp()) s ON s.user_id=users.id WHERE users.active"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(access.token_hash)
            .bind(access.idle)
            .fetch_optional(&self.0)
            .await
            .map_err(database)?
            .ok_or(Error::Unauthorized)?;
        Ok(Principal {
            user: user(&row),
            session_id: row.get("session_id"),
        })
    }

    pub async fn sessions(&self, access: &Access<'_>) -> Result<Vec<Session>> {
        let mut tx = self.write().await?;
        let principal = Self::principal_on(&mut tx, access).await?;
        let rows = sqlx::query("SELECT id, id=$3 AS current, extract(epoch from created_at)::bigint AS created_at,
            extract(epoch from last_seen_at)::bigint AS last_seen_at, extract(epoch from expires_at)::bigint AS expires_at
            FROM holotes.sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()
            AND last_seen_at+make_interval(secs => $2::bigint::double precision)>clock_timestamp()
            ORDER BY created_at DESC,id").bind(principal.user.id).bind(access.idle).bind(principal.session_id)
            .fetch_all(&mut *tx).await.map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(rows
            .iter()
            .map(|r| Session {
                id: r.get("id"),
                current: r.get("current"),
                created_at: r.get("created_at"),
                last_seen_at: r.get("last_seen_at"),
                expires_at: r.get("expires_at"),
            })
            .collect())
    }

    pub async fn revoke(&self, access: &Access<'_>, session: Option<Uuid>) -> Result<()> {
        let mut tx = self.write().await?;
        let p = Self::principal_on(&mut tx, access).await?;
        let id = session.unwrap_or(p.session_id);
        if session == Some(p.session_id) {
            return Err(Error::Invalid);
        }
        let updated = sqlx::query(
            "UPDATE holotes.sessions SET revoked_at=clock_timestamp(), revocation_reason=$3
            WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL",
        )
        .bind(id)
        .bind(p.user.id)
        .bind(if session.is_some() {
            "security"
        } else {
            "logout"
        })
        .execute(&mut *tx)
        .await
        .map_err(database)?;
        if updated.rows_affected() != 1 {
            return Err(Error::NotFound);
        }
        event(
            &mut tx,
            if session.is_some() {
                "session_revoked"
            } else {
                "logout"
            },
            Some(p.user.id),
            Some(p.user.id),
            access.request,
        )
        .await?;
        tx.commit().await.map_err(database)
    }

    pub async fn users(&self, access: &Access<'_>) -> Result<Vec<User>> {
        let mut tx = self.write().await?;
        Self::principal_on(&mut tx, access)
            .await?
            .user
            .require_admin()?;
        let query = format!("SELECT {USER_FIELDS} FROM holotes.users ORDER BY login");
        let rows = sqlx::query(sqlx::AssertSqlSafe(query))
            .fetch_all(&mut *tx)
            .await
            .map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(rows.iter().map(user).collect())
    }

    pub async fn create(
        &self,
        access: &Access<'_>,
        login: &str,
        hash: &str,
        role: Role,
    ) -> Result<User> {
        let mut tx = self.write().await?;
        let actor = Self::principal_on(&mut tx, access).await?.user;
        actor.require_admin()?;
        let target = insert_user(&mut tx, login, hash, role).await?;
        event(
            &mut tx,
            "user_created",
            Some(actor.id),
            Some(target.id),
            access.request,
        )
        .await?;
        tx.commit().await.map_err(database)?;
        Ok(target)
    }

    pub async fn update(
        &self,
        access: &Access<'_>,
        id: Uuid,
        version: i64,
        change: UserChange<'_>,
    ) -> Result<User> {
        let mut tx = self.write().await?;
        let actor = Self::principal_on(&mut tx, access).await?.user;
        actor.require_admin()?;
        let query = format!("SELECT {USER_FIELDS} FROM holotes.users WHERE id=$1");
        let row = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(database)?
            .ok_or(Error::NotFound)?;
        let target = user(&row);
        if target.version != version {
            return Err(Error::Conflict);
        }
        let removes_admin = matches!(change, UserChange::Role(role) if role != Role::Administrator)
            || matches!(change, UserChange::Active(false));
        if removes_admin && target.active && target.role == "administrator" {
            let another: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM holotes.users WHERE id<>$1 AND active AND role='administrator')")
                .bind(id).fetch_one(&mut *tx).await.map_err(database)?;
            if !another {
                return Err(Error::LastAdministrator);
            }
        }
        let (assignment, value, action, revoke) = match change {
            UserChange::Role(role) => ("role=$2", role.name(), "role_changed", false),
            UserChange::Active(active) => (
                "active=$2::text::boolean",
                if active { "true" } else { "false" },
                if active {
                    "user_activated"
                } else {
                    "user_deactivated"
                },
                !active,
            ),
            UserChange::ResetPassword(hash) => ("password_hash=$2", hash, "password_reset", true),
        };
        let query = format!(
            "UPDATE holotes.users SET {assignment}, version=version+1, security_version=security_version+1, updated_at=clock_timestamp() WHERE id=$1 RETURNING {USER_FIELDS}"
        );
        let updated = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(id)
            .bind(value)
            .fetch_one(&mut *tx)
            .await
            .map_err(database)?;
        if revoke {
            revoke_all(&mut tx, id).await?;
        }
        event(&mut tx, action, Some(actor.id), Some(id), access.request).await?;
        tx.commit().await.map_err(database)?;
        Ok(user(&updated))
    }

    pub async fn locale(&self, access: &Access<'_>, version: i64, locale: &str) -> Result<User> {
        let mut tx = self.write().await?;
        let actor = Self::principal_on(&mut tx, access).await?.user;
        if actor.version != version {
            return Err(Error::Conflict);
        }
        let query = format!(
            "UPDATE holotes.users SET locale=$2, version=version+1, updated_at=clock_timestamp() WHERE id=$1 RETURNING {USER_FIELDS}"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(query))
            .bind(actor.id)
            .bind(locale)
            .fetch_one(&mut *tx)
            .await
            .map_err(database)?;
        event(
            &mut tx,
            "locale_changed",
            Some(actor.id),
            Some(actor.id),
            access.request,
        )
        .await?;
        tx.commit().await.map_err(database)?;
        Ok(user(&row))
    }

    pub async fn change_password(
        &self,
        access: &Access<'_>,
        credentials: Credentials,
        new_hash: &str,
        token: &[u8],
        policy: SessionPolicy,
    ) -> Result<()> {
        let mut tx = self.write().await?;
        let actor = Self::principal_on(&mut tx, access).await?.user;
        if actor.id != credentials.id {
            return Err(Error::Unauthorized);
        }
        let updated = sqlx::query("UPDATE holotes.users SET password_hash=$3,version=version+1,security_version=security_version+1, updated_at=clock_timestamp()
            WHERE id=$1 AND password_hash=$2").bind(actor.id).bind(credentials.password_hash).bind(new_hash)
            .execute(&mut *tx).await.map_err(database)?;
        if updated.rows_affected() != 1 {
            return Err(Error::Conflict);
        }
        revoke_all(&mut tx, actor.id).await?;
        Self::new_session(&mut tx, actor.id, token, policy.absolute_seconds).await?;
        event(
            &mut tx,
            "password_changed",
            Some(actor.id),
            Some(actor.id),
            access.request,
        )
        .await?;
        tx.commit().await.map_err(database)
    }

    pub async fn audit(
        &self,
        access: &Access<'_>,
        before: i64,
        limit: i64,
    ) -> Result<Vec<AuditEvent>> {
        let mut tx = self.write().await?;
        Self::principal_on(&mut tx, access)
            .await?
            .user
            .require_admin()?;
        let rows = sqlx::query("SELECT e.id,e.action,e.actor_id,e.target_id,e.request_id,e.bank_batch_id,e.bank_transaction_id::text AS bank_transaction_id,
            actor.login AS actor_login,target.login AS target_login,extract(epoch from e.occurred_at)::bigint AS occurred_at
            FROM holotes.audit_events e
            LEFT JOIN holotes.users actor ON actor.id=e.actor_id
            LEFT JOIN holotes.users target ON target.id=e.target_id
            WHERE e.id<$1 ORDER BY e.id DESC LIMIT $2").bind(before).bind(limit)
            .fetch_all(&mut *tx).await.map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(rows
            .iter()
            .map(|r| AuditEvent {
                id: r.get("id"),
                action: r.get("action"),
                actor_id: r.get("actor_id"),
                actor_login: r.get("actor_login"),
                target_id: r.get("target_id"),
                target_login: r.get("target_login"),
                request_id: r.get("request_id"),
                bank_batch_id: r.get("bank_batch_id"),
                bank_transaction_id: r.get("bank_transaction_id"),
                occurred_at: r.get("occurred_at"),
            })
            .collect())
    }
}
