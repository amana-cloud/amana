//! Timu owns admission to a call. LiveKit owns its media and room lifetime.
use std::{collections::HashSet, env, sync::Arc, time::Duration};

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
};
use livekit_api::{
    access_token::{AccessToken, TokenVerifier, VideoGrants},
    services::room::{CreateRoomOptions, RoomClient},
    webhooks::WebhookReceiver,
};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{App, Person, conversations::db_error, events};

pub(crate) struct LiveKit {
    public_url: String,
    key: String,
    secret: String,
    rooms: RoomClient,
}

impl LiveKit {
    pub(crate) fn new(url: String, internal: &str, key: String, secret: String) -> Self {
        let rooms = RoomClient::with_api_key(internal, &key, &secret);
        Self { public_url: url, key, secret, rooms }
    }

    pub(crate) fn from_env() -> Result<Option<Self>, String> {
        let names = ["LIVEKIT_PUBLIC_URL", "LIVEKIT_API_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"];
        if names.iter().all(|name| env::var_os(name).is_none()) {
            return Ok(None);
        }
        let [url, internal, key, secret] = names.map(|name| {
            env::var(name).ok().filter(|v| !v.is_empty()).ok_or_else(|| format!("{name} is required for calls"))
        });
        Ok(Some(Self::new(url?, &internal?, key?, secret?)))
    }
}

fn room_name(id: Uuid) -> String {
    format!("timu-{id}")
}

fn unavailable(error: impl std::fmt::Display) -> StatusCode {
    eprintln!("Timu calls: {error}");
    StatusCode::SERVICE_UNAVAILABLE
}

async fn direct(db: &PgPool, id: Uuid, person: &Person) -> Result<(), StatusCode> {
    let member: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM conversation c JOIN conversation_member m ON m.conversation_id=c.id WHERE c.id=$1 AND c.kind='direct' AND m.subject=$2)")
        .bind(id).bind(&person.id).fetch_one(db).await.map_err(db_error)?;
    member.then_some(()).ok_or(StatusCode::NOT_FOUND)
}

#[derive(Serialize)]
pub(crate) struct CallState {
    enabled: bool,
    id: Option<Uuid>,
}

pub(crate) async fn current(
    person: Person,
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Json<CallState>, StatusCode> {
    direct(&app.db, id, &person).await?;
    let call = sqlx::query_scalar("SELECT id FROM active_call WHERE conversation_id=$1")
        .bind(id)
        .fetch_optional(&app.db)
        .await
        .map_err(db_error)?;
    Ok(Json(CallState { enabled: app.calls.is_some(), id: call }))
}

pub(crate) async fn start(
    person: Person,
    State(app): State<App>,
    Path(id): Path<Uuid>,
) -> Result<Json<Uuid>, StatusCode> {
    direct(&app.db, id, &person).await?;
    let service = app.calls.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let mut tx = app.db.begin().await.map_err(db_error)?;
    // Serialize competing starts even before there is an active_call row to lock.
    sqlx::query("SELECT id FROM conversation WHERE id=$1 FOR UPDATE")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
    let existing = sqlx::query_scalar("SELECT id FROM active_call WHERE conversation_id=$1 FOR UPDATE")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db_error)?;
    if let Some(call) = existing {
        return Ok(Json(call));
    }
    let call = sqlx::query_scalar("INSERT INTO active_call (conversation_id) VALUES ($1) RETURNING id")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db_error)?;
    // A room left behind by a failed commit expires without admitting anyone.
    service
        .rooms
        .create_room(
            &room_name(call),
            CreateRoomOptions { empty_timeout: 90, departure_timeout: 2, ..Default::default() },
        )
        .await
        .map_err(unavailable)?;
    sqlx::query(
        "INSERT INTO call_invitation(call_id, recipient, caller)
        SELECT $1, subject, $3 FROM conversation_member WHERE conversation_id=$2 AND subject<>$3",
    )
    .bind(call)
    .bind(id)
    .bind(&person.id)
    .execute(&mut *tx)
    .await
    .map_err(db_error)?;
    events::publish(&mut *tx, events::Event::call(id)).await.map_err(db_error)?;
    tx.commit().await.map_err(db_error)?;
    Ok(Json(call))
}

#[derive(Serialize)]
pub(crate) struct Admission {
    url: String,
    token: String,
}

