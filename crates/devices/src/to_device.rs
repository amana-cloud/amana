//! Messages from one device to another, and what a device follows of the others: the channel the
//! keys of encrypted conversations travel on, as the crypto SDK reads it (Matrix's `sendToDevice`
//! and the to-device part of `sync`). Only a device itself, its secret given, sends as it or reads
//! and acknowledges what came for it.
//!
//! Each message takes the next position in its device's inbox while that device's row is locked, so
//! positions are committed in the order they are given: a device that read up to a position never
//! misses one below it. A message stays until the device asks past its position, or until it waited
//! `KEPT`: an answer that is lost brings it again. A device with nothing new waits up to `MAX_WAIT`
//! for something to come, woken by the database's notifications (LISTEN), whichever instance of the
//! service wrote it.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::postgres::PgListener;
use sqlx::{PgConnection, PgPool};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{ALGORITHM, Devices, Subject, crypto_user_id, enabled_among, failed, secret, server_name, user_id};

/// The notifications channel: a message was sent, or a device list changed.
pub(crate) const CHANNEL: &str = "amana_crypto";
/// The longest a device waits for something new.
const MAX_WAIT: Duration = Duration::from_secs(30);
/// How long a message waits for its device, and a transaction or a device list change is kept.
const KEPT: Duration = Duration::from_secs(7 * 24 * 3600);
/// How often what is older than `KEPT` goes.
const EXPIRY_ROUND: Duration = Duration::from_secs(3600);
/// The most messages waiting for one device: a sending to a full device is refused whole, and the
/// sender tries again after `RETRY_AFTER`, the device having read some meanwhile or its oldest
/// messages having expired.
const MAX_WAITING: i64 = 1000;
const RETRY_AFTER: Duration = Duration::from_secs(60);
/// The most recipient devices of one sending, `*` unfolded, and the largest message.
const MAX_RECIPIENTS: usize = 1000;
const MAX_CONTENT: usize = 64 * 1024;
/// The most messages and changed people one sync answers with.
const MAX_MESSAGES: i64 = 100;
const MAX_CHANGES: i64 = 1000;
/// Serializes the device list changes, so that they are numbered in the order they are committed,
/// and the expiry rounds of every instance.
const CHANGES_LOCK: i64 = 18267502;
const EXPIRY_LOCK: i64 = 18267503;

/// Wakes the devices waiting for something new, in this instance: every one, or one (`Some`, as
/// `device_key` names it).
#[derive(Clone)]
pub(crate) struct Wake(broadcast::Sender<Option<String>>);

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
                    let _ = waking.0.send(None);
                    // `None`: the connection was lost and is made again; what came meanwhile is
                    // read by everyone again too.
                    while let Ok(notification) = listener.try_recv().await {
                        let one = notification.filter(|n| !n.payload().is_empty()).map(|n| n.payload().to_owned());
                        let _ = waking.0.send(one);
                    }
                }
                eprintln!("devices: notifications lost, listening again");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        wake
    }

    fn subscribe(&self) -> broadcast::Receiver<Option<String>> {
        self.0.subscribe()
    }
}

/// How a notification names one device.
fn device_key(subject: &str, device: Uuid) -> String {
    format!("{device} {subject}")
}

/// How a notification names every device of one account.
fn account_key(subject: &str) -> String {
    format!("* {subject}")
}

/// Waits up to `pause` for something that may concern the device (`mine`, of the account
/// `account`): a wake of every device, of its account's, or of this one.
async fn woken_for(woken: &mut broadcast::Receiver<Option<String>>, mine: &str, account: &str, pause: Duration) {
    let _ = tokio::time::timeout(pause, async {
        loop {
            match woken.recv().await {
                Ok(Some(one)) if one != mine && one != account => continue,
                // Its own, everyone's, or some missed: it reads again.
                _ => return,
            }
        }
    })
    .await;
}

/// Wakes the devices waiting for something to come, once the transaction commits: they read again.
pub(crate) async fn wake(tx: &mut PgConnection) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_notify($1, '')").bind(CHANNEL).execute(tx).await.map(drop)
}

