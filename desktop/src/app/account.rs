//! The person's account on their Amana server, as the app's screens see it:
//! signing in, the session kept between launches, signing out. Calls block,
//! so screens make them off the interface's thread, through `off_thread`.

use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use amana_desktop::core::auth::{BrowserPages, BrowserSignInFailed, PasswordRefused};
use amana_desktop::core::device::{Device, Enrolled, Place, Stopped};
use amana_desktop::core::http::Error;
use amana_desktop::core::http::Server;
use amana_desktop::core::instance::{self, Instance};
use amana_desktop::core::server::config_dir;
use amana_desktop::core::server::{LastServer, Servers};
use amana_desktop::core::session::{Keyring, Session};
use amana_desktop::core::timu::Timu;

use super::chat::{self, Chat};
use super::encryption::{self, Slot};
use super::i18n::{Lang, Texts};
use super::live::Hub;

/// Why the person is not signed in, as the sign-in screen tells them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// What they typed cannot be a server's address.
    InvalidAddress,
    /// Nothing answered at the address.
    Unreachable,
    /// Something answered, but not an Amana server.
    NotAmana,
    /// The system's browser could not be opened.
    NoBrowser,
    /// They did not come back from the browser in time.
    TooLong,
    /// The provider refused, or they declined.
    Refused,
    /// The provider could not be reached.
    ProviderUnreachable,
    /// The server does not sign people in from the app yet.
    NoSignIn,
    /// A wrong username or password.
    WrongCredentials,
    /// Too many attempts: wait a minute.
    TooManyAttempts,
    /// The account has a step left, such as a temporary password to change:
    /// in the browser.
    AccountNeedsBrowser,
    /// The server takes no passwords from the app: in the browser.
    ProviderNeedsBrowser,
    /// The session ended while the app was open.
    SessionOver,
}

impl Failure {
    /// What the sign-in screen says of it, in the app's language.
    pub fn message(self, t: &Texts) -> &'static str {
        match self {
            Self::InvalidAddress => t.invalid_address,
            Self::Unreachable => t.unreachable,
            Self::NotAmana => t.not_amana,
            Self::NoBrowser => t.no_browser,
            Self::TooLong => t.too_long,
            Self::Refused => t.refused,
            Self::ProviderUnreachable => t.provider_unreachable,
            Self::NoSignIn => t.no_sign_in,
            Self::WrongCredentials => t.wrong_credentials,
            Self::TooManyAttempts => t.too_many_attempts,
            Self::AccountNeedsBrowser => t.account_needs_browser,
            Self::ProviderNeedsBrowser => t.provider_needs_browser,
            Self::SessionOver => t.session_over,
        }
    }

    /// Whether signing in goes on in the browser.
    pub fn needs_browser(self) -> bool {
        matches!(self, Self::AccountNeedsBrowser | Self::ProviderNeedsBrowser)
    }
}

/// An instance's logo, fetched the first time it is asked for, not before:
/// signing in does not wait for it. Shared by every copy of the sign-in, the
/// image with it.
#[derive(Clone, Default)]
pub struct Logo(Option<Arc<Fetched>>);

struct Fetched {
    fetch: Box<dyn Fn() -> Option<Arc<str>> + Send + Sync>,
    kept: std::sync::OnceLock<Option<Arc<str>>>,
}

impl Logo {
    /// The logo `instance` gives, if any.
    fn of(instance: Instance) -> Self {
        if instance.logo_url.is_none() {
            return Self::default();
        }
        Self::fetched_by(move || instance.logo())
    }

    fn fetched_by(fetch: impl Fn() -> Option<Arc<str>> + Send + Sync + 'static) -> Self {
        Self(Some(Arc::new(Fetched { fetch: Box::new(fetch), kept: std::sync::OnceLock::new() })))
    }

    /// A logo already at hand, for tests.
    #[cfg(test)]
    pub fn given(image: &str) -> Self {
        let image: Arc<str> = image.into();
        Self::fetched_by(move || Some(image.clone()))
    }

    /// The image, as a `data:` address; none when there is none, or it could
    /// not be had. Blocks the first time.
    pub fn image(&self) -> Option<Arc<str>> {
        let fetched = self.0.as_ref()?;
        fetched.kept.get_or_init(|| (fetched.fetch)()).clone()
    }
}

impl PartialEq for Logo {
    fn eq(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Some(one), Some(other)) => Arc::ptr_eq(one, other),
            (one, other) => one.is_none() && other.is_none(),
        }
    }
}

