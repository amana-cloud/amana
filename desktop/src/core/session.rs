//! The signed-in session: the session token the server's sync service gave,
//! kept in the system's secret store between launches. The service renews the
//! provider's tokens behind it; the app has nothing to renew.

use super::auth;
use super::http::{Error, Result};
use super::instance::Instance;

/// Where the session token is kept, by server.
pub trait Secrets: Send + Sync {
    fn get(&self, origin: &str) -> Option<String>;
    fn set(&self, origin: &str, secret: &str);
    fn forget(&self, origin: &str);
}

/// The system's store: Keychain, Credential Manager or Secret Service.
pub struct Keyring;

const SERVICE: &str = "Amana";

impl Secrets for Keyring {
    fn get(&self, origin: &str) -> Option<String> {
        keyring::Entry::new(SERVICE, origin).ok()?.get_password().ok()
    }

    fn set(&self, origin: &str, secret: &str) {
        let stored = keyring::Entry::new(SERVICE, origin).and_then(|entry| entry.set_password(secret));
        if let Err(error) = stored {
            // The session still works; the person signs in again next launch.
            log::warn!("could not keep the session in the system's secret store: {error}");
        }
    }

    fn forget(&self, origin: &str) {
        if let Ok(entry) = keyring::Entry::new(SERVICE, origin) {
            let _ = entry.delete_credential();
        }
    }
}

pub struct Session {
    instance: Instance,
    token: String,
    secrets: Box<dyn Secrets>,
}

impl Session {
    /// The session kept from an earlier launch, if the service still has it
    /// open; none when there is none or it is over.
    pub fn resume(instance: Instance, secrets: Box<dyn Secrets>) -> Result<Option<Self>> {
        let Some(token) = secrets.get(&instance.origin) else { return Ok(None) };
        match auth::check(&instance, &token) {
            Ok(()) => Ok(Some(Self { instance, token, secrets })),
            Err(Error::Unauthorized) => {
                secrets.forget(&instance.origin);
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// Signs the person in through the system's browser.
    pub fn sign_in(
        instance: Instance,
        secrets: Box<dyn Secrets>,
        pages: auth::BrowserPages,
    ) -> std::result::Result<Self, auth::BrowserSignInFailed> {
        let token = auth::sign_in(&instance, webbrowser::open, pages)?;
        Ok(Self { instance, token, secrets })
    }

    /// Signs the person in with the username and password typed in the app.
    pub fn sign_in_with_password(
        instance: Instance,
        secrets: Box<dyn Secrets>,
        username: &str,
        password: &str,
    ) -> std::result::Result<Self, auth::PasswordRefused> {
        let token = auth::sign_in_with_password(&instance, username, password)?;
        Ok(Self { instance, token, secrets })
    }

    /// Keeps the session for the next launch: once the person took it, not
    /// for a sign-in they cancelled meanwhile.
    pub fn keep(&self) {
        self.secrets.set(&self.instance.origin, &self.token);
    }

    /// Forgets the session kept for this server, if it is this one: another
    /// may have been kept since.
    fn forget(&self) {
        if self.secrets.get(&self.instance.origin).as_deref() == Some(self.token.as_str()) {
            self.secrets.forget(&self.instance.origin);
        }
    }

    pub fn instance(&self) -> &Instance {
        &self.instance
    }

    /// Makes a call with the session token. `Unauthorized` means the session
    /// is over: it is forgotten, and the person must sign in again.
    pub fn call<T>(&self, call: impl Fn(&str) -> Result<T>) -> Result<T> {
        call(&self.token).inspect_err(|error| {
            if *error == Error::Unauthorized {
                self.forget();
            }
        })
    }

    /// Ends the session: forgotten on this device at once, then ended at the
    /// service, which revokes the provider's tokens.
    pub fn sign_out(&self) {
        self.forget();
        if let Err(error) = auth::sign_out(&self.instance, &self.token) {
            // Forgotten here all the same: nobody holds its token anymore.
            log::warn!("could not end the session at the server: {error}");
        }
    }
}

#[cfg(test)]
pub(crate) mod memory {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use super::Secrets;

    /// Secrets kept in memory, shared with the test that made them.
    #[derive(Clone, Default)]
    pub struct Memory(pub Arc<Mutex<HashMap<String, String>>>);

    impl Secrets for Memory {
        fn get(&self, origin: &str) -> Option<String> {
            self.0.lock().unwrap().get(origin).cloned()
        }
        fn set(&self, origin: &str, secret: &str) {
            self.0.lock().unwrap().insert(origin.into(), secret.into());
        }
        fn forget(&self, origin: &str) {
            self.0.lock().unwrap().remove(origin);
        }
    }
}

/// Against the development stack: `cargo test -- --ignored`.
#[cfg(test)]
mod stack {
    use super::Session;
    use super::memory::Memory;
    use crate::core::auth::{self, PasswordRefused};
    use crate::core::http::Server;
    use crate::core::instance::Instance;
    use crate::core::timu::Timu;

    #[test]
    #[ignore = "needs the development stack"]
    fn signs_in_with_a_password_and_keeps_the_session() {
        let instance = Instance::discover("http://127.0.0.1:5317").unwrap();
        let secrets = Memory::default();
        let refused = Session::sign_in_with_password(instance.clone(), Box::new(secrets.clone()), "camille", "wrong");
        assert_eq!(refused.err(), Some(PasswordRefused::WrongCredentials));
        assert!(secrets.0.lock().unwrap().is_empty());

        let session =
            Session::sign_in_with_password(instance.clone(), Box::new(secrets.clone()), "camille", "amana-dev")
                .unwrap();
        assert!(secrets.0.lock().unwrap().is_empty(), "kept only once taken");
        session.keep();
        let timu = Timu::new(Server::new(&instance.origin));
        assert!(!session.call(|token| timu.me(token)).unwrap().is_empty());
        assert!(secrets.0.lock().unwrap().contains_key(&instance.origin), "kept for the next launch");
    }

    #[test]
    #[ignore = "needs the development stack"]
    fn resumes_a_kept_session_and_forgets_one_that_is_over() {
        let instance = Instance::discover("http://127.0.0.1:5317").unwrap();
        let secrets = Memory::default();
        let token = auth::sign_in_with_password(&instance, "camille", "amana-dev").expect("camille signs in");
        secrets.0.lock().unwrap().insert(instance.origin.clone(), token);

        let session = Session::resume(instance.clone(), Box::new(secrets.clone())).unwrap().expect("a session");
        let timu = Timu::new(Server::new(&instance.origin));
        assert!(!session.call(|token| timu.me(token)).unwrap().is_empty());

        // Signed out: over at the server too, and forgotten here.
        session.sign_out();
        assert!(!secrets.0.lock().unwrap().contains_key(&instance.origin));
        assert!(session.call(|token| timu.me(token)).is_err());

        secrets.0.lock().unwrap().insert(instance.origin.clone(), "A".repeat(43));
        assert!(Session::resume(instance.clone(), Box::new(secrets.clone())).unwrap().is_none());
        assert!(!secrets.0.lock().unwrap().contains_key(&instance.origin), "a session that is over is forgotten");
    }
}
