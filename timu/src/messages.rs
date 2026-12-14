use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{FromRow, PgConnection};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::attachments::MAX_PER_MESSAGE;
use crate::conversations::{Kind, Page, Visibility, may_post_in, member_of, writable_by};
use crate::domain::{self, Content, File, Waiting};
use crate::error::Error;
use crate::events::{self, Event};
use crate::view::{self, COLUMNS, Message, Row};
use crate::{App, Person};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewMessage {
    /// Its text, in a conversation not encrypted.
    #[serde(default)]
    body: String,
    /// In an encrypted conversation, the message as its sender's device encrypted it (Megolm), and
    /// its franking tag, for one who reads it to prove what it said when reporting it.
    encrypted: Option<Value>,
    franking_tag: Option<String>,
    parent_id: Option<Uuid>,
    reply_to_id: Option<Uuid>,
    /// The members the message names with @. Others, and the author, are ignored.
    #[serde(default)]
    mentions: Vec<String>,
    /// Files the author sent to the conversation and no message carries yet.
    #[serde(default)]
    attachments: Vec<Uuid>,
    /// Names everyone in the channel (@channel), or those of them around (@here).
    broadcast: Option<Broadcast>,
    /// The directory's groups the message names with @: those of their members in the conversation.
    #[serde(default)]
    groups: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Broadcast {
    Channel,
    Here,
}

pub(crate) async fn send(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(mut input): Json<NewMessage>,
) -> Result<(StatusCode, Json<Message>), Error> {
    input.attachments.sort();
    input.attachments.dedup();
    // Text, files, or both; an encrypted message says something, whatever it hides.
    let empty = input.body.trim().is_empty() && input.encrypted.is_none() && input.attachments.is_empty();
    if empty {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    if input.mentions.len() > 100 || input.attachments.len() > MAX_PER_MESSAGE {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let mut tx = state.db.begin().await?;
    let kind = may_post_in(&mut tx, id, &person, input.parent_id.is_some()).await?;
    let sent = domain::Sent { body: input.body, encrypted: input.encrypted, franking_tag: input.franking_tag };
    let content = domain::content(encrypted(&mut tx, id).await?, sent).ok_or(StatusCode::BAD_REQUEST)?;
    let (body, sealed, franking_tag) = stored(&content);
    // The files it carries: in this conversation, and the author's own, not sent yet.
    let files: Vec<(String, bool, bool)> = sqlx::query_as(
        "SELECT uploader_subject, message_id IS NOT NULL, encrypted FROM attachment
         WHERE id = ANY($1) AND conversation_id = $2 FOR UPDATE",
    )
    .bind(&input.attachments)
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let carried = files.iter().all(|(uploader, sent, encrypted)| {
        domain::may_carry(&person.id, &File { uploader, sent: *sent, encrypted: *encrypted }, sealed)
    });
    if files.len() != input.attachments.len() || !carried {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    // The message it quotes, if any, and from where.
    let quoted = match input.reply_to_id {
        None => None,
        Some(quoted) => {
            let found: Option<(Option<Uuid>, String)> = sqlx::query_as(
                "SELECT parent_id, author_subject FROM message
                     WHERE id = $1 AND conversation_id = $2 AND deleted_at IS NULL",
            )
            .bind(quoted)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
            match found {
                Some((thread, author)) if domain::may_quote(input.parent_id, quoted, thread) => Some(author),
                _ => return Err(StatusCode::NOT_FOUND.into()),
            }
        }
    };
    // Who is involved: those who wrote in the thread it answers, and the author of what it quotes.
    let mut involved: Vec<String> = match input.parent_id {
        None => Vec::new(),
        Some(root) => {
            sqlx::query_scalar(
                "SELECT author_subject FROM message WHERE conversation_id = $1 AND (id = $2 OR parent_id = $2)",
            )
            .bind(id)
            .bind(root)
            .fetch_all(&mut *tx)
            .await?
        }
    };
    involved.extend(quoted);
    let members: Vec<(String, Option<domain::Notify>, bool)> =
        sqlx::query_as("SELECT subject, notify, muted FROM conversation_member WHERE conversation_id = $1")
            .bind(id)
            .fetch_all(&mut *tx)
            .await?;
    let members: Vec<(String, domain::Notify)> =
        members.into_iter().map(|(subject, chosen, muted)| (subject, domain::level(kind, chosen, muted))).collect();
    // Those a group mention or a broadcast names, told of a mention like those named one by one.
    let mut named = input.mentions.clone();
    for group in &input.groups {
        let group = person.groups.iter().find(|g| &g.id == group).ok_or(StatusCode::BAD_REQUEST)?;
        named.extend(group.members.iter().cloned());
    }
    match input.broadcast {
        Some(Broadcast::Channel) => named.extend(members.iter().map(|(subject, _)| subject.clone())),
        Some(Broadcast::Here) => {
            let subjects: Vec<&str> = members.iter().map(|(subject, _)| subject.as_str()).collect();
            let around: Vec<String> = sqlx::query_scalar(
                "SELECT subject FROM presence WHERE subject = ANY($1) AND NOT away
                 AND seen_at > now() - make_interval(secs => $2)",
            )
            .bind(&subjects)
            .bind(crate::presence::ACTIVE_FOR.as_secs_f64())
            .fetch_all(&mut *tx)
            .await?;
            named.extend(around);
        }
        None => {}
    }
    let heard = domain::who_hears(&person.id, kind, &members, &named, &involved);

    let sent: Uuid = sqlx::query_scalar(
        "INSERT INTO message (conversation_id, author_subject, body, parent_id, reply_to_id, encrypted, franking_tag)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(id)
    .bind(&person.id)
    .bind(body)
    .bind(input.parent_id)
    .bind(input.reply_to_id)
    .bind(sealed)
    .bind(franking_tag)
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| {
        if error.as_database_error().is_some_and(|e| e.is_foreign_key_violation()) {
            // A reply must point to a root message in this conversation.
            StatusCode::BAD_REQUEST.into()
        } else {
            Error::from(error)
        }
    })?;
    let (recipients, notices): (Vec<String>, Vec<&str>) =
        heard.into_iter().map(|(subject, notice)| (subject, notice.as_str())).unzip();
    sqlx::query(
        "INSERT INTO notification (recipient, kind, conversation_id, message_id)
         SELECT unnest($1::text[]), unnest($2::text[]), $3, $4",
    )
    .bind(&recipients)
    .bind(&notices)
    .bind(id)
    .bind(sent)
    .execute(&mut *tx)
    .await?;
    // Its author has seen it.
    sqlx::query("UPDATE conversation_member SET last_read = $3 WHERE conversation_id = $1 AND subject = $2")
        .bind(id)
        .bind(&person.id)
        .bind(sent)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE attachment SET message_id = $1 WHERE id = ANY($2)")
        .bind(sent)
        .bind(&input.attachments)
        .execute(&mut *tx)
        .await?;
    let row: Row =
        sqlx::query_as(&format!("SELECT {COLUMNS} FROM message WHERE id = $1")).bind(sent).fetch_one(&mut *tx).await?;
    let message = view::show(&mut tx, vec![row]).await?.remove(0);
    events::publish(&mut *tx, Event::message(id, sent, input.parent_id)).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(message)))
}

/// Whether a conversation is encrypted, read within the transaction that writes to it: held until
/// it commits, so that encryption turned on meanwhile waits for it, and no text crosses it.
pub(crate) async fn encrypted(tx: &mut PgConnection, id: Uuid) -> Result<bool, Error> {
    Ok(sqlx::query_scalar("SELECT encrypted_at IS NOT NULL FROM conversation WHERE id = $1 FOR SHARE")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StatusCode::NOT_FOUND)?)
}

/// A message's content as it is kept: its text, or its encrypted event, whether it is one, and its
/// franking tag.
fn stored(content: &Content) -> (Vec<u8>, bool, Option<&[u8]>) {
    match content {
        Content::Text(text) => (text.as_bytes().to_vec(), false, None),
        Content::Encrypted { event, franking_tag } => {
            (serde_json::to_vec(event).unwrap_or_default(), true, Some(franking_tag.as_slice()))
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct Search {
    q: String,
    before: Option<Uuid>,
}

#[derive(Serialize, FromRow)]
pub(crate) struct SearchHit {
    id: Uuid,
    parent_id: Option<Uuid>,
    author_subject: String,
    #[serde(rename = "created_at_ms", serialize_with = "view::as_millis")]
    created_at: OffsetDateTime,
    #[serde(skip)]
    conversation_id: Uuid,
    #[serde(skip)]
    body: Vec<u8>,
}

/// A search result as the API shows it: the message, the text around what was found, and its conversation.
#[derive(Serialize)]
pub(crate) struct Found {
    #[serde(flatten)]
    hit: SearchHit,
    snippet: String,
    conversation: Option<FoundIn>,
}

#[derive(Clone, Serialize, FromRow)]
pub(crate) struct FoundIn {
    id: Uuid,
    name: Option<String>,
    owner_subject: Option<String>,
    visibility: Visibility,
    #[sqlx(skip)]
    members: Vec<String>,
}

pub(crate) async fn search(
    person: Person,
    State(state): State<App>,
    Query(input): Query<Search>,
) -> Result<Json<Vec<Found>>, Error> {
    let q = input.q.trim();
    if q.is_empty() || q.chars().count() > 200 || q.contains('\0') {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let hits: Vec<SearchHit> = sqlx::query_as(
        "SELECT m.id, m.parent_id, m.author_subject, m.created_at, m.conversation_id, m.body
         FROM conversation_member cm JOIN message m ON m.conversation_id=cm.conversation_id
         WHERE cm.subject=$1 AND m.deleted_at IS NULL AND NOT m.encrypted
           AND strpos(lower(convert_from(m.body,'UTF8')), lower($2)) > 0
           AND ($3::uuid IS NULL OR m.id<$3)
         ORDER BY m.id DESC LIMIT 25",
    )
    .bind(&person.id)
    .bind(q)
    .bind(input.before)
    .fetch_all(&state.db)
    .await?;
    let ids: Vec<Uuid> = hits.iter().map(|hit| hit.conversation_id).collect();
    let mut conversations: HashMap<Uuid, FoundIn> =
        sqlx::query_as::<_, FoundIn>("SELECT id, name, owner_subject, visibility FROM conversation WHERE id = ANY($1)")
            .bind(&ids)
            .fetch_all(&state.db)
            .await?
            .into_iter()
            .map(|c| (c.id, c))
            .collect();
    let members: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT conversation_id, subject FROM conversation_member WHERE conversation_id = ANY($1) ORDER BY subject",
    )
    .bind(&ids)
    .fetch_all(&state.db)
    .await?;
    for (id, subject) in members {
        if let Some(conversation) = conversations.get_mut(&id) {
            conversation.members.push(subject);
        }
    }
    let found = hits
        .into_iter()
        .map(|hit| Found {
            snippet: view::snippet(&hit.body, q),
            conversation: conversations.get(&hit.conversation_id).cloned(),
            hit,
        })
        .collect();
    Ok(Json(found))
}

pub(crate) async fn history(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Message>>, Error> {
    member_of(&state.db, id, &person.id).await?;
    // The conversation itself: replies stay in their threads, counted on the message they answer.
    let rows: Vec<Row> = sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM message
         WHERE conversation_id=$1 AND parent_id IS NULL AND ($2::uuid IS NULL OR id < $2)
           AND (deleted_at IS NULL OR EXISTS (SELECT FROM message r WHERE r.parent_id=message.id AND r.deleted_at IS NULL))
         ORDER BY id DESC LIMIT 50"
    ))
    .bind(id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(view::show(&mut *state.db.acquire().await?, rows).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Read {
    /// The latest message seen: the marker only moves forward.
    message_id: Uuid,
}

pub(crate) async fn read(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(input): Json<Read>,
) -> Result<StatusCode, Error> {
    let mut tx = state.db.begin().await?;
    member_of(&mut *tx, id, &person.id).await?;
    let marker: Option<Uuid> = sqlx::query_scalar(
        "SELECT last_read FROM conversation_member WHERE conversation_id=$1 AND subject=$2 FOR UPDATE",
    )
    .bind(id)
    .bind(&person.id)
    .fetch_one(&mut *tx)
    .await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM message WHERE id=$1 AND conversation_id=$2)")
        .bind(input.message_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    if !exists {
        return Err(StatusCode::NOT_FOUND.into());
    }
    if let Some(marker) = domain::advance(marker, input.message_id) {
        sqlx::query("UPDATE conversation_member SET last_read=$3 WHERE conversation_id=$1 AND subject=$2")
            .bind(id)
            .bind(&person.id)
            .bind(marker)
            .execute(&mut *tx)
            .await?;
    }
    // What it now covers is no longer news.
    let waiting: Vec<(Uuid, Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT n.id, n.message_id, m.parent_id FROM notification n JOIN message m ON m.id = n.message_id
         WHERE n.recipient=$1 AND n.conversation_id=$2 AND n.read_at IS NULL",
    )
    .bind(&person.id)
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    let waiting: Vec<Waiting> =
        waiting.into_iter().map(|(id, message, thread)| Waiting { id, message, thread }).collect();
    sqlx::query("UPDATE notification SET read_at = now() WHERE id = ANY($1)")
        .bind(domain::read_up_to(&waiting, input.message_id))
        .execute(&mut *tx)
        .await?;
    // Read, the conversation's own notifications are no longer news either.
    sqlx::query(
        "UPDATE notification SET read_at = now()
         WHERE recipient=$1 AND conversation_id=$2 AND message_id IS NULL AND read_at IS NULL",
    )
    .bind(&person.id)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    events::publish(&mut *tx, Event::read(&person.id, Some(id))).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize, FromRow)]
pub(crate) struct Unread {
    conversation_id: Uuid,
    /// Messages from others after the read marker.
    unread: i64,
    /// Those of them that name the caller.
    mentions: i64,
}

/// The conversations with something unread, and how much.
pub(crate) async fn unread(person: Person, State(state): State<App>) -> Result<Json<Vec<Unread>>, Error> {
    let rows = sqlx::query_as(
        "SELECT m.conversation_id, count(*) AS unread,
                count(*) FILTER (WHERE EXISTS (
                    SELECT FROM notification
                    WHERE message_id=m.id AND recipient=$1 AND kind='mention')) AS mentions
         FROM message m JOIN conversation_member cm ON cm.conversation_id=m.conversation_id AND cm.subject=$1
         WHERE m.author_subject<>$1 AND m.parent_id IS NULL AND m.deleted_at IS NULL
           AND (cm.last_read IS NULL OR m.id > cm.last_read)
         GROUP BY m.conversation_id",
    )
    .bind(person.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Serialize, FromRow)]
pub(crate) struct Notification {
    id: Uuid,
    /// "mention", "reply", "direct" or "message"; "encrypted" when the conversation was encrypted.
    kind: String,
    conversation_id: Uuid,
    /// The conversation's own kind, "direct" or "channel", and its name.
    conversation_kind: String,
    name: Option<String>,
    /// None for one of the conversation itself.
    message_id: Option<Uuid>,
    /// The message the thread answers, for a reply: where to open it.
    thread_id: Option<Uuid>,
    /// Who wrote the message; who encrypted the conversation.
    author_subject: String,
    /// The start of the message, enough to show; none of an encrypted one, which its app reads.
    #[serde(serialize_with = "preview")]
    body: Vec<u8>,
    encrypted: bool,
    #[serde(rename = "created_at_ms", serialize_with = "view::as_millis")]
    created_at: OffsetDateTime,
    read: bool,
}

fn preview<S: serde::Serializer>(body: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&view::preview(body))
}

/// The caller's notifications, newest first, read ones included for the history.
pub(crate) async fn notifications(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Notification>>, Error> {
    let rows = sqlx::query_as(
        "SELECT n.id, n.kind, n.conversation_id, c.kind AS conversation_kind, c.name, n.message_id,
                m.parent_id AS thread_id, coalesce(m.author_subject, c.encrypted_by) AS author_subject,
                CASE WHEN coalesce(m.encrypted, true) THEN ''::bytea ELSE m.body END AS body,
                coalesce(m.encrypted, true) AS encrypted, coalesce(m.created_at, c.encrypted_at) AS created_at,
                n.read_at IS NOT NULL AS read
         FROM notification n
         LEFT JOIN message m ON m.id = n.message_id
         JOIN conversation c ON c.id = n.conversation_id
         -- Someone who left a conversation no longer hears from it.
         JOIN conversation_member cm ON cm.conversation_id = n.conversation_id AND cm.subject = n.recipient
         WHERE n.recipient=$1 AND ($2::uuid IS NULL OR n.id < $2)
         ORDER BY n.id DESC LIMIT 50",
    )
    .bind(person.id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReadNotifications {
    /// Those notifications; all of the caller's when absent.
    ids: Option<Vec<Uuid>>,
}

pub(crate) async fn read_notifications(
    person: Person,
    State(state): State<App>,
    Json(input): Json<ReadNotifications>,
) -> Result<StatusCode, Error> {
    sqlx::query(
        "UPDATE notification SET read_at = now()
         WHERE recipient=$1 AND read_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2))",
    )
    .bind(&person.id)
    .bind(input.ids)
    .execute(&state.db)
    .await?;
    events::publish(&state.db, Event::read(&person.id, None)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A thread: the message, then its replies, oldest first.
#[derive(Deserialize)]
pub(crate) struct ThreadWindow {
    from: Option<Uuid>,
}

pub(crate) async fn replies(
    person: Person,
    State(state): State<App>,
    Path((id, root)): Path<(Uuid, Uuid)>,
    Query(window): Query<ThreadWindow>,
) -> Result<Json<Vec<Message>>, Error> {
    member_of(&state.db, id, &person.id).await?;
    let rows: Vec<Row> = sqlx::query_as(&format!(
        "SELECT {COLUMNS} FROM message
         WHERE conversation_id=$1 AND (id=$2 OR (parent_id=$2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id >= $3)))
           AND EXISTS (SELECT FROM message WHERE id=$2 AND conversation_id=$1 AND parent_id IS NULL)
         ORDER BY id LIMIT 500"
    ))
    .bind(id)
    .bind(root)
    .bind(window.from)
    .fetch_all(&state.db)
    .await?;
    if rows.is_empty() {
        return Err(StatusCode::NOT_FOUND.into());
    }
    Ok(Json(view::show(&mut *state.db.acquire().await?, rows).await?))
}

/// The thread was seen: its notifications are read (the conversation's marker stays where it is).
pub(crate) async fn read_thread(
    person: Person,
    State(state): State<App>,
    Path((id, root)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, Error> {
    member_of(&state.db, id, &person.id).await?;
    sqlx::query(
        "UPDATE notification SET read_at = now()
         WHERE recipient=$1 AND conversation_id=$2 AND read_at IS NULL
           AND message_id IN (SELECT id FROM message WHERE conversation_id=$2 AND (id=$3 OR parent_id=$3))",
    )
    .bind(&person.id)
    .bind(id)
    .bind(root)
    .execute(&state.db)
    .await?;
    events::publish(&state.db, Event::read(&person.id, Some(id))).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct React {
    emoji: String,
    /// Put the emoji on the message, or take it off.
    active: bool,
}

/// A member puts an emoji on a message of their conversation, or takes theirs off.
pub(crate) async fn react(
    person: Person,
    State(state): State<App>,
    Path((id, message)): Path<(Uuid, Uuid)>,
    Json(input): Json<React>,
) -> Result<StatusCode, Error> {
    let emoji = input.emoji.trim();
    // A Unicode emoji, or one of the organization's named between colons.
    let custom = emoji.len() > 2
        && emoji.starts_with(':')
        && emoji.ends_with(':')
        && emoji[1..emoji.len() - 1]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_+-".contains(&b))
        && emoji.len() <= 34;
    if emoji.is_empty() || (emoji.len() > 32 && !custom) || emoji.chars().any(char::is_whitespace) {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    writable_by(&state.db, id, &person.id).await?;
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT FROM message WHERE id = $1 AND conversation_id = $2 AND deleted_at IS NULL)",
    )
    .bind(message)
    .bind(id)
    .fetch_one(&state.db)
    .await?;
    if !exists {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let query = if input.active {
        "INSERT INTO reaction (message_id, subject, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM reaction WHERE message_id = $1 AND subject = $2 AND emoji = $3"
    };
    let changed = sqlx::query(query).bind(message).bind(person.id).bind(emoji).execute(&state.db).await?;
    if changed.rows_affected() > 0 {
        events::publish(&state.db, Event::reaction(id, message)).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Change {
    #[serde(default)]
    body: String,
    /// In an encrypted conversation, the new message as its author's device encrypted it, and its
    /// franking tag.
    encrypted: Option<Value>,
    franking_tag: Option<String>,
}

/// A message, as someone means to change or delete it: who wrote it, whether it is gone, its
/// thread, and the conversation's kind, archiving and whether they are in it.
#[derive(FromRow)]
struct Target {
    author: String,
    deleted: bool,
    parent_id: Option<Uuid>,
    kind: Kind,
    archived: bool,
    member: bool,
    /// Its conversation is encrypted.
    encrypted: bool,
}

async fn target(tx: &mut PgConnection, id: Uuid, message: Uuid, subject: &str) -> Result<Target, Error> {
    let found: Option<Target> = sqlx::query_as(
        "SELECT m.author_subject AS author, m.deleted_at IS NOT NULL AS deleted, m.parent_id, c.kind,
                c.archived_at IS NOT NULL AS archived,
                EXISTS (SELECT FROM conversation_member WHERE conversation_id=c.id AND subject=$3) AS member,
                c.encrypted_at IS NOT NULL AS encrypted
         FROM message m JOIN conversation c ON c.id = m.conversation_id
         WHERE m.id=$2 AND m.conversation_id=$1 FOR UPDATE OF m FOR SHARE OF c",
    )
    .bind(id)
    .bind(message)
    .bind(subject)
    .fetch_optional(&mut *tx)
    .await?;
    Ok(found.ok_or(StatusCode::NOT_FOUND)?)
}

/// Its author changes a message's text: it shows as edited.
pub(crate) async fn change(
    person: Person,
    State(state): State<App>,
    Path((id, message)): Path<(Uuid, Uuid)>,
    Json(input): Json<Change>,
) -> Result<Json<Message>, Error> {
    let mut tx = state.db.begin().await?;
    let found = target(&mut tx, id, message, &person.id).await?;
    if !found.member {
        return Err(StatusCode::NOT_FOUND.into());
    }
    if !domain::may_edit(&person.id, &found.author, found.deleted) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    if !domain::may_write(found.archived) {
        return Err(StatusCode::CONFLICT.into());
    }
    let sent = domain::Sent { body: input.body, encrypted: input.encrypted, franking_tag: input.franking_tag };
    let content = domain::content(found.encrypted, sent).ok_or(StatusCode::BAD_REQUEST)?;
    // Emptied of its text, a message still says something with its files; else it is deleted instead.
    let files: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM attachment WHERE message_id=$1)")
        .bind(message)
        .fetch_one(&mut *tx)
        .await?;
    if matches!(&content, Content::Text(text) if text.trim().is_empty()) && !files {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let (body, sealed, franking_tag) = stored(&content);
    // Changed, it is the new text that a report proves.
    sqlx::query("UPDATE message SET body=$2, encrypted=$3, franking_tag=$4, edited_at=now() WHERE id=$1")
        .bind(message)
        .bind(body)
        .bind(sealed)
        .bind(franking_tag)
        .execute(&mut *tx)
        .await?;
    let row: Row = sqlx::query_as(&format!("SELECT {COLUMNS} FROM message WHERE id = $1"))
        .bind(message)
        .fetch_one(&mut *tx)
        .await?;
    events::publish(&mut *tx, Event::message(id, message, found.parent_id)).await?;
    let shown = view::show(&mut tx, vec![row]).await?.remove(0);
    tx.commit().await?;
    Ok(Json(shown))
}

/// Its author deletes a message, or an administrator in a channel: its text, files, reactions and
/// notifications go. It stays, emptied, while a thread answers it.
pub(crate) async fn delete(
    person: Person,
    State(state): State<App>,
    Path((id, message)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, Error> {
    let mut tx = state.db.begin().await?;
    let found = target(&mut tx, id, message, &person.id).await?;
    // Seen by its members, and a channel's by the administrators.
    if !found.member && !(person.admin && found.kind == Kind::Channel) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    if found.deleted {
        return Ok(StatusCode::NO_CONTENT);
    }
    if !domain::may_delete_message(&person.id, &found.author, found.kind, person.admin) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    if !domain::may_write(found.archived) {
        return Err(StatusCode::CONFLICT.into());
    }
    sqlx::query("DELETE FROM reaction WHERE message_id=$1").bind(message).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM notification WHERE message_id=$1").bind(message).execute(&mut *tx).await?;
    let files: Vec<Uuid> = sqlx::query_scalar("DELETE FROM attachment WHERE message_id=$1 RETURNING id")
        .bind(message)
        .fetch_all(&mut *tx)
        .await?;
    sqlx::query("UPDATE message SET body='', deleted_at=now() WHERE id=$1").bind(message).execute(&mut *tx).await?;
    events::publish(&mut *tx, Event::message(id, message, found.parent_id)).await?;
    tx.commit().await?;
    if let Some(store) = &state.files {
        crate::attachments::forget(store, &files).await;
    }
    Ok(StatusCode::NO_CONTENT)
}