/// A signed-in person: on which server, with which session.
#[derive(Clone)]
pub struct Signed {
    pub origin: String,
    /// What its administrators call the instance; none for one without a name.
    pub name: Option<String>,
    /// Its logo, fetched once shown.
    pub logo: Logo,
    /// None in tests, which sign in without a server.
    session: Option<Arc<Session>>,
    /// Timu, with this session.
    pub chat: Arc<dyn Chat>,
    /// Its changes, heard once for whoever listens.
    pub changes: Hub,
    /// Whether this computer's device runs for it already.
    device: Arc<AtomicBool>,
    /// Set once the person signs out: the device stops, whether or not the
    /// server heard of it.
    out: Arc<AtomicBool>,
    /// This computer's device, once registered.
    slot: Slot,
    /// The account's encryption identity, through that device; none in tests.
    pub identity: Option<encryption::Shared>,
}

impl Signed {
    #[cfg(test)]
    pub fn without_session(origin: &str, chat: Arc<dyn Chat>) -> Self {
        Self {
            origin: origin.to_owned(),
            name: None,
            logo: Logo::default(),
            session: None,
            changes: Hub::new(chat.clone()),
            chat,
            device: Arc::default(),
            out: Arc::default(),
            slot: Slot::default(),
            identity: None,
        }
    }

    /// Keeps the session for the next launch.
    fn keep(&self) {
        if let Some(session) = &self.session {
            session.keep();
        }
    }

    /// Registers this computer as a device of the account, and keeps it in
    /// step with the server, on a thread of its own, once for the session:
    /// what end-to-end encryption needs. Until the device is forgotten or
    /// the session is over.
    /// `signed_in`: the person signed in now, rather than the app opening
    /// on a session kept; a device forgotten meanwhile starts again only then.
    fn keep_device(&self, signed_in: bool) {
        let Some(session) = self.session.clone() else { return };
        if self.device.swap(true, Ordering::SeqCst) {
            return;
        }
        let (out, slot, changes) = (self.out.clone(), self.slot.clone(), self.changes.clone());
        std::thread::spawn(move || run_device(&session, signed_in, &out, &slot, &changes));
    }

    /// Ends the session, here and at the server. Blocks.
    pub fn sign_out(&self) {
        self.out.store(true, Ordering::SeqCst);
        if let Some(session) = &self.session {
            session.sign_out();
        }
    }
}

/// A server found at the address the person gave, and how it signs them in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub origin: String,
    /// Whether it takes the password typed in the app; otherwise the person
    /// signs in in the browser.
    pub password: bool,
}

/// What the app asks of the account. Every call blocks.
pub trait Account: Send + Sync + 'static {
    /// The server at `origin`, if it signs people in from the app.
    fn discover(&self, origin: &str) -> Result<Found, Failure>;
    /// The server last opened, to suggest and to open first.
    fn last_server(&self) -> Option<String>;
    /// The servers the person signed in to and kept, in the order they added them.
    fn servers(&self) -> Vec<String> {
        self.last_server().into_iter().collect()
    }
    /// The session kept for the server at `origin` from an earlier launch,
    /// renewed; none when there is none or it is no longer accepted.
    fn resume(&self, origin: &str) -> Result<Option<Signed>, Failure>;
    /// Signs in to the server at `origin` through the system's browser.
    fn sign_in(&self, origin: &str) -> Result<Signed, Failure>;
    /// Signs in to the server at `origin` with the username and password
    /// typed in the app.
    fn sign_in_with_password(&self, origin: &str, username: &str, password: &str) -> Result<Signed, Failure>;
    /// The person took this sign-in: kept, with its server, for the next
    /// launch. A sign-in nobody takes is signed out instead.
    fn accept(&self, signed: &Signed) {
        let _ = signed;
    }
    /// The person went to the server at `origin`: the app opens there next time.
    fn activate(&self, origin: &str) {
        let _ = origin;
    }
    /// The server at `origin` is no longer kept: signed out of, or its session over.
    fn forget(&self, origin: &str) {
        let _ = origin;
    }
}

/// The account on the person's own server, the session in the system's
/// secret store.
pub struct Live {
    last: Option<LastServer>,
    servers: Option<Servers>,
    /// The app's language, for the page the browser shows once back.
    lang: Lang,
}

impl Live {
    pub fn new(lang: Lang) -> Self {
        Self { last: LastServer::in_config_dir(), servers: Servers::in_config_dir(), lang }
    }
}

