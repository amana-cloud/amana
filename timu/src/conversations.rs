use axum::extract::{Query, State};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::{App, Person};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Open {
    Direct {
        members: Vec<String>,
    },
    Channel {
        name: String,
        #[serde(default)]
        members: Vec<String>,
    },
}

#[derive(Serialize, FromRow)]
pub(crate) struct Conversation {
    id: Uuid,
    kind: String,
    name: Option<String>,
    directory_group_id: Option<String>,
    members: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct Page {
    pub before: Option<Uuid>,
}

pub(crate) fn db_error(error: sqlx::Error) -> StatusCode {
    eprintln!("Timu database error: {error}");
    StatusCode::SERVICE_UNAVAILABLE
}

pub(crate) async fn list(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Conversation>>, StatusCode> {
    let rows = sqlx::query_as(
        "SELECT c.id, c.kind, c.name, c.directory_group_id,
                ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id ORDER BY subject COLLATE \"C\") AS members
         FROM conversation c JOIN conversation_member m ON m.conversation_id=c.id
         WHERE m.subject=$1 AND ($2::uuid IS NULL OR c.id < $2) ORDER BY c.id DESC LIMIT 50"
    ).bind(person.id).bind(page.before).fetch_all(&state.db).await.map_err(db_error)?;
    Ok(Json(rows))
}

pub(crate) async fn open(
    person: Person,
    State(state): State<App>,
    Json(input): Json<Open>,
) -> Result<(StatusCode, Json<Conversation>), StatusCode> {
    let (kind, name, mut members) = match input {
        Open::Direct { members } => ("direct", None, members),
        Open::Channel { name, members } => {
            let name = name.trim();
            if name.is_empty() || name.len() > 255 || name.contains('\0') {
                return Err(StatusCode::BAD_REQUEST);
            }
            ("channel", Some(name.to_owned()), members)
        }
    };
    members.push(person.id.clone());
    members.sort();
    members.dedup();
    if kind == "direct" && members.len() < 2 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let directory: std::collections::HashSet<_> = person.colleagues.iter().map(|user| &user.id).collect();
    if members.iter().any(|id| id != &person.id && !directory.contains(id)) {
        return Err(StatusCode::BAD_REQUEST);
    }

    let mut tx = state.db.begin().await.map_err(db_error)?;
    if kind == "direct" {
        // Serialize opens of the same participant set, including simultaneous opens by different people.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended(array_to_json($1::text[])::text, 0))")
            .bind(&members)
            .execute(&mut *tx)
            .await
            .map_err(db_error)?;
        let existing = sqlx::query_scalar(
            "SELECT c.id FROM conversation c JOIN conversation_member mine ON mine.conversation_id=c.id
             WHERE mine.subject=$1 AND c.kind='direct'
               AND ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id ORDER BY subject COLLATE \"C\")=$2
             ORDER BY c.id LIMIT 1"
        ).bind(&person.id).bind(&members).fetch_optional(&mut *tx).await.map_err(db_error)?;
        if let Some(id) = existing {
            tx.commit().await.map_err(db_error)?;
            return Ok((
                StatusCode::OK,
                Json(Conversation { id, kind: kind.into(), name, directory_group_id: None, members }),
            ));
        }
    }
    let id = sqlx::query_scalar("INSERT INTO conversation(kind,name) VALUES($1,$2) RETURNING id")
        .bind(kind)
        .bind(&name)
        .fetch_one(&mut *tx)
        .await
        .map_err(db_error)?;
    sqlx::query("INSERT INTO conversation_member(conversation_id,subject) SELECT $1, unnest($2::text[])")
        .bind(id)
        .bind(&members)
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
    tx.commit().await.map_err(db_error)?;
    Ok((StatusCode::CREATED, Json(Conversation { id, kind: kind.into(), name, directory_group_id: None, members })))
}
