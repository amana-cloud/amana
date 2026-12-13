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
    sqlx::query("INSERT INTO sign_in (state_digest, sealed, expires_at) VALUES ($1, $2, $3)")
        .bind(state)
        .bind(sealed)
        .bind(expires_at)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

/// Takes away the sign-in of that state: it comes back once.
pub async fn take_sign_in(db: &PgPool, state: &[u8]) -> Result<Option<(Vec<u8>, i64)>> {
    sqlx::query_as("DELETE FROM sign_in WHERE state_digest = $1 RETURNING sealed, expires_at")
        .bind(state)
        .fetch_optional(db)
        .await
}

/// Keeps an app's sign-in until the person allows it or not.
pub async fn ask_consent(db: &PgPool, consent: &[u8], sealed: &[u8], expires_at: i64) -> Result<()> {
    sqlx::query("INSERT INTO consent (consent_digest, sealed, expires_at) VALUES ($1, $2, $3)")
        .bind(consent)
        .bind(sealed)
        .bind(expires_at)
        .execute(db)
        .await?;
    Ok(())
}

/// Takes away the consent: answered once.
pub async fn take_consent(db: &PgPool, consent: &[u8]) -> Result<Option<(Vec<u8>, i64)>> {
    sqlx::query_as("DELETE FROM consent WHERE consent_digest = $1 RETURNING sealed, expires_at")
        .bind(consent)
        .fetch_optional(db)
        .await
}

/// An app's sign-in waiting to be claimed, as kept.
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
    /// The renewal under way, and until when it may run.
    pub renewal: Option<(Uuid, i64)>,
    pub expires_at: i64,
}

type SessionRow = (Uuid, String, Vec<u8>, i64, i64, Option<Uuid>, Option<i64>, i64);
const SESSION: &str = "id, subject, sealed, renew_at, generation, renewal, renewal_until, expires_at";

fn session((id, subject, sealed, renew_at, generation, renewal, until, expires_at): SessionRow) -> Session {
    Session { id, subject, sealed, renew_at, generation, renewal: renewal.zip(until), expires_at }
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

/// Opens a session, in the transaction that claims what it starts from.
pub async fn open_session(tx: &mut Transaction<'_, Postgres>, new: NewSession<'_>) -> Result<()> {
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
    .execute(&mut **tx)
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

/// Takes the renewal of the session at this generation for this attempt, until `until`, unless
/// a renewal is under way: its tokens if taken. Held without a transaction: the provider is
/// called meanwhile.
pub async fn claim_renewal(
    db: &PgPool,
    id: Uuid,
    generation: i64,
    attempt: Uuid,
    until: i64,
) -> Result<Option<Vec<u8>>> {
    sqlx::query_scalar(
        "UPDATE session SET renewal = $3, renewal_until = $4
         WHERE id = $1 AND generation = $2 AND renewal IS NULL
         RETURNING sealed",
    )
    .bind(id)
    .bind(generation)
    .bind(attempt)
    .bind(until)
    .fetch_optional(db)
    .await
}

/// Keeps the renewed tokens, if the renewal is still this attempt's and the session has not
/// ended meanwhile: whether it was. Signing out meanwhile makes it false.
pub async fn finish_renewal(
    db: &PgPool,
    id: Uuid,
    attempt: Uuid,
    sealed: &[u8],
    renew_at: i64,
    now: i64,
) -> Result<bool> {
    let updated = sqlx::query(
        "UPDATE session
         SET sealed = $3, renew_at = $4, generation = generation + 1, renewal = NULL, renewal_until = NULL
         WHERE id = $1 AND renewal = $2 AND expires_at >= $5",
    )
    .bind(id)
    .bind(attempt)
    .bind(sealed)
    .bind(renew_at)
    .bind(now)
    .execute(db)
    .await?;
    Ok(updated.rows_affected() == 1)
}

/// Gives up this attempt's renewal, for another request to try.
pub async fn release_renewal(db: &PgPool, id: Uuid, attempt: Uuid) -> Result<()> {
    sqlx::query("UPDATE session SET renewal = NULL, renewal_until = NULL WHERE id = $1 AND renewal = $2")
        .bind(id)
        .bind(attempt)
        .execute(db)
        .await?;
    Ok(())
}

/// Ends the session if the renewal under way is still that attempt's: what it kept.
pub async fn end_abandoned(db: &PgPool, id: Uuid, attempt: Uuid) -> Result<Option<Vec<u8>>> {
    sqlx::query_scalar("DELETE FROM session WHERE id = $1 AND renewal = $2 RETURNING sealed")
        .bind(id)
        .bind(attempt)
        .fetch_optional(db)
        .await
}

pub async fn drop_session(db: &PgPool, id: Uuid) -> Result<()> {
    sqlx::query("DELETE FROM session WHERE id = $1").bind(id).execute(db).await?;
    Ok(())
}

/// Ends the session of that handle: what it kept, to revoke at the provider.
pub async fn close_session(db: &PgPool, handle: &[u8]) -> Result<Option<Vec<u8>>> {
    sqlx::query_scalar("DELETE FROM session WHERE handle_digest = $1 RETURNING sealed")
        .bind(handle)
        .fetch_optional(db)
        .await
}

/// What expires: in the order they are forgotten. A sign-in under way keeps no tokens.
pub const EXPIRING: [&str; 4] = ["sign_in", "consent", "handoff", "session"];

/// Forgets what expired before `now` in one of `EXPIRING`: what each row kept, sealed, for its
/// tokens to be revoked.
pub async fn expire(db: &PgPool, table: &str, now: i64) -> Result<Vec<Vec<u8>>> {
    assert!(EXPIRING.contains(&table), "a table of the sign-in");
    sqlx::query_scalar(&format!("DELETE FROM {table} WHERE expires_at < $1 RETURNING sealed"))
        .bind(now)
        .fetch_all(db)
        .await
}
