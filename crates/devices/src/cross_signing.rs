//! An account's cross-signing keys, as the crypto SDK publishes them (Matrix's
//! `keys/device_signing/upload`), and the signatures its devices add to published keys
//! (`keys/signatures/upload`). The server checks only whose keys they are and their shape: the
//! devices check the signatures. Making the keys the first time is free; replacing them changes
//! the account's identity, and asks that the person signed in a moment ago.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json, extract::State};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use sha2::{Digest, Sha256};

use crate::{Devices, PasswordCheck, Subject, failed, to_device, user_id};

/// The largest key and signature, and the most signatures one upload adds to a key.
const MAX_KEY: usize = 8 * 1024;
const MAX_SIGNATURE: usize = 200;
const MAX_SIGNATURES: usize = 10;
/// The most keys one signature upload signs.
const MAX_SIGNED: usize = 1000;
/// How many passwords an account may give in `ATTEMPTS_WINDOW` seconds to replace its keys, right
/// or wrong, before it is refused for a while.
const MAX_ATTEMPTS: usize = 5;
const ATTEMPTS_WINDOW: i64 = 15 * 60;
/// Serializes the uploads of one account's cross-signing keys, and the passwords it gives.
const KEYS_LOCK: i64 = 18267505;
const ATTEMPTS_LOCK: i64 = 18267506;

/// What a cross-signing key is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Usage {
    /// The account's identity: it signs the two others.
    Master,
    /// Signs the account's devices.
    SelfSigning,
    /// Signs the identities of the people the account verified.
    UserSigning,
}

impl Usage {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Master => "master",
            Self::SelfSigning => "self_signing",
            Self::UserSigning => "user_signing",
        }
    }

    fn named(name: &str) -> Option<Self> {
        [Self::Master, Self::SelfSigning, Self::UserSigning].into_iter().find(|usage| usage.name() == name)
    }
}

/// The public key of a cross-signing key as uploaded, if it is a key of the account `user_id` for
/// this usage: its fields known, one Ed25519 key, named after itself.
pub(crate) fn public_key(key: &Value, user_id: &str, usage: Usage) -> Option<String> {
    let fields = key.as_object()?;
    let known = fields.keys().all(|field| matches!(field.as_str(), "user_id" | "usage" | "keys" | "signatures"));
    if !known || key.to_string().len() > MAX_KEY {
        return None;
    }
    if fields.get("user_id")?.as_str()? != user_id || fields.get("usage")? != &json!([usage.name()]) {
        return None;
    }
    // Its own account's signatures alone, each a key ID and a signature: another's would be served
    // to everyone.
    if let Some(signatures) = fields.get("signatures") {
        let by = signatures.as_object()?;
        let well_formed = by.iter().all(|(signer, made)| {
            signer == user_id
                && made.as_object().is_some_and(|made| {
                    made.iter().all(|(key, signature)| key.starts_with("ed25519:") && signature.is_string())
                })
        });
        if !well_formed {
            return None;
        }
    }
    let keys = fields.get("keys")?.as_object()?;
    let (name, value) = keys.iter().next().filter(|_| keys.len() == 1)?;
    let public = value.as_str()?;
    let ed25519 = STANDARD_NO_PAD.decode(public).is_ok_and(|bytes| bytes.len() == 32);
    (ed25519 && name.strip_prefix("ed25519:") == Some(public)).then(|| public.to_owned())
}

/// What an uploaded key does to the account's key of its usage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Change {
    /// The key it has already: nothing.
    Same,
    /// It had none.
    First,
    /// Another one: the account's identity changes.
    Replaced,
}

pub(crate) fn change(current: Option<&str>, uploaded: &str) -> Change {
    match current {
        None => Change::First,
        Some(current) if current == uploaded => Change::Same,
        Some(_) => Change::Replaced,
    }
}

/// Why an upload of cross-signing keys is refused.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// Keys that cannot go together: signing keys without a master key, or a new master key
    /// without new keys signed by it.
    Invalid,
    /// It replaces a key, and the person did not give their password.
    PasswordNeeded,
}

/// Whether an upload replaces any of the account's keys.
pub(crate) fn replaces(changes: &BTreeMap<Usage, Change>) -> bool {
    changes.values().any(|change| *change == Change::Replaced)
}