/// Wakes one device, once the transaction commits.
pub(crate) async fn wake_device(tx: &mut PgConnection, subject: &str, device: Uuid) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_notify($1, $2)").bind(CHANNEL).bind(device_key(subject, device)).execute(tx).await.map(drop)
}

/// Records that `user_id`'s devices changed, and wakes the devices waiting.
pub(crate) async fn changed(tx: &mut PgConnection, user_id: &str) -> sqlx::Result<()> {
    changed_for(tx, user_id, None).await
}

/// The same, heard only by the devices of `visible_to` when it names an account.
pub(crate) async fn changed_for(tx: &mut PgConnection, user_id: &str, visible_to: Option<&str>) -> sqlx::Result<()> {
    // Held until the transaction ends: a change numbered after another is committed after it.
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(CHANGES_LOCK).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO device_list_change (user_id, visible_to) VALUES ($1, $2)")
        .bind(user_id)
        .bind(visible_to)
        .execute(&mut *tx)
        .await?;
    match visible_to {
        // Its devices alone have something to read.
        Some(subject) => {
            sqlx::query("SELECT pg_notify($1, $2)").bind(CHANNEL).bind(account_key(subject)).execute(tx).await.map(drop)
        }
        None => wake(tx).await,
    }
}

/// Whether a device of `subject` hears of a change: every change, but those meant for one account.
pub(crate) fn heard(visible_to: Option<&str>, subject: &str) -> bool {
    visible_to.is_none_or(|only| only == subject)
}

/// Drops, every `EXPIRY_ROUND`, what is older than `KEPT`, for as long as the service runs: messages
/// whose device never came back, transactions, device list changes.
pub(crate) fn expire(db: PgPool) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(EXPIRY_ROUND);
        loop {
            every.tick().await;
            if let Err(error) = expire_once(&db).await {
                eprintln!("devices: expiry failed: {error}");
            }
        }
    });
}

pub(crate) async fn expire_once(db: &PgPool) -> sqlx::Result<()> {
    let kept = KEPT.as_secs_f64();
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(EXPIRY_LOCK).execute(&mut *tx).await?;
    for table in ["to_device", "to_device_txn"] {
        sqlx::query(&format!("DELETE FROM {table} WHERE created_at < now() - make_interval(secs => $1)"))
            .bind(kept)
            .execute(&mut *tx)
            .await?;
    }
    let dropped: Option<i64> = sqlx::query_scalar(
        "WITH dropped AS (DELETE FROM device_list_change WHERE created_at < now() - make_interval(secs => $1)
         RETURNING stream) SELECT max(stream) FROM dropped",
    )
    .bind(kept)
    .fetch_one(&mut *tx)
    .await?;
    let before: Option<i64> =
        sqlx::query_scalar("SELECT up_to FROM device_list_expired").fetch_optional(&mut *tx).await?;
    if let Some(up_to) = expired_up_to(before, dropped)
        && Some(up_to) != before
    {
        sqlx::query(
            "INSERT INTO device_list_expired (up_to) VALUES ($1) ON CONFLICT (singleton) DO UPDATE SET up_to = EXCLUDED.up_to",
        )
        .bind(up_to)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

/// The last device list change dropped, after a round that dropped those up to `dropped`.
fn expired_up_to(before: Option<i64>, dropped: Option<i64>) -> Option<i64> {
    before.max(dropped)
}

/// Where a device is in what it reads: the position of the last message and the last device list
/// change it got.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Cursor {
    messages: i64,
    changes: i64,
}

impl Cursor {
    /// `<messages>_<changes>`, as `format` writes it; `None` for anything else.
    fn parse(text: &str) -> Option<Self> {
        let (messages, changes) = text.split_once('_')?;
        Some(Self { messages: number(messages)?, changes: number(changes)? })
    }

    fn format(self) -> String {
        format!("{}_{}", self.messages, self.changes)
    }
}

