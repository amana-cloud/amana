//! This computer as a device of the person's account, as the web client's
//! browser is one: registered with the server, its secret kept in the
//! system's secret store, its keys (Olm, made by the crypto SDK) published,
//! and its messages from the account's other devices and its colleagues'
//! read as they come. What end-to-end encryption needs before anything is
//! encrypted.
//!
//! The SDK keeps the device's keys in SQLite, in the app's folder, encrypted
//! with a passphrase the secret store keeps beside the device's secret. It is
//! asynchronous: it runs on a runtime of its own, which the device's thread
//! and the app's calls (the account's identity, its conversations) share.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use matrix_sdk_crypto::types::requests::{AnyIncomingResponse, AnyOutgoingRequest};
use matrix_sdk_crypto::{DecryptionSettings, EncryptionSyncChanges, OlmMachine, OlmMachineBuilder, TrustRequirement};
use matrix_sdk_sqlite::SqliteCryptoStore;
use ruma::OneTimeKeyAlgorithm;
use ruma::api::IncomingResponseExt;
use ruma::api::client::keys::{claim_keys, get_keys, upload_keys, upload_signatures};
use ruma::api::client::sync::sync_events::DeviceLists;
use ruma::api::client::to_device::send_event_to_device;
use ruma::events::AnyToDeviceEvent;
use ruma::serde::Raw;
use ruma::{OwnedDeviceId, OwnedUserId, UInt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::http::{Error, Result, Server};
use super::session::Secrets;

/// How long the server holds the device's sync, waiting for something.
const WAIT: Duration = Duration::from_secs(30);
/// The longest wait before syncing again after failures.
const MOST_DELAY: Duration = Duration::from_secs(60);

/// What the secret store keeps of the device: the secret the server gave it,
/// none until it gave one, and the passphrase its keys are encrypted with on
/// disk, kept before there are any.
#[derive(Clone, Serialize, Deserialize)]
struct Kept {
    secret: String,
    passphrase: String,
}

/// Where a device's state is kept, for one account on one server: its ID in
/// the app's folder, its keys and sync position in the SDK's store there,
/// its secrets in the secret store.
pub struct Place {
    folder: PathBuf,
    /// Held while one process of the app keeps the device: two would each
    /// read its messages, or replace each other's keys.
    lock: PathBuf,
    /// The secret store's key for this account's device on this server.
    key: String,
}

impl Place {
    /// For `subject`'s account on `origin`, under `config`, the app's folder.
    pub fn new(config: PathBuf, origin: &str, subject: &str) -> Self {
        let digest = Sha256::digest(format!("{origin}\n{subject}").as_bytes());
        let name: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
        let devices = config.join("devices");
        Self {
            folder: devices.join(&name),
            lock: devices.join(format!("{name}.lock")),
            key: format!("device {subject} {origin}"),
        }
    }

    /// The device's lock, if no other process of the app holds it.
    fn hold(&self) -> Result<Option<fs::File>> {
        let failed = |error: std::io::Error| Error::Network(error.to_string());
        fs::create_dir_all(self.lock.parent().unwrap_or(&self.folder)).map_err(failed)?;
        let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(&self.lock).map_err(failed)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(error)) => Err(failed(error)),
        }
    }

    fn id(&self) -> Option<String> {
        fs::read_to_string(self.folder.join("id")).ok().map(|id| id.trim().to_owned()).filter(|id| !id.is_empty())
    }

    fn write(&self, name: &str, value: &str) -> Result<()> {
        fs::create_dir_all(&self.folder)
            .and_then(|()| fs::write(self.folder.join(name), value))
            .map_err(|error| Error::Network(error.to_string()))
    }

    fn store(&self) -> PathBuf {
        self.folder.join("crypto")
    }

    /// What the secret store keeps; an error when it cannot be read, unlike
    /// when it keeps nothing: the device's keys are not given up for that.
    fn kept(&self, secrets: &dyn Secrets) -> Result<Option<Kept>> {
        let kept = secrets.read(&self.key).map_err(Error::Network)?;
        Ok(kept.and_then(|kept| serde_json::from_str(&kept).ok()))
    }

    fn keep(&self, secrets: &dyn Secrets, kept: &Kept) -> Result<()> {
        secrets.write(&self.key, &serde_json::to_string(kept).unwrap_or_default()).map_err(Error::Network)
    }

    /// Starts again as a new device: its ID and keys forgotten here.
    fn wipe(&self, secrets: &dyn Secrets) {
        secrets.forget(&self.key);
        let _ = fs::remove_dir_all(&self.folder);
    }
}

