use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::extract::{Path, State};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use axum::{
    Extension, Json, Router,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
pub use sqlx::PgPool;

mod account_data;
mod accounts;
mod cross_signing;
mod crypto;
mod secret;
mod to_device;

/// Inserted by the host after it authenticates the enabled account.
#[derive(Clone)]
pub struct Subject(pub String);

/// What the identity provider says of a password given for an account (its subject).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasswordCheck {
    /// The account's password.
    Right,
    /// Not its password, or not an account that may sign in.
    Wrong,
    /// The provider takes no password from Amana: the person cannot prove it so.
    NotOffered,
    /// The provider did not answer: try again later.
    Unavailable,
}

/// Checks a password for an account (its subject), as the host can.
pub type CheckPassword =
    Arc<dyn Fn(String, String) -> Pin<Box<dyn Future<Output = PasswordCheck> + Send>> + Send + Sync>;

/// Of these accounts (their subjects), those enabled, as the host knows them; an error when it
/// cannot tell.
pub type Enabled =
    Arc<dyn Fn(Vec<String>) -> Pin<Box<dyn Future<Output = Result<BTreeSet<String>, String>> + Send>> + Send + Sync>;

/// What the devices need to exchange keys: the deployment's mail domain as the server name (kept
/// from its first use), and who is enabled, so that a disabled account's devices are not served.
pub struct Crypto {
    pub server_name: String,
    pub enabled: Enabled,
    /// How the person proves they are there, their password checked, before replacing their
    /// account's cross-signing keys; without it, the keys are never replaced.
    pub check_password: Option<CheckPassword>,
}

/// The account's devices. With crypto, also their crypto identity, the publication of their keys,
/// and the messages between them.
pub fn router(db: PgPool, crypto: Option<Crypto>) -> Router {
    let (server_name, enabled, check_password) = match crypto {
        Some(c) => (Some(c.server_name), Some(c.enabled), c.check_password),
        None => (None, None, None),
    };
    let crypto = server_name.is_some();
    let router = Router::new().route("/devices", get(list)).route("/devices/{id}", put(register).delete(forget));
    let router = if crypto {
        router
            .route("/crypto", get(identity))
            .route("/crypto/keys/query", post(crypto::query))
            .route("/crypto/keys/claim", post(crypto::claim))
            .route("/crypto/keys/device_signing/upload", post(cross_signing::upload_signing_keys))
            .route("/crypto/keys/signatures/upload", post(cross_signing::upload_signatures))
            .route(
                "/crypto/account_data/{kind}",
                get(account_data::read).put(account_data::keep).delete(account_data::remove),
            )
            .route("/crypto/sendToDevice/{kind}/{txn}", put(to_device::send))
            .route("/devices/{id}/sync", get(to_device::sync))
            .route("/devices/{id}/keys", put(publish_keys))
    } else {
        router
    };
    let wake = crypto.then(|| {
        to_device::expire(db.clone());
        to_device::Wake::listen(db.clone())
    });
    let devices = Devices { db, server_name: server_name.unwrap_or_default(), wake, enabled, check_password };
    if crypto {
        accounts::watch(devices.clone());
    }
    router.with_state(devices)
}

#[derive(Clone)]
struct Devices {
    db: PgPool,
    server_name: String,
    /// Wakes the devices waiting for messages; with crypto only.
    wake: Option<to_device::Wake>,
    /// Who is enabled; with crypto only.
    enabled: Option<Enabled>,
    check_password: Option<CheckPassword>,
}

/// Of these accounts, those enabled: a disabled person's devices are served to no one.
async fn enabled_among<'a>(
    devices: &Devices,
    subjects: impl IntoIterator<Item = &'a str>,
) -> Result<BTreeSet<String>, StatusCode> {
    let Some(enabled) = &devices.enabled else { return Ok(BTreeSet::new()) };
    let subjects: BTreeSet<&str> = subjects.into_iter().collect();
    enabled(subjects.into_iter().map(str::to_owned).collect()).await.map_err(|error| {
        eprintln!("devices: who is enabled: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })
}

#[derive(Serialize, sqlx::FromRow)]
struct Device {
    id: Uuid,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ed25519: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    curve25519: Option<String>,
}

#[derive(Deserialize)]
struct Registration {
    name: String,
}

fn failed(error: sqlx::Error) -> StatusCode {
    eprintln!("devices: {error}");
    StatusCode::INTERNAL_SERVER_ERROR
}

/// Serializes the changes to one device, so that a device being forgotten cannot come back.
async fn lock(tx: &mut sqlx::PgConnection, subject: &str, id: Uuid) -> Result<(), StatusCode> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1 || '/' || $2::text, 18267501))")
        .bind(subject)
        .bind(id)
        .execute(tx)
        .await
        .map(drop)
        .map_err(failed)
}

async fn forgotten(tx: &mut sqlx::PgConnection, subject: &str, id: Uuid) -> Result<bool, StatusCode> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM forgotten_device WHERE subject = $1 AND id = $2)")
        .bind(subject)
        .bind(id)
        .fetch_one(tx)
        .await
        .map_err(failed)
}

async fn list(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
) -> Result<Json<Vec<Device>>, StatusCode> {
    sqlx::query_as("SELECT id, name, ed25519, curve25519 FROM device WHERE subject = $1 ORDER BY created_at, id")
        .bind(subject)
        .fetch_all(&devices.db)
        .await
        .map(Json)
        .map_err(failed)
}

/// Registers a device, or renames one. A new device gets its secret in the answer, the only time it
/// is given: a device whose answer was lost never has it, and starts again under a new ID.
async fn register(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    Json(input): Json<Registration>,
) -> Result<Response, StatusCode> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut tx = devices.db.begin().await.map_err(failed)?;
    lock(&mut tx, &subject, id).await?;
    if forgotten(&mut tx, &subject, id).await? {
        return Err(StatusCode::GONE);
    }
    let renamed = sqlx::query("UPDATE device SET name = $3, updated_at = now() WHERE subject = $1 AND id = $2")
        .bind(&subject)
        .bind(id)
        .bind(name)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    if renamed.rows_affected() > 0 {
        tx.commit().await.map_err(failed)?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let (given, kept) = secret::new_secret();
    sqlx::query("INSERT INTO device (subject, id, name, secret) VALUES ($1, $2, $3, $4)")
        .bind(&subject)
        .bind(id)
        .bind(name)
        .bind(kept)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    tx.commit().await.map_err(failed)?;
    Ok((StatusCode::CREATED, Json(json!({ "secret": given }))).into_response())
}

async fn forget(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, StatusCode> {
    // Read before the transaction: within it, it would wait for a second connection while holding
    // one, and forgets at once could take them all.
    let user = match devices.wake {
        Some(_) => Some(user_id(&devices, &subject).await?),
        None => None,
    };
    let mut tx = devices.db.begin().await.map_err(failed)?;
    lock(&mut tx, &subject, id).await?;
    let deleted = sqlx::query("DELETE FROM device WHERE subject = $1 AND id = $2")
        .bind(&subject)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    // Only a device of the account: an unknown ID stays free for whoever it belongs to.
    if deleted.rows_affected() > 0 {
        sqlx::query("INSERT INTO forgotten_device (subject, id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(&subject)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(failed)?;
        // The others stop sharing keys with it.
        if let Some(user) = &user {
            to_device::changed(&mut tx, user).await.map_err(failed)?;
        }
    }
    tx.commit().await.map_err(failed)?;
    Ok(StatusCode::NO_CONTENT)
}

/// The account's crypto user ID: a digest keeps it within Matrix's 255 bytes whatever the subject.
async fn user_id(devices: &Devices, subject: &str) -> Result<String, StatusCode> {
    Ok(crypto_user_id(&server_name(devices).await?, subject))
}

/// `@<SHA-256 of the subject>:<server name>`.
fn crypto_user_id(server_name: &str, subject: &str) -> String {
    let digest = Sha256::digest(subject.as_bytes());
    let localpart: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("@{localpart}:{server_name}")
}

/// The deployment's name in crypto user IDs: the one kept at its first use, whatever the
/// configuration has said since, so that changing the mail domain keeps everyone's identity.
async fn server_name(devices: &Devices) -> Result<String, StatusCode> {
    let kept: Option<String> =
        sqlx::query_scalar("SELECT name FROM server_name").fetch_optional(&devices.db).await.map_err(failed)?;
    if let Some(name) = kept {
        return Ok(name);
    }
    // Its first use. Of two at once, the name written first is kept.
    sqlx::query("INSERT INTO server_name (name) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(&devices.server_name)
        .execute(&devices.db)
        .await
        .map_err(failed)?;
    sqlx::query_scalar("SELECT name FROM server_name").fetch_one(&devices.db).await.map_err(failed)
}

async fn identity(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(json!({ "user_id": user_id(&devices, &subject).await? })))
}

/// What a device publishes, as the crypto SDK's key upload request has it.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeysUpload {
    device_keys: Option<Value>,
    #[serde(default)]
    one_time_keys: BTreeMap<String, Value>,
    #[serde(default)]
    fallback_keys: BTreeMap<String, Value>,
}

/// One-time keys a device may hold here: the SDK keeps about 50 published.
const MAX_ONE_TIME_KEYS: i64 = 100;
const ALGORITHM: &str = "signed_curve25519";

fn is_key(key: &str) -> bool {
    key.len() == 43 && STANDARD_NO_PAD.decode(key).is_ok_and(|bytes| bytes.len() == 32)
}

/// A signed Curve25519 key under `signed_curve25519:<id>`: its signatures are the devices' to check.
fn signed_key(key_id: &str, key: &Value, fallback: bool) -> bool {
    let id_ok = key_id.strip_prefix(ALGORITHM).and_then(|rest| rest.strip_prefix(':')).is_some_and(|id| {
        !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '/')
    });
    let fields_ok = key.as_object().is_some_and(|fields| {
        fields.keys().all(|name| ["key", "signatures", "fallback"].contains(&name.as_str()))
            && fields.get("key").and_then(Value::as_str).is_some_and(is_key)
            && fields.get("signatures").is_some_and(Value::is_object)
            && fields.get("fallback").is_none_or(|flag| fallback && flag == &Value::Bool(true))
    });
    id_ok && fields_ok && key.to_string().len() <= 1024
}