/// A number as `format` writes it: digits, without a sign or a leading zero.
fn number(text: &str) -> Option<i64> {
    let canonical = text.bytes().all(|b| b.is_ascii_digit()) && (text == "0" || !text.starts_with('0'));
    canonical.then(|| text.parse().ok()).flatten()
}

/// A device that published its keys, as a sending finds it, its row locked.
#[derive(sqlx::FromRow)]
pub(crate) struct Recipient {
    pub(crate) user_id: String,
    pub(crate) subject: String,
    pub(crate) device: Uuid,
    /// The position of the last message it was given.
    pub(crate) last_position: i64,
    /// How many messages wait for it.
    pub(crate) waiting: i64,
}

/// A message going to a device, at the next position of its inbox.
#[derive(Debug, PartialEq)]
pub(crate) struct Delivery<'a> {
    pub(crate) subject: &'a str,
    pub(crate) device: Uuid,
    pub(crate) position: i64,
    pub(crate) content: &'a Value,
}

/// Why a sending sends nothing.
#[derive(Debug, PartialEq)]
pub(crate) enum Refusal {
    /// More recipient devices than `MAX_RECIPIENTS`, `*` unfolded: never sent.
    TooMany,
    /// A recipient device is full: sent once it has read some.
    Full,
}

/// The message a sending has for a device: the one naming it, or the one for every device of its
/// person (`*`).
fn content_for<'a>(
    messages: &'a BTreeMap<String, BTreeMap<String, Value>>,
    recipient: &Recipient,
) -> Option<&'a Value> {
    let theirs = messages.get(&recipient.user_id)?;
    theirs.get(&recipient.device.to_string()).or_else(|| theirs.get("*"))
}

/// What a sending does: the message for each device it names, or for every device of a person
/// for `*`. Nothing when there are too many of them, or one is full: a retry then sends it all.
pub(crate) fn deliveries<'a>(
    messages: &'a BTreeMap<String, BTreeMap<String, Value>>,
    devices: &'a [Recipient],
) -> Result<Vec<Delivery<'a>>, Refusal> {
    let going: Vec<(&Recipient, &Value)> =
        devices.iter().filter_map(|recipient| Some((recipient, content_for(messages, recipient)?))).collect();
    if going.len() > MAX_RECIPIENTS {
        return Err(Refusal::TooMany);
    }
    if going.iter().any(|(recipient, _)| recipient.waiting >= MAX_WAITING) {
        return Err(Refusal::Full);
    }
    Ok(going
        .into_iter()
        .map(|(recipient, content)| Delivery {
            subject: &recipient.subject,
            device: recipient.device,
            position: recipient.last_position + 1,
            content,
        })
        .collect())
}

/// How long a sync may wait, from its `timeout` in milliseconds: not at all when none is given.
pub(crate) fn wait(timeout: Option<u64>) -> Duration {
    timeout.map_or(Duration::ZERO, |ms| Duration::from_millis(ms).min(MAX_WAIT))
}

#[derive(Deserialize)]
pub(crate) struct Sending {
    messages: BTreeMap<String, BTreeMap<String, Value>>,
}

/// Sends a message of `kind` to each device named, once per transaction of the sending device. A
/// sending to a device with too many messages waiting is refused whole, as Matrix's rate limit
/// (`M_LIMIT_EXCEEDED`): its transaction is not recorded, and the SDK sends it again later.
pub(crate) async fn send(
    devices: State<Devices>,
    subject: Extension<Subject>,
    path: Path<(String, String)>,
    headers: HeaderMap,
    sending: Json<Sending>,
) -> Response {
    match deliver(devices, subject, path, headers, sending).await {
        Err(StatusCode::TOO_MANY_REQUESTS) => {
            let retry_after = RETRY_AFTER.as_millis() as u64;
            let refusal = json!({
                "errcode": "M_LIMIT_EXCEEDED",
                "error": "A device has too many messages waiting",
                "retry_after_ms": retry_after,
            });
            (StatusCode::TOO_MANY_REQUESTS, Json(refusal)).into_response()
        }
        answer => answer.into_response(),
    }
}