/// Whether an upload may be kept, from what each key it carries changes (`changes`, by usage),
/// whether the account has a master key besides, and whether the person's password was checked.
pub(crate) fn kept(changes: &BTreeMap<Usage, Change>, had_master: bool, checked: bool) -> Result<(), Refusal> {
    let master = changes.get(&Usage::Master);
    let signing = [Usage::SelfSigning, Usage::UserSigning];
    if !had_master && master.is_none() && signing.iter().any(|usage| changes.contains_key(usage)) {
        return Err(Refusal::Invalid);
    }
    // The keys signed by the master key it replaces would be signed by no current key.
    if master == Some(&Change::Replaced)
        && signing.iter().any(|usage| !matches!(changes.get(usage), Some(Change::First | Change::Replaced)))
    {
        return Err(Refusal::Invalid);
    }
    if replaces(changes) && !checked {
        return Err(Refusal::PasswordNeeded);
    }
    Ok(())
}

/// The password an upload gives, as Matrix's interactive authentication carries it.
pub(crate) fn password_given(auth: Option<&Value>) -> Option<&str> {
    let auth = auth?;
    (auth.get("type")? == "m.login.password").then_some(())?;
    auth.get("password")?.as_str().filter(|password| !password.is_empty() && password.len() <= 1024)
}

/// Whether an account may give its password again, from when it gave one lately.
pub(crate) fn may_try(wrong_at: &[i64], now: i64) -> bool {
    wrong_at.iter().filter(|at| now - **at < ATTEMPTS_WINDOW).count() < MAX_ATTEMPTS
}

/// The signatures an upload adds to a published key: those `signer` made, when the object it
/// sends is that key, signatures aside. `None` when it is another object, or they are too many.
pub(crate) fn added_signatures(published: &Value, uploaded: &Value, signer: &str) -> Option<Vec<(String, String)>> {
    let unsigned = |key: &Value| {
        let mut key = key.as_object()?.clone();
        key.remove("signatures");
        key.remove("unsigned");
        Some(key)
    };
    if unsigned(published)? != unsigned(uploaded)? {
        return None;
    }
    let made = uploaded.get("signatures")?.get(signer)?.as_object()?;
    // Those it carried already are not the upload's.
    let had = published.get("signatures").and_then(|by| by.get(signer)).and_then(Value::as_object);
    let new: Vec<(&String, &Value)> =
        made.iter().filter(|(key, signature)| had.and_then(|had| had.get(*key)) != Some(*signature)).collect();
    if new.is_empty() || new.len() > MAX_SIGNATURES {
        return None;
    }
    new.into_iter()
        .map(|(key, signature)| {
            let signature = signature.as_str()?;
            let fits = key.starts_with("ed25519:") && key.len() <= MAX_SIGNATURE && signature.len() <= MAX_SIGNATURE;
            fits.then(|| (key.clone(), signature.to_owned()))
        })
        .collect()
}

/// What a signature signs: SHA-256 of the key without its signatures, in hex.
pub(crate) fn signed_digest(key: &Value) -> String {
    let mut key = key.clone();
    if let Some(fields) = key.as_object_mut() {
        fields.remove("signatures");
        fields.remove("unsigned");
    }
    Sha256::digest(key.to_string().as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A published key one signs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Signed {
    /// One of the account's devices.
    OwnDevice,
    /// The account's master key.
    OwnMaster,
    /// Another person's master key.
    TheirMaster,
}

/// The account's keys that may sign: its self-signing and user-signing keys, its devices, each as
/// `(device ID, its Ed25519 key)`. Public keys in unpadded base64.
#[derive(Debug, Default)]
pub(crate) struct Signers {
    pub(crate) self_signing: Option<String>,
    pub(crate) user_signing: Option<String>,
    pub(crate) devices: Vec<(String, String)>,
}

/// The public key the account signs this key with, if `signer_key` (`ed25519:<key ID>`) names the
/// one meant for it: a device's, its self-signing key; its master key's, one of its devices;
/// another's master key's, its user-signing key.
pub(crate) fn signing_key<'a>(signed: Signed, signer_key: &str, signers: &'a Signers) -> Option<&'a str> {
    let id = signer_key.strip_prefix("ed25519:")?;
    match signed {
        Signed::OwnDevice => signers.self_signing.as_deref().filter(|public| *public == id),
        Signed::OwnMaster => signers.devices.iter().find(|(device, _)| device == id).map(|(_, public)| public.as_str()),
        Signed::TheirMaster => signers.user_signing.as_deref().filter(|public| *public == id),
    }
}