impl Account for Live {
    fn last_server(&self) -> Option<String> {
        self.last.as_ref()?.get()
    }

    fn servers(&self) -> Vec<String> {
        let Some(servers) = &self.servers else { return self.last_server().into_iter().collect() };
        // Kept alone by an earlier version, before it knew several.
        if let Some(last) = self.last_server() {
            servers.add(&last);
        }
        servers.all()
    }

    fn resume(&self, origin: &str) -> Result<Option<Signed>, Failure> {
        let instance = Instance::discover(origin).map_err(discovery_failed)?;
        match Session::resume(instance, Box::new(Keyring), origin) {
            Ok(session) => Ok(session.map(|session| {
                // Opened at its public address since: kept there.
                let opened = &session.instance().origin;
                if opened != origin {
                    if let Some(servers) = &self.servers {
                        servers.replace(origin, opened);
                    }
                    if let Some(last) = &self.last
                        && last.get().as_deref() == Some(origin)
                    {
                        last.set(opened);
                    }
                }
                let signed = self.signed(session);
                signed.keep_device(false);
                signed
            })),
            Err(Error::Network(_)) => Err(Failure::Unreachable),
            // Anything else the person settles by signing in again.
            Err(_) => Ok(None),
        }
    }

    fn discover(&self, origin: &str) -> Result<Found, Failure> {
        let instance = discover(origin)?;
        let password = instance.sign_in.as_ref().is_some_and(|sign_in| sign_in.password);
        Ok(Found { origin: instance.origin, password })
    }

    fn accept(&self, signed: &Signed) {
        signed.keep();
        signed.keep_device(true);
        if let Some(servers) = &self.servers {
            servers.add(&signed.origin);
        }
        self.activate(&signed.origin);
    }

    fn activate(&self, origin: &str) {
        if let Some(last) = &self.last {
            last.set(origin);
        }
    }

    fn forget(&self, origin: &str) {
        if let Some(servers) = &self.servers {
            servers.remove(origin);
        }
    }

    fn sign_in(&self, origin: &str) -> Result<Signed, Failure> {
        let instance = discover(origin)?;
        let t = self.lang.texts();
        let pages = BrowserPages { signed_in: t.browser_signed_in, failed: t.browser_failed };
        let session = Session::sign_in(instance, Box::new(Keyring), pages).map_err(|failed| match failed {
            BrowserSignInFailed::NoBrowser(_) => Failure::NoBrowser,
            BrowserSignInFailed::TooLong => Failure::TooLong,
            BrowserSignInFailed::Refused(_) => Failure::Refused,
            BrowserSignInFailed::Failed(Error::Network(_)) => Failure::Unreachable,
            BrowserSignInFailed::Failed(Error::Status(503)) => Failure::ProviderUnreachable,
            BrowserSignInFailed::Failed(_) => Failure::Refused,
        })?;
        Ok(self.signed(session))
    }

    fn sign_in_with_password(&self, origin: &str, username: &str, password: &str) -> Result<Signed, Failure> {
        let instance = discover(origin)?;
        let session =
            Session::sign_in_with_password(instance, Box::new(Keyring), username, password).map_err(|refused| {
                match refused {
                    PasswordRefused::WrongCredentials => Failure::WrongCredentials,
                    PasswordRefused::TooManyAttempts => Failure::TooManyAttempts,
                    PasswordRefused::AccountNeedsBrowser => Failure::AccountNeedsBrowser,
                    PasswordRefused::ProviderNeedsBrowser => Failure::ProviderNeedsBrowser,
                    PasswordRefused::Refused => Failure::Refused,
                    PasswordRefused::Failed(Error::Network(_)) => Failure::Unreachable,
                    PasswordRefused::Failed(Error::Status(503)) => Failure::ProviderUnreachable,
                    PasswordRefused::Failed(_) => Failure::Refused,
                }
            })?;
        Ok(self.signed(session))
    }
}

impl Live {
    fn signed(&self, session: Session) -> Signed {
        let session = Arc::new(session);
        let slot = Slot::default();
        let chat: Arc<dyn Chat> = Arc::new(chat::Live::new(session.clone(), slot.clone()));
        let identity = encryption::Shared(Arc::new(encryption::Live::new(session.clone(), slot.clone())));
        Signed {
            origin: session.instance().origin.clone(),
            name: session.instance().name.clone(),
            logo: Logo::of(session.instance().clone()),
            session: Some(session),
            changes: Hub::new(chat.clone()),
            chat,
            device: Arc::default(),
            out: Arc::default(),
            slot,
            identity: Some(identity),
        }
    }
}

