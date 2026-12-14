//! The person's account on their Amana server, as the app's screens see it:
//! signing in, the session kept between launches, signing out. Calls block,
//! so screens make them off the interface's thread, through `off_thread`.

use std::future::Future;
use std::sync::Arc;

use amana_desktop::core::auth::{BrowserPages, BrowserSignInFailed, PasswordRefused};
use amana_desktop::core::http::Error;
use amana_desktop::core::instance::{self, Instance};
use amana_desktop::core::server::{LastServer, Servers};
use amana_desktop::core::session::{Keyring, Session};

use super::chat::{self, Chat};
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

/// A signed-in person: on which server, with which session.
#[derive(Clone)]
pub struct Signed {
    pub origin: String,
    /// None in tests, which sign in without a server.
    session: Option<Arc<Session>>,
    /// Timu, with this session.
    pub chat: Arc<dyn Chat>,
    /// Its changes, heard once for whoever listens.
    pub changes: Hub,
}

impl Signed {
    #[cfg(test)]
    pub fn without_session(origin: &str, chat: Arc<dyn Chat>) -> Self {
        Self { origin: origin.to_owned(), session: None, changes: Hub::new(chat.clone()), chat }
    }

    /// Keeps the session for the next launch.
    fn keep(&self) {
        if let Some(session) = &self.session {
            session.keep();
        }
    }

    /// Ends the session, here and at the server. Blocks.
    pub fn sign_out(&self) {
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
                self.signed(session)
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
        let chat: Arc<dyn Chat> = Arc::new(chat::Live::new(session.clone()));
        Signed {
            origin: session.instance().origin.clone(),
            session: Some(session),
            changes: Hub::new(chat.clone()),
            chat,
        }
    }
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