/// Whether `signature` (unpadded base64) is the Ed25519 signature of `public` (unpadded base64) on
/// the key, as Matrix signs JSON: its canonical form, signatures and unsigned fields left out.
pub(crate) fn verified(key: &Value, public: &str, signature: &str) -> bool {
    let mut signed = key.clone();
    if let Some(fields) = signed.as_object_mut() {
        fields.remove("signatures");
        fields.remove("unsigned");
    }
    // Sorted keys, no spaces: serde_json's form for these maps.
    let canonical = signed.to_string();
    let (Ok(public), Ok(signature)) = (STANDARD_NO_PAD.decode(public), STANDARD_NO_PAD.decode(signature)) else {
        return false;
    };
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public)
        .verify(canonical.as_bytes(), &signature)
        .is_ok()
}

/// Whether a signature on a person's key is served to whoever asks: those the person made, to
/// everyone; another's on their master key, only to whoever made it.
pub(crate) fn shown(target_user: &str, signer_user: &str, asking: &str) -> bool {
    signer_user == target_user || signer_user == asking
}

/// A key with the signatures added to it since it was published: those of this very payload, none
/// over a signature it was published with.
pub(crate) fn with_signatures<'a>(mut key: Value, added: impl IntoIterator<Item = &'a Signature>) -> Value {
    let digest = signed_digest(&key);
    for signature in added.into_iter().filter(|signature| signature.signed == digest) {
        if key["signatures"][&signature.signer_user].get(&signature.signer_key).is_some() {
            continue;
        }
        if !key.get("signatures").is_some_and(Value::is_object) {
            key["signatures"] = Value::Object(Map::new());
        }
        let signatures = &mut key["signatures"];
        if !signatures.get(&signature.signer_user).is_some_and(Value::is_object) {
            signatures[&signature.signer_user] = Value::Object(Map::new());
        }
        signatures[&signature.signer_user][&signature.signer_key] = Value::String(signature.signature.clone());
    }
    key
}

/// A signature added to a published key.
#[derive(Debug, sqlx::FromRow)]
pub(crate) struct Signature {
    pub(crate) target_user: String,
    pub(crate) target_key: String,
    pub(crate) signer_user: String,
    pub(crate) signer_key: String,
    pub(crate) signature: String,
    pub(crate) signed: String,
}

/// The signatures added to the keys of these people, those `asking` may see.
pub(crate) async fn signatures_of(
    db: &sqlx::PgPool,
    people: &[&str],
    asking: &str,
) -> sqlx::Result<BTreeMap<(String, String), Vec<Signature>>> {
    let found: Vec<Signature> = sqlx::query_as(
        "SELECT target_user, target_key, signer_user, signer_key, signature, signed FROM key_signature
         WHERE target_user = ANY($1) AND (signer_user = target_user OR signer_user = $2)",
    )
    .bind(people)
    .bind(asking)
    .fetch_all(db)
    .await?;
    let mut by_key: BTreeMap<(String, String), Vec<Signature>> = BTreeMap::new();
    for signature in found.into_iter().filter(|s| shown(&s.target_user, &s.signer_user, asking)) {
        by_key.entry((signature.target_user.clone(), signature.target_key.clone())).or_default().push(signature);
    }
    Ok(by_key)
}

/// Counts a password given by the account, if it may give one now: when it was counted, to give it
/// back if the password is right.
async fn attempt(db: &sqlx::PgPool, subject: &str) -> sqlx::Result<Option<String>> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))")
        .bind(subject)
        .bind(ATTEMPTS_LOCK)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM password_attempt WHERE subject = $1 AND at < now() - make_interval(secs => $2)")
        .bind(subject)
        .bind(ATTEMPTS_WINDOW as f64)
        .execute(&mut *tx)
        .await?;
    let given: Vec<i64> =
        sqlx::query_scalar("SELECT floor(extract(epoch FROM at))::bigint FROM password_attempt WHERE subject = $1")
            .bind(subject)
            .fetch_all(&mut *tx)
            .await?;
    let now: i64 = sqlx::query_scalar("SELECT floor(extract(epoch FROM now()))::bigint").fetch_one(&mut *tx).await?;
    if !may_try(&given, now) {
        return Ok(None);
    }
    let at: String = sqlx::query_scalar("INSERT INTO password_attempt (subject) VALUES ($1) RETURNING at::text")
        .bind(subject)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some(at))
}

