//! What an account keeps for its devices, by type, as Matrix's account data: above all its secrets,
//! encrypted on a device by its recovery key (the private cross-signing keys, the key backup's
//! key), which the server can neither read nor check. Only the account's devices read and write
//! them, each giving its secret. A secret kept is the account's way back: replacing it asks for the
//! person's password, as replacing the account's keys does.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::cross_signing::{check_password, refused};
use crate::{Devices, Subject, failed, secret};

/// The longest type, the largest content, and the most types one account keeps.
const MAX_TYPE: usize = 255;
const MAX_CONTENT: usize = 64 * 1024;
const MAX_TYPES: i64 = 100;
/// Serializes the writes of one account's data.
const DATA_LOCK: i64 = 18267507;

/// Whether a type is a name Matrix would give: printable ASCII, not too long.
pub(crate) fn valid_type(kind: &str) -> bool {
    !kind.is_empty() && kind.len() <= MAX_TYPE && kind.bytes().all(|byte| byte.is_ascii_graphic())
}

/// Whether data of this type is one of the account's secrets, or what opens them: the secret
/// storage's keys, the private cross-signing keys, the key backup's key.
pub(crate) fn guarded(kind: &str) -> bool {
    ["m.secret_storage.", "m.cross_signing.", "m.megolm_backup."].iter().any(|prefix| kind.starts_with(prefix))
}

/// What writing data changes, from what the account keeps of its type.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Write {
    /// The same content again: nothing.
    Same,
    /// Kept where there was none, or over data anyone may change.
    Free,
    /// Over a secret: the person's password first.
    Guarded,
}

pub(crate) fn write(kind: &str, current: Option<&Value>, content: &Value) -> Write {
    match current {
        Some(current) if current == content => Write::Same,
        Some(_) if guarded(kind) => Write::Guarded,
        _ => Write::Free,
    }
}

/// Data to keep, and the person's password when it replaces a secret (Matrix's password stage).
#[derive(Deserialize)]
pub(crate) struct Kept {
    content: Value,
    #[serde(default)]
    auth: Option<Value>,
}

/// The data of this type the account keeps, to one of its devices.
pub(crate) async fn read(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(kind): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    if !valid_type(&kind) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // The device held while it reads: one forgotten meanwhile reads nothing.
    let mut tx = devices.db.begin().await.map_err(failed)?;
    secret::acting_held(&mut tx, &subject, &headers).await?;
    let content: Option<Value> =
        sqlx::query_scalar("SELECT content FROM account_data WHERE subject = $1 AND type = $2")
            .bind(&subject)
            .bind(&kind)
            .fetch_optional(&mut *tx)
            .await
            .map_err(failed)?;
    tx.commit().await.map_err(failed)?;
    let content = content.ok_or(StatusCode::NOT_FOUND)?;
    Ok(Json(json!({ "content": content })))
}

/// Keeps data of this type for the account, from one of its devices: over a secret, once the
/// person gave their password.
pub(crate) async fn keep(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(kind): Path<String>,
    headers: HeaderMap,
    Json(kept): Json<Kept>,
) -> Response {
    match keep_data(&devices, &subject, &kind, &headers, kept).await {
        Ok(()) => Json(json!({})).into_response(),
        Err(refusal) => *refusal,
    }
}

