//! Messages from one device to another, and what a device follows of the others: the channel the
//! keys of encrypted conversations travel on, as the crypto SDK reads it (Matrix's `sendToDevice`
//! and the to-device part of `sync`).
//!
//! A message waits for its device until the device asks for what comes after it, its cursor saying
//! so: delivered once, and not lost when an answer is. A device with nothing new waits up to
//! `MAX_WAIT` for something to come, woken by the database's notifications (LISTEN), whichever
//! instance of the service wrote it.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::postgres::PgListener;
use sqlx::{PgConnection, PgPool};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{ALGORITHM, Devices, Subject, failed, user_id};

/// The notifications channel: a message was sent, or a device list changed.
const CHANNEL: &str = "amana_crypto";
/// The longest a device waits for something new.
const MAX_WAIT: Duration = Duration::from_secs(30);
/// How long a message waits for its device, and a transaction is remembered.
const KEPT: Duration = Duration::from_secs(7 * 24 * 3600);
/// The most messages waiting for one device: past it, the sender is asked to try again later.
const MAX_WAITING: i64 = 1000;
/// The most recipient devices of one sending, and the largest message.
const MAX_RECIPIENTS: usize = 1000;
const MAX_CONTENT: usize = 64 * 1024;
/// The most messages and changed people one sync answers with.
const MAX_MESSAGES: i64 = 100;
const MAX_CHANGES: i64 = 1000;

/// Wakes the devices waiting for something new, in this instance.
#[derive(Clone)]
pub(crate) struct Wake(broadcast::Sender<()>);

