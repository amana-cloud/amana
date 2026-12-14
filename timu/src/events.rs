//! What changes in conversations, told to their members as it happens: server-sent events.
//!
//! A change is announced with PostgreSQL's NOTIFY, inside the transaction that makes it, so it is
//! only told once committed, and every instance of Timu hears it. Each instance looks up who the
//! conversation's members are when the change comes, and passes it to their open streams. Events
//! carry identifiers only: the web app reads what changed through the API, which checks access.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderName, HeaderValue};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::stream::{self, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use sqlx::PgExecutor;
use sqlx::postgres::{PgListener, PgPool};
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::time::Instant;
use uuid::Uuid;

use crate::{App, Person};

const CHANNEL: &str = "timu";
/// A comment on a quiet stream, so the web app and the proxies in between know it is alive.
const PING: Duration = Duration::from_secs(20);
/// A stream ends after this long and the web app opens another: its token is checked again, and a
/// disabled account stops hearing from Timu.
const LIFETIME: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    /// A message was sent, to the conversation or in a thread.
    Message,
    Typing,
    Call,
    /// An emoji was put on a message or taken off.
    Reaction,
    /// A conversation was opened, joined, or its settings or members changed.
    Conversation,
    /// The person read something: their other tabs update what is unread.
    Read,
    /// Something may have been missed: everything is to be read again.
    Resync,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Event {
    kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    conversation_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message_id: Option<Uuid>,
    /// Of a reply: the message its thread answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parent_id: Option<Uuid>,
    /// Told to this person alone, not to the conversation's members.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    only: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    typer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active: Option<bool>,
}

impl Event {
    pub(crate) fn message(conversation_id: Uuid, message_id: Uuid, parent_id: Option<Uuid>) -> Self {
        Self {
            kind: Kind::Message,
            conversation_id: Some(conversation_id),
            message_id: Some(message_id),
            parent_id,
            only: None,
            typer: None,
            active: None,
        }
    }

    pub(crate) fn reaction(conversation_id: Uuid, message_id: Uuid) -> Self {
        Self {
            kind: Kind::Reaction,
            conversation_id: Some(conversation_id),
            message_id: Some(message_id),
            parent_id: None,
            only: None,
            typer: None,
            active: None,
        }
    }

    pub(crate) fn conversation(conversation_id: Uuid) -> Self {
        Self {
            kind: Kind::Conversation,
            conversation_id: Some(conversation_id),
            message_id: None,
            parent_id: None,
            only: None,
            typer: None,
            active: None,
        }
    }

    /// A conversation changed for this person alone: they were taken out of it.
    pub(crate) fn conversation_for(conversation_id: Uuid, subject: &str) -> Self {
        Self { only: Some(subject.to_owned()), ..Self::conversation(conversation_id) }
    }

    pub(crate) fn call(id: Uuid) -> Self {
        Self { kind: Kind::Call, ..Self::conversation(id) }
    }