async fn deliver(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path((kind, txn)): Path<(String, String)>,
    headers: HeaderMap,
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
    // The devices the sending goes to, those of enabled people only, found before the transaction
    // and its locks: asking who is enabled may wait on the identity provider, and nothing else waits
    // for a connection while one is held. A device without a secret can read nothing: it gets
    // nothing.
    let people: Vec<&str> = sending.messages.keys().map(String::as_str).collect();
    let candidates: Vec<Recipient> = sqlx::query_as(
        "SELECT keys->>'user_id' AS user_id, subject, id AS device, last_position, 0::bigint AS waiting
         FROM device WHERE keys IS NOT NULL AND secret IS NOT NULL AND keys->>'user_id' = ANY($1)",
    )
    .bind(&people)
    .fetch_all(&devices.db)
    .await
    .map_err(failed)?;
    let named: Vec<&Recipient> = candidates.iter().filter(|r| content_for(&sending.messages, r).is_some()).collect();
    if named.len() > MAX_RECIPIENTS {
        return Err(StatusCode::BAD_REQUEST);
    }
    let enabled = enabled_among(&devices, named.iter().map(|r| r.subject.as_str())).await?;
    let named: Vec<&Recipient> = named.into_iter().filter(|r| enabled.contains(&r.subject)).collect();
    let mut tx = devices.db.begin().await.map_err(failed)?;
    // Held until the sending commits: a sender forgotten meanwhile sends nothing.
    let sender_device = secret::acting_held(&mut tx, &subject, &headers).await?;
    let first =
        sqlx::query("INSERT INTO to_device_txn (subject, device_id, txn) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING")
            .bind(&subject)
            .bind(sender_device)
            .bind(&txn)
            .execute(&mut *tx)
            .await
            .map_err(failed)?;
    if first.rows_affected() == 0 {
        // Sent before: its answer was lost.
        return Ok(Json(json!({})));
    }
    // Locked in one order by every sending and claim: a device being forgotten waits, or is gone
    // already, and its position is read once locked.
    let subjects: Vec<&str> = named.iter().map(|r| r.subject.as_str()).collect();
    let ids: Vec<Uuid> = named.iter().map(|r| r.device).collect();
    let mut found: Vec<Recipient> = sqlx::query_as(
        "SELECT keys->>'user_id' AS user_id, subject, id AS device, last_position, 0::bigint AS waiting
         FROM device JOIN unnest($1::text[], $2::uuid[]) AS m(s, d) ON device.subject = m.s AND device.id = m.d
         WHERE keys IS NOT NULL AND secret IS NOT NULL ORDER BY subject, id FOR NO KEY UPDATE OF device",
    )
    .bind(&subjects)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await
    .map_err(failed)?;
    // Counted once the devices are locked, in a statement of its own: it sees what the sendings it
    // waited for added.
    let subjects: Vec<&str> = found.iter().map(|r| r.subject.as_str()).collect();
    let ids: Vec<Uuid> = found.iter().map(|r| r.device).collect();
    let waiting: Vec<(String, Uuid, i64)> = sqlx::query_as(
        "SELECT t.subject, t.device_id, count(*) FROM to_device t
         JOIN unnest($1::text[], $2::uuid[]) AS m(s, d) ON t.subject = m.s AND t.device_id = m.d
         GROUP BY t.subject, t.device_id",
    )
    .bind(&subjects)
    .bind(&ids)
    .fetch_all(&mut *tx)
    .await
    .map_err(failed)?;
    let waiting: BTreeMap<(&str, Uuid), i64> =
        waiting.iter().map(|(subject, device, count)| ((subject.as_str(), *device), *count)).collect();
    for recipient in &mut found {
        recipient.waiting = waiting.get(&(recipient.subject.as_str(), recipient.device)).copied().unwrap_or(0);
    }
    let going = deliveries(&sending.messages, &found).map_err(|refusal| match refusal {
        Refusal::TooMany => StatusCode::BAD_REQUEST,
        Refusal::Full => StatusCode::TOO_MANY_REQUESTS,
    })?;
    let subjects: Vec<&str> = going.iter().map(|d| d.subject).collect();
    let ids: Vec<Uuid> = going.iter().map(|d| d.device).collect();
    let positions: Vec<i64> = going.iter().map(|d| d.position).collect();
    let contents: Vec<&Value> = going.iter().map(|d| d.content).collect();
    sqlx::query(
        "INSERT INTO to_device (subject, device_id, position, sender, sender_device, type, content)
         SELECT s, d, p, $5, $6, $7, c FROM unnest($1::text[], $2::uuid[], $3::bigint[], $4::jsonb[]) AS m(s, d, p, c)",
    )
    .bind(&subjects)
    .bind(&ids)
    .bind(&positions)
    .bind(&contents)
    .bind(&sender)
    .bind(sender_device)
    .bind(&kind)
    .execute(&mut *tx)
    .await
    .map_err(failed)?;
    sqlx::query(
        "UPDATE device SET last_position = m.p FROM unnest($1::text[], $2::uuid[], $3::bigint[]) AS m(s, d, p)
         WHERE device.subject = m.s AND device.id = m.d",
    )
    .bind(&subjects)
    .bind(&ids)
    .bind(&positions)
    .execute(&mut *tx)
    .await
    .map_err(failed)?;
    wake(&mut tx).await.map_err(failed)?;
    tx.commit().await.map_err(failed)?;
    Ok(Json(json!({})))
}