/// Gives back an attempt the right password was given in: only wrong ones are held against the
/// account. One of those counted at that time, which are all the same.
async fn give_back(db: &sqlx::PgPool, subject: &str, at: &str) -> sqlx::Result<()> {
    sqlx::query(
        "DELETE FROM password_attempt WHERE ctid = (SELECT ctid FROM password_attempt
         WHERE subject = $1 AND at = $2::timestamptz LIMIT 1)",
    )
    .bind(subject)
    .bind(at)
    .execute(db)
    .await?;
    Ok(())
}

/// The current cross-signing keys of these people, as `(subject, user ID, usage, public key, key)`.
pub(crate) async fn keys_of(
    db: &sqlx::PgPool,
    people: &[&str],
) -> sqlx::Result<Vec<(String, String, Usage, String, Value)>> {
    let found: Vec<(String, String, String, String, Value)> = sqlx::query_as(
        "SELECT subject, user_id, usage, public_key, key FROM cross_signing_key
         WHERE user_id = ANY($1) AND replaced_at IS NULL",
    )
    .bind(people)
    .fetch_all(db)
    .await?;
    Ok(found
        .into_iter()
        .filter_map(|(subject, user, usage, public, key)| Some((subject, user, Usage::named(&usage)?, public, key)))
        .collect())
}

/// The account's cross-signing keys, as the SDK uploads them, and the person's password in `auth`
/// (Matrix's interactive authentication, its password stage alone) when they replace them.
#[derive(Deserialize)]
pub(crate) struct SigningKeys {
    master_key: Option<Value>,
    self_signing_key: Option<Value>,
    user_signing_key: Option<Value>,
    #[serde(default)]
    auth: Option<Value>,
}

pub(crate) fn refused(status: StatusCode) -> Box<Response> {
    Box::new(status.into_response())
}

/// A refusal the person can act on: `reason` says what to do.
pub(crate) fn conflict(reason: &str, error: &str) -> Box<Response> {
    let body = json!({ "errcode": "M_FORBIDDEN", "reason": reason, "error": error });
    Box::new((StatusCode::CONFLICT, Json(body)).into_response())
}

/// The person's password, checked: refused unless it is theirs.
pub(crate) async fn check_password(
    devices: &Devices,
    subject: &str,
    auth: Option<&Value>,
) -> Result<(), Box<Response>> {
    let password = password_given(auth)
        .ok_or_else(|| conflict("password-needed", "Replacing the account's keys asks for its password"))?;
    let check = devices
        .check_password
        .clone()
        .ok_or_else(|| conflict("password-unavailable", "Passwords cannot be checked here"))?;
    // Counted before the provider is asked: requests at once, or on another instance, cannot give
    // more. Given back when the password is right: a reset asks for it once per secret it replaces.
    let Some(at) = attempt(&devices.db, subject).await.map_err(|e| refused(failed(e)))? else {
        // Told apart from the other limits: this one passes with time.
        let body = json!({
            "errcode": "M_LIMIT_EXCEEDED",
            "reason": "too-many",
            "error": "Too many passwords given lately",
            "retry_after_ms": ATTEMPTS_WINDOW * 1000,
        });
        return Err(Box::new((StatusCode::TOO_MANY_REQUESTS, Json(body)).into_response()));
    };
    match check(subject.to_owned(), password.to_owned()).await {
        PasswordCheck::Right => give_back(&devices.db, subject, &at).await.map_err(|e| refused(failed(e))),
        PasswordCheck::Wrong => Err(conflict("password-wrong", "This is not the account's password")),
        PasswordCheck::NotOffered => Err(conflict("password-unavailable", "Passwords cannot be checked here")),
        PasswordCheck::Unavailable => Err(refused(StatusCode::SERVICE_UNAVAILABLE)),
    }
}

/// The account's current cross-signing keys, by usage.
async fn current_keys<'e>(db: impl sqlx::PgExecutor<'e>, subject: &str) -> sqlx::Result<BTreeMap<Usage, String>> {
    let current: Vec<(String, String)> =
        sqlx::query_as("SELECT usage, public_key FROM cross_signing_key WHERE subject = $1 AND replaced_at IS NULL")
            .bind(subject)
            .fetch_all(db)
            .await?;
    Ok(current.into_iter().filter_map(|(usage, public)| Some((Usage::named(&usage)?, public))).collect())
}

/// What each uploaded key changes, by usage.
fn changes_of(keys: &BTreeMap<Usage, (String, &Value)>, current: &BTreeMap<Usage, String>) -> BTreeMap<Usage, Change> {
    keys.iter().map(|(usage, (public, _))| (*usage, change(current.get(usage).map(String::as_str), public))).collect()
}