/// A device of the account as the server lists it.
#[derive(Deserialize)]
struct Listed {
    id: String,
    #[serde(default)]
    ed25519: Option<String>,
}

#[derive(Deserialize)]
struct Identity {
    user_id: OwnedUserId,
}

#[derive(Deserialize)]
struct Registered {
    secret: String,
}

/// What the server answers the device's sync, as Matrix's sync has it.
#[derive(Deserialize)]
struct Synced {
    next_batch: String,
    #[serde(default)]
    to_device: ToDevice,
    #[serde(default)]
    device_lists: DeviceLists,
    #[serde(default)]
    device_one_time_keys_count: BTreeMap<OneTimeKeyAlgorithm, UInt>,
    #[serde(default)]
    device_unused_fallback_key_types: Option<Vec<OneTimeKeyAlgorithm>>,
}

#[derive(Default, Deserialize)]
struct ToDevice {
    #[serde(default)]
    events: Vec<Raw<AnyToDeviceEvent>>,
}

/// Why the device stopped.
#[derive(Debug, PartialEq, Eq)]
pub enum Stopped {
    /// Forgotten by the person, from another device: nothing until they sign in again.
    Forgotten,
    /// The session is over.
    SessionOver,
}

/// What came of enrolling.
pub enum Enrolled {
    Device(Box<Device>),
    /// Forgotten from another device while the app was closed: it stays so
    /// until the person signs in again here.
    Forgotten,
    /// Another process of the app keeps it.
    KeptElsewhere,
}

/// This computer's device for an account, its keys open.
pub struct Device {
    server: Server,
    place: Place,
    /// Held for as long as the device is open.
    _lock: fs::File,
    id: String,
    secret: String,
    machine: OlmMachine,
    runtime: tokio::runtime::Runtime,
    /// Held by whatever changes what the SDK knows of identities, devices and outbound sessions:
    /// what a sync brought taken in, the answers to what the SDK asked sent and taken in, and a
    /// message encrypted, from checking its members to sharing its key.
    exclusive: std::sync::Mutex<()>,
    /// Keys came or devices changed, taken in and not told yet: told once a step goes through.
    heard: std::sync::atomic::AtomicBool,
}

/// What enrolling found of the device the server has for this computer.
enum Found {
    /// Registered, with its secret: kept.
    Kept(String, Kept),
    /// None, or one to replace, retired first.
    New,
}

