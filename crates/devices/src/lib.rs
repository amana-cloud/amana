use axum::extract::{Path, State};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use uuid::Uuid;

use axum::{
    Extension, Json, Router,
    http::StatusCode,
    routing::{get, put},
};
use serde::{Deserialize, Serialize};
pub use sqlx::PgPool;

/// Inserted by the host after it authenticates the enabled account.
#[derive(Clone)]
pub struct Subject(pub String);

pub fn router(db: PgPool) -> Router {
    Router::new()
        .route("/devices", get(list))
        .route("/devices/{id}", put(register).delete(forget))
        .route("/devices/{id}/keys", put(publish_keys))
        .with_state(db)
}

#[derive(Serialize, sqlx::FromRow)]
struct Device {
    id: Uuid,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ed25519: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    curve25519: Option<String>,
}

#[derive(Deserialize)]
struct Registration {
    name: String,
}

async fn list(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
) -> Result<Json<Vec<Device>>, StatusCode> {
    sqlx::query_as("SELECT id, name, ed25519, curve25519 FROM device WHERE subject = $1 ORDER BY created_at, id")
        .bind(subject)
        .fetch_all(&db)
        .await
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn register(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    Json(input): Json<Registration>,
) -> Result<StatusCode, StatusCode> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    sqlx::query("INSERT INTO device (subject, id, name) VALUES ($1, $2, $3) ON CONFLICT (subject, id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()")
        .bind(subject)
        .bind(id)
        .bind(name)
        .execute(&db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn forget(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, StatusCode> {
    sqlx::query("DELETE FROM device WHERE subject = $1 AND id = $2")
        .bind(subject)
        .bind(id)
        .execute(&db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdentityKeys {
    ed25519: String,
    curve25519: String,
}

async fn publish_keys(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    Json(keys): Json<IdentityKeys>,
) -> Result<StatusCode, StatusCode> {
    for key in [&keys.ed25519, &keys.curve25519] {
        if key.len() != 43 || STANDARD_NO_PAD.decode(key).map_or(true, |bytes| bytes.len() != 32) {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    let written = sqlx::query(
        "UPDATE device SET ed25519 = $3, curve25519 = $4, updated_at = now()
        WHERE subject = $1 AND id = $2 AND (ed25519 IS NULL OR (ed25519 = $3 AND curve25519 = $4))",
    )
    .bind(&subject)
    .bind(id)
    .bind(keys.ed25519)
    .bind(keys.curve25519)
    .execute(&db)
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if written.rows_affected() == 0 {
        // Told apart so that a client can re-register a forgotten device instead of rotating.
        let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM device WHERE subject = $1 AND id = $2)")
            .bind(subject)
            .bind(id)
            .fetch_one(&db)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        return Err(if exists { StatusCode::CONFLICT } else { StatusCode::NOT_FOUND });
    }
    Ok(StatusCode::NO_CONTENT)
}
