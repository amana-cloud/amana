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
    /// What is kept under `key`, none when nothing is, or why the store could not be read: what
    /// would be lost for nothing kept is not given up for a store that is locked.
    fn read(&self, key: &str) -> std::result::Result<Option<String>, String> {
        Ok(self.get(key))
    }
    /// Keeps `value` under `key`, or says why it could not.
    fn write(&self, key: &str, value: &str) -> std::result::Result<(), String> {
        self.set(key, value);
        Ok(())
    }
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

    fn read(&self, key: &str) -> std::result::Result<Option<String>, String> {
        let entry = keyring::Entry::new(SERVICE, key).map_err(|error| error.to_string())?;
        match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn write(&self, key: &str, value: &str) -> std::result::Result<(), String> {
        keyring::Entry::new(SERVICE, key).and_then(|entry| entry.set_password(value)).map_err(|error| error.to_string())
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
    /// `kept_at` is the address the app last opened on: the session kept
    /// there moves to the server's own, should the app have gone to its
    /// public address since.
    pub fn resume(instance: Instance, secrets: Box<dyn Secrets>, kept_at: &str) -> Result<Option<Self>> {
        let (token, kept_at) = match secrets.get(&instance.origin) {
            Some(token) => (token, instance.origin.clone()),
            None if kept_at != instance.origin => match secrets.get(kept_at) {
                Some(token) => (token, kept_at.to_owned()),
                None => return Ok(None),
            },
            None => return Ok(None),
        };
        match auth::check(&instance, &token) {
            Ok(()) => {
                if kept_at != instance.origin {
                    secrets.set(&instance.origin, &token);
                    secrets.forget(&kept_at);
                }
                Ok(Some(Self { instance, token, secrets }))
            }
            Err(Error::Unauthorized) => {
                secrets.forget(&kept_at);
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

#[cfg(test)]
mod tests {
    use super::Session;
    use super::memory::Memory;
    use crate::core::instance::{Instance, SignIn};

    /// A sync service whose sessions are all open (200) or all over (401).
    fn service(status: &'static str) -> Instance {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                while reader.read_line(&mut line).is_ok_and(|read| read > 2) {
                    line.clear();
                }
                let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
            }
        });
        Instance {
            origin,
            sign_in: Some(SignIn { path: "/api/auth".into(), password: true }),
            name: None,
            logo_url: None,
        }
    }

    #[test]
    fn moves_a_session_kept_at_the_address_the_app_left_for_the_public_one() {
        let instance = service("200 OK");
        let secrets = Memory::default();
        secrets.0.lock().unwrap().insert("http://127.0.0.1:8590".into(), "the-token".into());
        let session = Session::resume(instance.clone(), Box::new(secrets.clone()), "http://127.0.0.1:8590").unwrap();
        assert!(session.is_some());
        let kept = secrets.0.lock().unwrap().clone();
        assert_eq!(kept.get(&instance.origin).map(String::as_str), Some("the-token"));
        assert!(!kept.contains_key("http://127.0.0.1:8590"), "nothing left behind");
    }

    #[test]
    fn forgets_a_session_over_wherever_it_was_kept() {
        let instance = service("401 Unauthorized");
        let secrets = Memory::default();
        secrets.0.lock().unwrap().insert("http://127.0.0.1:8590".into(), "the-token".into());
        let session = Session::resume(instance.clone(), Box::new(secrets.clone()), "http://127.0.0.1:8590").unwrap();
        assert!(session.is_none());
        assert!(secrets.0.lock().unwrap().is_empty());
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

        let session =
            Session::resume(instance.clone(), Box::new(secrets.clone()), &instance.origin).unwrap().expect("a session");
        let timu = Timu::new(Server::new(&instance.origin));
        assert!(!session.call(|token| timu.me(token)).unwrap().is_empty());

        // Signed out: over at the server too, and forgotten here.
        session.sign_out();
        assert!(!secrets.0.lock().unwrap().contains_key(&instance.origin));
        assert!(session.call(|token| timu.me(token)).is_err());

        secrets.0.lock().unwrap().insert(instance.origin.clone(), "A".repeat(43));
        assert!(Session::resume(instance.clone(), Box::new(secrets.clone()), &instance.origin).unwrap().is_none());
        assert!(!secrets.0.lock().unwrap().contains_key(&instance.origin), "a session that is over is forgotten");
    }
}
