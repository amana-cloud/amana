use axum::extract::{Path, Query, State};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::attachments::MAX_PER_MESSAGE;
use crate::conversations::{Page, db_error};
use crate::events::{self, Event};
use crate::{App, Person};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewMessage {
    body: String,
    parent_id: Option<Uuid>,
    reply_to_id: Option<Uuid>,
    /// The members the message names with @. Others, and the author, are ignored.
    #[serde(default)]
    mentions: Vec<String>,
    /// Files the author sent to the conversation and no message carries yet.
    #[serde(default)]
    attachments: Vec<Uuid>,
}

#[derive(Serialize, FromRow)]
pub(crate) struct Message {
    id: Uuid,
    conversation_id: Uuid,
    author_subject: String,
    body: String,
    parent_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quote: Option<serde_json::Value>,
    created_at_ms: i64,
    /// Of a message with a thread: how many replies, and when the last one came.
    reply_count: i64,
    last_reply_at_ms: Option<i64>,
    /// `[{"emoji":"👍","subjects":["…"]}]`, in the order the emojis were first put.
    reactions: serde_json::Value,
    /// `[{"id","name","content_type","size"}]`, in the order they were sent.
    attachments: serde_json::Value,
}

/// The columns of a message as the API shows it, from `m`, its thread counted.
const MESSAGE: &str = "m.id, m.conversation_id, m.author_subject, convert_from(m.body, 'UTF8') AS body, m.parent_id,
    (SELECT json_build_object('id', q.id, 'author_subject', q.author_subject, 'excerpt',
        coalesce(nullif(left(convert_from(q.body, 'UTF8'), 160), ''),
            (SELECT name FROM attachment WHERE message_id=q.id ORDER BY id LIMIT 1), ''))
        FROM message q WHERE q.id=m.reply_to_id AND q.conversation_id=m.conversation_id) AS quote,
    floor(extract(epoch FROM m.created_at) * 1000)::bigint AS created_at_ms,
    (SELECT count(*) FROM message r WHERE r.parent_id = m.id) AS reply_count,
    (SELECT floor(extract(epoch FROM max(r.created_at)) * 1000)::bigint FROM message r WHERE r.parent_id = m.id)
        AS last_reply_at_ms,
    coalesce((
        SELECT json_agg(json_build_object('emoji', emoji, 'subjects', subjects) ORDER BY first)
        FROM (SELECT emoji, array_agg(subject ORDER BY created_at) AS subjects, min(created_at) AS first
              FROM reaction WHERE message_id = m.id GROUP BY emoji) g
    ), '[]'::json) AS reactions,
    coalesce((
        SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'content_type', a.content_type, 'size', a.size)
                        ORDER BY a.id)
        FROM attachment a WHERE a.message_id = m.id
    ), '[]'::json) AS attachments";