/// How this computer's devices pages show it, the first time: the app and the system.
fn device_name() -> String {
    let system = match std::env::consts::OS {
        "linux" => "Linux",
        "macos" => "macOS",
        "windows" => "Windows",
        other => other,
    };
    format!("Amana · {system}")
}

/// Registers this computer's device for the session's account, then keeps it in step until it
/// is forgotten or the session is over. Tried again a while after a failure to reach the server.
fn run_device(session: &Session, signed_in: bool, out: &AtomicBool, slot: &Slot, changes: &Hub) {
    let Some(config) = config_dir() else { return };
    let origin = session.instance().origin.clone();
    let server = Server::new(&origin);
    // Signed out here, the session is over for the device too, offline or not.
    let token = || {
        if out.load(Ordering::SeqCst) {
            return Err(Error::Unauthorized);
        }
        session.call(|token| Ok(token.to_owned()))
    };
    let mut failures: u32 = 0;
    let device = loop {
        let enrolled = token().and_then(|token| {
            let subject = Timu::new(Server::new(session.instance().timu_origin())).me(&token)?;
            let place = Place::new(config.clone(), &origin, &subject);
            Device::enroll(server.clone(), place, &Keyring, &token, &device_name(), signed_in)
        });
        match enrolled {
            Ok(Enrolled::Device(device)) => break device,
            Ok(Enrolled::Forgotten) => {
                log::info!("this computer's device was forgotten: it stays so until the person signs in again");
                return;
            }
            Ok(Enrolled::KeptElsewhere) => return,
            Err(Error::Unauthorized) => return,
            Err(error) => {
                log::warn!("this computer's device could not be registered: {error}");
                failures += 1;
                std::thread::sleep(
                    std::time::Duration::from_secs(60).min(std::time::Duration::from_secs(2u64.pow(failures.min(6)))),
                );
            }
        }
    };
    // Reachable by the app's identity from now on, as long as it runs.
    let device = Arc::new(*device);
    *slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(device.clone());
    // Encrypted conversations are read with it from now on.
    changes.keys();
    let stopped = device.sync(&token, &|| changes.keys());
    slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
    // Encrypted conversations are no longer read nor written here; the session over, the person
    // signs in again.
    changes.device_gone();
    if matches!(stopped, Stopped::SessionOver) {
        changes.session_over();
    }
    log::info!("this computer's device stopped: {stopped:?}");
}

/// The server at `origin`, if it signs people in from the app.
fn discover(origin: &str) -> Result<Instance, Failure> {
    let instance = Instance::discover(origin).map_err(discovery_failed)?;
    if instance.sign_in.is_none() {
        return Err(Failure::NoSignIn);
    }
    Ok(instance)
}

fn discovery_failed(error: Error) -> Failure {
    match error {
        Error::Network(_) => Failure::Unreachable,
        _ => Failure::NotAmana,
    }
}

/// No account: the app as it opens before anyone signs in, for captures.
pub struct Offline;

impl Account for Offline {
    fn discover(&self, _origin: &str) -> Result<Found, Failure> {
        Err(Failure::Unreachable)
    }

    fn last_server(&self) -> Option<String> {
        None
    }

    fn resume(&self, _origin: &str) -> Result<Option<Signed>, Failure> {
        Ok(None)
    }

    fn sign_in(&self, _origin: &str) -> Result<Signed, Failure> {
        Err(Failure::Unreachable)
    }

    fn sign_in_with_password(&self, _origin: &str, _username: &str, _password: &str) -> Result<Signed, Failure> {
        Err(Failure::Unreachable)
    }
}

/// The address the person typed, as a server's origin.
pub fn origin_of(address: &str) -> Result<String, Failure> {
    instance::origin_of(address).ok_or(Failure::InvalidAddress)
}

/// Runs `work` on a thread of its own; the interface awaits its answer.
pub fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> impl Future<Output = T> {
    let (answer, answered) = futures_channel::oneshot::channel();
    std::thread::spawn(move || {
        let _ = answer.send(work());
    });
    async move { answered.await.expect("the work's thread answers") }
}

#[cfg(test)]
mod tests {
    use super::{Failure, origin_of};

    #[test]
    fn takes_an_address_as_typed() {
        assert_eq!(origin_of("amana.example.org").as_deref(), Ok("https://amana.example.org"));
        assert_eq!(origin_of("ftp://example.org"), Err(Failure::InvalidAddress));
    }
}
