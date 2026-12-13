//! The organization's own emojis: an image under a `:name:`, shown in messages and reactions as
//! Unicode's are. Anyone adds one; whoever added it, or an administrator, takes it off. As Slack's
//! custom emojis work.

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use object_store::{ObjectStoreExt, PutPayload, path::Path as Key};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::attachments::{INLINE, Verdict, scan};
use crate::error::Error;
use crate::{App, Person};

/// The largest image, in bytes: an emoji is drawn small.
pub(crate) const MAX_SIZE: usize = 128 * 1024;

#[derive(Serialize, FromRow)]
pub(crate) struct CustomEmoji {
    name: String,
    uploader_subject: String,
}

/// A name for an emoji: lowercase letters, digits, `_`, `+` or `-`, at most 32.
fn valid_name(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_+-".contains(&b))
}

fn key(id: Uuid) -> Key {
    Key::from(format!("emoji/{id}"))
}

/// Every emoji of the organization, by name.
pub(crate) async fn list(_person: Person, State(state): State<App>) -> Result<Json<Vec<CustomEmoji>>, Error> {
    let rows =
        sqlx::query_as("SELECT name, uploader_subject FROM custom_emoji ORDER BY name").fetch_all(&state.db).await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Adding {
    name: String,
}

/// Someone adds an emoji: the request's body, an image of the type its `Content-Type` says.
pub(crate) async fn add(
    person: Person,
    State(state): State<App>,
    Query(adding): Query<Adding>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<CustomEmoji>), Error> {
    let files = state.files.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let content_type = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    if !valid_name(&adding.name) || !INLINE.contains(&content_type.as_str()) || body.is_empty() {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    if body.len() > MAX_SIZE {
        return Err(StatusCode::PAYLOAD_TOO_LARGE.into());
    }
    if let Some(clamd) = &files.clamd {
        match scan(clamd, &body).await {
            Ok(Verdict::Clean) => {}
            Ok(Verdict::Infected) => return Err(StatusCode::UNPROCESSABLE_ENTITY.into()),
            Err(error) => {
                eprintln!("Timu: antivirus at {clamd}: {error}");
                return Err(StatusCode::SERVICE_UNAVAILABLE.into());
            }
        }
    }
    let id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO custom_emoji (name, uploader_subject, content_type, size) VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO NOTHING RETURNING id",
    )
    .bind(&adding.name)
    .bind(&person.id)
    .bind(&content_type)
    .bind(body.len() as i32)
    .fetch_optional(&state.db)
    .await?;
    let id = id.ok_or(StatusCode::CONFLICT)?;
    if let Err(error) = files.store.put(&key(id), PutPayload::from_bytes(body)).await {
        eprintln!("Timu: storing emoji {}: {error}", adding.name);
        let _ = sqlx::query("DELETE FROM custom_emoji WHERE id=$1").bind(id).execute(&state.db).await;
        return Err(StatusCode::SERVICE_UNAVAILABLE.into());
    }
    Ok((StatusCode::CREATED, Json(CustomEmoji { name: adding.name, uploader_subject: person.id })))
}

/// An emoji's image, to anyone signed in.
pub(crate) async fn image(
    _person: Person,
    State(state): State<App>,
    Path(name): Path<String>,
) -> Result<Response, Error> {
    let files = state.files.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let (id, content_type): (Uuid, String) = sqlx::query_as("SELECT id, content_type FROM custom_emoji WHERE name=$1")
        .bind(&name)
        .fetch_optional(&state.db)
        .await?
        .ok_or(StatusCode::NOT_FOUND)?;
    let object = files.store.get(&key(id)).await.map_err(|error| {
        eprintln!("Timu: reading emoji {name}: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    let size = object.meta.size;
    let mut response = Response::new(Body::from_stream(object.into_stream()));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&content_type).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
    // A name may be given to another image once this one is taken off.
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=300"));
    Ok(response)
}

/// Whoever added an emoji, or an administrator, takes it off.
pub(crate) async fn remove(
    person: Person,
    State(state): State<App>,
    Path(name): Path<String>,
) -> Result<StatusCode, Error> {
    let found: Option<(Uuid, String)> = sqlx::query_as("SELECT id, uploader_subject FROM custom_emoji WHERE name=$1")
        .bind(&name)
        .fetch_optional(&state.db)
        .await?;
    let (id, uploader) = found.ok_or(StatusCode::NOT_FOUND)?;
    if uploader != person.id && !person.admin {
        return Err(StatusCode::FORBIDDEN.into());
    }
    sqlx::query("DELETE FROM custom_emoji WHERE id=$1").bind(id).execute(&state.db).await?;
    if let Some(files) = &state.files
        && let Err(error) = files.store.delete(&key(id)).await
    {
        eprintln!("Timu: removing emoji {name}: {error}");
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::valid_name;

    #[test]
    fn an_emoji_is_named_in_lowercase_letters_digits_and_a_few_signs() {
        assert!(valid_name("shipit") && valid_name("+1") && valid_name("party_parrot-2"));
        assert!(!valid_name("") && !valid_name("Ship") && !valid_name("a b") && !valid_name(&"a".repeat(33)));
    }
}