pub(crate) async fn join(
    person: Person,
    State(app): State<App>,
    Path((id, call)): Path<(Uuid, Uuid)>,
) -> Result<([(header::HeaderName, &'static str); 1], Json<Admission>), StatusCode> {
    direct(&app.db, id, &person).await?;
    let service = app.calls.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    sqlx::query("SELECT FROM active_call WHERE conversation_id=$1 AND id=$2")
        .bind(id)
        .bind(call)
        .fetch_optional(&app.db)
        .await
        .map_err(db_error)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let token = AccessToken::with_api_key(&service.key, &service.secret)
        .with_identity(&person.id)
        .with_ttl(Duration::from_secs(60))
        .with_grants(VideoGrants {
            room: room_name(call),
            room_join: true,
            can_publish_data: Some(false),
            can_publish_sources: vec!["microphone".into(), "camera".into()],
            ..Default::default()
        })
        .to_jwt()
        .map_err(unavailable)?;
    clear_invitation(&app.db, call, &person.id).await.map_err(db_error)?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(Admission { url: service.public_url.clone(), token })))
}

async fn finish(db: &PgPool, call: Uuid) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    if let Some(id) = sqlx::query_scalar("DELETE FROM active_call WHERE id=$1 RETURNING conversation_id")
        .bind(call)
        .fetch_optional(&mut *tx)
        .await?
    {
        events::publish(&mut *tx, events::Event::call(id)).await?;
    }
    tx.commit().await
}

pub(crate) async fn webhook(
    State(app): State<App>,
    headers: HeaderMap,
    body: String,
) -> Result<StatusCode, StatusCode> {
    let service = app.calls.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let auth = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).ok_or(StatusCode::UNAUTHORIZED)?;
    let event = WebhookReceiver::new(TokenVerifier::with_api_key(&service.key, &service.secret))
        .receive(&body, auth)
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    if event.event == "room_finished"
        && let Some(id) = event.room.and_then(|r| r.name.strip_prefix("timu-")?.parse().ok())
    {
        finish(&app.db, id).await.map_err(db_error)?;
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) async fn reconcile(db: &PgPool, service: &LiveKit) -> Result<(), StatusCode> {
    let ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM active_call").fetch_all(db).await.map_err(db_error)?;
    for batch in ids.chunks(100) {
        let rooms =
            service.rooms.list_rooms(batch.iter().copied().map(room_name).collect()).await.map_err(unavailable)?;
        let live: HashSet<_> = rooms.into_iter().map(|r| r.name).collect();
        for id in batch {
            if !live.contains(&room_name(*id)) {
                finish(db, *id).await.map_err(db_error)?;
            }
        }
    }
    Ok(())
}

pub(crate) async fn reconcile_loop(db: PgPool, service: Arc<LiveKit>) {
    loop {
        let _ = reconcile(&db, &service).await;
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

#[derive(Serialize, sqlx::FromRow)]
pub(crate) struct Invitation {
    id: Uuid,
    conversation_id: Uuid,
    caller: String,
    expires_at_ms: i64,
}

pub(crate) async fn incoming(person: Person, State(app): State<App>) -> Result<Json<Vec<Invitation>>, StatusCode> {
    let rows = sqlx::query_as(
        "SELECT c.id, c.conversation_id, i.caller, (extract(epoch from i.expires_at)*1000)::bigint AS expires_at_ms
        FROM call_invitation i JOIN active_call c ON c.id=i.call_id
        JOIN conversation_member m ON m.conversation_id=c.conversation_id AND m.subject=i.recipient
        WHERE i.recipient=$1 AND i.expires_at>now() ORDER BY i.expires_at",
    )
    .bind(person.id)
    .fetch_all(&app.db)
    .await
    .map_err(db_error)?;
    Ok(Json(rows))
}

async fn clear_invitation(db: &PgPool, call: Uuid, recipient: &str) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    let conversation = sqlx::query_scalar(
        "DELETE FROM call_invitation i USING active_call c
        WHERE i.call_id=c.id AND c.id=$1 AND i.recipient=$2 RETURNING c.conversation_id",
    )
    .bind(call)
    .bind(recipient)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(id) = conversation {
        events::publish(&mut *tx, events::Event::call(id)).await?;
    }
    tx.commit().await
}

pub(crate) async fn dismiss(
    person: Person,
    State(app): State<App>,
    Path(call): Path<Uuid>,
) -> Result<StatusCode, StatusCode> {
    clear_invitation(&app.db, call, &person.id).await.map_err(db_error)?;
    Ok(StatusCode::NO_CONTENT)
}