    /// The person read in this conversation, or their notifications when there is none.
    pub(crate) fn read(subject: &str, conversation_id: Option<Uuid>) -> Self {
        Self {
            kind: Kind::Read,
            conversation_id,
            message_id: None,
            parent_id: None,
            only: Some(subject.to_owned()),
            typer: None,
            active: None,
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct Typing {
    parent_id: Option<Uuid>,
    active: bool,
}

pub(crate) async fn typing(
    person: Person,
    State(state): State<App>,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
    axum::Json(input): axum::Json<Typing>,
) -> Result<axum::http::StatusCode, crate::error::Error> {
    use axum::http::StatusCode;
    crate::conversations::writable_by(&state.db, id, &person.id).await?;
    publish(
        &state.db,
        Event {
            kind: Kind::Typing,
            typer: Some(person.id),
            active: Some(input.active),
            parent_id: input.parent_id,
            ..Event::conversation(id)
        },
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Announces a change. Inside a transaction, it is told when the transaction commits, not before.
pub(crate) async fn publish<'e>(db: impl PgExecutor<'e>, event: Event) -> Result<(), sqlx::Error> {
    let payload = serde_json::to_string(&event).expect("an event serializes");
    sqlx::query("SELECT pg_notify($1, $2)").bind(CHANNEL).bind(payload).execute(db).await?;
    Ok(())
}

/// An event on its way to the streams of the people it concerns.
#[derive(Debug)]
pub(crate) struct Delivery {
    kind: Kind,
    /// Who it is told to, sorted; everyone for a resync.
    recipients: Option<Vec<String>>,
    /// The event as the web app reads it.
    data: String,
}

impl Delivery {
    fn resync() -> Self {
        Self { kind: Kind::Resync, recipients: None, data: "{}".into() }
    }

    fn concerns(&self, subject: &str) -> bool {
        self.recipients.as_ref().is_none_or(|r| r.binary_search_by(|s| s.as_str().cmp(subject)).is_ok())
    }
}

/// Where this instance passes events to its open streams.
#[derive(Clone)]
pub(crate) struct Hub(broadcast::Sender<Arc<Delivery>>);

impl Hub {
    pub(crate) fn new() -> Self {
        Self(broadcast::channel(1024).0)
    }

    fn send(&self, delivery: Delivery) {
        // Nobody listening is fine: nothing to tell.
        let _ = self.0.send(Arc::new(delivery));
    }
}

/// Listens for the changes announced in the database and hands them to the streams, for as long as
/// Timu runs. When the connection drops, the streams are told to read everything again once it is
/// back, since what was announced in between is lost.
pub(crate) async fn relay(db: PgPool, hub: Hub) {
    loop {
        match listen(&db).await {
            Ok(mut listener) => {
                hub.send(Delivery::resync());
                loop {
                    match listener.try_recv().await {
                        Ok(Some(notification)) => deliver(&db, &hub, notification.payload()).await,
                        Ok(None) => {
                            eprintln!("Timu events: database connection lost");
                            break;
                        }
                        Err(error) => {
                            eprintln!("Timu events: {error}");
                            break;
                        }
                    }
                }
            }
            Err(error) => eprintln!("Timu events: cannot listen to the database: {error}"),
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

async fn listen(db: &PgPool) -> Result<PgListener, sqlx::Error> {
    let mut listener = PgListener::connect_with(db).await?;
    listener.listen(CHANNEL).await?;
    Ok(listener)
}

async fn deliver(db: &PgPool, hub: &Hub, payload: &str) {
    let Ok(mut event) = serde_json::from_str::<Event>(payload) else {
        eprintln!("Timu events: unreadable event {payload:?}");
        return;
    };
    let recipients = match (event.only.take(), event.conversation_id) {
        (Some(subject), _) => vec![subject],
        // Those who are members now: someone who joined hears of it, nobody else does.
        (None, Some(conversation)) => {
            match sqlx::query_scalar("SELECT subject FROM conversation_member WHERE conversation_id = $1")
                .bind(conversation)
                .fetch_all(db)
                .await
            {
                Ok(members) => members,
                Err(error) => {
                    // Not told now, so everyone reads again.
                    eprintln!("Timu events: members of {conversation} unavailable: {error}");
                    hub.send(Delivery::resync());
                    return;
                }
            }
        }
        (None, None) => return,
    };
    deliver_to(hub, event, recipients);
}

fn deliver_to(hub: &Hub, event: Event, mut recipients: Vec<String>) {
    recipients.sort_unstable();
    let data = serde_json::to_string(&event).expect("an event serializes");
    hub.send(Delivery { kind: event.kind, recipients: Some(recipients), data });
}

/// `GET /timu/events`: the person's events, as server-sent events, until the stream's lifetime is
/// over. Each is named by its kind, its data the identifiers of what changed. A `resync` tells the
/// web app to read everything again; so should opening a new stream after one ended.
pub(crate) async fn stream(person: Person, State(state): State<App>) -> Response {
    respond(events_of(state.events.0.subscribe(), person.id, Instant::now() + LIFETIME))
}

/// The response that streams `events`, opened at once: the server writes its head with the first
/// bytes of its body, so a comment comes first. Otherwise the client would wait for the first event
/// or ping, 20 seconds on a quiet stream, to know that it is listening.
fn respond(events: impl Stream<Item = Result<SseEvent, Infallible>> + Send + 'static) -> Response {
    let opened = stream::once(async { Ok(SseEvent::default().comment("open")) });
    let mut response = Sse::new(opened.chain(events)).keep_alive(KeepAlive::new().interval(PING)).into_response();
    // Proxies that hold a response back until it is complete would hold every event back.
    response.headers_mut().insert(HeaderName::from_static("x-accel-buffering"), HeaderValue::from_static("no"));
    response
}

fn events_of(
    receiver: broadcast::Receiver<Arc<Delivery>>,
    subject: String,
    end: Instant,
) -> impl Stream<Item = Result<SseEvent, Infallible>> {
    stream::unfold((receiver, subject), move |(mut receiver, subject)| async move {
        loop {
            let event = match tokio::time::timeout_at(end, receiver.recv()).await {
                Err(_) | Ok(Err(RecvError::Closed)) => return None,
                Ok(Ok(delivery)) if delivery.concerns(&subject) => sse(&delivery),
                Ok(Ok(_)) => continue,
                // Too slow to keep up: some events were dropped.
                Ok(Err(RecvError::Lagged(_))) => sse(&Delivery::resync()),
            };
            return Some((Ok(event), (receiver, subject)));
        }
    })
}

fn sse(delivery: &Delivery) -> SseEvent {
    let name = match delivery.kind {
        Kind::Message => "message",
        Kind::Reaction => "reaction",
        Kind::Conversation => "conversation",
        Kind::Typing => "typing",
        Kind::Call => "call",
        Kind::Read => "read",
        Kind::Resync => "resync",
    };
    SseEvent::default().event(name).data(&delivery.data)
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;

    use super::*;

    fn rand_id() -> u128 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(1);
        NEXT.fetch_add(1, Ordering::Relaxed).into()
    }

    #[test]
    fn events_carry_identifiers_and_keep_who_they_are_for_out_of_the_stream() {
        let (conversation, message) = (Uuid::from_u128(rand_id()), Uuid::from_u128(rand_id()));
        let read: Event = serde_json::from_str(&serde_json::to_string(&Event::read("lea", None)).unwrap()).unwrap();
        assert_eq!((read.kind, read.only.as_deref()), (Kind::Read, Some("lea")));
        let hub = Hub::new();
        let mut receiver = hub.0.subscribe();
        deliver_to(&hub, Event::message(conversation, message, None), vec!["paul".into(), "alice".into()]);
        let delivery = receiver.try_recv().unwrap();
        assert!(delivery.concerns("alice") && delivery.concerns("paul") && !delivery.concerns("lea"));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&delivery.data).unwrap(),
            serde_json::json!({"kind": "message", "conversation_id": conversation, "message_id": message}),
        );
        assert!(Delivery::resync().concerns("anyone"));
    }

    #[tokio::test]
    async fn a_stream_tells_its_person_only_and_ends_with_its_lifetime() {
        let hub = Hub::new();
        let conversation = Uuid::from_u128(rand_id());
        let stream = events_of(hub.0.subscribe(), "lea".into(), Instant::now() + Duration::from_millis(200));
        deliver_to(&hub, Event::conversation(conversation), vec!["paul".into()]);
        deliver_to(&hub, Event::reaction(conversation, conversation), vec!["lea".into()]);
        hub.send(Delivery::resync());
        // Two events for Léa, then the stream ends on its own.
        let told: Vec<_> = tokio::time::timeout(Duration::from_secs(2), stream.collect::<Vec<_>>()).await.unwrap();
        assert_eq!(told.len(), 2);
    }

    #[tokio::test]
    async fn a_stream_answers_at_once_however_quiet() {
        let hub = Hub::new();
        let response = respond(events_of(hub.0.subscribe(), "lea".into(), Instant::now() + Duration::from_secs(60)));
        let mut body = response.into_body().into_data_stream();
        let first = tokio::time::timeout(Duration::from_secs(1), body.next()).await.expect("bytes at once");
        assert_eq!(&first.unwrap().unwrap()[..], b": open\n\n");
    }

    #[tokio::test]
    async fn a_stream_that_falls_behind_is_told_to_read_again() {
        let hub = Hub(broadcast::channel(2).0);
        let mut stream = Box::pin(events_of(hub.0.subscribe(), "lea".into(), Instant::now() + Duration::from_secs(5)));
        for _ in 0..5 {
            deliver_to(&hub, Event::conversation(Uuid::from_u128(rand_id())), vec!["lea".into()]);
        }
        let first = stream.next().await.unwrap().unwrap();
        assert!(format!("{first:?}").contains("resync"), "{first:?}");
    }
}