impl Wake {
    /// Listens to the database's notifications for as long as the service runs.
    pub(crate) fn listen(db: PgPool) -> Self {
        let (sender, _) = broadcast::channel(16);
        let wake = Self(sender);
        let waking = wake.clone();
        tokio::spawn(async move {
            loop {
                if let Ok(mut listener) = PgListener::connect_with(&db).await
                    && listener.listen(CHANNEL).await.is_ok()
                {
                    // What was sent while not listening is read by everyone again.
                    let _ = waking.0.send(());
                    while listener.recv().await.is_ok() {
                        let _ = waking.0.send(());
                    }
                }
                eprintln!("devices: notifications lost, listening again");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        wake
    }

    fn subscribe(&self) -> broadcast::Receiver<()> {
        self.0.subscribe()
    }
}

/// Records that `user_id`'s devices changed, and wakes the devices waiting.
pub(crate) async fn changed(tx: &mut PgConnection, user_id: &str) -> sqlx::Result<()> {
    sqlx::query("INSERT INTO device_list_change (user_id) VALUES ($1)").bind(user_id).execute(&mut *tx).await?;
    sqlx::query("SELECT pg_notify($1, '')").bind(CHANNEL).execute(&mut *tx).await?;
    Ok(())
}

/// Where a device is in what it reads: the last message and the last device list change it got.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Cursor {
    messages: i64,
    changes: i64,
}

impl Cursor {
    /// `<messages>_<changes>`, as `format` writes it; `None` for anything else.
    fn parse(text: &str) -> Option<Self> {
        let (messages, changes) = text.split_once('_')?;
        Some(Self { messages: messages.parse().ok()?, changes: changes.parse().ok()? })
    }

    fn format(self) -> String {
        format!("{}_{}", self.messages, self.changes)
    }
}

/// A device of an account that published its keys.
pub(crate) struct Recipient {
    pub(crate) user_id: String,
    pub(crate) subject: String,
    pub(crate) device: Uuid,
}

/// The devices each message goes to: the one named, or every device of the person for `*`.
pub(crate) fn recipients<'a>(
    messages: &'a BTreeMap<String, BTreeMap<String, Value>>,
    devices: &'a [Recipient],
) -> Vec<(&'a Recipient, &'a Value)> {
    devices
        .iter()
        .filter_map(|recipient| {
            let theirs = messages.get(&recipient.user_id)?;
            let content = theirs.get(&recipient.device.to_string()).or_else(|| theirs.get("*"))?;
            Some((recipient, content))
        })
        .collect()
}

/// How long a sync may wait, from its `timeout` in milliseconds: not at all when none is given.
pub(crate) fn wait(timeout: Option<u64>) -> Duration {
    timeout.map_or(Duration::ZERO, |ms| Duration::from_millis(ms).min(MAX_WAIT))
}

#[derive(Deserialize)]
pub(crate) struct Sending {
    messages: BTreeMap<String, BTreeMap<String, Value>>,
}

/// Sends a message of `kind` to each device named, once per transaction of the sending account.
pub(crate) async fn send(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path((kind, txn)): Path<(String, String)>,
    Json(sending): Json<Sending>,
) -> Result<Json<Value>, StatusCode> {
    let contents = sending.messages.values().flat_map(BTreeMap::values);
    if kind.is_empty()
        || kind.len() > 255
        || txn.is_empty()
        || txn.len() > 255
        || contents.clone().count() > MAX_RECIPIENTS
        || contents.clone().any(|c| !c.is_object() || c.to_string().len() > MAX_CONTENT)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let sender = user_id(&devices, &subject).await?;
    let mut tx = devices.db.begin().await.map_err(failed)?;
    let first = sqlx::query("INSERT INTO to_device_txn (subject, txn) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(&subject)
        .bind(&txn)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    if first.rows_affected() == 0 {
        // Sent before: its answer was lost.
        return Ok(Json(json!({})));
    }
    let people: Vec<&str> = sending.messages.keys().map(String::as_str).collect();
    let devices_of: Vec<(String, String, Uuid)> = sqlx::query_as(
        "SELECT keys->>'user_id', subject, id FROM device WHERE keys IS NOT NULL AND keys->>'user_id' = ANY($1)",
    )
    .bind(&people)
    .fetch_all(&mut *tx)
    .await
    .map_err(failed)?;
    let devices_of: Vec<Recipient> =
        devices_of.into_iter().map(|(user_id, subject, device)| Recipient { user_id, subject, device }).collect();
    let going = recipients(&sending.messages, &devices_of);
    let ids: Vec<Uuid> = going.iter().map(|(r, _)| r.device).collect();
    let crowded: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT FROM to_device WHERE device_id = ANY($1) GROUP BY device_id HAVING count(*) >= $2)",
    )
    .bind(&ids)
    .bind(MAX_WAITING)
    .fetch_one(&mut *tx)
    .await
    .map_err(failed)?;
    if crowded {
        return Err(StatusCode::TOO_MANY_REQUESTS);
    }
    let subjects: Vec<&str> = going.iter().map(|(r, _)| r.subject.as_str()).collect();
    let contents: Vec<&Value> = going.iter().map(|(_, c)| *c).collect();
    sqlx::query(
        "INSERT INTO to_device (subject, device_id, sender, type, content)
         SELECT s, d, $4, $5, c FROM unnest($1::text[], $2::uuid[], $3::jsonb[]) AS m(s, d, c)",
    )
    .bind(&subjects)
    .bind(&ids)
    .bind(&contents)
    .bind(&sender)
    .bind(&kind)
    .execute(&mut *tx)
    .await
    .map_err(failed)?;
    sqlx::query("SELECT pg_notify($1, '')").bind(CHANNEL).execute(&mut *tx).await.map_err(failed)?;
    sqlx::query("DELETE FROM to_device_txn WHERE created_at < now() - make_interval(secs => $1)")
        .bind(KEPT.as_secs_f64())
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    tx.commit().await.map_err(failed)?;
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
pub(crate) struct SyncQuery {
    since: Option<String>,
    timeout: Option<u64>,
}

/// What came for the device since its cursor: messages from other devices, the people whose devices
/// changed, and how many of its keys others may still claim. Waits for something new if there is
/// nothing yet, up to `timeout` milliseconds.
pub(crate) async fn sync(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(device): Path<Uuid>,
    Query(query): Query<SyncQuery>,
) -> Result<Json<Value>, StatusCode> {
    let since = match &query.since {
        None => None,
        Some(text) => Some(Cursor::parse(text).ok_or(StatusCode::BAD_REQUEST)?),
    };
    let mine: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM device WHERE subject = $1 AND id = $2)")
        .bind(&subject)
        .bind(device)
        .fetch_one(&devices.db)
        .await
        .map_err(failed)?;
    if !mine {
        return Err(StatusCode::NOT_FOUND);
    }
    // Listening before reading: what comes in between wakes it.
    let mut woken = devices.wake.as_ref().ok_or(StatusCode::NOT_FOUND)?.subscribe();
    // What the device got before, acknowledged by asking past it, and what waited too long for it.
    sqlx::query(
        "DELETE FROM to_device WHERE subject = $1 AND device_id = $2
         AND (id <= $3 OR created_at < now() - make_interval(secs => $4))",
    )
    .bind(&subject)
    .bind(device)
    .bind(since.map_or(0, |s| s.messages))
    .bind(KEPT.as_secs_f64())
    .execute(&devices.db)
    .await
    .map_err(failed)?;
    let mut read = since.unwrap_or_default();
    if since.is_none() {
        // A first sync starts from the latest device list change: the device asks for the keys it needs.
        read.changes = sqlx::query_scalar("SELECT coalesce(max(stream), 0) FROM device_list_change")
            .fetch_one(&devices.db)
            .await
            .map_err(failed)?;
    }
    let mut waited = false;
    loop {
        let messages: Vec<(i64, String, String, Value)> = sqlx::query_as(
            "SELECT id, sender, type, content FROM to_device WHERE subject = $1 AND device_id = $2 AND id > $3
             ORDER BY id LIMIT $4",
        )
        .bind(&subject)
        .bind(device)
        .bind(read.messages)
        .bind(MAX_MESSAGES)
        .fetch_all(&devices.db)
        .await
        .map_err(failed)?;
        let changes: Vec<(i64, String)> =
            sqlx::query_as("SELECT stream, user_id FROM device_list_change WHERE stream > $1 ORDER BY stream LIMIT $2")
                .bind(read.changes)
                .bind(MAX_CHANGES)
                .fetch_all(&devices.db)
                .await
                .map_err(failed)?;
        let nothing = messages.is_empty() && changes.is_empty();
        let pause = wait(query.timeout);
        if nothing && !waited && !pause.is_zero() {
            waited = true;
            let _ = tokio::time::timeout(pause, woken.recv()).await;
            continue;
        }
        let next = Cursor {
            messages: messages.last().map_or(read.messages, |m| m.0),
            changes: changes.last().map_or(read.changes, |c| c.0),
        };
        let one_time: i64 =
            sqlx::query_scalar("SELECT count(*) FROM one_time_key WHERE subject = $1 AND device_id = $2")
                .bind(&subject)
                .bind(device)
                .fetch_one(&devices.db)
                .await
                .map_err(failed)?;
        let unused_fallback: Vec<String> =
            sqlx::query_scalar("SELECT algorithm FROM fallback_key WHERE subject = $1 AND device_id = $2 AND NOT used")
                .bind(&subject)
                .bind(device)
                .fetch_all(&devices.db)
                .await
                .map_err(failed)?;
        let changed: BTreeSet<String> = changes.into_iter().map(|(_, user_id)| user_id).collect();
        return Ok(Json(json!({
            "next": next.format(),
            "to_device": messages
                .into_iter()
                .map(|(_, sender, kind, content)| json!({ "sender": sender, "type": kind, "content": content }))
                .collect::<Vec<_>>(),
            "device_lists": { "changed": changed, "left": [] },
            "one_time_key_counts": { ALGORITHM: one_time },
            "unused_fallback_key_types": unused_fallback,
        })));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cursor_is_read_back_as_written() {
        let cursor = Cursor { messages: 42, changes: 7 };
        assert_eq!(Cursor::parse(&cursor.format()), Some(cursor));
        for wrong in ["", "42", "a_b", "1_2_3", "_"] {
            assert_eq!(Cursor::parse(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_message_goes_to_the_device_named_or_every_device_for_a_star() {
        let (a, b, c) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let devices = [
            Recipient { user_id: "@alice:x".into(), subject: "alice".into(), device: a },
            Recipient { user_id: "@alice:x".into(), subject: "alice".into(), device: b },
            Recipient { user_id: "@bob:x".into(), subject: "bob".into(), device: c },
        ];
        let messages = BTreeMap::from([
            ("@alice:x".to_owned(), BTreeMap::from([(b.to_string(), json!({ "n": 1 }))])),
            ("@bob:x".to_owned(), BTreeMap::from([("*".to_owned(), json!({ "n": 2 }))])),
        ]);
        let going: Vec<(Uuid, &Value)> =
            recipients(&messages, &devices).into_iter().map(|(r, c)| (r.device, c)).collect();
        assert_eq!(going, [(b, &json!({ "n": 1 })), (c, &json!({ "n": 2 }))]);
    }

    #[test]
    fn a_sync_waits_at_most_thirty_seconds_and_not_at_all_unasked() {
        assert_eq!(wait(None), Duration::ZERO);
        assert_eq!(wait(Some(500)), Duration::from_millis(500));
        assert_eq!(wait(Some(600_000)), MAX_WAIT);
    }
}
