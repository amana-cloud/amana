//! The encryption Amana's native clients share, as the mobile app calls it: an account's device on
//! a server, enrolled and kept in step, and the account's identity as that device takes part in it. One device per account, open side by side, as Timu keeps
//! every account's conversations open at once.
//!
//! Everything that talks to the server or waits is asynchronous for the app: done on a thread of
//! its own, never on the one that runs its JavaScript. The device's secrets stay in the phone's
//! keychain or keystore, which the app reads and writes: they are handed in, and what is to be kept
//! instead is handed back.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use amana_client_crypto::device::{Device, Enrolled, Place};
use amana_client_crypto::http::{Error, Server};
use amana_client_crypto::identity::{self, Refusal, SecretStorageKey, State};
use amana_client_crypto::secrets::Secrets;

uniffi::setup_scaffolding!();

/// Why a call failed, as the app tells them apart.
#[derive(Debug, uniffi::Error)]
pub enum CryptoError {
    /// The session is over: sign in again.
    SessionOver,
    /// The device was forgotten, from another device, or is no longer the account's.
    Forgotten,
    /// The server could not be reached.
    Unreachable { reason: String },
    /// Anything else, said for the logs.
    Failed { reason: String },
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionOver => write!(f, "the session is over"),
            Self::Forgotten => write!(f, "the device was forgotten"),
            Self::Unreachable { reason } => write!(f, "the server could not be reached: {reason}"),
            Self::Failed { reason } => write!(f, "{reason}"),
        }
    }
}

impl From<Error> for CryptoError {
    fn from(error: Error) -> Self {
        match error {
            Error::Unauthorized => Self::SessionOver,
            Error::Status(403 | 404 | 410) => Self::Forgotten,
            Error::Network(reason) => Self::Unreachable { reason },
            error => Self::Failed { reason: error.to_string() },
        }
    }
}

/// What enrolling came to.
#[derive(uniffi::Enum)]
pub enum Enrollment {
    /// The device, open.
    Open { device: Arc<AccountDevice> },
    /// Forgotten from another device while the app was closed: it stays so until the person signs
    /// in again here.
    Forgotten,
    /// Another process of the app keeps it.
    KeptElsewhere,
}

/// What enrolling gives back: what came of it, and what the keychain is to keep of the device now.
#[derive(uniffi::Record)]
pub struct Enrolling {
    pub enrollment: Enrollment,
    /// Whether what the keychain keeps changes: to `kept`, or nothing kept when it is none.
    pub kept_changed: bool,
    pub kept: Option<String>,
}

/// The device's secrets as the app handed them, and what is to be kept instead.
struct Handed {
    kept: Option<String>,
    changed: Mutex<Option<Option<String>>>,
}

impl Secrets for Handed {
    fn get(&self, _key: &str) -> Option<String> {
        match &*self.changed.lock().unwrap() {
            Some(changed) => changed.clone(),
            None => self.kept.clone(),
        }
    }
    fn set(&self, _key: &str, secret: &str) {
        *self.changed.lock().unwrap() = Some(Some(secret.to_owned()));
    }
    fn forget(&self, _key: &str) {
        *self.changed.lock().unwrap() = Some(None);
    }
}

/// `work`, done on a thread of its own, its answer awaited: the app's thread never blocks.
async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    let (answer, answered) = futures_channel::oneshot::channel();
    std::thread::spawn(move || {
        let _ = answer.send(work());
    });
    answered.await.expect("the work's thread answers")
}

/// Registers this phone as a device of the account the token is for on `origin`, or finds it
/// registered, and publishes its keys. `subject` is the account's, `folder` the app's own where its
/// keys are kept (encrypted), `kept` what the keychain holds of the device, `name` how the person's
/// devices page shows it. A device the person forgot from elsewhere stays forgotten unless they
/// `signed_in` explicitly.
#[uniffi::export]
pub async fn enroll(
    origin: String,
    subject: String,
    folder: String,
    token: String,
    name: String,
    signed_in: bool,
    kept: Option<String>,
) -> Result<Enrolling, CryptoError> {
    off_thread(move || {
        let secrets = Handed { kept, changed: Mutex::new(None) };
        let place = Place::new(folder.into(), &origin, &subject);
        let enrolled = Device::enroll(Server::new(&origin), place, &secrets, &token, &name, signed_in)?;
        let enrollment = match enrolled {
            Enrolled::Device(device) => Enrollment::Open { device: Arc::new(AccountDevice { device: *device }) },
            Enrolled::Forgotten => Enrollment::Forgotten,
            Enrolled::KeptElsewhere => Enrollment::KeptElsewhere,
        };
        let changed = secrets.changed.into_inner().unwrap();
        Ok(Enrolling { enrollment, kept_changed: changed.is_some(), kept: changed.flatten() })
    })
    .await
}

/// An account's device on this phone, its keys open.
#[derive(uniffi::Object)]
pub struct AccountDevice {
    device: Device,
}

#[uniffi::export]
impl AccountDevice {
    /// Its ID, as the account's devices list it.
    pub fn id(&self) -> String {
        self.device.id().to_owned()
    }