/// The device's ed25519 and curve25519 keys, when the device keys are its own.
fn identity_keys(keys: &Value, user_id: &str, device_id: &str) -> Option<(String, String)> {
    let fields = keys.as_object()?;
    let known = ["user_id", "device_id", "algorithms", "keys", "signatures"];
    if !fields.keys().all(|name| known.contains(&name.as_str()))
        || fields.get("user_id")?.as_str()? != user_id
        || fields.get("device_id")?.as_str()? != device_id
        || !fields.get("algorithms")?.as_array()?.iter().all(Value::is_string)
        || !fields.get("signatures")?.is_object()
        || keys.to_string().len() > 4096
    {
        return None;
    }
    let published = fields.get("keys")?.as_object()?;
    let key = |algorithm: &str| {
        let key = published.get(&format!("{algorithm}:{device_id}"))?.as_str()?;
        is_key(key).then(|| key.to_owned())
    };
    (published.len() == 2).then_some(())?;
    Some((key("ed25519")?, key("curve25519")?))
}

/// Answers as the SDK expects: the one-time keys the server holds for the device. Only the device
/// itself publishes them, its secret given.
async fn publish_keys(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(upload): Json<KeysUpload>,
) -> Result<Json<Value>, StatusCode> {
    let user_id = user_id(&devices, &subject).await?;
    let device_id = id.to_string();
    let identity = match &upload.device_keys {
        Some(keys) => Some(identity_keys(keys, &user_id, &device_id).ok_or(StatusCode::BAD_REQUEST)?),
        None => None,
    };
    let fallback = upload.fallback_keys.iter().all(|(key_id, key)| signed_key(key_id, key, true));
    let one_time = upload.one_time_keys.iter().all(|(key_id, key)| signed_key(key_id, key, false));
    if !fallback || !one_time || upload.fallback_keys.len() > 1 || upload.one_time_keys.len() as i64 > MAX_ONE_TIME_KEYS
    {
        return Err(StatusCode::BAD_REQUEST);
    }

    let mut tx = devices.db.begin().await.map_err(failed)?;
    lock(&mut tx, &subject, id).await?;
    if forgotten(&mut tx, &subject, id).await? || secret::acting(&mut tx, &subject, &headers).await? != id {
        return Err(secret::refused());
    }
    let published: Option<(Option<String>, Option<String>)> =
        sqlx::query_as("SELECT ed25519, curve25519 FROM device WHERE subject = $1 AND id = $2 FOR UPDATE")
            .bind(&subject)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(failed)?;
    let (ed25519, curve25519) = published.ok_or(StatusCode::NOT_FOUND)?;
    let current = ed25519.as_deref().zip(curve25519.as_deref());
    match (identity, &upload.device_keys) {
        (Some((ed25519, curve25519)), Some(keys)) => match publication(current, &ed25519, &curve25519) {
            Publication::Other => return Err(StatusCode::CONFLICT),
            // Its keys for the first time, or again: kept as the device signed them.
            Publication::First | Publication::Same => {
                // A new device the others can share keys with.
                if publication(current, &ed25519, &curve25519) == Publication::First {
                    to_device::changed(&mut tx, &user_id).await.map_err(failed)?;
                }
                sqlx::query(
                    "UPDATE device SET ed25519 = $3, curve25519 = $4, keys = $5, updated_at = now()
                    WHERE subject = $1 AND id = $2",
                )
                .bind(&subject)
                .bind(id)
                .bind(ed25519)
                .bind(curve25519)
                .bind(keys)
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
            }
        },
        // Keys signed by a device nobody can look up yet.
        _ if current.is_none() && !(upload.one_time_keys.is_empty() && upload.fallback_keys.is_empty()) => {
            return Err(StatusCode::CONFLICT);
        }
        _ => {}
    }
    // A key handed out already, sent again by an upload whose answer was lost, is not taken back.
    let uploaded: Vec<&str> = upload.one_time_keys.keys().map(String::as_str).collect();
    let claimed: Vec<String> = sqlx::query_scalar(
        "SELECT key_id FROM claimed_one_time_key WHERE subject = $1 AND device_id = $2 AND key_id = ANY($3)",
    )
    .bind(&subject)
    .bind(id)
    .bind(&uploaded)
    .fetch_all(&mut *tx)
    .await
    .map_err(failed)?;
    for (key_id, key) in unclaimed(&upload.one_time_keys, &claimed) {
        // The same key again, from an upload whose answer was lost, changes nothing.
        sqlx::query(
            "INSERT INTO one_time_key (subject, device_id, key_id, key) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        )
        .bind(&subject)
        .bind(id)
        .bind(key_id)
        .bind(key)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    }
    for (key_id, key) in &upload.fallback_keys {
        let current: Option<(String, bool)> = sqlx::query_as(
            "SELECT key_id, used FROM fallback_key WHERE subject = $1 AND device_id = $2 AND algorithm = $3 FOR UPDATE",
        )
        .bind(&subject)
        .bind(id)
        .bind(ALGORITHM)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed)?;
        let used = still_used(current.as_ref().map(|(id, used)| (id.as_str(), *used)), key_id);
        sqlx::query(
            "INSERT INTO fallback_key (subject, device_id, algorithm, key_id, key, used) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (subject, device_id, algorithm)
            DO UPDATE SET key_id = EXCLUDED.key_id, key = EXCLUDED.key, used = EXCLUDED.used",
        )
        .bind(&subject)
        .bind(id)
        .bind(ALGORITHM)
        .bind(key_id)
        .bind(key)
        .bind(used)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM one_time_key WHERE subject = $1 AND device_id = $2")
        .bind(&subject)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(failed)?;
    if count > MAX_ONE_TIME_KEYS {
        return Err(StatusCode::BAD_REQUEST);
    }
    tx.commit().await.map_err(failed)?;
    Ok(Json(json!({ "one_time_key_counts": { ALGORITHM: count } })))
}

/// The one-time keys of an upload not handed out already.
fn unclaimed<'a>(uploaded: &'a BTreeMap<String, Value>, claimed: &[String]) -> Vec<(&'a String, &'a Value)> {
    uploaded.iter().filter(|(key_id, _)| !claimed.contains(key_id)).collect()
}

/// Whether a device's fallback key counts as used once it publishes one: the same key again keeps
/// what it was; a new key replaces it, unused.
fn still_used(current: Option<(&str, bool)>, published: &str) -> bool {
    current.is_some_and(|(key_id, used)| used && key_id == published)
}

/// What publishing identity keys does to a device.
#[derive(Debug, PartialEq)]
enum Publication {
    /// It had none: they become its keys.
    First,
    /// It has these already: nothing changes.
    Same,
    /// It has others: a device's keys are never replaced.
    Other,
}

