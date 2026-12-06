use axum::extract::{Path, State};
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
    Router::new().route("/devices", get(list)).route("/devices/{id}", put(register).delete(forget)).with_state(db)
}

#[derive(Serialize, sqlx::FromRow)]
struct Device {
    id: Uuid,
    name: String,
}

#[derive(Deserialize)]
struct Registration {
    name: String,
}

async fn list(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
) -> Result<Json<Vec<Device>>, StatusCode> {
    sqlx::query_as("SELECT id, name FROM device WHERE subject = $1 ORDER BY created_at, id")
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
    sqlx::query("INSERT INTO device (subject, id, name) VALUES ($1, $2, $3) ON CONFLICT (subject, id) DO UPDATE SET name = EXCLUDED.name")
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
