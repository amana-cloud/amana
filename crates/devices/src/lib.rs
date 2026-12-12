use std::collections::BTreeMap;

use axum::extract::{Path, State};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use axum::{
    Extension, Json, Router,
    http::StatusCode,
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
pub use sqlx::PgPool;

mod crypto;
mod to_device;

/// Inserted by the host after it authenticates the enabled account.
#[derive(Clone)]
pub struct Subject(pub String);

/// Brings the device tables of this database up to date: once each, in order, whatever ran before.
pub async fn migrate(db: &PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    sqlx::migrate!("./migrations").run(db).await
}

/// The account's devices. With a server name (the deployment's mail domain, kept from its first
/// use), also their crypto identity and the publication of their keys.
pub fn router(db: PgPool, server_name: Option<String>) -> Router {
    let crypto = server_name.is_some();
    let router = Router::new().route("/devices", get(list)).route("/devices/{id}", put(register).delete(forget));
    let router = if crypto {
        router
            .route("/crypto", get(identity))
            .route("/crypto/keys/query", post(crypto::query))
            .route("/crypto/keys/claim", post(crypto::claim))
            .route("/crypto/sendToDevice/{kind}/{txn}", put(to_device::send))
            .route("/devices/{id}/sync", get(to_device::sync))
            .route("/devices/{id}/keys", put(publish_keys))
    } else {
        router
    };
    let wake = crypto.then(|| to_device::Wake::listen(db.clone()));
    router.with_state(Devices { db, server_name: server_name.unwrap_or_default(), wake })
}

#[derive(Clone)]
struct Devices {
    db: PgPool,
    server_name: String,
    /// Wakes the devices waiting for messages; with crypto only.
    wake: Option<to_device::Wake>,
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

async fn register(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    Json(input): Json<Registration>,
) -> Result<StatusCode, StatusCode> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut tx = devices.db.begin().await.map_err(failed)?;
    lock(&mut tx, &subject, id).await?;
    if forgotten(&mut tx, &subject, id).await? {
        return Err(StatusCode::GONE);
    }
    sqlx::query("INSERT INTO device (subject, id, name) VALUES ($1, $2, $3) ON CONFLICT (subject, id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()")
        .bind(&subject)
        .bind(id)
        .bind(name)
        .execute(&mut *tx)
        .await
        .map_err(failed)?;
    tx.commit().await.map_err(failed)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn forget(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, StatusCode> {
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
        if devices.wake.is_some() {
            let user = user_id(&devices, &subject).await?;
            to_device::changed(&mut tx, &user).await.map_err(failed)?;
        }
    }
    tx.commit().await.map_err(failed)?;
    Ok(StatusCode::NO_CONTENT)
}

/// The account's crypto user ID: a digest keeps it within Matrix's 255 bytes whatever the subject.
async fn user_id(devices: &Devices, subject: &str) -> Result<String, StatusCode> {
    let name = server_name(devices).await?;
    let digest = Sha256::digest(subject.as_bytes());
    let localpart: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("@{localpart}:{name}"))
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

/// Answers as the SDK expects: the one-time keys the server holds for the device.
async fn publish_keys(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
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
    if forgotten(&mut tx, &subject, id).await? {
        return Err(StatusCode::GONE);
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
    for (key_id, key) in &upload.one_time_keys {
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
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;

    /// The device API as the host serves it, without crypto, the person named by a test header.
    fn app(db: PgPool) -> Router {
        with_subject(router(db, None))
    }

    /// The same, with crypto under this server name.
    fn app_named(db: PgPool, server_name: &str) -> Router {
        with_subject(router(db, Some(server_name.to_owned())))
    }

    fn with_subject(router: Router) -> Router {
        router.layer(axum::middleware::from_fn(|mut request: Request<Body>, next: axum::middleware::Next| {
            let subject = request.headers()["x-subject"].to_str().unwrap().to_owned();
            request.extensions_mut().insert(Subject(subject));
            next.run(request)
        }))
    }

    async fn request(app: &Router, method: &str, path: &str, subject: &str, input: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("x-subject", subject)
            .header("content-type", "application/json")
            .body(Body::from(input.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 100_000).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// The keys a device publishes, as the crypto SDK uploads them: `n` one-time keys and a fallback.
    fn upload(user: &str, device: &str, n: usize) -> Value {
        let key = |c: char| format!("{}A", c.to_string().repeat(42));
        let one_time: serde_json::Map<String, Value> =
            (0..n).map(|i| (format!("signed_curve25519:k{i}"), json!({ "key": key('C'), "signatures": {} }))).collect();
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
        migrate(&db).await.unwrap();
        // The name the other test of this database gives too, whichever comes first.
        let app = app_named(db.clone(), "first.test");
        let device = "0b6f2f9e-5a39-4bd4-9c63-2f0f5e8f1a01";
        assert_eq!(
            request(&app, "PUT", &format!("/devices/{device}"), "nina", json!({"name":"Portable"})).await.0,
            StatusCode::NO_CONTENT
        );
        let nina = request(&app, "GET", "/crypto", "nina", Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        let (status, _) =
            request(&app, "PUT", &format!("/devices/{device}/keys"), "nina", upload(&nina, device, 3)).await;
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
        assert_eq!(found["device_keys"], json!({}));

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
        // Another algorithm, or a device nobody has: nothing.
        let other = json!({ "one_time_keys": { &nina: { device: "curve25519" }, "@nobody:first.test": { device: "signed_curve25519" } } });
        let (_, nothing) = request(&app, "POST", "/crypto/keys/claim", "omar", other).await;
        assert_eq!(nothing["one_time_keys"], json!({}));
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn a_message_reaches_each_device_once_and_wakes_the_one_waiting() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        migrate(&db).await.unwrap();
        let app = app_named(db.clone(), "first.test");
        // A device of each, its keys published.
        let mut people = Vec::new();
        for (subject, device) in
            [("lina", "6c1f1d64-1111-4f4f-8a8a-000000000001"), ("omid", "6c1f1d64-2222-4f4f-8a8a-000000000002")]
        {
            request(&app, "PUT", &format!("/devices/{device}"), subject, json!({"name":"Portable"})).await;
            let user =
                request(&app, "GET", "/crypto", subject, Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
            let (status, _) =
                request(&app, "PUT", &format!("/devices/{device}/keys"), subject, upload(&user, device, 3)).await;
            assert_eq!(status, StatusCode::OK);
            people.push((subject, device, user));
        }
        let [(lina, _, _), (omid, omid_device, omid_user)] = [people[0].clone(), people[1].clone()];
        let sync = format!("/devices/{omid_device}/sync");
        let (status, first) = request(&app, "GET", &sync, omid, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!((&first["to_device"], &first["one_time_key_counts"]["signed_curve25519"]), (&json!([]), &json!(3)));
        assert_eq!(first["unused_fallback_key_types"], json!(["signed_curve25519"]));
        let start = first["next"].as_str().unwrap().to_owned();

        // Sent twice under one transaction: there once.
        let message = json!({ "messages": { &omid_user: { "*": { "secret": 1 } } } });
        for _ in 0..2 {
            let (status, _) = request(&app, "PUT", "/crypto/sendToDevice/m.room_key/t1", lina, message.clone()).await;
            assert_eq!(status, StatusCode::OK);
        }
        let (_, got) = request(&app, "GET", &format!("{sync}?since={start}"), omid, Value::Null).await;
        let messages = got["to_device"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!((&messages[0]["type"], &messages[0]["content"]), (&json!("m.room_key"), &json!({ "secret": 1 })));
        assert!(messages[0]["sender"].as_str().unwrap().starts_with('@'));
        // The answer lost: asked again from the same place, the message is still there.
        let (_, again) = request(&app, "GET", &format!("{sync}?since={start}"), omid, Value::Null).await;
        assert_eq!(again["to_device"].as_array().unwrap().len(), 1);
        // Asked past it: gone for good.
        let past = got["next"].as_str().unwrap().to_owned();
        let (_, after) = request(&app, "GET", &format!("{sync}?since={past}"), omid, Value::Null).await;
        assert_eq!(after["to_device"], json!([]));
        assert_eq!(
            request(&app, "GET", &format!("{sync}?since={start}"), omid, Value::Null).await.1["to_device"],
            json!([])
        );

        // A device waiting is woken by the next message, well before its timeout.
        let waiting = {
            let (app, path) = (app.clone(), format!("{sync}?since={past}&timeout=20000"));
            tokio::spawn(async move {
                let start = std::time::Instant::now();
                let (_, got) = request(&app, "GET", &path, omid, Value::Null).await;
                (start.elapsed(), got)
            })
        };
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        let next = json!({ "messages": { &omid_user: { omid_device: { "secret": 2 } } } });
        request(&app, "PUT", "/crypto/sendToDevice/m.room_key/t2", lina, next).await;
        let (took, got) = waiting.await.unwrap();
        assert!(took < std::time::Duration::from_secs(10), "{took:?}");
        assert_eq!(got["to_device"][0]["content"], json!({ "secret": 2 }));

        // A new device of someone shows among the changed device lists; nobody else's device syncs.
        let since = got["next"].as_str().unwrap().to_owned();
        let device = "6c1f1d64-3333-4f4f-8a8a-000000000003";
        request(&app, "PUT", &format!("/devices/{device}"), "rhea", json!({"name":"Portable"})).await;
        let rhea = request(&app, "GET", "/crypto", "rhea", Value::Null).await.1["user_id"].as_str().unwrap().to_owned();
        request(&app, "PUT", &format!("/devices/{device}/keys"), "rhea", upload(&rhea, device, 1)).await;
        let (_, got) = request(&app, "GET", &format!("{sync}?since={since}"), omid, Value::Null).await;
        assert!(got["device_lists"]["changed"].as_array().unwrap().contains(&json!(rhea)), "{got}");
        assert_eq!(request(&app, "GET", &sync, lina, Value::Null).await.0, StatusCode::NOT_FOUND);
        assert_eq!(
            request(&app, "GET", &format!("{sync}?since=nonsense"), omid, Value::Null).await.0,
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn each_account_manages_its_own_devices() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        migrate(&db).await.unwrap();
        // Again: nothing to do.
        migrate(&db).await.unwrap();
        let app = app(db.clone());
        let devices = "/devices";
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let device = format!("{devices}/{id}");
        assert_eq!(request(&app, "PUT", &device, "alice", json!({"name":" "})).await.0, StatusCode::BAD_REQUEST);
        for name in ["Laptop", " Laptop "] {
            assert_eq!(request(&app, "PUT", &device, "alice", json!({ "name": name })).await.0, StatusCode::NO_CONTENT);
        }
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