#[derive(Deserialize)]
pub(crate) struct SyncQuery {
    since: Option<String>,
    timeout: Option<u64>,
}

/// What came for the device since its cursor, as Matrix's sync has it: messages from other devices,
/// the people whose devices changed, and how many of its keys others may still claim. Waits for
/// something new if there is nothing yet, up to `timeout` milliseconds. Asking past a message
/// acknowledges it: it is gone for good.
pub(crate) async fn sync(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(device): Path<Uuid>,
    Query(query): Query<SyncQuery>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let since = match &query.since {
        None => None,
        Some(text) => Some(Cursor::parse(text).ok_or(StatusCode::BAD_REQUEST)?),
    };
    let device_acting = |db: PgPool, subject: String, headers: HeaderMap| async move {
        let mut db = db.acquire().await.map_err(failed)?;
        match secret::acting(&mut db, &subject, &headers).await? {
            acting if acting == device => Ok(()),
            _ => Err(secret::refused()),
        }
    };
    device_acting(devices.db.clone(), subject.clone(), headers.clone()).await?;
    // Listening before reading: what comes in between wakes it.
    let mut woken = devices.wake.as_ref().ok_or(StatusCode::NOT_FOUND)?.subscribe();
    if let Some(since) = since {
        sqlx::query("DELETE FROM to_device WHERE subject = $1 AND device_id = $2 AND position <= $3")
            .bind(&subject)
            .bind(device)
            .bind(since.messages)
            .execute(&devices.db)
            .await
            .map_err(failed)?;
    }
    let mut read = since.unwrap_or_default();
    if since.is_none() {
        // A first sync starts from the latest device list change, kept or dropped: the device asks
        // for the keys it needs.
        let latest: Option<i64> = sqlx::query_scalar("SELECT max(stream) FROM device_list_change")
            .fetch_one(&devices.db)
            .await
            .map_err(failed)?;
        let expired: Option<i64> = sqlx::query_scalar("SELECT up_to FROM device_list_expired")
            .fetch_optional(&devices.db)
            .await
            .map_err(failed)?;
        read.changes = latest.max(expired).unwrap_or(0);
    }
    let mut waited = false;
    loop {
        let messages: Vec<(i64, String, String, Value)> = sqlx::query_as(
            "SELECT position, sender, type, content FROM to_device WHERE subject = $1 AND device_id = $2 AND position > $3
             ORDER BY position LIMIT $4",
        )
        .bind(&subject)
        .bind(device)
        .bind(read.messages)
        .bind(MAX_MESSAGES)
        .fetch_all(&devices.db)
        .await
        .map_err(failed)?;
        // Those it hears of alone, as `heard` says, read in a page of their own: the others' private
        // changes never fill it.
        let changes: Vec<(i64, String, Option<String>)> = sqlx::query_as(
            "SELECT stream, user_id, visible_to FROM device_list_change
             WHERE stream > $1 AND (visible_to IS NULL OR visible_to = $3) ORDER BY stream LIMIT $2",
        )
        .bind(read.changes)
        .bind(MAX_CHANGES)
        .bind(&subject)
        .fetch_all(&devices.db)
        .await
        .map_err(failed)?;
        let last_change = changes.last().map(|change| change.0);
        let changes: Vec<String> = changes
            .into_iter()
            .filter(|(_, _, visible_to)| heard(visible_to.as_deref(), &subject))
            .map(|(_, user_id, _)| user_id)
            .collect();
        // Read after the changes: a round dropping some in between is seen, at worst, for nothing.
        let expired: Option<i64> = sqlx::query_scalar("SELECT up_to FROM device_list_expired")
            .fetch_optional(&devices.db)
            .await
            .map_err(failed)?;
        let missed = since.is_some() && expired.is_some_and(|up_to| read.changes < up_to);
        let nothing = messages.is_empty() && changes.is_empty() && !missed;
        let pause = wait(query.timeout);
        if nothing && !waited && !pause.is_zero() {
            waited = true;
            woken_for(&mut woken, &device_key(&subject, device), &account_key(&subject), pause).await;
            // Forgotten while it waited, or its secret no longer the one: nothing more for it. Nor
            // for a person disabled meanwhile.
            device_acting(devices.db.clone(), subject.clone(), headers.clone()).await?;
            if devices.enabled.is_some() && enabled_among(&devices, [subject.as_str()]).await?.is_empty() {
                return Err(StatusCode::FORBIDDEN);
            }
            continue;
        }
        let next = Cursor {
            messages: messages.last().map_or(read.messages, |m| m.0),
            changes: last_change.unwrap_or(read.changes).max(if missed { expired.unwrap_or(0) } else { 0 }),
        };
        let mut changed: BTreeSet<String> = changes.into_iter().collect();
        if missed {
            // Some changes went before the device read them: anyone's devices may have changed,
            // those of an account whose devices are all forgotten included.
            let everyone: Vec<String> = sqlx::query_scalar(
                "SELECT subject FROM device UNION SELECT subject FROM forgotten_device
                     UNION SELECT subject FROM cross_signing_key",
            )
            .fetch_all(&devices.db)
            .await
            .map_err(failed)?;
            let name = server_name(&devices).await?;
            changed.extend(everyone.iter().map(|subject| crypto_user_id(&name, subject)));
        }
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
        return Ok(Json(json!({
            "next_batch": next.format(),
            "to_device": {
                "events": messages
                    .into_iter()
                    .map(|(_, sender, kind, content)| json!({ "sender": sender, "type": kind, "content": content }))
                    .collect::<Vec<_>>(),
            },
            "device_lists": { "changed": changed, "left": [] },
            "device_one_time_keys_count": { ALGORITHM: one_time },
            "device_unused_fallback_key_types": unused_fallback,
        })));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cursor_is_read_back_as_written_and_only_so() {
        let cursor = Cursor { messages: 42, changes: 7 };
        assert_eq!(Cursor::parse(&cursor.format()), Some(cursor));
        assert_eq!(Cursor::parse("0_0"), Some(Cursor::default()));
        for wrong in ["", "42", "a_b", "1_2_3", "_", "01_2", "+1_2", "1_-2", "1_ 2", "99999999999999999999_1"] {
            assert_eq!(Cursor::parse(wrong), None, "{wrong}");
        }
    }

    fn recipient(user_id: &str, device: Uuid, last_position: i64, waiting: i64) -> Recipient {
        Recipient { user_id: user_id.into(), subject: user_id.into(), device, last_position, waiting }
    }

    #[test]
    fn a_message_goes_to_the_device_named_or_every_device_for_a_star_at_its_next_position() {
        let (a, b, c) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let devices = [
            recipient("@alice:x", a, 0, 0),
            recipient("@alice:x", b, 4, 0),
            recipient("@bob:x", c, 9, MAX_WAITING - 1),
        ];
        let messages = BTreeMap::from([
            ("@alice:x".to_owned(), BTreeMap::from([(b.to_string(), json!({ "n": 1 }))])),
            ("@bob:x".to_owned(), BTreeMap::from([("*".to_owned(), json!({ "n": 2 }))])),
        ]);
        let going = deliveries(&messages, &devices).unwrap();
        let going: Vec<(Uuid, i64, &Value)> = going.into_iter().map(|d| (d.device, d.position, d.content)).collect();
        assert_eq!(going, [(b, 5, &json!({ "n": 1 })), (c, 10, &json!({ "n": 2 }))]);
    }

    #[test]
    fn a_sending_to_a_full_device_sends_nothing_and_one_not_to_it_goes() {
        let (a, b) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let devices = [recipient("@alice:x", a, 3, MAX_WAITING), recipient("@alice:x", b, 0, 0)];
        let to_all = BTreeMap::from([("@alice:x".to_owned(), BTreeMap::from([("*".to_owned(), json!({}))]))]);
        assert_eq!(deliveries(&to_all, &devices).err(), Some(Refusal::Full));
        let to_b = BTreeMap::from([("@alice:x".to_owned(), BTreeMap::from([(b.to_string(), json!({}))]))]);
        assert_eq!(deliveries(&to_b, &devices).unwrap().iter().map(|d| d.device).collect::<Vec<_>>(), [b]);
    }

    #[test]
    fn too_many_devices_are_refused_for_good_even_with_one_full() {
        let devices: Vec<Recipient> = (0..=MAX_RECIPIENTS as u128)
            .map(|n| recipient("@alice:x", Uuid::from_u128(n), 0, if n == 0 { MAX_WAITING } else { 0 }))
            .collect();
        let to_all = BTreeMap::from([("@alice:x".to_owned(), BTreeMap::from([("*".to_owned(), json!({}))]))]);
        assert_eq!(deliveries(&to_all, &devices).err(), Some(Refusal::TooMany));
    }

    #[test]
    fn the_last_change_dropped_only_moves_forward() {
        assert_eq!(expired_up_to(None, None), None);
        assert_eq!(expired_up_to(None, Some(4)), Some(4));
        assert_eq!(expired_up_to(Some(4), None), Some(4));
        assert_eq!(expired_up_to(Some(9), Some(4)), Some(9));
    }

    #[test]
    fn a_sync_waits_at_most_thirty_seconds_and_not_at_all_unasked() {
        assert_eq!(wait(None), Duration::ZERO);
        assert_eq!(wait(Some(500)), Duration::from_millis(500));
        assert_eq!(wait(Some(600_000)), MAX_WAIT);
    }

    #[test]
    fn a_change_meant_for_one_account_is_heard_by_its_devices_alone() {
        assert!(heard(None, "ann"));
        assert!(heard(Some("ann"), "ann"));
        assert!(!heard(Some("ann"), "bob"));
    }

    #[tokio::test]
    async fn a_waiting_device_wakes_for_itself_or_everyone_not_for_another() {
        let (sender, _) = broadcast::channel(16);
        let mine = device_key("ann", Uuid::from_u128(1));
        let other = device_key("bob", Uuid::from_u128(2));
        let long = Duration::from_secs(5);
        let cases = [
            (Some(other.clone()), false),
            (Some(account_key("bob")), false),
            (Some(mine.clone()), true),
            (Some(account_key("ann")), true),
            (None, true),
        ];
        for (sent, wakes) in cases {
            let mut woken = sender.subscribe();
            sender.send(sent.clone()).unwrap();
            let waited = tokio::time::timeout(
                Duration::from_millis(200),
                woken_for(&mut woken, &mine, &account_key("ann"), long),
            )
            .await;
            assert_eq!(waited.is_ok(), wakes, "{sent:?}");
        }
    }
}
