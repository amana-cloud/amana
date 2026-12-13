//! The sign-in's tables (migration 0006 of amana-database): what is read and written, nothing
//! decided. Rows are looked up by digests; what they keep sealed is opened by the caller.

use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, sqlx::Error>;

/// Starts a sign-in unless `cap` sign-ins still running are under way: whether it started.
/// Starts take turns, so that the cap holds when they race.
pub async fn start_sign_in(
    db: &PgPool,
    state: &[u8],
    browser: &[u8],
    sealed: &[u8],
    expires_at: i64,
    now: i64,
    cap: i64,
) -> Result<bool> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('amana sign_in'))").execute(&mut *tx).await?;
    let running: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sign_in WHERE expires_at >= $1").bind(now).fetch_one(&mut *tx).await?;
    if running >= cap {
        return Ok(false);
    }
    sqlx::query("INSERT INTO sign_in (state_digest, browser_digest, sealed, expires_at) VALUES ($1, $2, $3, $4)")
        .bind(state)
        .bind(browser)
        .bind(sealed)
        .bind(expires_at)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

/// Takes away the sign-in of that state that this browser started: it comes back once, and only
/// to the browser that started it. Another browser, or a request without the cookie, leaves it.
pub async fn take_sign_in(db: &PgPool, state: &[u8], browser: &[u8]) -> Result<Option<(Vec<u8>, i64)>> {
    sqlx::query_as("DELETE FROM sign_in WHERE state_digest = $1 AND browser_digest = $2 RETURNING sealed, expires_at")
        .bind(state)
        .bind(browser)
        .fetch_optional(db)
        .await
}

/// Keeps a native app's sign-in until the person allows the app or not.
pub async fn ask_consent(db: &PgPool, consent: &[u8], browser: &[u8], sealed: &[u8], expires_at: i64) -> Result<()> {
    sqlx::query("INSERT INTO consent (consent_digest, browser_digest, sealed, expires_at) VALUES ($1, $2, $3, $4)")
        .bind(consent)
        .bind(browser)
        .bind(sealed)
        .bind(expires_at)
        .execute(db)
        .await?;
    Ok(())
}

/// Takes away the consent asked of this browser: answered once.
pub async fn take_consent(db: &PgPool, consent: &[u8], browser: &[u8]) -> Result<Option<(Vec<u8>, i64)>> {
    sqlx::query_as("DELETE FROM consent WHERE consent_digest = $1 AND browser_digest = $2 RETURNING sealed, expires_at")
        .bind(consent)
        .bind(browser)
        .fetch_optional(db)
        .await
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
    pub sealed: Vec<u8>,
    pub renew_at: i64,
    pub generation: i64,
    pub renewing_until: Option<i64>,
    pub expires_at: i64,
}

type SessionRow = (Uuid, String, Vec<u8>, i64, i64, Option<i64>, i64);
const SESSION: &str = "id, subject, sealed, renew_at, generation, renewing_until, expires_at";

fn session((id, subject, sealed, renew_at, generation, renewing_until, expires_at): SessionRow) -> Session {
    Session { id, subject, sealed, renew_at, generation, renewing_until, expires_at }
}

pub struct NewSession<'a> {
    pub id: Uuid,
    pub handle: &'a [u8],
    pub subject: &'a str,
    pub kind: &'a str,
    pub sealed: &'a [u8],
    pub renew_at: i64,
    pub expires_at: i64,
}

pub async fn open_session(db: &PgPool, new: NewSession<'_>) -> Result<()> {
    sqlx::query(
        "INSERT INTO session (id, handle_digest, subject, kind, sealed, renew_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(new.id)
    .bind(new.handle)
    .bind(new.subject)
    .bind(new.kind)
    .bind(new.sealed)
    .bind(new.renew_at)
    .bind(new.expires_at)
    .execute(db)
    .await?;
    Ok(())
}

pub async fn session_by_handle(db: &PgPool, handle: &[u8]) -> Result<Option<Session>> {
    let row: Option<SessionRow> = sqlx::query_as(&format!("SELECT {SESSION} FROM session WHERE handle_digest = $1"))
        .bind(handle)
        .fetch_optional(db)
        .await?;
    Ok(row.map(session))
}

pub async fn session_by_id(db: &PgPool, id: Uuid) -> Result<Option<Session>> {
    let row: Option<SessionRow> =
        sqlx::query_as(&format!("SELECT {SESSION} FROM session WHERE id = $1")).bind(id).fetch_optional(db).await?;
    Ok(row.map(session))
}

/// Takes the renewal of the session at this generation, until `until`, unless another request
/// holds it: its tokens if taken. Held without a transaction: the provider is called meanwhile.
pub async fn claim_renewal(db: &PgPool, id: Uuid, generation: i64, now: i64, until: i64) -> Result<Option<Vec<u8>>> {
    sqlx::query_scalar(
        "UPDATE session SET renewing_until = $4
         WHERE id = $1 AND generation = $2 AND (renewing_until IS NULL OR renewing_until < $3)
         RETURNING sealed",
    )
    .bind(id)
    .bind(generation)
    .bind(now)
    .bind(until)
    .fetch_optional(db)
    .await
}

/// Keeps the renewed tokens, if the session is still at the generation the renewal started from:
/// whether it was. Signing out meanwhile makes it false.
pub async fn finish_renewal(db: &PgPool, id: Uuid, generation: i64, sealed: &[u8], renew_at: i64) -> Result<bool> {
    let updated = sqlx::query(
        "UPDATE session SET sealed = $3, renew_at = $4, generation = generation + 1, renewing_until = NULL
         WHERE id = $1 AND generation = $2",
    )
    .bind(id)
    .bind(generation)
    .bind(sealed)
    .bind(renew_at)
    .execute(db)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// Gives up the renewal, for another request to try.
pub async fn release_renewal(db: &PgPool, id: Uuid, generation: i64) -> Result<()> {
    sqlx::query("UPDATE session SET renewing_until = NULL WHERE id = $1 AND generation = $2")
        .bind(id)
        .bind(generation)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn drop_session(db: &PgPool, id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM session WHERE id = $1").bind(id).execute(db).await?;
    Ok(())
}

/// Ends the session of that handle; what it kept, to revoke at the provider.
pub async fn close_session(db: &PgPool, handle: &[u8]) -> Result<Option<Session>> {
    let row: Option<SessionRow> =
        sqlx::query_as(&format!("DELETE FROM session WHERE handle_digest = $1 RETURNING {SESSION}"))
            .bind(handle)
            .fetch_optional(db)
            .await?;
    Ok(row.map(session))
}

/// Forgets what expired before `now`.
pub async fn expire(db: &PgPool, now: i64) -> Result<u64> {
    let mut gone = 0;
    for table in ["sign_in", "consent", "handoff", "session"] {
        gone += sqlx::query(&format!("DELETE FROM {table} WHERE expires_at < $1"))
            .bind(now)
            .execute(db)
            .await?
            .rows_affected();
    }
    Ok(gone)
}