/// A device's identity keys never change: new keys make a new device.
fn publication(published: Option<(&str, &str)>, ed25519: &str, curve25519: &str) -> Publication {
    match published {
        None => Publication::First,
        Some(keys) if keys == (ed25519, curve25519) => Publication::Same,
        Some(_) => Publication::Other,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;

    /// The device API as the host serves it, without crypto, the person named by a test header.
    fn app(db: PgPool) -> Router {
        with_subject(router(db, None))
    }

    /// The accounts a test disabled, shared by every app of the tests: their watchers agree.
    static DISABLED: std::sync::Mutex<BTreeSet<String>> = std::sync::Mutex::new(BTreeSet::new());

    /// Every account enabled but those whose subject starts with `off-`, and those in `DISABLED`.
    fn test_enabled() -> Enabled {
        Arc::new(|subjects: Vec<String>| {
            let disabled = DISABLED.lock().unwrap().clone();
            Box::pin(async move {
                Ok(subjects.into_iter().filter(|s| !s.starts_with("off-") && !disabled.contains(s)).collect())
            })
        })
    }

    /// The same, with crypto under this server name, as `test_enabled` says who is enabled.
    fn app_named(db: PgPool, server_name: &str) -> Router {
        // Every account's password is "right".
        let check_password: CheckPassword = Arc::new(|_subject: String, password: String| {
            Box::pin(async move { if password == "right" { PasswordCheck::Right } else { PasswordCheck::Wrong } })
        });
        let crypto = Crypto {
            server_name: server_name.to_owned(),
            enabled: test_enabled(),
            check_password: Some(check_password),
        };
        with_subject(router(db, Some(crypto)))
    }

    fn with_subject(router: Router) -> Router {
        router.layer(axum::middleware::from_fn(|mut request: Request<Body>, next: axum::middleware::Next| {
            let subject = request.headers()["x-subject"].to_str().unwrap().to_owned();
            request.extensions_mut().insert(Subject(subject));
            next.run(request)
        }))
    }

    async fn request(app: &Router, method: &str, path: &str, subject: &str, input: Value) -> (StatusCode, Value) {
        request_as(app, method, path, subject, None, input).await
    }

    /// A request of a device: its ID and secret, as `secret::HEADER` carries them.
    async fn request_as(
        app: &Router,
        method: &str,
        path: &str,
        subject: &str,
        device: Option<(&str, &str)>,
        input: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("x-subject", subject)
            .header("content-type", "application/json");
        if let Some((id, secret)) = device {
            request = request.header(secret::HEADER, format!("{id} {secret}"));
        }
        let request = request.body(Body::from(input.to_string())).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 100_000).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// Registers a new device of `subject`: its secret.
    async fn enroll(app: &Router, subject: &str, device: &str) -> String {
        let (status, registered) =
            request(app, "PUT", &format!("/devices/{device}"), subject, json!({"name":"Portable"})).await;
        assert_eq!(status, StatusCode::CREATED);
        registered["secret"].as_str().unwrap().to_owned()
    }

    /// Registers a new device of `subject` and publishes its keys, with `n` one-time keys: its
    /// crypto user ID and secret.
    async fn enroll_with_keys(app: &Router, subject: &str, device: &str, n: usize) -> (String, String) {
        let secret = enroll(app, subject, device).await;
        let user = request(app, "GET", "/crypto", subject, Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        let path = format!("/devices/{device}/keys");
        let (status, _) =
            request_as(app, "PUT", &path, subject, Some((device, &secret)), upload(&user, device, n)).await;
        assert_eq!(status, StatusCode::OK);
        (user, secret)
    }

    /// The keys a device publishes, as the crypto SDK uploads them: `n` one-time keys and a fallback.
    fn upload(user: &str, device: &str, n: usize) -> Value {
        let key = |c: char| format!("{}A", c.to_string().repeat(42));
        // Each one-time key its own.
        let one_time: serde_json::Map<String, Value> = (0..n)
            .map(|i| (format!("signed_curve25519:k{i}"), json!({ "key": format!("{i:C>42}A"), "signatures": {} })))
            .collect();
        json!({
            "device_keys": {
                "user_id": user,
                "device_id": device,
                "algorithms": ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
                "keys": { format!("ed25519:{device}"): key('E'), format!("curve25519:{device}"): key('B') },
                "signatures": {},
            },
            "one_time_keys": one_time,
            "fallback_keys": { "signed_curve25519:f": { "key": key('D'), "fallback": true, "signatures": {} } },
        })
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_colleague_reads_a_device_s_keys_and_claims_each_one_time_key_once() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        // The name the other test of this database gives too, whichever comes first.
        let app = app_named(db.clone(), "first.test");
        let device = "0b6f2f9e-5a39-4bd4-9c63-2f0f5e8f1a01";
        let secret = enroll(&app, "nina", device).await;
        let nina = request(&app, "GET", "/crypto", "nina", Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        // Another session of the account, without the device's secret or with another's, publishes
        // nothing in its name.
        let keys = format!("/devices/{device}/keys");
        let other = "0b6f2f9e-5a39-4bd4-9c63-2f0f5e8f1a02";
        let other_secret = enroll(&app, "nina", other).await;
        for wrong in [None, Some((device, "not-the-secret")), Some((other, other_secret.as_str()))] {
            let (status, _) = request_as(&app, "PUT", &keys, "nina", wrong, upload(&nina, device, 3)).await;
            assert_eq!(status, StatusCode::GONE, "{wrong:?}");
        }
        let (status, _) =
            request_as(&app, "PUT", &keys, "nina", Some((device, &secret)), upload(&nina, device, 3)).await;
        assert_eq!(status, StatusCode::OK);

        // Read by a colleague: all of Nina's devices, or the one named; nobody else's.
        for named in [json!([]), json!([device])] {
            let (status, found) =
                request(&app, "POST", "/crypto/keys/query", "omar", json!({ "device_keys": { &nina: named } })).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(found["device_keys"][&nina][device]["device_id"], json!(device));
        }
        let (_, found) =
            request(&app, "POST", "/crypto/keys/query", "omar", json!({ "device_keys": { "@nobody:first.test": [] } }))
                .await;
        assert_eq!(found["device_keys"], json!({ "@nobody:first.test": {} }));

        // Six claims at once: the three one-time keys, one each, then the fallback, marked used.
        let ask = json!({ "one_time_keys": { &nina: { device: "signed_curve25519" } } });
        let claims: Vec<_> = (0..6)
            .map(|i| {
                let (app, ask) = (app.clone(), ask.clone());
                tokio::spawn(async move { request(&app, "POST", "/crypto/keys/claim", &format!("p{i}"), ask).await })
            })
            .collect();
        let mut keys = Vec::new();
        for claim in claims {
            let (_, claimed) = claim.await.unwrap();
            keys.push(claimed["one_time_keys"][&nina][device].as_object().unwrap().keys().next().unwrap().clone());
        }
        keys.sort();
        assert_eq!(
            keys,
            [
                "signed_curve25519:f",
                "signed_curve25519:f",
                "signed_curve25519:f",
                "signed_curve25519:k0",
                "signed_curve25519:k1",
                "signed_curve25519:k2"
            ],
            "a one-time key went twice, or one was left"
        );
        let used: bool = sqlx::query_scalar("SELECT used FROM fallback_key WHERE device_id = $1::uuid")
            .bind(device)
            .fetch_one(&db)
            .await
            .unwrap();
        assert!(used);
        // The upload sent again, its answer lost after the claims: the keys handed out stay gone.
        let path = format!("/devices/{device}/keys");
        let (status, counts) =
            request_as(&app, "PUT", &path, "nina", Some((device, &secret)), upload(&nina, device, 3)).await;
        assert_eq!((status, &counts["one_time_key_counts"]["signed_curve25519"]), (StatusCode::OK, &json!(0)));
        // A device registered before secrets existed: its keys are no longer served nor claimed.
        sqlx::query("UPDATE device SET secret = NULL WHERE id = $1::uuid").bind(device).execute(&db).await.unwrap();
        let (_, found) =
            request(&app, "POST", "/crypto/keys/query", "omar", json!({ "device_keys": { &nina: [] } })).await;
        assert_eq!(found["device_keys"][&nina], json!({}), "{found}");
        let (_, nothing) = request(&app, "POST", "/crypto/keys/claim", "omar", ask.clone()).await;
        assert_eq!(nothing["one_time_keys"], json!({}));
        // Another algorithm, or a device nobody has: nothing.
        let other = json!({ "one_time_keys": { &nina: { device: "curve25519" }, "@nobody:first.test": { device: "signed_curve25519" } } });
        let (_, nothing) = request(&app, "POST", "/crypto/keys/claim", "omar", other).await;
        assert_eq!(nothing["one_time_keys"], json!({}));
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_message_waits_for_its_device_until_acknowledged_and_wakes_it() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let (lina_device, omid_device) =
            ("6c1f1d64-1111-4f4f-8a8a-000000000001", "6c1f1d64-2222-4f4f-8a8a-000000000002");
        let (_, lina_secret) = enroll_with_keys(&app, "lina", lina_device, 3).await;
        let (omid_user, omid_secret) = enroll_with_keys(&app, "omid", omid_device, 3).await;
        let (lina, omid) = (Some((lina_device, lina_secret.as_str())), Some((omid_device, omid_secret.as_str())));
        let sync = format!("/devices/{omid_device}/sync");
        let (status, first) = request_as(&app, "GET", &sync, "omid", omid, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(first["to_device"], json!({ "events": [] }));
        assert_eq!(first["device_one_time_keys_count"]["signed_curve25519"], json!(3));
        assert_eq!(first["device_unused_fallback_key_types"], json!(["signed_curve25519"]));
        let start = first["next_batch"].as_str().unwrap().to_owned();

        // Sent twice under one transaction of the sending device: there once.
        let message = json!({ "messages": { &omid_user: { "*": { "secret": 1 } } } });
        for _ in 0..2 {
            let (status, _) =
                request_as(&app, "PUT", "/crypto/sendToDevice/m.room_key/t1", "lina", lina, message.clone()).await;
            assert_eq!(status, StatusCode::OK);
        }
        // Only a device sends: another session of the account, without a secret, does not.
        let (status, _) = request(&app, "PUT", "/crypto/sendToDevice/m.room_key/t9", "lina", message.clone()).await;
        assert_eq!(status, StatusCode::GONE);
        let from = |since: &str| format!("{sync}?since={since}");
        let (_, got) = request_as(&app, "GET", &from(&start), "omid", omid, Value::Null).await;
        let events = got["to_device"]["events"].as_array().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!((&events[0]["type"], &events[0]["content"]), (&json!("m.room_key"), &json!({ "secret": 1 })));
        assert!(events[0]["sender"].as_str().unwrap().starts_with('@'));
        // Another session of Omid's account reads nor acknowledges anything of the device's.
        let past = got["next_batch"].as_str().unwrap().to_owned();
        for wrong in [None, lina, Some((omid_device, "not-the-secret"))] {
            assert_eq!(request_as(&app, "GET", &from(&past), "omid", wrong, Value::Null).await.0, StatusCode::GONE);
        }
        // The answer lost: asked again from the same place, the message is still there.
        let (_, again) = request_as(&app, "GET", &from(&start), "omid", omid, Value::Null).await;
        assert_eq!(again["to_device"]["events"].as_array().unwrap().len(), 1);
        // Asked past it: gone for good.
        let (_, after) = request_as(&app, "GET", &from(&past), "omid", omid, Value::Null).await;
        assert_eq!(after["to_device"]["events"], json!([]));
        let (_, before) = request_as(&app, "GET", &from(&start), "omid", omid, Value::Null).await;
        assert_eq!(before["to_device"]["events"], json!([]));

        // A device waiting is woken by the next message, well before its timeout. Other tests'
        // device list changes may wake it before: it waits again from there.
        let wait_until = |since: String, done: fn(&(StatusCode, Value)) -> bool| {
            let (app, secret, sync) = (app.clone(), omid_secret.clone(), sync.clone());
            tokio::spawn(async move {
                let (start, mut since) = (std::time::Instant::now(), since);
                loop {
                    let path = format!("{sync}?since={since}&timeout=20000");
                    let answer =
                        request_as(&app, "GET", &path, "omid", Some((omid_device, &secret)), Value::Null).await;
                    if done(&answer) || start.elapsed() > std::time::Duration::from_secs(20) {
                        return (start.elapsed(), answer);
                    }
                    since = answer.1["next_batch"].as_str().unwrap().to_owned();
                }
            })
        };
        let waiting = wait_until(past.clone(), |(_, got)| got["to_device"]["events"] != json!([]));
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let next = json!({ "messages": { &omid_user: { omid_device: { "secret": 2 } } } });
        request_as(&app, "PUT", "/crypto/sendToDevice/m.room_key/t2", "lina", lina, next).await;
        let (took, (_, got)) = waiting.await.unwrap();
        assert!(took < std::time::Duration::from_secs(10), "{took:?}");
        assert_eq!(got["to_device"]["events"][0]["content"], json!({ "secret": 2 }));

        // A new device of someone shows among the changed device lists.
        let since = got["next_batch"].as_str().unwrap().to_owned();
        let (rhea, _) = enroll_with_keys(&app, "rhea", "6c1f1d64-3333-4f4f-8a8a-000000000003", 1).await;
        let (_, got) = request_as(&app, "GET", &from(&since), "omid", omid, Value::Null).await;
        assert!(got["device_lists"]["changed"].as_array().unwrap().contains(&json!(rhea)), "{got}");
        assert_eq!(
            request_as(&app, "GET", &from("nonsense"), "omid", omid, Value::Null).await.0,
            StatusCode::BAD_REQUEST
        );

        // Forgotten while it waits: the wait ends with nothing for it.
        let waiting =
            wait_until(got["next_batch"].as_str().unwrap().to_owned(), |(status, _)| *status != StatusCode::OK);
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let forget = request(&app, "DELETE", &format!("/devices/{omid_device}"), "omid", Value::Null).await;
        assert_eq!(forget.0, StatusCode::NO_CONTENT);
        let (took, (status, _)) = waiting.await.unwrap();
        assert_eq!(status, StatusCode::GONE);
        assert!(took < std::time::Duration::from_secs(10), "{took:?}");
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_device_that_missed_expired_changes_hears_of_everyone_even_without_devices() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let (yan_device, zed_device) = ("8e3f3f86-1111-4f4f-8a8a-000000000001", "8e3f3f86-2222-4f4f-8a8a-000000000002");
        let (_, yan_secret) = enroll_with_keys(&app, "yan", yan_device, 1).await;
        let (zed, _) = enroll_with_keys(&app, "zed", zed_device, 1).await;
        let yan = Some((yan_device, yan_secret.as_str()));
        let sync = format!("/devices/{yan_device}/sync");
        let since =
            request_as(&app, "GET", &sync, "yan", yan, Value::Null).await.1["next_batch"].as_str().unwrap().to_owned();
        // Zed's only device is forgotten while Yan is away, and the change ages out.
        request(&app, "DELETE", &format!("/devices/{zed_device}"), "zed", Value::Null).await;
        sqlx::query("UPDATE device_list_change SET created_at = now() - interval '8 days'").execute(&db).await.unwrap();
        to_device::expire_once(&db).await.unwrap();
        let (_, got) = request_as(&app, "GET", &format!("{sync}?since={since}"), "yan", yan, Value::Null).await;
        assert!(got["device_lists"]["changed"].as_array().unwrap().contains(&json!(zed)), "{got}");
        // A device syncing for the first time starts past what aged out: nothing missed.
        let xan_device = "8e3f3f86-3333-4f4f-8a8a-000000000003";
        let (_, xan_secret) = enroll_with_keys(&app, "xan", xan_device, 1).await;
        let xan = Some((xan_device, xan_secret.as_str()));
        let xan_sync = format!("/devices/{xan_device}/sync");
        let first = request_as(&app, "GET", &xan_sync, "xan", xan, Value::Null).await.1;
        let next = first["next_batch"].as_str().unwrap();
        let (_, got) = request_as(&app, "GET", &format!("{xan_sync}?since={next}"), "xan", xan, Value::Null).await;
        assert!(!got["device_lists"]["changed"].as_array().unwrap().contains(&json!(zed)), "{got}");
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_disabled_person_s_devices_are_served_to_no_one() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let (dora_device, vic_device) =
            ("a1b2c3d4-1111-4f4f-8a8a-000000000001", "a1b2c3d4-2222-4f4f-8a8a-000000000002");
        let (dora, dora_secret) = enroll_with_keys(&app, "off-dora", dora_device, 2).await;
        let (_, vic_secret) = enroll_with_keys(&app, "vic", vic_device, 1).await;
        let (_, found) =
            request(&app, "POST", "/crypto/keys/query", "vic", json!({ "device_keys": { &dora: [] } })).await;
        assert_eq!(found["device_keys"], json!({ &dora: {} }));
        let ask = json!({ "one_time_keys": { &dora: { dora_device: "signed_curve25519" } } });
        let (_, nothing) = request(&app, "POST", "/crypto/keys/claim", "vic", ask).await;
        assert_eq!(nothing["one_time_keys"], json!({}));
        let message = json!({ "messages": { &dora: { "*": { "key": 1 } } } });
        let vic = Some((vic_device, vic_secret.as_str()));
        let (status, _) = request_as(&app, "PUT", "/crypto/sendToDevice/m.room_key/d1", "vic", vic, message).await;
        assert_eq!(status, StatusCode::OK);
        let sync = format!("/devices/{dora_device}/sync");
        let (_, got) = request_as(&app, "GET", &sync, "off-dora", Some((dora_device, &dora_secret)), Value::Null).await;
        assert_eq!(got["to_device"]["events"], json!([]));
        assert_eq!(got["device_one_time_keys_count"]["signed_curve25519"], json!(2), "no key handed out");
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn the_others_hear_when_a_person_is_disabled_and_enabled_again() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let devices = Devices {
            db: db.clone(),
            server_name: "first.test".into(),
            wake: None,
            enabled: Some(test_enabled()),
            check_password: None,
        };
        let (wes_device, pat_device) = ("b2c3d4e5-1111-4f4f-8a8a-000000000001", "b2c3d4e5-2222-4f4f-8a8a-000000000002");
        let (wes, _) = enroll_with_keys(&app, "wes", wes_device, 1).await;
        let (_, pat_secret) = enroll_with_keys(&app, "pat", pat_device, 1).await;
        let pat = Some((pat_device, pat_secret.as_str()));
        let sync = format!("/devices/{pat_device}/sync");
        let mut since =
            request_as(&app, "GET", &sync, "pat", pat, Value::Null).await.1["next_batch"].as_str().unwrap().to_owned();
        let query = json!({ "device_keys": { &wes: [] } });
        for enabled in [false, true] {
            if enabled {
                DISABLED.lock().unwrap().remove("wes");
            } else {
                DISABLED.lock().unwrap().insert("wes".to_owned());
            }
            accounts::watch_once(&devices).await.unwrap();
            let (_, got) = request_as(&app, "GET", &format!("{sync}?since={since}"), "pat", pat, Value::Null).await;
            assert!(got["device_lists"]["changed"].as_array().unwrap().contains(&json!(wes)), "{enabled}: {got}");
            since = got["next_batch"].as_str().unwrap().to_owned();
            let (_, found) = request(&app, "POST", "/crypto/keys/query", "pat", query.clone()).await;
            let served = found["device_keys"][&wes].as_object().unwrap().contains_key(wes_device);
            assert_eq!(served, enabled, "{found}");
        }
        // Nothing changed since: no change recorded. (Counted rather than read from a sync: another
        // test drops old changes, which tells every device that everyone may have changed.)
        let count =
            || sqlx::query_scalar::<_, i64>("SELECT count(*) FROM device_list_change WHERE user_id = $1").bind(&wes);
        let before = count().fetch_one(&db).await.unwrap();
        accounts::watch_once(&devices).await.unwrap();
        assert!(count().fetch_one(&db).await.unwrap() <= before);
        let _ = since;
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_sending_to_a_full_device_is_refused_until_it_reads_and_then_goes_whole() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let (full, other) = ("9f404097-1111-4f4f-8a8a-000000000001", "9f404097-2222-4f4f-8a8a-000000000002");
        let (user, secret) = enroll_with_keys(&app, "tess", full, 1).await;
        let (_, other_secret) = enroll_with_keys(&app, "tess", other, 1).await;
        let sender = "9f404097-3333-4f4f-8a8a-000000000003";
        let (_, sender_secret) = enroll_with_keys(&app, "ugo", sender, 1).await;
        let as_sender = Some((sender, sender_secret.as_str()));
        // A thousand messages wait for one of Tess's devices.
        sqlx::query(
            "INSERT INTO to_device (subject, device_id, position, sender, sender_device, type, content)
             SELECT 'tess', $1, n, '@x:first.test', $2, 'm.test', '{}' FROM generate_series(1, 1000) AS n",
        )
        .bind(Uuid::parse_str(full).unwrap())
        .bind(Uuid::parse_str(sender).unwrap())
        .execute(&db)
        .await
        .unwrap();
        sqlx::query("UPDATE device SET last_position = 1000 WHERE id = $1::uuid")
            .bind(full)
            .execute(&db)
            .await
            .unwrap();
        let message = json!({ "messages": { &user: { "*": { "key": 1 } } } });
        let path = "/crypto/sendToDevice/m.room_key/k1";
        let (status, refusal) = request_as(&app, "PUT", path, "ugo", as_sender, message.clone()).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(refusal["errcode"], json!("M_LIMIT_EXCEEDED"));
        assert!(refusal["retry_after_ms"].as_u64().unwrap() > 0);
        // Not even to Tess's other device.
        let other_sync = format!("/devices/{other}/sync");
        let (_, got) = request_as(&app, "GET", &other_sync, "tess", Some((other, &other_secret)), Value::Null).await;
        assert_eq!(got["to_device"]["events"], json!([]));
        // Once the full device read its messages, the same transaction goes to both.
        let sync = format!("/devices/{full}/sync?since=1000_0");
        request_as(&app, "GET", &sync, "tess", Some((full, &secret)), Value::Null).await;
        let (status, _) = request_as(&app, "PUT", path, "ugo", as_sender, message).await;
        assert_eq!(status, StatusCode::OK);
        let (_, got) = request_as(&app, "GET", &sync, "tess", Some((full, &secret)), Value::Null).await;
        assert_eq!(got["to_device"]["events"][0]["content"], json!({ "key": 1 }));
        let (_, got) = request_as(&app, "GET", &other_sync, "tess", Some((other, &other_secret)), Value::Null).await;
        assert_eq!(got["to_device"]["events"][0]["content"], json!({ "key": 1 }));
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_device_forgotten_while_it_sends_sends_nothing() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let (sender, reader) = ("c3d4e5f6-1111-4f4f-8a8a-000000000001", "c3d4e5f6-2222-4f4f-8a8a-000000000002");
        let (_, sender_secret) = enroll_with_keys(&app, "rex", sender, 1).await;
        let (ida, _) = enroll_with_keys(&app, "ida", reader, 1).await;
        // The sender is being forgotten, not yet committed.
        let mut forgetting = db.begin().await.unwrap();
        sqlx::query("DELETE FROM device WHERE id = $1::uuid").bind(sender).execute(&mut *forgetting).await.unwrap();
        let sending = tokio::spawn({
            let app = app.clone();
            let message = json!({ "messages": { &ida: { "*": { "key": 1 } } } });
            async move {
                let as_sender = Some((sender, sender_secret.as_str()));
                request_as(&app, "PUT", "/crypto/sendToDevice/m.room_key/f1", "rex", as_sender, message).await.0
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(!sending.is_finished(), "the sending waits for the forgetting");
        forgetting.commit().await.unwrap();
        assert_eq!(sending.await.unwrap(), StatusCode::GONE);
        let waiting: i64 = sqlx::query_scalar("SELECT count(*) FROM to_device WHERE device_id = $1::uuid")
            .bind(reader)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(waiting, 0);
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_person_disabled_while_their_device_waits_gets_nothing_more() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let waiter = "d4e5f6a7-1111-4f4f-8a8a-000000000001";
        let (_, yan_secret) = enroll_with_keys(&app, "yan", waiter, 1).await;
        let sync = format!("/devices/{waiter}/sync");
        let as_waiter = Some((waiter, yan_secret.as_str()));
        let mut since = request_as(&app, "GET", &sync, "yan", as_waiter, Value::Null).await.1["next_batch"]
            .as_str()
            .unwrap()
            .to_owned();
        // Waiting, as the other tests' changes may wake it first: then it waits again.
        let waiting = loop {
            let waiting = tokio::spawn({
                let (app, path, secret) =
                    (app.clone(), format!("{sync}?since={since}&timeout=20000"), yan_secret.clone());
                async move { request_as(&app, "GET", &path, "yan", Some((waiter, secret.as_str())), Value::Null).await }
            });
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            if !waiting.is_finished() {
                break waiting;
            }
            since = waiting.await.unwrap().1["next_batch"].as_str().unwrap().to_owned();
        };
        DISABLED.lock().unwrap().insert("yan".to_owned());
        // Woken again and again, with nothing for it: once it waits, a wake ends its wait. Waking it
        // with a message instead could hand the message over before it waited.
        let waking = tokio::spawn({
            let db = db.clone();
            async move {
                loop {
                    sqlx::query("SELECT pg_notify($1, '')").bind(to_device::CHANNEL).execute(&db).await.unwrap();
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        });
        let (status, got) = tokio::time::timeout(std::time::Duration::from_secs(10), waiting).await.unwrap().unwrap();
        waking.abort();
        assert_eq!(status, StatusCode::FORBIDDEN, "{got}");
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_device_waiting_hears_at_once_that_its_key_was_claimed() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let device = "e5f6a7b8-1111-4f4f-8a8a-000000000001";
        let (user, secret) = enroll_with_keys(&app, "kai", device, 1).await;
        let sync = format!("/devices/{device}/sync");
        let as_device = Some((device, secret.as_str()));
        let mut since = request_as(&app, "GET", &sync, "kai", as_device, Value::Null).await.1["next_batch"]
            .as_str()
            .unwrap()
            .to_owned();
        let ask = json!({ "one_time_keys": { &user: { device: "signed_curve25519" } } });
        let claiming = {
            let app = app.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                request(&app, "POST", "/crypto/keys/claim", "lou", ask).await
            })
        };
        // Each wait would last 20 s without a wake: the claim's wakes it well before.
        let heard = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let path = format!("{sync}?since={since}&timeout=20000");
                let (_, got) = request_as(&app, "GET", &path, "kai", as_device, Value::Null).await;
                if got["device_one_time_keys_count"]["signed_curve25519"] == json!(0) {
                    return got;
                }
                since = got["next_batch"].as_str().unwrap().to_owned();
            }
        })
        .await;
        assert!(heard.is_ok(), "the device waited on");
        assert!(claiming.await.unwrap().1["one_time_keys"][&user][device].is_object());
    }

    /// The Ed25519 key pair made of `byte`.
    fn pair(byte: u8) -> ring::signature::Ed25519KeyPair {
        ring::signature::Ed25519KeyPair::from_seed_unchecked(&[byte; 32]).unwrap()
    }

    /// The signature of the key pair made of `byte` on a key, as Matrix signs JSON.
    fn sign(byte: u8, key: &Value) -> String {
        let mut signed = key.clone();
        let fields = signed.as_object_mut().unwrap();
        fields.remove("signatures");
        fields.remove("unsigned");
        STANDARD_NO_PAD.encode(pair(byte).sign(signed.to_string().as_bytes()).as_ref())
    }

    /// A cross-signing key of `user` for `usage`, of the key pair made of `byte`.
    fn signing_key(user: &str, usage: &str, byte: u8) -> (String, Value) {
        use ring::signature::KeyPair;
        let public = STANDARD_NO_PAD.encode(pair(byte).public_key().as_ref());
        let key = json!({ "user_id": user, "usage": [usage], "keys": { format!("ed25519:{public}"): &public } });
        (public, key)
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn an_account_s_cross_signing_keys_are_made_freely_and_replaced_after_a_recent_sign_in() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let device = "f6a7b8c9-1111-4f4f-8a8a-000000000001";
        let (ines, _) = enroll_with_keys(&app, "ines", device, 1).await;
        let (jon, _) = enroll_with_keys(&app, "jon", "f6a7b8c9-2222-4f4f-8a8a-000000000002", 1).await;
        let upload = "/crypto/keys/device_signing/upload";
        let keys = |byte: u8| {
            let (master_public, master) = signing_key(&ines, "master", byte);
            let (_, self_signing) = signing_key(&ines, "self_signing", byte + 1);
            let (_, user_signing) = signing_key(&ines, "user_signing", byte + 2);
            (
                master_public,
                json!({ "master_key": master, "self_signing_key": self_signing, "user_signing_key": user_signing }),
            )
        };
        let (first_master, first) = keys(10);
        // Made the first time with no recent sign-in, and sent again unchanged.
        assert_eq!(request(&app, "POST", upload, "ines", first.clone()).await.0, StatusCode::OK);
        assert_eq!(request(&app, "POST", upload, "ines", first.clone()).await.0, StatusCode::OK);
        // Another person's keys, or keys of the wrong usage, are refused.
        let (_, theirs) = signing_key(&jon, "master", 40);
        let (status, _) = request(&app, "POST", upload, "ines", json!({ "master_key": theirs })).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        // Served: master and self-signing keys to anyone, the user-signing key to its account only.
        let query = json!({ "device_keys": { &ines: [] } });
        let (_, seen) = request(&app, "POST", "/crypto/keys/query", "jon", query.clone()).await;
        assert_eq!(seen["master_keys"][&ines], first["master_key"]);
        assert_eq!(seen["self_signing_keys"][&ines], first["self_signing_key"]);
        assert_eq!(seen["user_signing_keys"], json!({}));
        let (_, own) = request(&app, "POST", "/crypto/keys/query", "ines", query.clone()).await;
        assert_eq!(own["user_signing_keys"][&ines], first["user_signing_key"]);
        // Replaced: only with the account's password.
        let (second_master, second) = keys(20);
        let with_password = |password: &str| {
            let mut upload = second.clone();
            upload["auth"] = json!({ "type": "m.login.password", "password": password });
            upload
        };
        for (upload_body, reason) in [(second.clone(), "password-needed"), (with_password("wrong"), "password-wrong")] {
            let (status, refusal) = request(&app, "POST", upload, "ines", upload_body).await;
            assert_eq!((status, &refusal["reason"]), (StatusCode::CONFLICT, &json!(reason)));
        }
        let (_, still) = request(&app, "POST", "/crypto/keys/query", "jon", query.clone()).await;
        assert_eq!(still["master_keys"][&ines]["keys"][format!("ed25519:{first_master}")], json!(first_master));
        let since: i64 =
            sqlx::query_scalar("SELECT coalesce(max(stream), 0) FROM device_list_change").fetch_one(&db).await.unwrap();
        assert_eq!(request(&app, "POST", upload, "ines", with_password("right")).await.0, StatusCode::OK);
        let (_, now) = request(&app, "POST", "/crypto/keys/query", "jon", query.clone()).await;
        assert_eq!(now["master_keys"][&ines]["keys"][format!("ed25519:{second_master}")], json!(second_master));
        // The others hear the account's keys changed; the replaced ones are kept.
        let heard: i64 =
            sqlx::query_scalar("SELECT count(*) FROM device_list_change WHERE stream > $1 AND user_id = $2")
                .bind(since)
                .bind(&ines)
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(heard, 1);
        let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM cross_signing_key WHERE subject = 'ines'")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(kept, 6);
        // A new master key keeping the old signing keys signs nothing current.
        let (_, third) = keys(30);
        let alone =
            json!({ "master_key": third["master_key"], "auth": { "type": "m.login.password", "password": "right" } });
        assert_eq!(request(&app, "POST", upload, "ines", alone).await.0, StatusCode::BAD_REQUEST);
        // A disabled person's keys are served to no one.
        let (off, _) = enroll_with_keys(&app, "off-kim", "f6a7b8c9-3333-4f4f-8a8a-000000000003", 1).await;
        let (_, off_master) = signing_key(&off, "master", 50);
        request(&app, "POST", upload, "off-kim", json!({ "master_key": off_master })).await;
        let (_, none) =
            request(&app, "POST", "/crypto/keys/query", "jon", json!({ "device_keys": { &off: [] } })).await;
        assert_eq!(none["master_keys"], json!({}));
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn passwords_given_to_replace_an_account_s_keys_are_a_few_in_a_quarter_of_an_hour() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let user = request(&app, "GET", "/crypto", "pia", Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        let upload = "/crypto/keys/device_signing/upload";
        let keys = |byte: u8, password: &str| {
            let (_, master) = signing_key(&user, "master", byte);
            let (_, self_signing) = signing_key(&user, "self_signing", byte + 1);
            let (_, user_signing) = signing_key(&user, "user_signing", byte + 2);
            json!({
                "master_key": master, "self_signing_key": self_signing, "user_signing_key": user_signing,
                "auth": { "type": "m.login.password", "password": password },
            })
        };
        assert_eq!(request(&app, "POST", upload, "pia", keys(110, "")).await.0, StatusCode::OK);
        // Five at once: each counted before it is checked.
        let wrong: Vec<_> = (0..5)
            .map(|_| {
                let (app, body) = (app.clone(), keys(120, "wrong"));
                tokio::spawn(async move { request(&app, "POST", upload, "pia", body).await.0 })
            })
            .collect();
        for status in wrong {
            assert_eq!(status.await.unwrap(), StatusCode::CONFLICT);
        }
        // Then not even the right one, for a while.
        let (status, refusal) = request(&app, "POST", upload, "pia", keys(120, "right")).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(refusal["reason"], json!("too-many"));
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn the_right_password_is_not_held_against_the_account() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let user =
            request(&app, "GET", "/crypto", "quinn", Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        let upload = "/crypto/keys/device_signing/upload";
        let keys = |byte: u8, password: &str| {
            let (_, master) = signing_key(&user, "master", byte);
            let (_, self_signing) = signing_key(&user, "self_signing", byte + 1);
            let (_, user_signing) = signing_key(&user, "user_signing", byte + 2);
            json!({
                "master_key": master, "self_signing_key": self_signing, "user_signing_key": user_signing,
                "auth": { "type": "m.login.password", "password": password },
            })
        };
        assert_eq!(request(&app, "POST", upload, "quinn", keys(130, "")).await.0, StatusCode::OK);
        // A wrong one counts; the right one, as often as a reset asks for it, does not.
        assert_eq!(request(&app, "POST", upload, "quinn", keys(140, "wrong")).await.0, StatusCode::CONFLICT);
        for byte in [150, 160, 170, 180, 190, 200] {
            assert_eq!(request(&app, "POST", upload, "quinn", keys(byte, "right")).await.0, StatusCode::OK);
        }
        let held: i64 = sqlx::query_scalar("SELECT count(*) FROM password_attempt WHERE subject = 'quinn'")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(held, 1);
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn the_others_hear_when_a_person_with_cross_signing_keys_alone_is_disabled() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let devices = Devices {
            db: db.clone(),
            server_name: "first.test".into(),
            wake: None,
            enabled: Some(test_enabled()),
            check_password: None,
        };
        let user = request(&app, "GET", "/crypto", "olga", Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        let (_, master) = signing_key(&user, "master", 80);
        let upload = "/crypto/keys/device_signing/upload";
        assert_eq!(request(&app, "POST", upload, "olga", json!({ "master_key": master })).await.0, StatusCode::OK);
        DISABLED.lock().unwrap().insert("olga".to_owned());
        accounts::watch_once(&devices).await.unwrap();
        // Seen disabled, which records a change for the others (counted elsewhere: another test
        // drops old changes).
        let seen: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM disabled_account WHERE subject = 'olga')")
            .fetch_one(&db)
            .await
            .unwrap();
        assert!(seen);
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn signatures_go_with_the_keys_they_sign_and_another_s_only_to_its_signer() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let device = "a7b8c9d0-1111-4f4f-8a8a-000000000001";
        let (lea, lea_secret) = enroll_with_keys(&app, "leane", device, 1).await;
        let other = "a7b8c9d0-4444-4f4f-8a8a-000000000004";
        let (_, other_secret) = enroll_with_keys(&app, "leane", other, 1).await;
        let (max, _) = enroll_with_keys(&app, "max", "a7b8c9d0-2222-4f4f-8a8a-000000000002", 1).await;
        let noe_device = "a7b8c9d0-3333-4f4f-8a8a-000000000003";
        let (_, noe_secret) = enroll_with_keys(&app, "noe", noe_device, 1).await;
        let signing = "/crypto/keys/device_signing/upload";
        let (_, lea_master) = signing_key(&lea, "master", 60);
        let (lea_ssk, lea_self_signing) = signing_key(&lea, "self_signing", 61);
        let (lea_usk, lea_user_signing) = signing_key(&lea, "user_signing", 62);
        let made = json!({ "master_key": lea_master, "self_signing_key": lea_self_signing, "user_signing_key": lea_user_signing });
        request(&app, "POST", signing, "leane", made).await;
        let (max_public, max_master) = signing_key(&max, "master", 70);
        request(&app, "POST", signing, "max", json!({ "master_key": max_master })).await;
        // Where Léane's other device and Noé's device are in their syncs.
        let position = |of: &str, id: &str, secret: &str| {
            let (app, of, id, secret) = (app.clone(), of.to_owned(), id.to_owned(), secret.to_owned());
            async move {
                let (_, got) =
                    request_as(&app, "GET", &format!("/devices/{id}/sync"), &of, Some((&id, &secret)), Value::Null)
                        .await;
                got["next_batch"].as_str().unwrap().to_owned()
            }
        };
        let changed_since = |of: &str, id: &str, secret: &str, since: String| {
            let (app, of, id, secret) = (app.clone(), of.to_owned(), id.to_owned(), secret.to_owned());
            async move {
                let path = format!("/devices/{id}/sync?since={since}");
                let (_, got) = request_as(&app, "GET", &path, &of, Some((&id, &secret)), Value::Null).await;
                got["device_lists"]["changed"].clone()
            }
        };
        let lea_since = position("leane", other, &other_secret).await;
        let noe_since = position("noe", noe_device, &noe_secret).await;
        // Léane signs her device with her self-signing key, and Max's identity with her user-signing key.
        let query = |of: &str| json!({ "device_keys": { of: [] } });
        let (_, found) = request(&app, "POST", "/crypto/keys/query", "leane", query(&lea)).await;
        let mut her_device = found["device_keys"][&lea][device].clone();
        let by_her_ssk = sign(61, &her_device);
        her_device["signatures"][&lea][format!("ed25519:{lea_ssk}")] = json!(by_her_ssk);
        let mut his_master = max_master.clone();
        let by_her_usk = sign(62, &max_master);
        his_master["signatures"] = json!({ &lea: { format!("ed25519:{lea_usk}"): by_her_usk } });
        // Her device signed with her user-signing key: not the key for it.
        let mut wrong_signer = found["device_keys"][&lea][device].clone();
        wrong_signer["signatures"][&lea][format!("ed25519:{lea_usk}")] = json!(sign(62, &wrong_signer));
        // Or by the right key's ID, but not made by it.
        let mut forged_signature = found["device_keys"][&lea][device].clone();
        forged_signature["signatures"][&lea][format!("ed25519:{lea_ssk}")] = json!(sign(99, &forged_signature));
        let mut forged = max_master.clone();
        forged["keys"] = json!({ "ed25519:other": "other" });
        let his_master_again = his_master.clone();
        let signatures = json!({
            &lea: { device: her_device },
            &max: { &max_public: his_master },
            "@nobody:first.test": { "x": {} },
        });
        let (status, answer) = request(&app, "POST", "/crypto/keys/signatures/upload", "leane", signatures).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(answer["failures"]["@nobody:first.test"]["x"]["errcode"], json!("M_NOT_FOUND"));
        let not_made = json!({ &lea: { device: forged_signature } });
        let (_, not_made) = request(&app, "POST", "/crypto/keys/signatures/upload", "leane", not_made).await;
        assert_eq!(not_made["failures"][&lea][device]["errcode"], json!("M_INVALID_SIGNATURE"));
        let bad = json!({ &max: { &max_public: forged }, &lea: { device: wrong_signer } });
        let (_, refused) = request(&app, "POST", "/crypto/keys/signatures/upload", "leane", bad).await;
        assert_eq!(refused["failures"][&max][&max_public]["errcode"], json!("M_INVALID_SIGNATURE"));
        assert_eq!(refused["failures"][&lea][device]["errcode"], json!("M_INVALID_SIGNATURE"));
        // Léane's other device hears that Max's identity changed for her; Noé does not.
        let heard = changed_since("leane", other, &other_secret, lea_since).await;
        assert!(heard.as_array().unwrap().contains(&json!(max)), "{heard}");
        let not_heard = changed_since("noe", noe_device, &noe_secret, noe_since).await;
        assert!(!not_heard.as_array().unwrap().contains(&json!(max)), "{not_heard}");
        // Her device's signature goes to anyone; hers on Max's identity to her alone.
        let (_, by_noe) = request(&app, "POST", "/crypto/keys/query", "noe", query(&lea)).await;
        assert_eq!(
            by_noe["device_keys"][&lea][device]["signatures"][&lea][format!("ed25519:{lea_ssk}")],
            json!(by_her_ssk)
        );
        let (_, by_lea) = request(&app, "POST", "/crypto/keys/query", "leane", query(&max)).await;
        assert_eq!(by_lea["master_keys"][&max]["signatures"][&lea][format!("ed25519:{lea_usk}")], json!(by_her_usk));
        let (_, by_other) = request(&app, "POST", "/crypto/keys/query", "noe", query(&max)).await;
        assert!(by_other["master_keys"][&max].get("signatures").is_none_or(|s| s.get(&lea).is_none()), "{by_other}");
        // The device publishing its keys again keeps its account's signature on them.
        let path = format!("/devices/{device}/keys");
        let as_device = Some((device, lea_secret.as_str()));
        assert_eq!(request_as(&app, "PUT", &path, "leane", as_device, upload(&lea, device, 0)).await.0, StatusCode::OK);
        let (_, again) = request(&app, "POST", "/crypto/keys/query", "noe", query(&lea)).await;
        assert!(again["device_keys"][&lea][device]["signatures"][&lea].get(format!("ed25519:{lea_ssk}")).is_some());
        // The same signatures sent again record no change.
        let count = || sqlx::query_scalar::<_, i64>("SELECT count(*) FROM device_list_change WHERE user_id = $1");
        let before = count().bind(&max).fetch_one(&db).await.unwrap();
        let again = json!({ &max: { &max_public: his_master_again } });
        request(&app, "POST", "/crypto/keys/signatures/upload", "leane", again).await;
        assert_eq!(count().bind(&max).fetch_one(&db).await.unwrap(), before);
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn an_account_keeps_its_secrets_for_its_devices_and_replaces_them_with_its_password() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let device = "b8c9d0e1-1111-4f4f-8a8a-000000000001";
        let secret = enroll(&app, "rosa", device).await;
        let theirs = "b8c9d0e1-2222-4f4f-8a8a-000000000002";
        let their_secret = enroll(&app, "sven", theirs).await;
        let as_device = Some((device, secret.as_str()));
        let path = "/crypto/account_data/m.secret_storage.default_key";
        let kept = |key: &str| json!({ "content": { "key": key } });
        // Kept the first time, and read back, by the account's devices alone.
        assert_eq!(request_as(&app, "PUT", path, "rosa", as_device, kept("a")).await.0, StatusCode::OK);
        let (status, read) = request_as(&app, "GET", path, "rosa", as_device, Value::Null).await;
        assert_eq!((status, &read["content"]), (StatusCode::OK, &json!({ "key": "a" })));
        assert_eq!(request(&app, "GET", path, "rosa", Value::Null).await.0, StatusCode::GONE);
        let (status, _) = request_as(&app, "GET", path, "sven", Some((theirs, &their_secret)), Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // The same again changes nothing; another secret in its place asks for the password.
        assert_eq!(request_as(&app, "PUT", path, "rosa", as_device, kept("a")).await.0, StatusCode::OK);
        for (body, reason) in [
            (kept("b"), "password-needed"),
            (
                json!({ "content": { "key": "b" }, "auth": { "type": "m.login.password", "password": "wrong" } }),
                "password-wrong",
            ),
        ] {
            let (status, refusal) = request_as(&app, "PUT", path, "rosa", as_device, body).await;
            assert_eq!((status, &refusal["reason"]), (StatusCode::CONFLICT, &json!(reason)));
        }
        let with_password =
            json!({ "content": { "key": "b" }, "auth": { "type": "m.login.password", "password": "right" } });
        assert_eq!(request_as(&app, "PUT", path, "rosa", as_device, with_password).await.0, StatusCode::OK);
        let (_, read) = request_as(&app, "GET", path, "rosa", as_device, Value::Null).await;
        assert_eq!(read["content"], json!({ "key": "b" }));
        // Anything else changes freely; contents are objects.
        let other = "/crypto/account_data/org.example.settings";
        for key in ["a", "b"] {
            assert_eq!(request_as(&app, "PUT", other, "rosa", as_device, kept(key)).await.0, StatusCode::OK);
        }
        let not_object = json!({ "content": "text" });
        assert_eq!(request_as(&app, "PUT", other, "rosa", as_device, not_object).await.0, StatusCode::BAD_REQUEST);
        let nul = json!({ "content": { "key": "a\u{0}b" } });
        assert_eq!(request_as(&app, "PUT", other, "rosa", as_device, nul).await.0, StatusCode::BAD_REQUEST);
        // Removed: anything else freely, a secret with the password; its type is then free again.
        assert_eq!(request_as(&app, "DELETE", other, "rosa", as_device, Value::Null).await.0, StatusCode::NO_CONTENT);
        let (status, refusal) = request_as(&app, "DELETE", path, "rosa", as_device, Value::Null).await;
        assert_eq!((status, &refusal["reason"]), (StatusCode::CONFLICT, &json!("password-needed")));
        let auth = json!({ "auth": { "type": "m.login.password", "password": "right" } });
        assert_eq!(request_as(&app, "DELETE", path, "rosa", as_device, auth).await.0, StatusCode::NO_CONTENT);
        assert_eq!(request_as(&app, "GET", path, "rosa", as_device, Value::Null).await.0, StatusCode::NOT_FOUND);
        assert_eq!(request_as(&app, "PUT", path, "rosa", as_device, kept("c")).await.0, StatusCode::OK);
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn messages_sent_at_once_all_reach_a_device_that_reads_and_acknowledges_meanwhile() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        let reader = "7d2e2e75-1111-4f4f-8a8a-000000000001";
        let (user, secret) = enroll_with_keys(&app, "sami", reader, 1).await;
        let mut senders = Vec::new();
        for i in 0..4 {
            let device = format!("7d2e2e75-2222-4f4f-8a8a-00000000000{i}");
            let (_, secret) = enroll_with_keys(&app, &format!("s{i}"), &device, 1).await;
            senders.push((format!("s{i}"), device, secret));
        }
        // Each sender sends ten messages, the four at once, while the reader reads and acknowledges.
        let sending: Vec<_> = senders
            .into_iter()
            .map(|(subject, device, secret)| {
                let (app, user) = (app.clone(), user.clone());
                tokio::spawn(async move {
                    for n in 0..10 {
                        let message = json!({ "messages": { &user: { "*": { "from": subject, "n": n } } } });
                        let path = format!("/crypto/sendToDevice/m.test/{n}");
                        let (status, _) =
                            request_as(&app, "PUT", &path, &subject, Some((&device, &secret)), message).await;
                        assert_eq!(status, StatusCode::OK);
                    }
                })
            })
            .collect();
        let sync = format!("/devices/{reader}/sync");
        let mut since: Option<String> = None;
        let mut got = BTreeSet::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while got.len() < 40 && std::time::Instant::now() < deadline {
            let path =
                since.as_ref().map_or(format!("{sync}?timeout=1000"), |s| format!("{sync}?since={s}&timeout=1000"));
            let (status, answer) = request_as(&app, "GET", &path, "sami", Some((reader, &secret)), Value::Null).await;
            assert_eq!(status, StatusCode::OK);
            for event in answer["to_device"]["events"].as_array().unwrap() {
                let content = &event["content"];
                assert!(got.insert((content["from"].to_string(), content["n"].as_i64().unwrap())), "twice: {content}");
            }
            since = Some(answer["next_batch"].as_str().unwrap().to_owned());
        }
        for sender in sending {
            sender.await.unwrap();
        }
        assert_eq!(got.len(), 40, "a message was acknowledged before the device read it");
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn each_account_manages_its_own_devices() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        amana_database::migrate(&db).await.unwrap();
        // Again: nothing to do.
        amana_database::migrate(&db).await.unwrap();
        let app = app(db.clone());
        let devices = "/devices";
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let device = format!("{devices}/{id}");
        assert_eq!(request(&app, "PUT", &device, "alice", json!({"name":" "})).await.0, StatusCode::BAD_REQUEST);
        // Created with its secret, then renamed without one.
        let (status, created) = request(&app, "PUT", &device, "alice", json!({"name":"Laptop"})).await;
        assert_eq!((status, created["secret"].as_str().map(str::len)), (StatusCode::CREATED, Some(43)));
        let (status, renamed) = request(&app, "PUT", &device, "alice", json!({"name":" Laptop "})).await;
        assert_eq!((status, renamed), (StatusCode::NO_CONTENT, Value::Null));
        let renamed: bool = sqlx::query_scalar("SELECT updated_at > created_at FROM device WHERE subject = 'alice'")
            .fetch_one(&db)
            .await
            .unwrap();
        assert!(renamed, "a device registered again keeps when it was created and tells when it changed");
        assert_eq!(request(&app, "GET", devices, "lea", Value::Null).await.1, json!([]));
        assert_eq!(request(&app, "DELETE", &device, "lea", Value::Null).await.0, StatusCode::NO_CONTENT);
        assert_eq!(
            request(&app, "GET", devices, "alice", Value::Null).await.1,
            json!([{ "id": id, "name": "Laptop" }])
        );
        assert_eq!(request(&app, "DELETE", &device, "alice", Value::Null).await.0, StatusCode::NO_CONTENT);
        assert_eq!(request(&app, "GET", devices, "alice", Value::Null).await.1, json!([]));
        // A forgotten device does not come back under its ID.
        assert_eq!(request(&app, "PUT", &device, "alice", json!({"name":"Laptop"})).await.0, StatusCode::GONE);

        // The server name in crypto user IDs is the one of the first use, whatever is configured later.
        for configured in ["first.test", "second.test"] {
            let crypto = app_named(db.clone(), configured);
            let user_id = request(&crypto, "GET", "/crypto", "alice", Value::Null).await.1["user_id"].clone();
            assert!(user_id.as_str().unwrap().ends_with(":first.test"), "{user_id}");
        }
    }

    #[test]
    fn a_one_time_key_handed_out_is_not_taken_back() {
        let uploaded = BTreeMap::from([("k0".to_owned(), json!(0)), ("k1".to_owned(), json!(1))]);
        let kept: Vec<&String> = unclaimed(&uploaded, &["k0".to_owned()]).into_iter().map(|(id, _)| id).collect();
        assert_eq!(kept, ["k1"]);
        assert_eq!(unclaimed(&uploaded, &[]).len(), 2);
    }

    #[test]
    fn a_new_fallback_key_starts_unused_and_the_same_one_stays_as_it_was() {
        assert!(!still_used(None, "signed_curve25519:A"));
        assert!(still_used(Some(("signed_curve25519:A", true)), "signed_curve25519:A"));
        assert!(!still_used(Some(("signed_curve25519:A", false)), "signed_curve25519:A"));
        assert!(!still_used(Some(("signed_curve25519:A", true)), "signed_curve25519:B"));
    }

    #[test]
    fn a_device_keeps_the_first_keys_it_publishes() {
        assert_eq!(publication(None, "E", "C"), Publication::First);
        assert_eq!(publication(Some(("E", "C")), "E", "C"), Publication::Same);
        assert_eq!(publication(Some(("E", "X")), "E", "C"), Publication::Other);
        assert_eq!(publication(Some(("X", "C")), "E", "C"), Publication::Other);
    }
}