pub(crate) async fn send(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(mut input): Json<NewMessage>,
) -> Result<(StatusCode, Json<Message>), StatusCode> {
    input.attachments.sort();
    input.attachments.dedup();
    // Text, files, or both.
    let empty = input.body.trim().is_empty() && input.attachments.is_empty();
    if empty || input.body.len() > 16 * 1024 || input.body.contains('\0') {
        return Err(StatusCode::BAD_REQUEST);
    }
    if input.mentions.len() > 100 || input.attachments.len() > MAX_PER_MESSAGE {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut tx = state.db.begin().await.map_err(db_error)?;
    if !input.attachments.is_empty() {
        // The author's own files, sent to this conversation and carried by no message yet.
        let free: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM attachment
             WHERE id = ANY($1) AND conversation_id = $2 AND uploader_subject = $3 AND message_id IS NULL
             FOR UPDATE",
        )
        .bind(&input.attachments)
        .bind(id)
        .bind(&person.id)
        .fetch_all(&mut *tx)
        .await
        .map_err(db_error)?;
        if free.len() != input.attachments.len() {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    // One statement: the message, a notification for each member it concerns (named with @, in
    // the thread it answers, or in a direct conversation), and the author's own read marker.
    let sent: Uuid = sqlx::query_scalar(
        "WITH quoted AS (
             SELECT author_subject FROM message WHERE conversation_id=$1 AND id=$7
             AND (parent_id IS NOT DISTINCT FROM $4::uuid OR id=$4)
         ), thread AS (
             -- Who wrote in the thread a reply goes to: its author and those who answered.
             SELECT author_subject AS subject FROM message
             WHERE $4::uuid IS NOT NULL AND conversation_id = $1 AND (id = $4 OR parent_id = $4)
             UNION ALL SELECT author_subject FROM quoted
         ), sent AS (
             INSERT INTO message (conversation_id, author_subject, body, parent_id, reply_to_id)
             SELECT conversation_id, subject, $3, $4, $7 FROM conversation_member WHERE conversation_id=$1 AND subject=$2
             AND ($7::uuid IS NULL OR EXISTS (SELECT FROM quoted))
             RETURNING id, conversation_id
         ), notified AS (
             INSERT INTO notification (recipient, kind, conversation_id, message_id)
             SELECT cm.subject,
                    CASE WHEN cm.subject = ANY($5) THEN 'mention'
                         WHEN cm.subject IN (SELECT subject FROM thread) THEN 'reply'
                         ELSE 'direct' END,
                    sent.conversation_id, sent.id
             FROM sent
             JOIN conversation c ON c.id = sent.conversation_id
             JOIN conversation_member cm ON cm.conversation_id = sent.conversation_id
             WHERE cm.subject <> $2
               AND (cm.subject = ANY($5) OR c.kind = 'direct' OR cm.subject IN (SELECT subject FROM thread))
         ), seen AS (
             UPDATE conversation_member SET last_read = (SELECT id FROM sent)
             WHERE conversation_id=$1 AND subject=$2 AND EXISTS (SELECT FROM sent)
         ), carried AS (
             UPDATE attachment SET message_id = (SELECT id FROM sent)
             WHERE id = ANY($6) AND EXISTS (SELECT FROM sent)
         )
         SELECT id FROM sent",
    )
    .bind(id)
    .bind(&person.id)
    .bind(input.body.as_bytes())
    .bind(input.parent_id)
    .bind(&input.mentions)
    .bind(&input.attachments)
    .bind(input.reply_to_id)
    .fetch_optional(&mut *tx)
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
    let message = sqlx::query_as(&format!("SELECT {MESSAGE} FROM message m WHERE m.id = $1"))
        .bind(sent)
        .fetch_one(&mut *tx)
        .await
        .map_err(db_error)?;
    events::publish(&mut *tx, Event::message(id, sent, input.parent_id)).await.map_err(db_error)?;
    tx.commit().await.map_err(db_error)?;
    Ok((StatusCode::CREATED, Json(message)))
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
    created_at_ms: i64,
    snippet: String,
    conversation: serde_json::Value,
}

pub(crate) async fn search(
    person: Person,
    State(state): State<App>,
    Query(input): Query<Search>,
) -> Result<Json<Vec<SearchHit>>, StatusCode> {
    let q = input.q.trim();
    if q.is_empty() || q.chars().count() > 200 || q.contains('\0') {
        return Err(StatusCode::BAD_REQUEST);
    }
    let rows = sqlx::query_as(
        "SELECT m.id, m.parent_id, m.author_subject,
          floor(extract(epoch FROM m.created_at)*1000)::bigint AS created_at_ms,
          substring(txt.body FROM greatest(1, hit.pos-45) FOR 240) AS snippet,
          jsonb_build_object('id',c.id,'name',c.name,'owner_subject',c.owner_subject,'visibility',c.visibility,
            'members', ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id ORDER BY subject)) AS conversation
         FROM conversation_member cm
         JOIN conversation c ON c.id=cm.conversation_id
         JOIN message m ON m.conversation_id=c.id
         CROSS JOIN LATERAL (SELECT convert_from(m.body,'UTF8') AS body) txt
         CROSS JOIN LATERAL (SELECT strpos(lower(txt.body),lower($2)) AS pos) hit
         WHERE cm.subject=$1 AND hit.pos>0 AND ($3::uuid IS NULL OR m.id<$3)
         ORDER BY m.id DESC LIMIT 25"
    ).bind(person.id).bind(q).bind(input.before).fetch_all(&state.db).await.map_err(db_error)?;
    Ok(Json(rows))
}

