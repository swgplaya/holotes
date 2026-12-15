// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use crate::password::{Passwords, digest, token};
use axum::{
    Json, Router,
    extract::{
        FromRequest, FromRequestParts, Path, Query, Request, State, rejection::JsonRejection,
    },
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use holotes_application::identity::{
    AuditEvent, Error, ExpectedSession, Permission, Profile, SessionPolicy,
};
use holotes_domain::identity::{Role, normalize_login, valid_locale, valid_password};
use holotes_postgres::identity::{Access, IdentityStore, UserChange};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use subtle::ConstantTimeEq;
use uuid::Uuid;

mod banking;
mod classification;
mod rules;

const SESSION: &str = "__Host-holotes_session";
const CSRF: &str = "__Host-holotes_csrf";

#[derive(Clone)]
pub struct Identity {
    store: IdentityStore,
    policy: SessionPolicy,
    origin: String,
    passwords: Passwords,
    dummy: String,
    import_slots: std::sync::Arc<tokio::sync::Semaphore>,
    import_writer: std::sync::Arc<tokio::sync::Mutex<()>>,
}

impl Identity {
    pub async fn new(
        store: IdentityStore,
        policy: SessionPolicy,
        origin: String,
        parallelism: usize,
    ) -> Result<Self, Error> {
        let passwords = Passwords::new(parallelism);
        let dummy = passwords.hash(token()).await?;
        Ok(Self {
            store,
            policy,
            origin,
            passwords,
            dummy,
            import_slots: std::sync::Arc::new(tokio::sync::Semaphore::new(2)),
            import_writer: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        })
    }
}

pub fn routes(identity: Identity, config: &crate::config::HttpConfig) -> Router {
    let standard = Router::new()
        .route("/auth/status", get(status))
        .route("/auth/csrf", get(csrf))
        .route("/auth/login", post(login))
        .route("/auth/logout", post(logout))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", axum::routing::delete(revoke))
        .route("/profile", get(profile).patch(locale))
        .route("/profile/password", post(password))
        .route("/users", get(users).post(create))
        .route("/users/{id}", axum::routing::patch(update))
        .route("/users/{id}/password", post(reset))
        .route("/audit", get(audit))
        .merge(classification::routes())
        .merge(rules::routes())
        .merge(banking::read_and_delete_routes())
        .fallback(|| async { Api(Error::NotFound) });
    standard
        .layer(tower_http::limit::RequestBodyLimitLayer::new(
            config.max_body_bytes,
        ))
        .layer(tower_http::timeout::TimeoutLayer::with_status_code(
            StatusCode::GATEWAY_TIMEOUT,
            config.request_timeout,
        ))
        .merge(banking::write_routes())
        .merge(rules::config_routes())
        .layer(middleware::from_fn_with_state(
            identity.clone(),
            browser_boundary,
        ))
        .with_state(identity)
}

struct Api(Error);

impl From<Error> for Api {
    fn from(value: Error) -> Self {
        Self(value)
    }
}

impl IntoResponse for Api {
    fn into_response(self) -> Response {
        let (status, code) = match self.0 {
            Error::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "identity_unavailable"),
            Error::Invalid => (StatusCode::BAD_REQUEST, "invalid_input"),
            Error::AmountOverflow => (StatusCode::UNPROCESSABLE_ENTITY, "amount_overflow"),
            Error::InvalidPasswordLength => (StatusCode::BAD_REQUEST, "invalid_password_length"),
            Error::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized"),
            Error::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
            Error::NotFound => (StatusCode::NOT_FOUND, "not_found"),
            Error::Conflict => (StatusCode::CONFLICT, "conflict"),
            Error::SessionChanged => (StatusCode::CONFLICT, "session_changed"),
            Error::ClassificationConflict => (StatusCode::CONFLICT, "classification_conflict"),
            Error::RuleCategoryUnknown => (StatusCode::BAD_REQUEST, "rule_category_unknown"),
            Error::RuleCategoryAmbiguous => (StatusCode::CONFLICT, "rule_category_ambiguous"),
            Error::LastAdministrator => (StatusCode::CONFLICT, "last_administrator"),
            Error::RateLimited => (StatusCode::TOO_MANY_REQUESTS, "rate_limited"),
            Error::BankCapacity => (StatusCode::TOO_MANY_REQUESTS, "bank_capacity"),
            Error::BankBusy => (StatusCode::SERVICE_UNAVAILABLE, "bank_busy"),
        };
        (status, Json(Code { code })).into_response()
    }
}

