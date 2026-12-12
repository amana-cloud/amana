use axum::extract::{Path, Query, State};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgConnection, PgExecutor};
use uuid::Uuid;

use crate::domain;
use crate::error::Error;
use crate::events::{self, Event};
use crate::{App, Person};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub(crate) enum Visibility {
    #[default]
    Private,
    Public,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub(crate) enum Kind {
    Direct,
    Channel,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Open {
    Direct {
        members: Vec<String>,
    },
    Channel {
        name: String,
        #[serde(default)]
        visibility: Visibility,
        #[serde(default)]
        members: Vec<String>,
    },
}

#[derive(Serialize, FromRow)]
pub(crate) struct Conversation {
    id: Uuid,
    kind: Kind,
    name: Option<String>,
    directory_group_id: Option<String>,
    visibility: Visibility,
    owner_subject: Option<String>,
    members: Vec<String>,
}

#[derive(Deserialize)]
pub(crate) struct Page {
    pub before: Option<Uuid>,
}

/// The kind of a conversation the person is a member of. To anyone else, it is not found.
pub(crate) async fn member_of<'e>(db: impl PgExecutor<'e>, id: Uuid, subject: &str) -> Result<Kind, Error> {
    let kind = sqlx::query_scalar(
        "SELECT c.kind FROM conversation c JOIN conversation_member m ON m.conversation_id = c.id
         WHERE c.id = $1 AND m.subject = $2",
    )
    .bind(id)
    .bind(subject)
    .fetch_optional(db)
    .await?;
    Ok(kind.ok_or(StatusCode::NOT_FOUND)?)
}

pub(crate) async fn list(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Conversation>>, Error> {
    let rows = sqlx::query_as(
        "SELECT c.id, c.kind, c.name, c.directory_group_id, c.visibility, c.owner_subject,
                ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id ORDER BY subject COLLATE \"C\") AS members
         FROM conversation c JOIN conversation_member m ON m.conversation_id=c.id
         WHERE m.subject=$1 AND ($2::uuid IS NULL OR c.id < $2) ORDER BY c.id DESC LIMIT 50"
    ).bind(person.id).bind(page.before).fetch_all(&state.db).await?;
    Ok(Json(rows))
}

pub(crate) async fn open(
    person: Person,
    State(state): State<App>,
    Json(input): Json<Open>,
) -> Result<(StatusCode, Json<Conversation>), Error> {
    let (kind, name, visibility, owner_subject, mut members) = match input {
        Open::Direct { members } => (Kind::Direct, None, Visibility::Private, None, members),
        Open::Channel { name, visibility, members } => {
            let name = name.trim();
            if name.is_empty() || name.len() > 255 || name.contains('\0') {
                return Err(StatusCode::BAD_REQUEST.into());
            }
            (Kind::Channel, Some(name.to_owned()), visibility, Some(person.id.clone()), members)
        }
    };
    members.push(person.id.clone());
    members.sort();
    members.dedup();
    if kind == Kind::Direct && members.len() < 2 {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    validate_members(&person, &members)?;

    let mut tx = state.db.begin().await?;
    if kind == Kind::Direct {
        // Serialize opens of the same participant set, including simultaneous opens by different people.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended(array_to_json($1::text[])::text, 0))")
            .bind(&members)
            .execute(&mut *tx)
            .await?;
        // The person's direct conversations, each with its members.
        let mut candidates: Vec<(Uuid, Vec<String>)> = sqlx::query_as(
            "SELECT c.id, array_agg(m.subject) FROM conversation c
             JOIN conversation_member mine ON mine.conversation_id=c.id
             JOIN conversation_member m ON m.conversation_id=c.id
             WHERE mine.subject=$1 AND c.kind='direct' GROUP BY c.id",
        )
        .bind(&person.id)
        .fetch_all(&mut *tx)
        .await?;
        candidates.iter_mut().for_each(|(_, members)| members.sort());
        if let Some(id) = domain::already_open(&candidates, &members) {
            let row = conversation(&mut tx, id).await?;
            tx.commit().await?;
            return Ok((StatusCode::OK, Json(row)));
        }
    }
    let id = sqlx::query_scalar(
        "INSERT INTO conversation(kind,name,visibility,owner_subject) VALUES($1,$2,$3,$4) RETURNING id",
    )
    .bind(kind)
    .bind(&name)
    .bind(visibility)
    .bind(&owner_subject)
    .fetch_one(&mut *tx)
    .await?;
    add_members(&mut tx, id, &members).await?;
    let row = conversation(&mut tx, id).await?;
    events::publish(&mut *tx, Event::conversation(id)).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(row)))
}

fn validate_members(person: &Person, members: &[String]) -> Result<(), Error> {
    let directory: std::collections::HashSet<_> = person.colleagues.iter().map(|user| &user.id).collect();
    if members.iter().any(|id| id != &person.id && !directory.contains(id)) {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    Ok(())
}

#[derive(Serialize, FromRow)]
pub(crate) struct PublicChannel {
    id: Uuid,
    name: String,
}

pub(crate) async fn discover(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<PublicChannel>>, Error> {
    let rows = sqlx::query_as(
        "SELECT id, name FROM conversation c WHERE visibility='public'
         AND NOT EXISTS (SELECT FROM conversation_member WHERE conversation_id=c.id AND subject=$1)
         AND ($2::uuid IS NULL OR id<$2) ORDER BY id DESC LIMIT 50",
    )
    .bind(person.id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

/// Adds members to a conversation, those already in it left as they are; how many were added.
/// Someone who joins starts at the latest message: the history before it is not news to them.
async fn add_members(tx: &mut PgConnection, id: Uuid, subjects: &[String]) -> Result<u64, Error> {
    let latest: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM message WHERE conversation_id=$1 ORDER BY id DESC LIMIT 1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    let added = sqlx::query(
        "INSERT INTO conversation_member(conversation_id,subject,last_read) SELECT $1, unnest($2::text[]), $3
         ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(subjects)
    .bind(latest)
    .execute(&mut *tx)
    .await?;
    Ok(added.rows_affected())
}

async fn conversation(db: &mut PgConnection, id: Uuid) -> Result<Conversation, Error> {
    Ok(sqlx::query_as(
        "SELECT id, kind, name, directory_group_id, visibility, owner_subject,
         ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id ORDER BY subject COLLATE \"C\") AS members
         FROM conversation c WHERE id=$1",
    ).bind(id).fetch_one(db).await?)
}

pub(crate) async fn join(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Json<Conversation>, Error> {
    let mut tx = state.db.begin().await?;
    let visibility = sqlx::query_scalar("SELECT visibility FROM conversation WHERE id=$1 FOR UPDATE")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
    if !visibility.is_some_and(domain::may_join) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    if add_members(&mut tx, id, &[person.id]).await? > 0 {
        events::publish(&mut *tx, Event::conversation(id)).await?;
    }
    let row = conversation(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(row))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ChannelSettings {
    visibility: Option<Visibility>,
    #[serde(default)]
    add_members: Vec<String>,
}

pub(crate) async fn manage(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(input): Json<ChannelSettings>,
) -> Result<Json<Conversation>, Error> {
    validate_members(&person, &input.add_members)?;
    let mut tx = state.db.begin().await?;
    let found: Option<(Kind, Option<String>)> =
        sqlx::query_as("SELECT kind, owner_subject FROM conversation WHERE id=$1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    if !found.is_some_and(|(kind, owner)| domain::may_manage(&person.id, kind, owner.as_deref())) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    if let Some(visibility) = input.visibility {
        sqlx::query("UPDATE conversation SET visibility=$2 WHERE id=$1")
            .bind(id)
            .bind(visibility)
            .execute(&mut *tx)
            .await?;
    }
    add_members(&mut tx, id, &input.add_members).await?;
    events::publish(&mut *tx, Event::conversation(id)).await?;
    let row = conversation(&mut tx, id).await?;
    tx.commit().await?;
    Ok(Json(row))
}