pub(crate) async fn history(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Message>>, StatusCode> {
    // The conversation itself: replies stay in their threads, counted on the message they answer.
    let rows = sqlx::query_as(&format!(
        "SELECT {MESSAGE}
         FROM message m JOIN conversation_member cm ON cm.conversation_id=m.conversation_id
         WHERE cm.subject=$1 AND m.conversation_id=$2 AND m.parent_id IS NULL AND ($3::uuid IS NULL OR m.id < $3)
         ORDER BY m.id DESC LIMIT 50"
    ))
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
) -> Result<StatusCode, StatusCode> {
    // The marker moves forward, and what it now covers is no longer news.
    let member: Option<bool> = sqlx::query_scalar(
        "WITH marked AS (
             UPDATE conversation_member SET last_read = CASE
                 WHEN last_read IS NULL OR last_read < $3 THEN $3 ELSE last_read END
             WHERE conversation_id=$1 AND subject=$2
               AND EXISTS (SELECT FROM message WHERE id=$3 AND conversation_id=$1)
             RETURNING true AS member
         ), cleared AS (
             UPDATE notification SET read_at = now()
             WHERE recipient=$2 AND conversation_id=$1 AND message_id <= $3 AND read_at IS NULL
               AND EXISTS (SELECT FROM marked)
               -- A thread's replies are read in the thread.
               AND message_id IN (SELECT id FROM message WHERE conversation_id=$1 AND parent_id IS NULL)
         )
         SELECT member FROM marked",
    )
    .bind(id)
    .bind(&person.id)
    .bind(input.message_id)
    .fetch_optional(&state.db)
    .await
    .map_err(db_error)?;
    member.ok_or(StatusCode::NOT_FOUND)?;
    events::publish(&state.db, Event::read(&person.id, Some(id))).await.map_err(db_error)?;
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
pub(crate) async fn unread(person: Person, State(state): State<App>) -> Result<Json<Vec<Unread>>, StatusCode> {
    let rows = sqlx::query_as(
        "SELECT m.conversation_id, count(*) AS unread,
                count(*) FILTER (WHERE EXISTS (
                    SELECT FROM notification
                    WHERE message_id=m.id AND recipient=$1 AND kind='mention')) AS mentions
         FROM message m JOIN conversation_member cm ON cm.conversation_id=m.conversation_id AND cm.subject=$1
         WHERE m.author_subject<>$1 AND m.parent_id IS NULL AND (cm.last_read IS NULL OR m.id > cm.last_read)
         GROUP BY m.conversation_id",
    )
    .bind(person.id)
    .fetch_all(&state.db)
    .await
    .map_err(db_error)?;
    Ok(Json(rows))
}

#[derive(Serialize, FromRow)]
pub(crate) struct Notification {
    id: Uuid,
    /// "mention" or "direct".
    kind: String,
    conversation_id: Uuid,
    /// The conversation's own kind, "direct" or "channel", and its name.
    conversation_kind: String,
    name: Option<String>,
    message_id: Uuid,
    /// The message the thread answers, for a reply: where to open it.
    thread_id: Option<Uuid>,
    author_subject: String,
    /// The start of the message, enough to show.
    body: String,
    created_at_ms: i64,
    read: bool,
}

/// The caller's notifications, newest first, read ones included for the history.
pub(crate) async fn notifications(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Notification>>, StatusCode> {
    let rows = sqlx::query_as(
        "SELECT n.id, n.kind, n.conversation_id, c.kind AS conversation_kind, c.name, n.message_id,
                m.parent_id AS thread_id, m.author_subject, left(convert_from(m.body, 'UTF8'), 200) AS body,
                floor(extract(epoch FROM m.created_at) * 1000)::bigint AS created_at_ms,
                n.read_at IS NOT NULL AS read
         FROM notification n
         JOIN message m ON m.id = n.message_id
         JOIN conversation c ON c.id = n.conversation_id
         -- Someone who left a conversation no longer hears from it.
         JOIN conversation_member cm ON cm.conversation_id = n.conversation_id AND cm.subject = n.recipient
         WHERE n.recipient=$1 AND ($2::uuid IS NULL OR n.id < $2)
         ORDER BY n.id DESC LIMIT 50",
    )
    .bind(person.id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await
    .map_err(db_error)?;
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
) -> Result<StatusCode, StatusCode> {
    sqlx::query(
        "UPDATE notification SET read_at = now()
         WHERE recipient=$1 AND read_at IS NULL AND ($2::uuid[] IS NULL OR id = ANY($2))",
    )
    .bind(&person.id)
    .bind(input.ids)
    .execute(&state.db)
    .await
    .map_err(db_error)?;
    events::publish(&state.db, Event::read(&person.id, None)).await.map_err(db_error)?;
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
) -> Result<Json<Vec<Message>>, StatusCode> {
    let rows: Vec<Message> = sqlx::query_as(&format!(
        "SELECT {MESSAGE}
         FROM message m JOIN conversation_member cm ON cm.conversation_id=m.conversation_id AND cm.subject=$1
         WHERE m.conversation_id=$2 AND (m.id=$3 OR (m.parent_id=$3 AND ($4::uuid IS NULL OR m.id >= $4)))
           AND EXISTS (SELECT FROM message WHERE id=$3 AND conversation_id=$2 AND parent_id IS NULL)
         ORDER BY m.id LIMIT 500"
    ))
    .bind(person.id)
    .bind(id)
    .bind(root)
    .bind(window.from)
    .fetch_all(&state.db)
    .await
    .map_err(db_error)?;
    if rows.is_empty() {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(Json(rows))
}

/// The thread was seen: its notifications are read (the conversation's marker stays where it is).
pub(crate) async fn read_thread(
    person: Person,
    State(state): State<App>,
    Path((id, root)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, StatusCode> {
    let member: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT FROM conversation_member WHERE conversation_id=$1 AND subject=$2)")
            .bind(id)
            .bind(&person.id)
            .fetch_one(&state.db)
            .await
            .map_err(db_error)?;
    if !member {
        return Err(StatusCode::NOT_FOUND);
    }
    sqlx::query(
        "UPDATE notification SET read_at = now()
         WHERE recipient=$1 AND conversation_id=$2 AND read_at IS NULL
           AND message_id IN (SELECT id FROM message WHERE conversation_id=$2 AND (id=$3 OR parent_id=$3))",
    )
    .bind(&person.id)
    .bind(id)
    .bind(root)
    .execute(&state.db)
    .await
    .map_err(db_error)?;
    events::publish(&state.db, Event::read(&person.id, Some(id))).await.map_err(db_error)?;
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
) -> Result<StatusCode, StatusCode> {
    let emoji = input.emoji.trim();
    if emoji.is_empty() || emoji.len() > 32 || emoji.chars().any(char::is_whitespace) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT FROM message m JOIN conversation_member cm ON cm.conversation_id = m.conversation_id
             WHERE m.id = $1 AND m.conversation_id = $2 AND cm.subject = $3)",
    )
    .bind(message)
    .bind(id)
    .bind(&person.id)
    .fetch_one(&state.db)
    .await
    .map_err(db_error)?;
    if !allowed {
        return Err(StatusCode::NOT_FOUND);
    }
    let query = if input.active {
        "INSERT INTO reaction (message_id, subject, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM reaction WHERE message_id = $1 AND subject = $2 AND emoji = $3"
    };
    let changed =
        sqlx::query(query).bind(message).bind(person.id).bind(emoji).execute(&state.db).await.map_err(db_error)?;
    if changed.rows_affected() > 0 {
        events::publish(&state.db, Event::reaction(id, message)).await.map_err(db_error)?;
    }
    Ok(StatusCode::NO_CONTENT)
}