impl Device {
    /// Registers this computer as a device of the account the token is
    /// for, or finds it registered, and publishes its keys: what the web
    /// client's browser does, as its `enroll`. A device whose keys or
    /// secret are lost starts again as a new one, the one it replaces
    /// forgotten at the server. A device the person forgot from elsewhere
    /// stays forgotten unless they `signed_in` explicitly. `name` is how
    /// the person's devices page shows it, the first time.
    pub fn enroll(
        server: Server,
        place: Place,
        secrets: &dyn Secrets,
        token: &str,
        name: &str,
        signed_in: bool,
    ) -> Result<Enrolled> {
        let Some(lock) = place.hold()? else { return Ok(Enrolled::KeptElsewhere) };
        // One worker: the device's sync and the app's calls take turns on it, each from its thread.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_time()
            .build()
            .map_err(|error| Error::Network(error.to_string()))?;
        let identity: Identity = decode(&server.as_device("GET", "/api/me/crypto", token, None, None, WAIT)?)?;
        let listed = list(&server, token)?;
        let found = match (place.id(), place.kept(secrets)?) {
            (Some(id), Some(kept)) if !kept.secret.is_empty() && listed.iter().any(|row| row.id == id) => {
                Found::Kept(id, kept)
            }
            // Forgotten from elsewhere: not undone by the app opening again.
            (Some(id), _) if !signed_in && !listed.iter().any(|row| row.id == id) => {
                return Ok(Enrolled::Forgotten);
            }
            (Some(id), _) => {
                retire(&server, token, &id)?;
                Found::New
            }
            (None, _) => Found::New,
        };
        let user = identity.user_id;
        let mut device = match found {
            Found::Kept(id, kept) => {
                let device = Self::open(server.clone(), place, lock, id, kept, user.clone(), runtime)?;
                let held = listed.iter().find(|row| row.id == device.id).and_then(|row| row.ed25519.clone());
                if held.is_some_and(|held| held != device.ed25519()) {
                    // Its keys are not the ones the server holds: they were lost. A new device.
                    retire(&server, token, &device.id)?;
                    device.renew(secrets, token, name, user.clone())?
                } else {
                    device
                }
            }
            Found::New => {
                place.wipe(secrets);
                Self::register(server.clone(), place, lock, runtime, secrets, token, name, user.clone())?
            }
        };
        device.send(token)?;
        // An SDK that had its keys acknowledged sends none: the server must hold them. A server
        // that lost them is given a new device's.
        if held(&server, token, &device.id)?.as_deref() != Some(device.ed25519().as_str()) {
            retire(&server, token, &device.id)?;
            device = device.renew(secrets, token, name, user)?;
            device.send(token)?;
            if held(&server, token, &device.id)?.as_deref() != Some(device.ed25519().as_str()) {
                return Err(Error::Decode("the server does not hold this device's keys".into()));
            }
        }
        Ok(Enrolled::Device(Box::new(device)))
    }

    /// This device given up, here and at the server, for a new one.
    fn renew(self, secrets: &dyn Secrets, token: &str, name: &str, user: OwnedUserId) -> Result<Self> {
        let Self { server, place, _lock: lock, runtime, machine, .. } = self;
        drop(machine);
        place.wipe(secrets);
        Self::register(server, place, lock, runtime, secrets, token, name, user)
    }

    /// A new device: its passphrase kept before it has keys, then its keys
    /// made, then registered, its secret kept before its keys are published.
    #[allow(clippy::too_many_arguments)]
    fn register(
        server: Server,
        place: Place,
        lock: fs::File,
        runtime: tokio::runtime::Runtime,
        secrets: &dyn Secrets,
        token: &str,
        name: &str,
        user: OwnedUserId,
    ) -> Result<Self> {
        let id = new_id();
        let kept = Kept { secret: String::new(), passphrase: random_base64(32) };
        place.keep(secrets, &kept)?;
        place.write("id", &id)?;
        let mut device = Self::open(server, place, lock, id, kept.clone(), user, runtime)?;
        let body = serde_json::to_vec(&serde_json::json!({ "name": name })).unwrap_or_default();
        let path = format!("/api/me/devices/{}", device.id);
        let registered: Registered = decode(&device.server.as_device("PUT", &path, token, None, Some(&body), WAIT)?)?;
        device.secret = registered.secret;
        device.place.keep(secrets, &Kept { secret: device.secret.clone(), passphrase: kept.passphrase })?;
        Ok(device)
    }

    fn open(
        server: Server,
        place: Place,
        lock: fs::File,
        id: String,
        kept: Kept,
        user: OwnedUserId,
        runtime: tokio::runtime::Runtime,
    ) -> Result<Self> {
        fs::create_dir_all(place.store()).map_err(|error| Error::Network(error.to_string()))?;
        let device_id: OwnedDeviceId = id.as_str().into();
        let machine = runtime.block_on(async {
            let store = SqliteCryptoStore::open(place.store(), Some(&kept.passphrase))
                .await
                .map_err(|error| Error::Decode(error.to_string()))?;
            OlmMachineBuilder::new(&user, &device_id)
                .with_crypto_store(store)
                .build()
                .await
                .map_err(|error| Error::Decode(error.to_string()))
        })?;
        Ok(Self {
            server,
            place,
            _lock: lock,
            id,
            secret: kept.secret,
            machine,
            runtime,
            exclusive: Default::default(),
            heard: Default::default(),
        })
    }