/// Keeps the account's cross-signing keys: the first ones as they come; others in their place only
/// from a person who gave their password. The devices hear that the account's keys changed.
pub(crate) async fn upload_signing_keys(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Json(upload): Json<SigningKeys>,
) -> Response {
    match keep_signing_keys(&devices, &subject, upload).await {
        Ok(kept) => kept.into_response(),
        Err(refusal) => *refusal,
    }
}

async fn keep_signing_keys(
    devices: &Devices,
    subject: &str,
    upload: SigningKeys,
) -> Result<Json<Value>, Box<Response>> {
    let user = user_id(devices, subject).await.map_err(refused)?;
    let uploaded = [
        (Usage::Master, &upload.master_key),
        (Usage::SelfSigning, &upload.self_signing_key),
        (Usage::UserSigning, &upload.user_signing_key),
    ];
    let mut keys: BTreeMap<Usage, (String, &Value)> = BTreeMap::new();
    for (usage, key) in uploaded {
        if let Some(key) = key {
            let public = public_key(key, &user, usage).ok_or_else(|| refused(StatusCode::BAD_REQUEST))?;
            keys.insert(usage, (public, key));
        }
    }
    // The password asked for, and checked, before the lock: the provider may take its time.
    let current = current_keys(&devices.db, subject).await.map_err(|e| refused(failed(e)))?;
    let checked = if replaces(&changes_of(&keys, &current)) {
        check_password(devices, subject, upload.auth.as_ref()).await?;
        true
    } else {
        false
    };
    let mut tx = devices.db.begin().await.map_err(|e| refused(failed(e)))?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))")
        .bind(subject)
        .bind(KEYS_LOCK)
        .execute(&mut *tx)
        .await
        .map_err(|e| refused(failed(e)))?;
    // Read again under the lock: another upload may have come meanwhile.
    let current = current_keys(&mut *tx, subject).await.map_err(|e| refused(failed(e)))?;
    let changes = changes_of(&keys, &current);
    kept(&changes, current.contains_key(&Usage::Master), checked).map_err(|refusal| match refusal {
        Refusal::Invalid => refused(StatusCode::BAD_REQUEST),
        Refusal::PasswordNeeded => conflict("password-needed", "Replacing the account's keys asks for its password"),
    })?;
    let mut changed = false;
    for (usage, (public, key)) in &keys {
        match changes[usage] {
            Change::Same => continue,
            Change::Replaced => {
                sqlx::query(
                    "UPDATE cross_signing_key SET replaced_at = now()
                     WHERE subject = $1 AND usage = $2 AND replaced_at IS NULL",
                )
                .bind(subject)
                .bind(usage.name())
                .execute(&mut *tx)
                .await
                .map_err(|e| refused(failed(e)))?;
            }
            Change::First => {}
        }
        sqlx::query(
            "INSERT INTO cross_signing_key (subject, user_id, usage, public_key, key) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(subject)
        .bind(&user)
        .bind(usage.name())
        .bind(public)
        .bind(*key)
        .execute(&mut *tx)
        .await
        .map_err(|e| refused(failed(e)))?;
        changed = true;
    }
    if changed {
        // The others ask for the account's keys again.
        to_device::changed(&mut tx, &user).await.map_err(|e| refused(failed(e)))?;
    }
    tx.commit().await.map_err(|e| refused(failed(e)))?;
    Ok(Json(json!({})))
}