async fn keep_data(
    devices: &Devices,
    subject: &str,
    kind: &str,
    headers: &HeaderMap,
    kept: Kept,
) -> Result<(), Box<Response>> {
    let text = kept.content.to_string();
    // PostgreSQL keeps no NUL character in JSON.
    if !valid_type(kind) || !kept.content.is_object() || text.len() > MAX_CONTENT || text.contains("\\u0000") {
        return Err(refused(StatusCode::BAD_REQUEST));
    }
    let current = |db| async move {
        sqlx::query_scalar::<_, Value>("SELECT content FROM account_data WHERE subject = $1 AND type = $2")
            .bind(subject)
            .bind(kind)
            .fetch_optional(db)
            .await
    };
    {
        let mut db = devices.db.acquire().await.map_err(|e| refused(failed(e)))?;
        secret::acting(&mut db, subject, headers).await.map_err(refused)?;
    }
    // The password asked for, and checked, before the lock: the provider may take its time.
    let before = current(&devices.db).await.map_err(|e| refused(failed(e)))?;
    let checked = match write(kind, before.as_ref(), &kept.content) {
        Write::Guarded => {
            check_password(devices, subject, kept.auth.as_ref()).await?;
            true
        }
        _ => false,
    };
    let mut tx = devices.db.begin().await.map_err(|e| refused(failed(e)))?;
    // The device held until the write commits: one forgotten meanwhile writes nothing.
    secret::acting_held(&mut tx, subject, headers).await.map_err(refused)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))")
        .bind(subject)
        .bind(DATA_LOCK)
        .execute(&mut *tx)
        .await
        .map_err(|e| refused(failed(e)))?;
    // Read again under the lock: another write may have come meanwhile.
    let now: Option<Value> = sqlx::query_scalar("SELECT content FROM account_data WHERE subject = $1 AND type = $2")
        .bind(subject)
        .bind(kind)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| refused(failed(e)))?;
    match write(kind, now.as_ref(), &kept.content) {
        Write::Same => return Ok(()),
        Write::Guarded if !checked => {
            return Err(crate::cross_signing::conflict(
                "password-needed",
                "Replacing the account's secrets asks for its password",
            ));
        }
        _ => {}
    }
    if now.is_none() {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM account_data WHERE subject = $1")
            .bind(subject)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| refused(failed(e)))?;
        if count >= MAX_TYPES {
            return Err(refused(StatusCode::TOO_MANY_REQUESTS));
        }
    }
    sqlx::query(
        "INSERT INTO account_data (subject, type, content) VALUES ($1, $2, $3)
         ON CONFLICT (subject, type) DO UPDATE SET content = excluded.content, updated_at = now()",
    )
    .bind(subject)
    .bind(kind)
    .bind(&kept.content)
    .execute(&mut *tx)
    .await
    .map_err(|e| refused(failed(e)))?;
    tx.commit().await.map_err(|e| refused(failed(e)))?;
    Ok(())
}

/// The person's password, when the data removed is a secret.
#[derive(Deserialize, Default)]
pub(crate) struct Removal {
    #[serde(default)]
    auth: Option<Value>,
}

/// Removes data of this type the account keeps, from one of its devices: a secret, once the person
/// gave their password. Its type is free again.
pub(crate) async fn remove(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(kind): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    // No body, or `null`, for data anyone may remove.
    let removal = match serde_json::from_slice::<Option<Removal>>(&body) {
        _ if body.is_empty() => Removal::default(),
        Ok(removal) => removal.unwrap_or_default(),
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    match remove_data(&devices, &subject, &kind, &headers, removal).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(refusal) => *refusal,
    }
}

async fn remove_data(
    devices: &Devices,
    subject: &str,
    kind: &str,
    headers: &HeaderMap,
    removal: Removal,
) -> Result<(), Box<Response>> {
    if !valid_type(kind) {
        return Err(refused(StatusCode::BAD_REQUEST));
    }
    {
        let mut db = devices.db.acquire().await.map_err(|e| refused(failed(e)))?;
        secret::acting(&mut db, subject, headers).await.map_err(refused)?;
    }
    if guarded(kind) {
        check_password(devices, subject, removal.auth.as_ref()).await?;
    }
    let mut tx = devices.db.begin().await.map_err(|e| refused(failed(e)))?;
    secret::acting_held(&mut tx, subject, headers).await.map_err(refused)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))")
        .bind(subject)
        .bind(DATA_LOCK)
        .execute(&mut *tx)
        .await
        .map_err(|e| refused(failed(e)))?;
    sqlx::query("DELETE FROM account_data WHERE subject = $1 AND type = $2")
        .bind(subject)
        .bind(kind)
        .execute(&mut *tx)
        .await
        .map_err(|e| refused(failed(e)))?;
    tx.commit().await.map_err(|e| refused(failed(e)))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_type_is_printable_ascii_and_not_too_long() {
        assert!(valid_type("m.secret_storage.default_key"));
        assert!(!valid_type(""));
        assert!(!valid_type("with space"));
        assert!(!valid_type(&"a".repeat(256)));
    }

    #[test]
    fn a_secret_kept_is_replaced_only_with_the_password_anything_else_freely() {
        let secret = "m.secret_storage.default_key";
        let (old, new) = (json!({ "key": "a" }), json!({ "key": "b" }));
        assert_eq!(write(secret, None, &new), Write::Free);
        assert_eq!(write(secret, Some(&new), &new), Write::Same);
        assert_eq!(write(secret, Some(&old), &new), Write::Guarded);
        assert_eq!(write("m.cross_signing.master", Some(&old), &new), Write::Guarded);
        assert_eq!(write("m.megolm_backup.v1", Some(&old), &new), Write::Guarded);
        assert_eq!(write("org.example.settings", Some(&old), &new), Write::Free);
    }
}