#[derive(Serialize)]
struct Code {
    code: &'static str,
}

type Reply = Result<Response, Api>;

struct Input<T>(T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for Input<T> {
    type Rejection = Response;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        Json::<T>::from_request(request, state)
            .await
            .map(|Json(value)| Self(value))
            .map_err(|error: JsonRejection| {
                (
                    error.status(),
                    Json(Code {
                        code: "invalid_input",
                    }),
                )
                    .into_response()
            })
    }
}

struct Context {
    token_hash: Option<[u8; 32]>,
    request: Option<String>,
}

impl FromRequestParts<Identity> for Context {
    type Rejection = Api;

    async fn from_request_parts(parts: &mut Parts, _: &Identity) -> Result<Self, Api> {
        Ok(Self {
            token_hash: cookie(&parts.headers, SESSION).map(digest),
            request: parts
                .headers
                .get("x-request-id")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned),
        })
    }
}

impl Context {
    fn access(&self, identity: &Identity) -> Result<Access<'_>, Api> {
        Ok(Access {
            token_hash: self.token_hash.as_ref().ok_or(Error::Unauthorized)?,
            idle: identity.policy.idle_seconds,
            request: self.request.as_deref(),
        })
    }
}

fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter_map(|(key, value)| (key == name).then_some(value));
    let value = values.next()?;
    (values.next().is_none() && value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some(value)
}

fn csrf_proof(secret: &str) -> String {
    const HEX: &[u8] = b"0123456789abcdef";
    digest(&format!("holotes:csrf:v1:{secret}"))
        .iter()
        .flat_map(|byte| {
            [
                char::from(HEX[usize::from(byte >> 4)]),
                char::from(HEX[usize::from(byte & 15)]),
            ]
        })
        .collect()
}

fn csrf_secret(headers: &HeaderMap) -> Option<&str> {
    cookie(headers, SESSION).or_else(|| cookie(headers, CSRF))
}