    /// The device's ID, as the server and its owner's other devices know it.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Its Ed25519 key, in unpadded base64, as the devices page shows it.
    pub fn ed25519(&self) -> String {
        self.machine.identity_keys().ed25519.to_base64()
    }

    /// The crypto SDK's machine, for what the account does with the device's keys.
    pub(crate) fn machine(&self) -> &OlmMachine {
        &self.machine
    }

    /// Runs one of the machine's futures to its end, from the calling thread.
    pub(crate) fn wait<T>(&self, future: impl std::future::Future<Output = T>) -> T {
        self.runtime.block_on(future)
    }

    /// Whether a reset of the account's identity this device began is not finished.
    pub(crate) fn resetting(&self) -> bool {
        self.place.folder.join("resetting").exists()
    }

    pub(crate) fn set_resetting(&self, resetting: bool) -> Result<()> {
        if resetting {
            self.place.write("resetting", "")
        } else {
            match fs::remove_file(self.place.folder.join("resetting")) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(Error::Network(error.to_string())),
                _ => Ok(()),
            }
        }
    }

    /// The account's data of a type, as this device: none when there is none.
    pub(crate) fn account_data(&self, token: &str, kind: &str) -> Result<Option<serde_json::Value>> {
        let device = Some((self.id.as_str(), self.secret.as_str()));
        let path = format!("/api/me/crypto/account_data/{}", segment(kind));
        match self.server.as_device("GET", &path, token, device, None, WAIT) {
            Ok(bytes) => Ok(decode::<serde_json::Value>(&bytes)?.get("content").cloned()),
            Err(Error::Status(404)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Keeps data for the account, as this device; replacing one of its secrets asks for `auth`,
    /// the person's password as Matrix's password stage has it.
    pub(crate) fn keep_account_data(
        &self,
        token: &str,
        kind: &str,
        content: &serde_json::Value,
        auth: Option<&serde_json::Value>,
    ) -> Result<()> {
        let device = Some((self.id.as_str(), self.secret.as_str()));
        let mut body = serde_json::json!({ "content": content });
        if let Some(auth) = auth {
            body["auth"] = auth.clone();
        }
        let body = serde_json::to_vec(&body).map_err(|error| Error::Decode(error.to_string()))?;
        self.server.as_device(
            "PUT",
            &format!("/api/me/crypto/account_data/{}", segment(kind)),
            token,
            device,
            Some(&body),
            WAIT,
        )?;
        Ok(())
    }

    /// Sends a call of the account's keys that is not the device's own: its identity's.
    pub(crate) fn post(&self, token: &str, path: &str, body: &serde_json::Value) -> Result<serde_json::Value> {
        let body = serde_json::to_vec(body).map_err(|error| Error::Decode(error.to_string()))?;
        decode(&self.server.as_device("POST", path, token, None, Some(&body), WAIT)?)
    }

    /// Asks the server for the account's own keys now, and tells the SDK: what it knows of its
    /// identity and devices is current.
    pub(crate) fn refresh(&self, token: &str) -> Result<()> {
        self.exclusively(|| self.refreshed(token))
    }

    fn refreshed(&self, token: &str) -> Result<()> {
        let user = self.machine.user_id().to_owned();
        let (id, query) = self.machine.query_keys_for_users([user.as_ref()]);
        let body = serde_json::json!({ "device_keys": query.device_keys });
        let bytes = serde_json::to_vec(&body).map_err(|error| Error::Decode(error.to_string()))?;
        let answer = self.server.as_device("POST", "/api/me/crypto/keys/query", token, None, Some(&bytes), WAIT)?;
        self.mark(&id, &response::<get_keys::v3::Response>(&answer)?)
    }

    /// Sends the signatures the SDK made, checked each: one refused is a failure.
    pub(crate) fn upload_signatures(&self, token: &str, signed_keys: serde_json::Value) -> Result<()> {
        let answer = self.post(token, "/api/me/crypto/keys/signatures/upload", &signed_keys)?;
        if answer["failures"].as_object().is_some_and(|failures| !failures.is_empty()) {
            return Err(Error::Decode(format!("signatures refused: {}", answer["failures"])));
        }
        Ok(())
    }

    /// Sends what the SDK asks for, as the device: keys to publish, devices to ask for.
    pub(crate) fn send_now(&self, token: &str) -> Result<()> {
        self.send(token)
    }

    /// Claims one-time keys of other devices, to open sessions with them, and tells the SDK.
    pub(crate) fn claim(&self, token: &str, id: &ruma::TransactionId, claim: &claim_keys::v3::Request) -> Result<()> {
        let body = serde_json::json!({ "one_time_keys": claim.one_time_keys });
        let answer = self.post(token, "/api/me/crypto/keys/claim", &body)?;
        let bytes = serde_json::to_vec(&answer).map_err(|error| Error::Decode(error.to_string()))?;
        self.mark(id, &response::<claim_keys::v3::Response>(&bytes)?)
    }

    /// Sends messages to other devices, as this one, and tells the SDK.
    pub(crate) fn to_device(
        &self,
        token: &str,
        id: &ruma::TransactionId,
        to_device: &matrix_sdk_crypto::types::requests::ToDeviceRequest,
    ) -> Result<()> {
        let device = Some((self.id.as_str(), self.secret.as_str()));
        let path = format!(
            "/api/me/crypto/sendToDevice/{}/{}",
            segment(&to_device.event_type.to_string()),
            segment(to_device.txn_id.as_str())
        );
        let body = serde_json::to_vec(&serde_json::json!({ "messages": to_device.messages }))
            .map_err(|error| Error::Decode(error.to_string()))?;
        let bytes = self.server.as_device("PUT", &path, token, device, Some(&body), WAIT)?;
        self.mark(id, &response::<send_event_to_device::v3::Response>(&bytes)?)
    }

    /// Keeps the device in step with the server until it is forgotten or the
    /// session is over: reads what came for it (messages from other devices,
    /// whose devices changed, how many of its keys are left) and sends what
    /// the SDK asks for (keys to publish again, devices to ask for, keys to
    /// claim, messages). `token` gives the session's token for each call,
    /// or the reason it is over; `heard` tells of messages that came, which
    /// may bring keys.
    pub fn sync(&self, token: &dyn Fn() -> Result<String>, heard: &dyn Fn()) -> Stopped {
        let mut failures: u32 = 0;
        loop {
            let done = token().and_then(|token| self.step(&token, WAIT)).map(|came| {
                if came {
                    heard();
                }
            });
            match done {
                Ok(_) => failures = 0,
                Err(Error::Unauthorized) => return Stopped::SessionOver,
                // Forgotten (410) or no longer this account's (403, 404).
                Err(Error::Status(403 | 404 | 410)) => return Stopped::Forgotten,
                Err(error) => {
                    log::warn!("device sync failed: {error}");
                    failures += 1;
                    std::thread::sleep(MOST_DELAY.min(Duration::from_secs(1) * 2u32.saturating_pow(failures)));
                }
            }
        }
    }

    /// One sync: what the SDK asks for sent, what came for the device read, waiting up to `wait`
    /// for something to come. Whether keys came from other devices, or devices or identities changed.
    pub fn step(&self, token: &str, wait: Duration) -> Result<bool> {
        self.exclusively(|| self.send_requests(token))?;
        // Where the last sync left off, kept by the SDK with what it brought.
        let since =
            self.runtime.block_on(self.machine.store().next_batch_token()).map_err(|e| Error::Decode(e.to_string()))?;
        let path = match &since {
            Some(since) => format!("/api/me/devices/{}/sync?timeout={}&since={since}", self.id, wait.as_millis()),
            // The first one at once: it starts the device off.
            None => format!("/api/me/devices/{}/sync?timeout=0", self.id),
        };
        let device = Some((self.id.as_str(), self.secret.as_str()));
        let synced: Synced = decode(&self.server.as_device("GET", &path, token, device, None, wait)?)?;
        // Keys from other devices, or devices and identities changed: what reads or trusts may change.
        let came = !synced.to_device.events.is_empty()
            || !synced.device_lists.changed.is_empty()
            || !synced.device_lists.left.is_empty();
        self.exclusively(|| {
            self.receive(synced.next_batch.clone(), synced)?;
            // Taken in, past the position kept: told even should what follows fail.
            if came {
                self.heard.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            self.send_requests(token)
        })?;
        Ok(self.heard.swap(false, std::sync::atomic::Ordering::SeqCst))
    }

    /// Runs `work` while nothing else changes what the SDK knows of identities, devices and
    /// outbound sessions. Not from within itself.
    pub(crate) fn exclusively<T>(&self, work: impl FnOnce() -> T) -> T {
        let _held = self.exclusive.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        work()
    }

    /// Takes in what a sync brought, its position with it, in one write of
    /// the SDK's store: asking past it acknowledges it.
    fn receive(&self, next_batch: String, synced: Synced) -> Result<()> {
        let changes = EncryptionSyncChanges {
            to_device_events: synced.to_device.events,
            changed_devices: &synced.device_lists,
            one_time_keys_counts: &synced.device_one_time_keys_count,
            unused_fallback_keys: synced.device_unused_fallback_key_types.as_deref(),
            next_batch_token: Some(next_batch.clone()),
        };
        let settings = DecryptionSettings { sender_device_trust_requirement: TrustRequirement::Untrusted };
        self.runtime
            .block_on(self.machine.receive_sync_changes(changes, &settings))
            .map(|_| ())
            .map_err(|error| Error::Decode(error.to_string()))
    }

    /// Sends what the SDK asks for, as the device, and tells it the answers.
    /// Sends what the SDK asks for and takes the answers in, as nothing else does meanwhile.
    fn send(&self, token: &str) -> Result<()> {
        self.exclusively(|| self.send_requests(token))
    }

    /// `send`, for who holds `exclusively` already.
    fn send_requests(&self, token: &str) -> Result<()> {
        let requests =
            self.runtime.block_on(self.machine.outgoing_requests()).map_err(|e| Error::Decode(e.to_string()))?;
        let device = Some((self.id.as_str(), self.secret.as_str()));
        for request in requests {
            let call = |method: &str, path: &str, body: serde_json::Value, as_device: bool| {
                let body = serde_json::to_vec(&body).map_err(|error| Error::Decode(error.to_string()))?;
                self.server.as_device(method, path, token, if as_device { device } else { None }, Some(&body), WAIT)
            };
            let answered = match request.request() {
                AnyOutgoingRequest::KeysUpload(upload) => {
                    let body = serde_json::json!({
                        "device_keys": upload.device_keys,
                        "one_time_keys": upload.one_time_keys,
                        "fallback_keys": upload.fallback_keys,
                    });
                    let bytes = call("PUT", &format!("/api/me/devices/{}/keys", self.id), body, true)?;
                    self.mark(request.request_id(), &response::<upload_keys::v3::Response>(&bytes)?)?;
                    continue;
                }
                AnyOutgoingRequest::KeysQuery(query) => {
                    let bytes = call(
                        "POST",
                        "/api/me/crypto/keys/query",
                        serde_json::json!({ "device_keys": query.device_keys }),
                        false,
                    )?;
                    self.mark(request.request_id(), &response::<get_keys::v3::Response>(&bytes)?)
                }
                AnyOutgoingRequest::KeysClaim(claim) => self.claim(token, request.request_id(), claim),
                AnyOutgoingRequest::ToDeviceRequest(to_device) => {
                    self.to_device(token, request.request_id(), to_device)
                }
                AnyOutgoingRequest::SignatureUpload(signatures) => {
                    let bytes = call(
                        "POST",
                        "/api/me/crypto/keys/signatures/upload",
                        serde_json::json!(signatures.signed_keys),
                        false,
                    )?;
                    // A signature refused comes back in an answer that succeeds: it is a failure all the same.
                    let answer: serde_json::Value = decode(&bytes)?;
                    if answer["failures"].as_object().is_some_and(|failures| !failures.is_empty()) {
                        return Err(Error::Decode(format!("signatures refused: {}", answer["failures"])));
                    }
                    self.mark(request.request_id(), &response::<upload_signatures::v3::Response>(&bytes)?)
                }
                // Room messages are Timu's, sent by its conversations.
                AnyOutgoingRequest::RoomMessage(_) => Ok(()),
            };
            answered?;
        }
        Ok(())
    }

    fn mark<'a, R>(&self, id: &ruma::TransactionId, response: &'a R) -> Result<()>
    where
        &'a R: Into<AnyIncomingResponse<'a>>,
    {
        self.runtime
            .block_on(self.machine.mark_request_as_sent(id, response))
            .map_err(|error| Error::Decode(error.to_string()))
    }
}

/// `text` as one segment of a path: what is not a letter, a digit or `-._~` written `%XX`, as a
/// type of account data may hold any printable character.
fn segment(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                char::from(byte).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// The account's devices, as the server lists them.
fn list(server: &Server, token: &str) -> Result<Vec<Listed>> {
    decode(&server.as_device("GET", "/api/me/devices", token, None, None, WAIT)?)
}

/// The Ed25519 key the server holds for the device, if any.
fn held(server: &Server, token: &str, id: &str) -> Result<Option<String>> {
    Ok(list(server, token)?.into_iter().find(|row| row.id == id).and_then(|row| row.ed25519))
}

/// Forgets a device this computer replaces, at the server: nobody shares keys with it anymore.
fn retire(server: &Server, token: &str, id: &str) -> Result<()> {
    match server.delete(&format!("/api/me/devices/{id}"), token) {
        Ok(()) | Err(Error::Status(404 | 410)) => Ok(()),
        Err(error) => Err(error),
    }
}

/// A Matrix response, as the SDK reads it, from the bytes of the server's answer.
fn response<R: IncomingResponseExt>(bytes: &[u8]) -> Result<R> {
    let answer =
        ureq::http::Response::builder().status(200).body(bytes).map_err(|error| Error::Decode(error.to_string()))?;
    R::try_from_http_response(answer).map_err(|error| Error::Decode(error.to_string()))
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|error| Error::Decode(error.to_string()))
}

fn random_base64(length: usize) -> String {
    let mut bytes = vec![0u8; length];
    getrandom::fill(&mut bytes).expect("the system's randomness");
    use base64::Engine;
    base64::engine::general_purpose::STANDARD_NO_PAD.encode(bytes)
}

/// A new device ID: a random UUID, as the web client's browsers have.
fn new_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("the system's randomness");
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

/// Against the development stack: `cargo test -- --ignored`.
#[cfg(test)]
mod stack {
    use super::{Device, Enrolled, Place, Stopped};
    use crate::core::auth;
    use crate::core::http::Server;
    use crate::core::instance::Instance;
    use crate::core::session::memory::Memory;

    #[derive(serde::Deserialize)]
    struct Listed {
        id: String,
        name: String,
        ed25519: Option<String>,
    }

    fn listed(server: &Server, token: &str) -> Vec<Listed> {
        server.get("/api/me/devices", Some(token)).unwrap()
    }

    fn device(enrolled: Enrolled) -> Device {
        match enrolled {
            Enrolled::Device(device) => *device,
            Enrolled::Forgotten => panic!("forgotten"),
            Enrolled::KeptElsewhere => panic!("kept elsewhere"),
        }
    }

    #[test]
    #[ignore = "needs the development stack"]
    fn registers_this_computer_finds_it_again_and_starts_over_once_forgotten_on_signing_in_only() {
        let instance = Instance::discover("http://127.0.0.1:8590").unwrap();
        let token = auth::sign_in_with_password(&instance, "camille", "amana-dev").expect("camille signs in");
        let server = Server::new(&instance.origin);
        let config = std::env::temp_dir().join(format!("amana-device-{}", std::process::id()));
        let place = || Place::new(config.clone(), &instance.origin, "camille");
        let secrets = Memory::default();
        let enroll = |signed_in| Device::enroll(server.clone(), place(), &secrets, &token, "Amana · test", signed_in);

        let first = device(enroll(true).unwrap());
        let (id, ed25519) = (first.id().to_owned(), first.ed25519());
        let row = listed(&server, &token).into_iter().find(|row| row.id == id).expect("listed");
        assert_eq!((row.name.as_str(), row.ed25519.as_deref()), ("Amana · test", Some(ed25519.as_str())));
        assert_eq!(secrets.0.lock().unwrap().len(), 1, "its secret kept, with its store's passphrase");
        // Another process of the app does not take it meanwhile.
        assert!(matches!(enroll(false).unwrap(), Enrolled::KeptElsewhere));
        drop(first);

        // The next launch finds it, with the same keys.
        let again = device(enroll(false).unwrap());
        assert_eq!((again.id(), again.ed25519()), (id.as_str(), ed25519.clone()));
        drop(again);

        // Forgotten from another device: so it stays when the app opens again, until a sign-in.
        server.delete(&format!("/api/me/devices/{id}"), &token).unwrap();
        assert!(matches!(enroll(false).unwrap(), Enrolled::Forgotten));
        assert!(!listed(&server, &token).iter().any(|row| row.id == id), "not registered again");
        let renewed = device(enroll(true).unwrap());
        assert_ne!((renewed.id(), renewed.ed25519()), (id.as_str(), ed25519.clone()));
        let renewed_id = renewed.id().to_owned();
        drop(renewed);

        // Its keys lost: a new device, the one it replaces forgotten at the server.
        std::fs::remove_dir_all(place().store()).unwrap();
        let replaced = device(enroll(false).unwrap());
        assert_ne!(replaced.id(), renewed_id);
        let rows = listed(&server, &token);
        assert!(rows.iter().any(|row| row.id == replaced.id()));
        assert!(!rows.iter().any(|row| row.id == renewed_id), "the device it replaces is forgotten");
        server.delete(&format!("/api/me/devices/{}", replaced.id()), &token).unwrap();
        let _ = std::fs::remove_dir_all(config);
    }

    #[test]
    #[ignore = "needs the development stack"]
    fn keeps_in_step_with_the_server_until_forgotten_its_keys_claimed_by_a_colleague() {
        let instance = Instance::discover("http://127.0.0.1:8590").unwrap();
        let token = auth::sign_in_with_password(&instance, "camille", "amana-dev").expect("camille signs in");
        let hugo = auth::sign_in_with_password(&instance, "hugo", "amana-dev").expect("hugo signs in");
        let server = Server::new(&instance.origin);
        let config = std::env::temp_dir().join(format!("amana-device-sync-{}", std::process::id()));
        let place = Place::new(config.clone(), &instance.origin, "camille");
        let enrolled = Device::enroll(server.clone(), place, &Memory::default(), &token, "Amana · sync", true);
        let device = device(enrolled.unwrap());
        let id = device.id().to_owned();
        let user: serde_json::Value = server.get("/api/me/crypto", Some(&token)).unwrap();
        let user = user["user_id"].as_str().unwrap().to_owned();

        // A colleague opens a session with it: one of its one-time keys.
        let claim = serde_json::json!({ "one_time_keys": { &user: { &id: "signed_curve25519" } } });
        let claimed: serde_json::Value = server.post("/api/me/crypto/keys/claim", &hugo, &claim).unwrap();
        assert!(claimed["one_time_keys"][&user][&id].as_object().is_some_and(|keys| !keys.is_empty()));

        // Syncing, until it is forgotten from elsewhere.
        let (done, stopped) = std::sync::mpsc::channel();
        let held = token.clone();
        std::thread::spawn(move || {
            let _ = done.send(device.sync(&|| Ok(held.clone()), &|| {}));
        });
        std::thread::sleep(std::time::Duration::from_secs(2));
        server.delete(&format!("/api/me/devices/{id}"), &token).unwrap();
        let stopped = stopped.recv_timeout(std::time::Duration::from_secs(45)).expect("it stops");
        assert_eq!(stopped, Stopped::Forgotten);
        let _ = std::fs::remove_dir_all(config);
    }
}