    /// Its Ed25519 key, as the person compares it to verify it.
    pub fn ed25519(&self) -> String {
        self.device.ed25519()
    }

    /// One sync: what the device owes the server sent, what came for it read, waiting up to
    /// `wait_ms` for something to come. Whether keys came, or devices or identities changed.
    pub async fn step(self: Arc<Self>, token: String, wait_ms: u32) -> Result<bool, CryptoError> {
        off_thread(move || self.device.step(&token, Duration::from_millis(wait_ms.into())).map_err(Into::into)).await
    }
}

#[uniffi::export]
impl AccountDevice {
    /// The account's identity, as the server publishes it now and this device holds it.
    pub async fn identity(self: Arc<Self>, token: String) -> Result<IdentityState, IdentityError> {
        self.identity_call(move |device| identity::state(device, &token)).await
    }

    /// Makes the account's identity, signs this device with it and keeps its private keys under
    /// `key`, which the person said they kept.
    pub async fn create_identity(
        self: Arc<Self>,
        token: String,
        key: Arc<RecoveryKey>,
    ) -> Result<IdentityState, IdentityError> {
        self.identity_call(move |device| identity::create(device, &token, &key.key)).await
    }

    /// Takes up the account's identity with the recovery key `typed`, and signs this device with it.
    pub async fn recover_identity(
        self: Arc<Self>,
        token: String,
        typed: String,
    ) -> Result<IdentityState, IdentityError> {
        self.identity_call(move |device| identity::recover(device, &token, &typed)).await
    }

    /// Finishes the identity this device began, with the recovery key chosen then, typed again.
    pub async fn resume_identity(
        self: Arc<Self>,
        token: String,
        typed: String,
    ) -> Result<IdentityState, IdentityError> {
        self.identity_call(move |device| identity::resume(device, &token, &typed)).await
    }

    /// Makes the account a new identity in place of the one it had, with the person's password,
    /// its private keys kept under the new recovery key `key`.
    pub async fn reset_identity(
        self: Arc<Self>,
        token: String,
        key: Arc<RecoveryKey>,
        password: String,
    ) -> Result<IdentityState, IdentityError> {
        self.identity_call(move |device| identity::reset(device, &token, &key.key, &password)).await
    }
}

impl AccountDevice {
    async fn identity_call(
        self: Arc<Self>,
        call: impl FnOnce(&Device) -> Result<State, Refusal> + Send + 'static,
    ) -> Result<IdentityState, IdentityError> {
        off_thread(move || call(&self.device).map(Into::into).map_err(Into::into)).await
    }
}

/// The account's identity, as the server and this device have it.
#[derive(uniffi::Record)]
pub struct IdentityState {
    /// The account has an identity: its keys are published.
    pub published: bool,
    /// This device holds its private keys.
    pub ours: bool,
    /// This device is signed by it.
    pub signed: bool,
    /// Its private keys are all kept under the recovery key the account uses.
    pub stored: bool,
    /// Some of them are, or the recovery key is chosen: only that key finishes.
    pub started: bool,
}

impl From<State> for IdentityState {
    fn from(State { published, ours, signed, stored, started }: State) -> Self {
        Self { published, ours, signed, stored, started }
    }
}

/// Why something asked of the identity was not done, as the person is told.
#[derive(Debug, uniffi::Error)]
pub enum IdentityError {
    /// The account has an identity whose keys another device holds.
    Elsewhere,
    /// Not the recovery key the account uses.
    OtherKey,
    /// What was typed is not a recovery key.
    NotAKey,
    /// The account keeps secrets this identity does not match.
    StorageElsewhere,
    /// The account's keys are not kept under a recovery key: only a reset helps.
    NotStored,
    /// The password given is not the account's.
    WrongPassword,
    /// The account signs in without a password here.
    NoPassword,
    /// Too many passwords given lately.
    TooMany,
    /// The session is over, or the device forgotten, or the server unreachable.
    Device { error: CryptoError },
}

impl std::fmt::Display for IdentityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Device { error } => write!(f, "{error}"),
            refusal => write!(f, "{refusal:?}"),
        }
    }
}

impl From<Refusal> for IdentityError {
    fn from(refusal: Refusal) -> Self {
        match refusal {
            Refusal::Elsewhere => Self::Elsewhere,
            Refusal::OtherKey => Self::OtherKey,
            Refusal::NotAKey => Self::NotAKey,
            Refusal::StorageElsewhere => Self::StorageElsewhere,
            Refusal::NotStored => Self::NotStored,
            Refusal::WrongPassword => Self::WrongPassword,
            Refusal::NoPassword => Self::NoPassword,
            Refusal::TooMany => Self::TooMany,
            Refusal::Failed(error) => Self::Device { error: error.into() },
        }
    }
}

/// A new recovery key, shown once to the person, who keeps it, before it is used.
#[derive(uniffi::Object)]
pub struct RecoveryKey {
    key: SecretStorageKey,
}

#[uniffi::export]
impl RecoveryKey {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self { key: identity::new_key() })
    }

    /// The key as the person keeps it: base58, in groups of four.
    pub fn text(&self) -> String {
        self.key.to_base58()
    }
}