async fn browser_boundary(State(state): State<Identity>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let mut response = if request.method().is_safe() {
        next.run(request).await
    } else {
        let origin = headers.get_all(header::ORIGIN);
        let proof = headers.get_all("x-csrf-token");
        let fetch_site = headers.get_all("sec-fetch-site");
        let valid_fetch_site = fetch_site.iter().count() == 0
            || (fetch_site.iter().count() == 1
                && fetch_site
                    .iter()
                    .next()
                    .is_some_and(|v| v.as_bytes() == b"same-origin"));
        let matches = origin.iter().count() == 1
            && origin
                .iter()
                .next()
                .is_some_and(|v| v.as_bytes() == state.origin.as_bytes());
        let valid_proof =
            proof.iter().count() == 1
                && proof.iter().next().zip(csrf_secret(headers)).is_some_and(
                    |(supplied, secret)| {
                        bool::from(supplied.as_bytes().ct_eq(csrf_proof(secret).as_bytes()))
                    },
                );
        if matches && valid_proof && valid_fetch_site {
            next.run(request).await
        } else {
            (
                StatusCode::FORBIDDEN,
                Json(Code {
                    code: "csrf_rejected",
                }),
            )
                .into_response()
        }
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn set_cookie(response: &mut Response, name: &str, value: &str, lifetime: i64) {
    let value =
        format!("{name}={value}; Max-Age={lifetime}; Path=/; Secure; HttpOnly; SameSite=Lax");
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_str(&value).expect("fixed cookie syntax"),
    );
}

#[derive(Serialize)]
struct Initialization {
    initialized: bool,
}

async fn status(State(s): State<Identity>) -> Reply {
    Ok(Json(Initialization {
        initialized: s.store.initialized().await?,
    })
    .into_response())
}

#[derive(Serialize)]
struct Proof {
    csrf_token: String,
}

fn expected_session(headers: &HeaderMap) -> Result<ExpectedSession, Api> {
    let parse = |name| {
        Uuid::parse_str(banking::single_header(headers, name)?).map_err(|_| Api(Error::Invalid))
    };
    Ok(ExpectedSession {
        user_id: parse("x-expected-user-id")?,
        session_id: parse("x-expected-session-id")?,
    })
}

async fn csrf(State(state): State<Identity>, context: Context, headers: HeaderMap) -> Reply {
    if headers.contains_key("x-expected-user-id") || headers.contains_key("x-expected-session-id") {
        let expected = expected_session(&headers)?;
        let principal = state
            .store
            .principal_without_touch(&context.access(&state)?)
            .await?;
        expected.require_match(&principal)?;
    }
    if let Some(secret) = csrf_secret(&headers) {
        return Ok(Json(Proof {
            csrf_token: csrf_proof(secret),
        })
        .into_response());
    }
    let nonce = token();
    let mut response = Json(Proof {
        csrf_token: csrf_proof(&nonce),
    })
    .into_response();
    set_cookie(&mut response, CSRF, &nonce, 900);
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    login: String,
    password: String,
}

async fn login(State(s): State<Identity>, cx: Context, Input(input): Input<Login>) -> Reply {
    let login = normalize_login(&input.login);
    let key = digest(login.as_deref().unwrap_or("!invalid"));
    let bucket = i32::from(u16::from_be_bytes([key[0], key[1]]) % 4096) + 1;
    if !s.store.reserve_attempt(bucket).await? {
        return Err(Api(Error::RateLimited));
    }
    let credentials = s
        .store
        .credentials(login.as_deref().unwrap_or("!invalid"))
        .await?;
    let hash = credentials
        .as_ref()
        .map_or_else(|| s.dummy.clone(), |c| c.password_hash.clone());
    // Keep verifying hashes issued under the previous 512-byte policy.
    let acceptable_length = (1..=512).contains(&input.password.len());
    let verified = s
        .passwords
        .verify(
            if acceptable_length {
                input.password
            } else {
                String::new()
            },
            hash,
        )
        .await?;
    let secret = token();
    if let (true, Some(credentials)) = (acceptable_length && verified, credentials) {
        match s
            .store
            .login(
                credentials,
                &digest(&secret),
                cx.token_hash.as_ref().map(|hash| hash.as_slice()),
                s.policy.absolute_seconds,
                cx.request.as_deref(),
            )
            .await
        {
            Ok(user) => {
                let mut response = Json(user).into_response();
                set_cookie(&mut response, SESSION, &secret, s.policy.absolute_seconds);
                set_cookie(&mut response, CSRF, "", 0);
                return Ok(response);
            }
            Err(Error::Unauthorized) => {}
            Err(other) => return Err(Api(other)),
        }
    }
    s.store.failed_login(cx.request.as_deref()).await?;
    Err(Api(Error::Unauthorized))
}

async fn logout(State(s): State<Identity>, cx: Context) -> Reply {
    s.store.revoke(&cx.access(&s)?, None).await?;
    let mut response = StatusCode::NO_CONTENT.into_response();
    set_cookie(&mut response, SESSION, "", 0);
    set_cookie(&mut response, CSRF, "", 0);
    Ok(response)
}

async fn profile(State(s): State<Identity>, cx: Context) -> Reply {
    let principal = s.store.principal(&cx.access(&s)?).await?;
    let user = principal.user;
    user.require(Permission::ManageProfile)?;
    let permissions = Permission::ALL
        .into_iter()
        .filter(|permission| user.require(*permission).is_ok())
        .collect();
    let company_name = s.store.company_name().await?;
    Ok(Json(Profile {
        user,
        current_session_id: principal.session_id,
        company_name,
        permissions,
    })
    .into_response())
}

async fn sessions(State(s): State<Identity>, cx: Context) -> Reply {
    Ok(Json(s.store.sessions(&cx.access(&s)?).await?).into_response())
}

fn path_id(path: Result<Path<Uuid>, axum::extract::rejection::PathRejection>) -> Result<Uuid, Api> {
    path.map(|Path(id)| id).map_err(|_| Api(Error::Invalid))
}

async fn revoke(
    State(s): State<Identity>,
    cx: Context,
    path: Result<Path<Uuid>, axum::extract::rejection::PathRejection>,
) -> Reply {
    s.store
        .revoke(&cx.access(&s)?, Some(path_id(path)?))
        .await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Locale {
    version: i64,
    locale: String,
}

async fn locale(State(s): State<Identity>, cx: Context, Input(input): Input<Locale>) -> Reply {
    if !valid_locale(&input.locale) || input.version < 1 {
        return Err(Api(Error::Invalid));
    }
    Ok(Json(
        s.store
            .locale(&cx.access(&s)?, input.version, &input.locale)
            .await?,
    )
    .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangePassword {
    current_password: String,
    new_password: String,
}

async fn password(
    State(s): State<Identity>,
    cx: Context,
    Input(input): Input<ChangePassword>,
) -> Reply {
    let access = cx.access(&s)?;
    let user = s.store.principal(&access).await?.user;
    if !valid_password(&input.new_password) {
        return Err(Api(Error::InvalidPasswordLength));
    }
    if !(1..=512).contains(&input.current_password.len()) {
        return Err(Api(Error::Invalid));
    }
    let key = digest(&user.login);
    let bucket = i32::from(u16::from_be_bytes([key[0], key[1]]) % 4096) + 1;
    if !s.store.reserve_attempt(bucket).await? {
        return Err(Api(Error::RateLimited));
    }
    let credentials = s
        .store
        .credentials(&user.login)
        .await?
        .ok_or(Error::Unauthorized)?;
    if !s
        .passwords
        .verify(input.current_password, credentials.password_hash.clone())
        .await?
    {
        return Err(Api(Error::Forbidden));
    }
    let hash = s.passwords.hash(input.new_password).await?;
    let secret = token();
    s.store
        .change_password(&access, credentials, &hash, &digest(&secret), s.policy)
        .await?;
    let mut response = StatusCode::NO_CONTENT.into_response();
    set_cookie(&mut response, SESSION, &secret, s.policy.absolute_seconds);
    Ok(response)
}

async fn users(State(s): State<Identity>, cx: Context) -> Reply {
    Ok(Json(s.store.users(&cx.access(&s)?).await?).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewUser {
    login: String,
    password: String,
    role: String,
}

async fn create(State(s): State<Identity>, cx: Context, Input(input): Input<NewUser>) -> Reply {
    let access = cx.access(&s)?;
    s.store.principal(&access).await?.user.require_admin()?;
    let login = normalize_login(&input.login).ok_or(Error::Invalid)?;
    let role = Role::parse(&input.role).ok_or(Error::Invalid)?;
    if !valid_password(&input.password) {
        return Err(Api(Error::InvalidPasswordLength));
    }
    let hash = s.passwords.hash(input.password).await?;
    let user = s.store.create(&access, &login, &hash, role).await?;
    Ok((StatusCode::CREATED, Json(user)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateUser {
    version: i64,
    role: Option<String>,
    active: Option<bool>,
}

async fn update(
    State(s): State<Identity>,
    cx: Context,
    path: Result<Path<Uuid>, axum::extract::rejection::PathRejection>,
    Input(input): Input<UpdateUser>,
) -> Reply {
    if input.version < 1 {
        return Err(Api(Error::Invalid));
    }
    let change = match (input.role, input.active) {
        (Some(role), None) => UserChange::Role(Role::parse(&role).ok_or(Error::Invalid)?),
        (None, Some(active)) => UserChange::Active(active),
        _ => return Err(Api(Error::Invalid)),
    };
    Ok(Json(
        s.store
            .update(&cx.access(&s)?, path_id(path)?, input.version, change)
            .await?,
    )
    .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResetPassword {
    version: i64,
    password: String,
}

async fn reset(
    State(s): State<Identity>,
    cx: Context,
    path: Result<Path<Uuid>, axum::extract::rejection::PathRejection>,
    Input(input): Input<ResetPassword>,
) -> Reply {
    let access = cx.access(&s)?;
    s.store.principal(&access).await?.user.require_admin()?;
    let id = path_id(path)?;
    if input.version < 1 {
        return Err(Api(Error::Invalid));
    }
    if !valid_password(&input.password) {
        return Err(Api(Error::InvalidPasswordLength));
    }
    let hash = s.passwords.hash(input.password).await?;
    Ok(Json(
        s.store
            .update(&access, id, input.version, UserChange::ResetPassword(&hash))
            .await?,
    )
    .into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AuditQuery {
    before: Option<i64>,
    limit: Option<i64>,
}

#[derive(Serialize)]
struct AuditPage {
    events: Vec<AuditEvent>,
    next_before: Option<i64>,
}

async fn audit(
    State(s): State<Identity>,
    cx: Context,
    query: Result<Query<AuditQuery>, axum::extract::rejection::QueryRejection>,
) -> Reply {
    let Query(query) = query.map_err(|_| Api(Error::Invalid))?;
    let limit = query.limit.unwrap_or(50);
    let before = query.before.unwrap_or(i64::MAX);
    if !(1..=100).contains(&limit) || before < 1 {
        return Err(Api(Error::Invalid));
    }
    let mut events = s.store.audit(&cx.access(&s)?, before, limit + 1).await?;
    let next_before = if events.len() > limit as usize {
        events.pop();
        events.last().map(|event| event.id)
    } else {
        None
    };
    Ok(Json(AuditPage {
        events,
        next_before,
    })
    .into_response())
}
