use axum::extract::{Path, Query, State};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgConnection, PgExecutor};
use uuid::Uuid;

use crate::domain::{self, Standing};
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

/// Who posts in a channel: everyone, or its managers only, the others answering in threads.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub(crate) enum Posting {
    #[default]
    Everyone,
    Managers,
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
        /// Encrypted end to end, for good; asked of a direct conversation they share, it is from now on.
        #[serde(default)]
        encrypted: bool,
    },
    Channel {
        name: String,
        #[serde(default)]
        description: String,
        #[serde(default)]
        visibility: Visibility,
        #[serde(default)]
        posting: Posting,
        #[serde(default)]
        members: Vec<String>,
        /// Encrypted end to end, from its first message and for good: a private channel only.
        #[serde(default)]
        encrypted: bool,
    },
}

#[derive(Serialize, FromRow)]
pub(crate) struct Conversation {
    id: Uuid,
    kind: Kind,
    name: Option<String>,
    /// A channel's topic: what it is for. Empty when none is given.
    description: String,
    directory_group_id: Option<String>,
    visibility: Visibility,
    owner_subject: Option<String>,
    /// Archived: read, not written to.
    archived: bool,
    /// Who posts in it.
    posting: Posting,
    /// Encrypted end to end: its messages since are its members' devices' alone to read. Who
    /// encrypted it, and when, for the apps to say it where it happened.
    encrypted: bool,
    encrypted_by: Option<String>,
    encrypted_at_ms: Option<i64>,
    members: Vec<String>,
    /// Those of the members who manage it.
    managers: Vec<String>,
    /// How the person hears it, when they chose; listed among their conversations only.
    #[sqlx(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    notify: Option<domain::Notify>,
    /// Whether the person muted it; listed among their conversations only.
    #[sqlx(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    muted: Option<bool>,
}

/// A conversation's columns, its members and managers each sorted by subject.
const COLUMNS: &str = "c.id, c.kind, c.name, c.description, c.directory_group_id, c.visibility, c.owner_subject,
    c.archived_at IS NOT NULL AS archived, c.posting, c.encrypted_at IS NOT NULL AS encrypted, c.encrypted_by,
    (extract(epoch FROM c.encrypted_at) * 1000)::bigint AS encrypted_at_ms,
    ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id ORDER BY subject COLLATE \"C\") AS members,
    ARRAY(SELECT subject FROM conversation_member WHERE conversation_id=c.id AND manager ORDER BY subject COLLATE \"C\") AS managers";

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

/// Whether the person may post a message here: `writable_by`, and in an announcement channel a
/// manager or an administrator, unless they answer in a thread (403 otherwise).
pub(crate) async fn may_post_in(
    db: &mut PgConnection,
    id: Uuid,
    person: &Person,
    in_thread: bool,
) -> Result<Kind, Error> {
    let kind = writable_by(&mut *db, id, &person.id).await?;
    let (posting, manager): (Posting, bool) = sqlx::query_as(
        "SELECT c.posting, m.manager FROM conversation c
         JOIN conversation_member m ON m.conversation_id = c.id WHERE c.id = $1 AND m.subject = $2",
    )
    .bind(id)
    .bind(&person.id)
    .fetch_one(&mut *db)
    .await?;
    if !domain::may_post(posting, in_thread, Standing { manager, admin: person.admin }) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    Ok(kind)
}

/// A conversation the person may write to: a member, of a conversation that is not archived. An
/// archived channel answers 409, to tell it apart from one they cannot see.
pub(crate) async fn writable_by<'e>(db: impl PgExecutor<'e>, id: Uuid, subject: &str) -> Result<Kind, Error> {
    let found: Option<(Kind, bool)> = sqlx::query_as(
        "SELECT c.kind, c.archived_at IS NOT NULL FROM conversation c
         JOIN conversation_member m ON m.conversation_id = c.id WHERE c.id = $1 AND m.subject = $2",
    )
    .bind(id)
    .bind(subject)
    .fetch_optional(db)
    .await?;
    match found {
        None => Err(StatusCode::NOT_FOUND.into()),
        Some((_, archived)) if !domain::may_write(archived) => Err(StatusCode::CONFLICT.into()),
        Some((kind, _)) => Ok(kind),
    }
}