/// Adds signatures to published keys: the account's own devices and master key, or another
/// person's master key, each with the key that signs it. Each is kept when the object sent is that
/// key; the others are named in `failures`. The account's devices hear of what changed; whom it
/// verified, only they do.
pub(crate) async fn upload_signatures(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Json(signed): Json<BTreeMap<String, BTreeMap<String, Value>>>,
) -> Result<Json<Value>, StatusCode> {
    if signed.values().map(BTreeMap::len).sum::<usize>() > MAX_SIGNED {
        return Err(StatusCode::BAD_REQUEST);
    }
    let me = user_id(&devices, &subject).await?;
    let mut failures: Map<String, Value> = Map::new();
    let mut fail = |user: &str, key: &str, errcode: &str| {
        let theirs = failures.entry(user.to_owned()).or_insert_with(|| Value::Object(Map::new()));
        theirs[key] = json!({ "errcode": errcode });
    };
    let mut tx = devices.db.begin().await.map_err(failed)?;
    let own: Vec<(String, String)> =
        sqlx::query_as("SELECT usage, public_key FROM cross_signing_key WHERE subject = $1 AND replaced_at IS NULL")
            .bind(&subject)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed)?;
    let own_devices: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, ed25519 FROM device WHERE subject = $1 AND keys IS NOT NULL AND secret IS NOT NULL")
            .bind(&subject)
            .fetch_all(&mut *tx)
            .await
            .map_err(failed)?;
    let signers = Signers {
        self_signing: own.iter().find(|(usage, _)| usage == "self_signing").map(|(_, key)| key.clone()),
        user_signing: own.iter().find(|(usage, _)| usage == "user_signing").map(|(_, key)| key.clone()),
        devices: own_devices.into_iter().map(|(id, ed25519)| (id.to_string(), ed25519)).collect(),
    };
    let mut changed_own = false;
    let mut verifications: Vec<&str> = Vec::new();
    for (target_user, keys) in &signed {
        for (target_key, object) in keys {
            let own = *target_user == me;
            let found: Option<(Signed, Value)> = match Uuid::parse_str(target_key) {
                Ok(device) if own => sqlx::query_scalar(
                    "SELECT keys FROM device WHERE subject = $1 AND id = $2 AND keys IS NOT NULL AND secret IS NOT NULL",
                )
                .bind(&subject)
                .bind(device)
                .fetch_optional(&mut *tx)
                .await
                .map_err(failed)?
                .map(|keys| (Signed::OwnDevice, keys)),
                _ => sqlx::query_scalar(
                    "SELECT key FROM cross_signing_key WHERE user_id = $1 AND public_key = $2
                     AND usage = 'master' AND replaced_at IS NULL",
                )
                .bind(target_user)
                .bind(target_key)
                .fetch_optional(&mut *tx)
                .await
                .map_err(failed)?
                .map(|key| (if own { Signed::OwnMaster } else { Signed::TheirMaster }, key)),
            };
            let Some((kind, published)) = found else {
                fail(target_user, target_key, "M_NOT_FOUND");
                continue;
            };
            // Each made by the key meant for it, as its signature proves.
            let added = added_signatures(&published, object, &me).filter(|added| {
                added.iter().all(|(signer_key, signature)| {
                    signing_key(kind, signer_key, &signers)
                        .is_some_and(|public| verified(&published, public, signature))
                })
            });
            let Some(added) = added else {
                fail(target_user, target_key, "M_INVALID_SIGNATURE");
                continue;
            };
            let digest = signed_digest(&published);
            let mut kept = false;
            for (signer_key, signature) in added {
                // The same signature sent again changes nothing.
                let written = sqlx::query(
                    "INSERT INTO key_signature (target_user, target_key, signer_user, signer_key, signature, signed)
                     VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (target_user, target_key, signer_user, signer_key)
                     DO UPDATE SET signature = excluded.signature, signed = excluded.signed
                     WHERE (key_signature.signature, key_signature.signed) IS DISTINCT FROM (excluded.signature, excluded.signed)",
                )
                .bind(target_user)
                .bind(target_key)
                .bind(&me)
                .bind(&signer_key)
                .bind(&signature)
                .bind(&digest)
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
                kept |= written.rows_affected() > 0;
            }
            if kept {
                match kind {
                    Signed::TheirMaster => verifications.push(target_user),
                    _ => changed_own = true,
                }
            }
        }
    }
    if changed_own {
        // Everyone sees the account's signatures on its own keys.
        to_device::changed(&mut tx, &me).await.map_err(failed)?;
    }
    for user in verifications {
        // Whom the account verified: its own devices alone hear of it.
        to_device::changed_for(&mut tx, user, Some(&subject)).await.map_err(failed)?;
    }
    tx.commit().await.map_err(failed)?;
    Ok(Json(json!({ "failures": failures })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "@me:first.test";
    const PUBLIC: &str = "Gq1Ee1Ix5Ll1tUWbqLnMp7m4DN7gLrbsuoRk8l1XHvs";

    fn key(usage: &str, public: &str) -> Value {
        json!({ "user_id": ME, "usage": [usage], "keys": { format!("ed25519:{public}"): public } })
    }

    #[test]
    fn a_cross_signing_key_is_the_account_s_for_its_usage_with_one_key_named_after_itself() {
        assert_eq!(public_key(&key("master", PUBLIC), ME, Usage::Master).as_deref(), Some(PUBLIC));
        assert_eq!(public_key(&key("master", PUBLIC), "@other:first.test", Usage::Master), None);
        assert_eq!(public_key(&key("self_signing", PUBLIC), ME, Usage::Master), None);
        let mut misnamed = key("master", PUBLIC);
        misnamed["keys"] = json!({ "ed25519:other": PUBLIC });
        assert_eq!(public_key(&misnamed, ME, Usage::Master), None);
        let mut two = key("master", PUBLIC);
        two["keys"]["ed25519:AAAA"] = json!("AAAA");
        assert_eq!(public_key(&two, ME, Usage::Master), None);
        assert_eq!(public_key(&key("master", "short"), ME, Usage::Master), None);
        let mut extra = key("master", PUBLIC);
        extra["extra"] = json!(1);
        assert_eq!(public_key(&extra, ME, Usage::Master), None);
    }

    #[test]
    fn keys_are_made_freely_and_replaced_only_with_the_password_checked() {
        use Change::*;
        use Usage::*;
        let all = |change: Change| BTreeMap::from([(Master, change), (SelfSigning, change), (UserSigning, change)]);
        assert_eq!(kept(&all(First), false, false), Ok(()));
        assert_eq!(kept(&all(Same), true, false), Ok(()));
        assert_eq!(kept(&all(Replaced), true, false), Err(Refusal::PasswordNeeded));
        assert_eq!(kept(&all(Replaced), true, true), Ok(()));
        // A signing key replaced alone changes the identity too.
        assert_eq!(kept(&BTreeMap::from([(SelfSigning, Replaced)]), true, false), Err(Refusal::PasswordNeeded));
        // Signing keys without a master key, or a new master key keeping the old signing keys.
        assert_eq!(kept(&BTreeMap::from([(SelfSigning, First)]), false, true), Err(Refusal::Invalid));
        assert_eq!(kept(&BTreeMap::from([(SelfSigning, First)]), true, false), Ok(()));
        let master_alone = BTreeMap::from([(Master, Replaced), (SelfSigning, Same), (UserSigning, Replaced)]);
        assert_eq!(kept(&master_alone, true, true), Err(Refusal::Invalid));
    }

    #[test]
    fn the_password_is_taken_from_matrix_s_password_stage_alone() {
        assert_eq!(password_given(Some(&json!({ "type": "m.login.password", "password": "secret" }))), Some("secret"));
        assert_eq!(password_given(Some(&json!({ "type": "m.login.dummy", "password": "secret" }))), None);
        assert_eq!(password_given(Some(&json!({ "type": "m.login.password", "password": "" }))), None);
        assert_eq!(password_given(None), None);
    }

    #[test]
    fn five_wrong_passwords_in_a_quarter_of_an_hour_stop_the_attempts_for_a_while() {
        let wrong = [100, 200, 300, 400];
        assert!(may_try(&wrong, 500));
        assert!(!may_try(&[100, 200, 300, 400, 500], 600));
        assert!(may_try(&[100, 200, 300, 400, 500], 100 + ATTEMPTS_WINDOW));
    }

    #[test]
    fn an_upload_adds_the_signatures_its_signer_made_to_the_very_key_published() {
        let published =
            json!({ "user_id": ME, "keys": { "ed25519:D": "k" }, "signatures": { ME: { "ed25519:D": "self" } } });
        let mut signed = published.clone();
        signed["signatures"][ME]["ed25519:ssk"] = json!("by-ssk");
        signed["signatures"]["@other:first.test"] = json!({ "ed25519:x": "theirs" });
        signed["unsigned"] = json!({ "device_display_name": "Portable" });
        let added = added_signatures(&published, &signed, ME).unwrap();
        // The device's own signature, sent along, is not the upload's.
        assert_eq!(added, [("ed25519:ssk".to_owned(), "by-ssk".to_owned())]);
        assert!(!added.iter().any(|(_, signature)| signature == "theirs"));
        let mut other = signed.clone();
        other["keys"]["ed25519:D"] = json!("changed");
        assert_eq!(added_signatures(&published, &other, ME), None);
        assert_eq!(added_signatures(&published, &published, "@other:first.test"), None);
    }

    #[test]
    fn a_signature_on_someone_s_key_is_served_to_all_when_theirs_and_only_to_its_signer_otherwise() {
        assert!(shown("@ann:x", "@ann:x", "@bob:x"));
        assert!(shown("@ann:x", "@bob:x", "@bob:x"));
        assert!(!shown("@ann:x", "@bob:x", "@cy:x"));
    }

    #[test]
    fn signatures_added_since_go_with_the_very_payload_they_sign_never_over_its_own() {
        let published = json!({ "keys": { "ed25519:D": "k" }, "signatures": { ME: { "ed25519:D": "own" } } });
        let signature = |signer_key: &str, signature: &str, signed: &Value| Signature {
            target_user: ME.into(),
            target_key: "D".into(),
            signer_user: ME.into(),
            signer_key: signer_key.into(),
            signature: signature.into(),
            signed: signed_digest(signed),
        };
        let by_ssk = signature("ed25519:ssk", "by-ssk", &published);
        let over = signature("ed25519:D", "forged", &published);
        let key = with_signatures(published.clone(), [&by_ssk, &over]);
        assert_eq!(key["signatures"][ME]["ed25519:ssk"], json!("by-ssk"));
        assert_eq!(key["signatures"][ME]["ed25519:D"], json!("own"));
        // Published again with another payload: what was signed before no longer goes with it.
        let mut changed = published.clone();
        changed["algorithms"] = json!(["other"]);
        let key = with_signatures(changed, [&by_ssk]);
        assert!(key["signatures"][ME].get("ed25519:ssk").is_none());
    }

    #[test]
    fn each_key_is_signed_by_the_account_s_key_meant_for_it() {
        let signers = Signers {
            self_signing: Some("ssk".into()),
            user_signing: Some("usk".into()),
            devices: vec![("dev".into(), "dev-ed25519".into())],
        };
        assert_eq!(signing_key(Signed::OwnDevice, "ed25519:ssk", &signers), Some("ssk"));
        assert_eq!(signing_key(Signed::OwnDevice, "ed25519:dev", &signers), None);
        assert_eq!(signing_key(Signed::OwnMaster, "ed25519:dev", &signers), Some("dev-ed25519"));
        assert_eq!(signing_key(Signed::OwnMaster, "ed25519:usk", &signers), None);
        assert_eq!(signing_key(Signed::TheirMaster, "ed25519:usk", &signers), Some("usk"));
        assert_eq!(signing_key(Signed::TheirMaster, "ed25519:ssk", &signers), None);
        assert_eq!(signing_key(Signed::OwnDevice, "curve25519:ssk", &signers), None);
        assert_eq!(signing_key(Signed::OwnDevice, "ed25519:ssk", &Signers::default()), None);
    }

    #[test]
    fn a_signature_is_the_signer_s_on_the_key_s_canonical_json() {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let pair = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let public = STANDARD_NO_PAD.encode(pair.public_key().as_ref());
        let key = json!({ "user_id": ME, "keys": { "ed25519:D": "k" }, "algorithms": ["a", "b"] });
        let signature = STANDARD_NO_PAD.encode(pair.sign(key.to_string().as_bytes()).as_ref());
        let mut sent = key.clone();
        sent["signatures"] = json!({ ME: { "ed25519:x": "other" } });
        sent["unsigned"] = json!({ "device_display_name": "Portable" });
        assert!(verified(&sent, &public, &signature));
        let mut changed = key.clone();
        changed["algorithms"] = json!(["a"]);
        assert!(!verified(&changed, &public, &signature));
        let other = Ed25519KeyPair::from_seed_unchecked(&[8; 32]).unwrap();
        assert!(!verified(&key, &STANDARD_NO_PAD.encode(other.public_key().as_ref()), &signature));
        assert!(!verified(&key, &public, "not base64!"));
    }

    #[test]
    fn a_published_key_s_signatures_are_maps_of_key_ids_to_signatures() {
        let mut signed = key("master", PUBLIC);
        signed["signatures"] = json!({ ME: "not a map" });
        assert_eq!(public_key(&signed, ME, Usage::Master), None);
        signed["signatures"] = json!({ ME: { "ed25519:dev": 1 } });
        assert_eq!(public_key(&signed, ME, Usage::Master), None);
    }

    #[test]
    fn a_published_key_carries_its_own_account_s_signatures_alone() {
        let mut signed = key("master", PUBLIC);
        signed["signatures"] = json!({ ME: { "ed25519:dev": "mine" } });
        assert!(public_key(&signed, ME, Usage::Master).is_some());
        signed["signatures"]["@other:first.test"] = json!({ "ed25519:x": "theirs" });
        assert_eq!(public_key(&signed, ME, Usage::Master), None);
    }
}
