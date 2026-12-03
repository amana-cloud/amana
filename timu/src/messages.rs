use axum::extract::{Path, Query, State};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::conversations::{Page, db_error};
use crate::{App, Person};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewMessage {
    body: String,
    parent_id: Option<Uuid>,
}

#[derive(Serialize, FromRow)]
pub(crate) struct Message {
    id: Uuid,
    conversation_id: Uuid,
    author_subject: String,
    body: String,
    parent_id: Option<Uuid>,
    created_at_ms: i64,
}

pub(crate) async fn send(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(input): Json<NewMessage>,
) -> Result<(StatusCode, Json<Message>), StatusCode> {
    if input.body.trim().is_empty() || input.body.len() > 16 * 1024 || input.body.contains('\0') {
        return Err(StatusCode::BAD_REQUEST);
    }
    let row = sqlx::query_as(
        "INSERT INTO message (conversation_id, author_subject, body, parent_id)
         SELECT conversation_id, subject, $3, $4 FROM conversation_member WHERE conversation_id=$1 AND subject=$2
         RETURNING id, conversation_id, author_subject, convert_from(body, 'UTF8') AS body, parent_id,
                   floor(extract(epoch FROM created_at) * 1000)::bigint AS created_at_ms",
    )
    .bind(id)
    .bind(person.id)
    .bind(input.body.as_bytes())
    .bind(input.parent_id)
    .fetch_optional(&state.db)
    .await
    .map_err(|error| {
        if error.as_database_error().is_some_and(|e| e.is_foreign_key_violation()) {
            // A reply must point to a root message in this conversation.
            StatusCode::BAD_REQUEST
        } else {
            db_error(error)
        }
    })?
    .ok_or(StatusCode::NOT_FOUND)?;
    Ok((StatusCode::CREATED, Json(row)))
}

pub(crate) async fn history(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Message>>, StatusCode> {
    let rows = sqlx::query_as(
        "SELECT m.id, m.conversation_id, m.author_subject, convert_from(m.body, 'UTF8') AS body, m.parent_id,
                floor(extract(epoch FROM m.created_at) * 1000)::bigint AS created_at_ms
         FROM message m JOIN conversation_member cm ON cm.conversation_id=m.conversation_id
         WHERE cm.subject=$1 AND m.conversation_id=$2 AND ($3::uuid IS NULL OR m.id < $3)
         ORDER BY m.id DESC LIMIT 50",
    )
    .bind(&person.id)
    .bind(id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await
    .map_err(db_error)?;
    if rows.is_empty() {
        let member: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT FROM conversation_member WHERE conversation_id=$1 AND subject=$2)",
        )
        .bind(id)
        .bind(person.id)
        .fetch_one(&state.db)
        .await
        .map_err(db_error)?;
        if !member {
            return Err(StatusCode::NOT_FOUND);
        }
    }
    Ok(Json(rows))
}