pub(crate) async fn list(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Conversation>>, Error> {
    let rows = sqlx::query_as(&format!(
        "SELECT {COLUMNS}, m.notify, m.muted FROM conversation c JOIN conversation_member m ON m.conversation_id=c.id
         WHERE m.subject=$1 AND ($2::uuid IS NULL OR c.id < $2) ORDER BY c.id DESC LIMIT 50"
    ))
    .bind(person.id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

/// A channel's name: trimmed, not empty, at most 255 bytes.
fn channel_name(name: &str) -> Result<String, Error> {
    let name = name.trim();
    if name.is_empty() || name.len() > 255 || name.contains('\0') {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    Ok(name.to_owned())
}

/// A channel's topic: trimmed, at most 1000 characters.
fn channel_description(description: &str) -> Result<String, Error> {
    let description = description.trim();
    if description.chars().count() > 1000 || description.contains('\0') {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    Ok(description.to_owned())
}

pub(crate) async fn open(
    person: Person,
    State(state): State<App>,
    Json(input): Json<Open>,
) -> Result<(StatusCode, Json<Conversation>), Error> {
    let (kind, name, description, visibility, posting, owner_subject, mut members, encrypted) = match input {
        Open::Direct { members, encrypted } => {
            (Kind::Direct, None, String::new(), Visibility::Private, Posting::Everyone, None, members, encrypted)
        }
        Open::Channel { name, description, visibility, posting, members, encrypted } => {
            let (name, description) = (channel_name(&name)?, channel_description(&description)?);
            (Kind::Channel, Some(name), description, visibility, posting, Some(person.id.clone()), members, encrypted)
        }
    };
    // Offered once every app reads encrypted conversations; a public channel never is.
    if encrypted && !(state.encryption && domain::may_encrypt(visibility, false)) {
        return Err(StatusCode::BAD_REQUEST.into());
    }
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
            // Asked encrypted, the one they share is from now on.
            if encrypted {
                turn_on(&mut tx, id, &person.id).await?;
            }
            let row = conversation(&mut tx, id, &person.id).await?;
            tx.commit().await?;
            return Ok((StatusCode::OK, Json(row)));
        }
    }
    let id = sqlx::query_scalar(
        "INSERT INTO conversation(kind,name,description,visibility,posting,owner_subject,encrypted_at,encrypted_by)
         VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN now() END,CASE WHEN $7 THEN $8 END) RETURNING id",
    )
    .bind(kind)
    .bind(&name)
    .bind(&description)
    .bind(visibility)
    .bind(posting)
    .bind(&owner_subject)
    .bind(encrypted)
    .bind(&person.id)
    .fetch_one(&mut *tx)
    .await?;
    add_members(&mut tx, id, &members).await?;
    if kind == Kind::Channel {
        // Its creator manages it.
        set_managers(&mut tx, id, std::slice::from_ref(&person.id), true).await?;
    }
    let row = conversation(&mut tx, id, &person.id).await?;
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
    description: String,
}

pub(crate) async fn discover(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<PublicChannel>>, Error> {
    let rows = sqlx::query_as(
        "SELECT id, name, description FROM conversation c WHERE visibility='public' AND archived_at IS NULL
         AND NOT EXISTS (SELECT FROM conversation_member WHERE conversation_id=c.id AND subject=$1)
         AND ($2::uuid IS NULL OR id<$2) ORDER BY id DESC LIMIT 50",
    )
    .bind(person.id)
    .bind(page.before)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

/// A channel as the organization's administrators see it, member or not.
#[derive(Serialize, FromRow)]
pub(crate) struct AdministeredChannel {
    id: Uuid,
    name: String,
    description: String,
    visibility: Visibility,
    archived: bool,
    member_count: i64,
    /// Whether the administrator is one of its members.
    member: bool,
}

/// Every channel of the organization, for its administrators: private ones included.
pub(crate) async fn administered(
    person: Person,
    State(state): State<App>,
    Query(page): Query<Page>,
) -> Result<Json<Vec<AdministeredChannel>>, Error> {
    if !person.admin {
        return Err(StatusCode::FORBIDDEN.into());
    }
    let rows = sqlx::query_as(
        "SELECT id, name, description, visibility, archived_at IS NOT NULL AS archived,
                (SELECT count(*) FROM conversation_member WHERE conversation_id=c.id) AS member_count,
                EXISTS (SELECT FROM conversation_member WHERE conversation_id=c.id AND subject=$1) AS member
         FROM conversation c WHERE kind='channel' AND ($2::uuid IS NULL OR id<$2) ORDER BY id DESC LIMIT 50",
    )
    .bind(&person.id)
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

/// Makes members managers, or no longer; how many changed. Those not members are left out.
async fn set_managers(tx: &mut PgConnection, id: Uuid, subjects: &[String], manager: bool) -> Result<u64, Error> {
    let changed = sqlx::query(
        "UPDATE conversation_member SET manager=$3 WHERE conversation_id=$1 AND subject = ANY($2) AND manager<>$3",
    )
    .bind(id)
    .bind(subjects)
    .bind(manager)
    .execute(&mut *tx)
    .await?;
    Ok(changed.rows_affected())
}

/// Takes people out of a conversation, with what was waiting for them in it; who was.
async fn remove_members(tx: &mut PgConnection, id: Uuid, subjects: &[String]) -> Result<Vec<String>, Error> {
    let removed: Vec<String> = sqlx::query_scalar(
        "DELETE FROM conversation_member WHERE conversation_id=$1 AND subject = ANY($2) RETURNING subject",
    )
    .bind(id)
    .bind(subjects)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM notification WHERE conversation_id=$1 AND recipient = ANY($2)")
        .bind(id)
        .bind(&removed)
        .execute(&mut *tx)
        .await?;
    Ok(removed)
}

/// A conversation as this person sees it: with how they hear it when they are in it.
async fn conversation(db: &mut PgConnection, id: Uuid, subject: &str) -> Result<Conversation, Error> {
    Ok(sqlx::query_as(&format!(
        "SELECT {COLUMNS}, m.notify, m.muted FROM conversation c
         LEFT JOIN conversation_member m ON m.conversation_id=c.id AND m.subject=$2 WHERE c.id=$1"
    ))
    .bind(id)
    .bind(subject)
    .fetch_one(db)
    .await?)
}

/// Tells people taken out of a conversation, who no longer hear of it as members: their apps read
/// their list again.
async fn tell_removed(db: &mut PgConnection, id: Uuid, removed: &[String]) -> Result<(), Error> {
    for subject in removed {
        events::publish(&mut *db, Event::conversation_for(id, subject)).await?;
    }
    Ok(())
}

pub(crate) async fn join(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Json<Conversation>, Error> {
    let mut tx = state.db.begin().await?;
    let found: Option<(Visibility, bool)> =
        sqlx::query_as("SELECT visibility, archived_at IS NOT NULL FROM conversation WHERE id=$1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    if !found.is_some_and(|(visibility, archived)| domain::may_join(visibility, archived)) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    if add_members(&mut tx, id, std::slice::from_ref(&person.id)).await? > 0 {
        events::publish(&mut *tx, Event::conversation(id)).await?;
    }
    let row = conversation(&mut tx, id, &person.id).await?;
    tx.commit().await?;
    Ok(Json(row))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ChannelSettings {
    name: Option<String>,
    description: Option<String>,
    visibility: Option<Visibility>,
    posting: Option<Posting>,
    #[serde(default)]
    add_members: Vec<String>,
    #[serde(default)]
    remove_members: Vec<String>,
    #[serde(default)]
    add_managers: Vec<String>,
    #[serde(default)]
    remove_managers: Vec<String>,
    /// Archives the channel, or brings it back.
    archived: Option<bool>,
}

impl ChannelSettings {
    /// Whether it changes anything besides the archiving.
    fn changes_more(&self) -> bool {
        self.name.is_some()
            || self.description.is_some()
            || self.visibility.is_some()
            || self.posting.is_some()
            || !self.add_members.is_empty()
            || !self.remove_members.is_empty()
            || !self.add_managers.is_empty()
            || !self.remove_managers.is_empty()
    }
}

/// A conversation as someone means to manage it, and who they are to it. Locked until the change
/// commits.
struct Managed {
    kind: Kind,
    archived: bool,
    encrypted: bool,
    standing: Standing,
}

async fn standing(tx: &mut PgConnection, id: Uuid, person: &Person) -> Result<Managed, Error> {
    let found: Option<(Kind, bool, bool, Option<bool>)> = sqlx::query_as(
        "SELECT c.kind, c.archived_at IS NOT NULL, c.encrypted_at IS NOT NULL, m.manager FROM conversation c
         LEFT JOIN conversation_member m ON m.conversation_id=c.id AND m.subject=$2
         WHERE c.id=$1 FOR UPDATE OF c",
    )
    .bind(id)
    .bind(&person.id)
    .fetch_optional(&mut *tx)
    .await?;
    // Not found by those who cannot see it: neither a member nor an administrator.
    let Some((kind, archived, encrypted, membership)) = found.filter(|(.., m)| m.is_some() || person.admin) else {
        return Err(StatusCode::NOT_FOUND.into());
    };
    let standing = Standing { manager: membership == Some(true), admin: person.admin };
    Ok(Managed { kind, archived, encrypted, standing })
}

/// One conversation, to its members, and a channel to the organization's administrators.
pub(crate) async fn show(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Json<Conversation>, Error> {
    let mut tx = state.db.begin().await?;
    let Managed { kind, .. } = standing(&mut tx, id, &person).await?;
    let member: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT FROM conversation_member WHERE conversation_id=$1 AND subject=$2)")
            .bind(id)
            .bind(&person.id)
            .fetch_one(&mut *tx)
            .await?;
    if !member && kind != Kind::Channel {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let row = conversation(&mut tx, id, &person.id).await?;
    tx.commit().await?;
    Ok(Json(row))
}

pub(crate) async fn manage(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(input): Json<ChannelSettings>,
) -> Result<Json<Conversation>, Error> {
    validate_members(&person, &input.add_members)?;
    let name = input.name.as_deref().map(channel_name).transpose()?;
    let description = input.description.as_deref().map(channel_description).transpose()?;
    let mut tx = state.db.begin().await?;
    let Managed { kind, archived, encrypted, standing } = standing(&mut tx, id, &person).await?;
    if !domain::may_manage(kind, standing, encrypted) {
        // A member who does not manage it is told so; anyone else does not see it.
        return Err(StatusCode::NOT_FOUND.into());
    }
    if input.visibility.is_some_and(|visibility| !domain::may_become(visibility, encrypted)) {
        return Err(StatusCode::CONFLICT.into());
    }
    // An archived channel is brought back before anything else changes.
    if archived && input.archived != Some(false) && input.changes_more() {
        return Err(StatusCode::CONFLICT.into());
    }
    if let Some(archived) = input.archived {
        sqlx::query(
            "UPDATE conversation SET archived_at = CASE WHEN $2 THEN coalesce(archived_at, now()) END WHERE id=$1",
        )
        .bind(id)
        .bind(archived)
        .execute(&mut *tx)
        .await?;
    }
    if let Some(name) = &name {
        sqlx::query("UPDATE conversation SET name=$2 WHERE id=$1").bind(id).bind(name).execute(&mut *tx).await?;
    }
    if let Some(description) = &description {
        sqlx::query("UPDATE conversation SET description=$2 WHERE id=$1")
            .bind(id)
            .bind(description)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(visibility) = input.visibility {
        sqlx::query("UPDATE conversation SET visibility=$2 WHERE id=$1")
            .bind(id)
            .bind(visibility)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(posting) = input.posting {
        sqlx::query("UPDATE conversation SET posting=$2 WHERE id=$1").bind(id).bind(posting).execute(&mut *tx).await?;
    }
    add_members(&mut tx, id, &input.add_members).await?;
    let removed = remove_members(&mut tx, id, &input.remove_members).await?;
    // Managers are named among the members.
    let members: Vec<String> =
        sqlx::query_scalar("SELECT subject FROM conversation_member WHERE conversation_id=$1 AND subject = ANY($2)")
            .bind(id)
            .bind(&input.add_managers)
            .fetch_all(&mut *tx)
            .await?;
    if members.len() != input.add_managers.iter().collect::<std::collections::HashSet<_>>().len() {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    set_managers(&mut tx, id, &input.add_managers, true).await?;
    set_managers(&mut tx, id, &input.remove_managers, false).await?;
    events::publish(&mut *tx, Event::conversation(id)).await?;
    tell_removed(&mut tx, id, &removed).await?;
    let row = conversation(&mut tx, id, &person.id).await?;
    tx.commit().await?;
    Ok(Json(row))
}

/// A member encrypts a private conversation end to end, for good: what was said before stays as
/// it was, its messages and files from now on are encrypted by their senders' devices, for its
/// members' devices alone. The apps say so where it happened, from `encrypted_by` and
/// `encrypted_at_ms`. Encrypted already, it stays as it is.
pub(crate) async fn encrypt(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Json<Conversation>, Error> {
    if !state.encryption {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let mut tx = state.db.begin().await?;
    member_of(&mut *tx, id, &person.id).await?;
    turn_on(&mut tx, id, &person.id).await?;
    let row = conversation(&mut tx, id, &person.id).await?;
    tx.commit().await?;
    Ok(Json(row))
}

/// Encrypts a conversation, as `subject` asked, unless it is already: refused where it may not be.
async fn turn_on(tx: &mut PgConnection, id: Uuid, subject: &str) -> Result<(), Error> {
    let (kind, visibility, archived, encrypted, manager): (Kind, Visibility, bool, bool, bool) = sqlx::query_as(
        "SELECT c.kind, c.visibility, c.archived_at IS NOT NULL, c.encrypted_at IS NOT NULL,
                coalesce((SELECT manager FROM conversation_member WHERE conversation_id=c.id AND subject=$2), false)
         FROM conversation c WHERE c.id=$1 FOR UPDATE",
    )
    .bind(id)
    .bind(subject)
    .fetch_one(&mut *tx)
    .await?;
    if encrypted {
        return Ok(());
    }
    if !domain::encrypts(kind, manager) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    if !domain::may_encrypt(visibility, archived) {
        return Err(StatusCode::CONFLICT.into());
    }
    sqlx::query("UPDATE conversation SET encrypted_at=now(), encrypted_by=$2 WHERE id=$1")
        .bind(id)
        .bind(subject)
        .execute(&mut *tx)
        .await?;
    // The others are told: those who cannot read it yet have their way to it there.
    let others: Vec<String> =
        sqlx::query_scalar("SELECT subject FROM conversation_member WHERE conversation_id=$1 AND subject<>$2")
            .bind(id)
            .bind(subject)
            .fetch_all(&mut *tx)
            .await?;
    sqlx::query(
        "INSERT INTO notification (recipient, kind, conversation_id) SELECT unnest($1::text[]), 'encrypted', $2",
    )
    .bind(&others)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    events::publish(&mut *tx, Event::conversation(id)).await?;
    // Their notifications changed: their apps read them again.
    for other in &others {
        events::publish(&mut *tx, Event::read(other, None)).await?;
    }
    Ok(())
}

/// A member leaves a channel: they no longer read it, nor hear of it.
pub(crate) async fn leave(person: Person, State(state): State<App>, Path(id): Path<Uuid>) -> Result<StatusCode, Error> {
    let mut tx = state.db.begin().await?;
    let kind = member_of(&mut *tx, id, &person.id).await?;
    if !domain::may_leave(kind) {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let removed = remove_members(&mut tx, id, std::slice::from_ref(&person.id)).await?;
    events::publish(&mut *tx, Event::conversation(id)).await?;
    tell_removed(&mut tx, id, &removed).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// An administrator deletes a channel, with its messages, reactions, notifications and files.
pub(crate) async fn delete(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, Error> {
    let mut tx = state.db.begin().await?;
    let Managed { kind, standing, .. } = standing(&mut tx, id, &person).await?;
    if !domain::may_delete(kind, standing) {
        // A direct conversation is nobody's to delete, nor to know of.
        return Err(if kind == Kind::Channel { StatusCode::FORBIDDEN } else { StatusCode::NOT_FOUND }.into());
    }
    let members: Vec<String> = sqlx::query_scalar("SELECT subject FROM conversation_member WHERE conversation_id=$1")
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM reaction WHERE message_id IN (SELECT id FROM message WHERE conversation_id=$1)")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM notification WHERE conversation_id=$1").bind(id).execute(&mut *tx).await?;
    let files: Vec<Uuid> = sqlx::query_scalar("DELETE FROM attachment WHERE conversation_id=$1 RETURNING id")
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
    // Replies first: they point to the message they answer, and quotes to the one they quote.
    sqlx::query("UPDATE message SET reply_to_id=NULL WHERE conversation_id=$1").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM message WHERE conversation_id=$1 AND parent_id IS NOT NULL")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM message WHERE conversation_id=$1").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM conversation_member WHERE conversation_id=$1").bind(id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM conversation WHERE id=$1").bind(id).execute(&mut *tx).await?;
    tell_removed(&mut tx, id, &members).await?;
    tx.commit().await?;
    // The files go once nothing refers to them any more; one left behind is only storage.
    if let Some(store) = &state.files {
        crate::attachments::forget(store, &files).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// How a member chooses to hear a conversation: at its own default, or at a level.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Choice {
    Default,
    All,
    Mentions,
    None,
}

impl Choice {
    fn level(self) -> Option<domain::Notify> {
        match self {
            Choice::Default => None,
            Choice::All => Some(domain::Notify::All),
            Choice::Mentions => Some(domain::Notify::Mentions),
            Choice::None => Some(domain::Notify::None),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Preferences {
    notify: Option<Choice>,
    muted: Option<bool>,
}

/// A member chooses how they hear a conversation, and mutes it or not.
pub(crate) async fn preferences(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Json(input): Json<Preferences>,
) -> Result<StatusCode, Error> {
    let mut tx = state.db.begin().await?;
    member_of(&mut *tx, id, &person.id).await?;
    if let Some(notify) = input.notify {
        sqlx::query("UPDATE conversation_member SET notify=$3 WHERE conversation_id=$1 AND subject=$2")
            .bind(id)
            .bind(&person.id)
            .bind(notify.level())
            .execute(&mut *tx)
            .await?;
    }
    if let Some(muted) = input.muted {
        sqlx::query("UPDATE conversation_member SET muted=$3 WHERE conversation_id=$1 AND subject=$2")
            .bind(id)
            .bind(&person.id)
            .bind(muted)
            .execute(&mut *tx)
            .await?;
    }
    // Their other devices hear of it; nobody else does.
    events::publish(&mut *tx, Event::conversation_for(id, &person.id)).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
