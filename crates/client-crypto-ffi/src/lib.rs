//! The encryption Amana's native clients share, as the mobile app calls it: an account's device on
//! a server, enrolled and kept in step. One device per account, open side by side, as Timu keeps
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
