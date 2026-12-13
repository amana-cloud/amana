//! The sign-in's tables (migration 0006 of amana-database): what is read and written, nothing
//! decided. Rows are looked up by digests; what they keep sealed is opened by the caller.

use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, sqlx::Error>;

/// A sign-in under way, as kept.
pub struct SignIn {
    pub browser_digest: Vec<u8>,
    pub sealed: Vec<u8>,
    pub expires_at: i64,
}

pub async fn start_sign_in(db: &PgPool, state: &[u8], browser: &[u8], sealed: &[u8], expires_at: i64) -> Result<()> {
    sqlx::query("INSERT INTO sign_in (state_digest, browser_digest, sealed, expires_at) VALUES ($1, $2, $3, $4)")
        .bind(state)
        .bind(browser)
        .bind(sealed)
        .bind(expires_at)
        .execute(db)
        .await?;
    Ok(())
}

/// Takes the sign-in of that state away, whoever asks: a state comes back once. Two callbacks
/// at once, one gets it.
pub async fn take_sign_in(db: &PgPool, state: &[u8]) -> Result<Option<SignIn>> {
    let row: Option<(Vec<u8>, Vec<u8>, i64)> =
        sqlx::query_as("DELETE FROM sign_in WHERE state_digest = $1 RETURNING browser_digest, sealed, expires_at")
            .bind(state)
            .fetch_optional(db)
            .await?;
    Ok(row.map(|(browser_digest, sealed, expires_at)| SignIn { browser_digest, sealed, expires_at }))
}

/// How many sign-ins are under way, to refuse new ones past a bound.
pub async fn sign_ins_under_way(db: &PgPool) -> Result<i64> {
    sqlx::query_scalar("SELECT count(*) FROM sign_in").fetch_one(db).await
}

/// A native app's sign-in waiting to be claimed, as kept.
pub struct Handoff {
    pub redirect: String,
    pub challenge: String,
    pub sealed: Vec<u8>,
    pub expires_at: i64,
}

pub async fn hand_off(
    db: &PgPool,
    code: &[u8],
    redirect: &str,
    challenge: &str,
    sealed: &[u8],
    expires_at: i64,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO handoff (code_digest, redirect, challenge, sealed, expires_at) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(code)
    .bind(redirect)
    .bind(challenge)
    .bind(sealed)
    .bind(expires_at)
    .execute(db)
    .await?;
    Ok(())
}

/// The handoff of that code, locked until the transaction ends: whoever claims it next waits, and
/// finds it gone if this claim took it.
pub async fn lock_handoff(tx: &mut Transaction<'_, Postgres>, code: &[u8]) -> Result<Option<Handoff>> {
    let row: Option<(String, String, Vec<u8>, i64)> =
        sqlx::query_as("SELECT redirect, challenge, sealed, expires_at FROM handoff WHERE code_digest = $1 FOR UPDATE")
            .bind(code)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(row.map(|(redirect, challenge, sealed, expires_at)| Handoff { redirect, challenge, sealed, expires_at }))
}

pub async fn drop_handoff(tx: &mut Transaction<'_, Postgres>, code: &[u8]) -> Result<()> {
    sqlx::query("DELETE FROM handoff WHERE code_digest = $1").bind(code).execute(&mut **tx).await?;
    Ok(())
}

/// A session, as kept.
#[derive(Debug)]
pub struct Session {
    pub id: Uuid,
    pub subject: String,
    pub kind: String,
    pub sealed: Vec<u8>,
    pub access_expires_at: i64,
    pub expires_at: i64,
}

type SessionRow = (Uuid, String, String, Vec<u8>, i64, i64);

fn session((id, subject, kind, sealed, access_expires_at, expires_at): SessionRow) -> Session {
    Session { id, subject, kind, sealed, access_expires_at, expires_at }
}

pub struct NewSession<'a> {
    pub id: Uuid,
    pub handle: &'a [u8],
    pub subject: &'a str,
    pub kind: &'a str,
    pub sealed: &'a [u8],
    pub access_expires_at: i64,
    pub expires_at: i64,
}

pub async fn open_session(db: &PgPool, new: NewSession<'_>) -> Result<()> {
    sqlx::query(
        "INSERT INTO session (id, handle_digest, subject, kind, sealed, access_expires_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(new.id)
    .bind(new.handle)
    .bind(new.subject)
    .bind(new.kind)
    .bind(new.sealed)
    .bind(new.access_expires_at)
    .bind(new.expires_at)
    .execute(db)
    .await?;
    Ok(())
}

pub async fn session_by_handle(db: &PgPool, handle: &[u8]) -> Result<Option<Session>> {
    let row: Option<SessionRow> = sqlx::query_as(
        "SELECT id, subject, kind, sealed, access_expires_at, expires_at FROM session WHERE handle_digest = $1",
    )
    .bind(handle)
    .fetch_optional(db)
    .await?;
    Ok(row.map(session))
}

/// The session, locked until the transaction ends: one renewal at a time, and signing out waits
/// for it.
pub async fn lock_session(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> Result<Option<Session>> {
    let row: Option<SessionRow> = sqlx::query_as(
        "SELECT id, subject, kind, sealed, access_expires_at, expires_at FROM session WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(session))
}

pub async fn renew_session(
    tx: &mut Transaction<'_, Postgres>,
    id: Uuid,
    sealed: &[u8],
    access_expires_at: i64,
) -> Result<()> {
    sqlx::query("UPDATE session SET sealed = $2, access_expires_at = $3 WHERE id = $1")
        .bind(id)
        .bind(sealed)
        .bind(access_expires_at)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

pub async fn drop_session(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM session WHERE id = $1").bind(id).execute(&mut **tx).await?;
    Ok(())
}

/// Ends the session of that handle; what it kept, to revoke at the provider. A renewal under way
/// ends first: the tokens returned are the last ones.
pub async fn close_session(db: &PgPool, handle: &[u8]) -> Result<Option<Session>> {
    let row: Option<SessionRow> = sqlx::query_as(
        "DELETE FROM session WHERE handle_digest = $1
         RETURNING id, subject, kind, sealed, access_expires_at, expires_at",
    )
    .bind(handle)
    .fetch_optional(db)
    .await?;
    Ok(row.map(session))
}

/// Forgets what expired before `now`.
pub async fn expire(db: &PgPool, now: i64) -> Result<u64> {
    let mut gone = 0;
    for table in ["sign_in", "handoff", "session"] {
        gone += sqlx::query(&format!("DELETE FROM {table} WHERE expires_at < $1"))
            .bind(now)
            .execute(db)
            .await?
            .rows_affected();
    }
    Ok(gone)
}
