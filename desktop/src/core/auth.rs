//! Signing in, through the Amana server's sync service alone: it signs the
//! person in at their identity provider and gives the app a session token,
//! which the app sends as its bearer token. The app never holds the
//! provider's tokens, nor knows the provider.
//!
//! Two ways: the username and password typed in the app, which the service
//! checks with the provider; or the provider's page in the system's browser,
//! back to the app on a loopback port (RFC 8252) with a code the app claims
//! with its PKCE verifier (RFC 7636). The service asks the person, on a page
//! of its own, whether this app may sign in to their account.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::http::{Error, Result, Server};
use super::instance::Instance;

/// How long the person has to sign in, once the browser is open.
const SIGN_IN_TIME: Duration = Duration::from_secs(300);

/// What the service gives once signed in: the session token.
#[derive(Deserialize)]
struct Granted {
    access_token: String,
}

/// The service's refusal, as OAuth words it (RFC 6749, 5.2).
#[derive(Debug, Default, Deserialize)]
struct Refusal {
    #[serde(skip)]
    status: u16,
    #[serde(default)]
    error: String,
}

/// The routes signing people in, on a server that offers them.
fn routes(instance: &Instance) -> Result<Server> {
    instance.sign_in_server().ok_or_else(|| Error::Decode("this server does not sign people in yet".into()))
}

/// A secret for the flow: a PKCE verifier, or the state.
fn random() -> String {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).expect("the system's randomness");
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The PKCE challenge of a verifier, by S256.
fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Why signing in through the browser did not work.
#[derive(Debug, PartialEq, Eq)]
pub enum BrowserSignInFailed {
    /// The system's browser could not be opened.
    NoBrowser(String),
    /// The person did not come back from the browser in time.
    TooLong,
    /// The provider refused, or the person declined, with OAuth's error code.
    Refused(String),
    /// The server could not be reached, or did not answer as it should.
    Failed(Error),
}

impl From<Error> for BrowserSignInFailed {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// What the browser shows once back on the loopback port, in the app's
/// language: the person reads it there, then returns to the app.
#[derive(Clone, Copy, Debug)]
pub struct BrowserPages {
    pub signed_in: &'static str,
    pub failed: &'static str,
}

/// Signs the person in through the browser: `open` is given the address to
/// show them. Blocks until they come back, or for five minutes at most.
/// Returns the session token.
pub fn sign_in(
    instance: &Instance,
    open: impl FnOnce(&str) -> std::io::Result<()>,
    pages: BrowserPages,
) -> std::result::Result<String, BrowserSignInFailed> {
    let routes = routes(instance)?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|error| Error::Network(error.to_string()))?;
    let port = listener.local_addr().map_err(|error| Error::Network(error.to_string()))?.port();
    let redirect = format!("http://127.0.0.1:{port}/");
    let (verifier, state) = (random(), random());

    let mut address = url::Url::parse(&routes.url("/authorize")).map_err(|error| Error::Decode(error.to_string()))?;
    address
        .query_pairs_mut()
        .append_pair("redirect_uri", &redirect)
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge(&verifier))
        .append_pair("code_challenge_method", "S256");
    open(address.as_str()).map_err(|error| BrowserSignInFailed::NoBrowser(error.to_string()))?;

    let code = wait_for_code(&listener, &state, Instant::now() + SIGN_IN_TIME, pages)?;
    let claimed = token_request(
        &routes,
        "/token",
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("code_verifier", &verifier),
            ("redirect_uri", &redirect),
        ],
    )?;
    claimed.map_err(|refusal| BrowserSignInFailed::Refused(refusal.error))
}

/// Why signing in with a password did not work.
#[derive(Debug, PartialEq, Eq)]
pub enum PasswordRefused {
    /// The server takes no passwords: the person signs in in the browser.
    ProviderNeedsBrowser,
    /// The account has something to do first, such as changing a temporary
    /// password: the provider's pages handle it, in the browser.
    AccountNeedsBrowser,
    /// A wrong username or password, or an account that may not sign in.
    WrongCredentials,
    /// Too many attempts from here: wait a minute.
    TooManyAttempts,
    /// The service refused for another reason.
    Refused,
    /// The server could not be reached, or did not answer as it should.
    Failed(Error),
}

impl From<Error> for PasswordRefused {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// Signs the person in with the username and password typed in the app,
/// without leaving it. Returns the session token.
pub fn sign_in_with_password(
    instance: &Instance,
    username: &str,
    password: &str,
) -> std::result::Result<String, PasswordRefused> {
    if !instance.sign_in.as_ref().is_some_and(|it| it.password) {
        return Err(PasswordRefused::ProviderNeedsBrowser);
    }
    let routes = routes(instance)?;
    let fields = [("username", username), ("password", password), ("app", "desktop")];
    token_request(&routes, "/password", &fields)?.map_err(|refusal| refusal.of_password())
}

impl Refusal {
    /// What a refused password means for the person.
    fn of_password(&self) -> PasswordRefused {
        match (self.status, self.error.as_str()) {
            (_, "invalid_grant") => PasswordRefused::WrongCredentials,
            (_, "interaction_required") => PasswordRefused::AccountNeedsBrowser,
            (_, "unsupported_grant_type") => PasswordRefused::ProviderNeedsBrowser,
            (429, _) | (_, "slow_down") => PasswordRefused::TooManyAttempts,
            (503, _) => PasswordRefused::Failed(Error::Status(503)),
            _ => PasswordRefused::Refused,
        }
    }
}

/// Whether the session of this token is still open, as the service says:
/// `Unauthorized` when it is over.
pub fn check(instance: &Instance, session: &str) -> Result<()> {
    routes(instance)?.get::<serde_json::Value>("/session", Some(session)).map(drop)
}

/// Ends the session at the service, which revokes the provider's tokens.
pub fn sign_out(instance: &Instance, session: &str) -> Result<()> {
    routes(instance)?.post_empty("/logout", session, &serde_json::json!({}))
}

/// A form sent to one of the service's token routes: the session token, or
/// the service's refusal.
fn token_request(routes: &Server, path: &str, fields: &[(&str, &str)]) -> Result<std::result::Result<String, Refusal>> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(30)))
        // Not followed: a redirect could take the password elsewhere.
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .new_agent();
    let mut response = agent
        .post(routes.url(path))
        .send_form(fields.iter().copied())
        .map_err(|error| Error::Network(error.to_string()))?;
    match response.status().as_u16() {
        200..=299 => {
            let granted: Granted = response.body_mut().read_json().map_err(|error| Error::Decode(error.to_string()))?;
            if granted.access_token.is_empty() {
                return Err(Error::Decode("the server gave an empty session token".into()));
            }
            Ok(Ok(granted.access_token))
        }
        status @ (400 | 401 | 429) => {
            let refusal: Refusal = response.body_mut().read_json().unwrap_or_default();
            Ok(Err(Refusal { status, ..refusal }))
        }
        status => Err(Error::Status(status)),
    }
}

/// Waits for the browser to come back to the loopback port with the code,
/// answers it with a page saying so, and returns the code.
fn wait_for_code(
    listener: &TcpListener,
    state: &str,
    deadline: Instant,
    pages: BrowserPages,
) -> std::result::Result<String, BrowserSignInFailed> {
    listener.set_nonblocking(true).map_err(|error| Error::Network(error.to_string()))?;
    loop {
        if Instant::now() > deadline {
            return Err(BrowserSignInFailed::TooLong);
        }
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(error) => return Err(Error::Network(error.to_string()).into()),
        };
        let _ = stream.set_nonblocking(false);
        let Some(target) = request_target(&stream, (Instant::now() + REQUEST_TIME).min(deadline)) else { continue };
        // Browsers also ask for /favicon.ico and the like: only the redirect counts.
        let Some(outcome) = callback(&target, state) else {
            let _ = answer(&mut stream, "404 Not Found", "");
            continue;
        };
        // Not this sign-in's answer (another program's, or forged): it ends nothing.
        if outcome.as_ref().is_err_and(|failed| matches!(failed, BrowserSignInFailed::Failed(_))) {
            let _ = answer(&mut stream, "400 Bad Request", "");
            continue;
        }
        let page = match &outcome {
            Ok(_) => pages.signed_in,
            Err(_) => pages.failed,
        };
        let _ = answer(&mut stream, "200 OK", page);
        return outcome;
    }
}

/// The longest a request to the loopback port may take to send its first
/// line, and the longest that line may be.
const REQUEST_TIME: Duration = Duration::from_secs(5);
const REQUEST_LINE: usize = 8 * 1024;

/// The path and query of an HTTP request's first line, read by `deadline` at
/// the latest; none for a request too slow, too long or not a GET.
fn request_target(stream: &TcpStream, deadline: Instant) -> Option<String> {
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    loop {
        let left = deadline.checked_duration_since(Instant::now()).filter(|left| !left.is_zero())?;
        stream.set_read_timeout(Some(left)).ok()?;
        let available = reader.fill_buf().ok()?;
        if available.is_empty() {
            return None;
        }
        let (taken, ended) = match available.iter().position(|&byte| byte == b'\n') {
            Some(end) => (end + 1, true),
            None => (available.len(), false),
        };
        line.extend_from_slice(&available[..taken]);
        reader.consume(taken);
        if line.len() > REQUEST_LINE {
            return None;
        }
        if ended {
            break;
        }
    }
    let line = String::from_utf8(line).ok()?;
    let mut parts = line.split_whitespace();
    (parts.next()? == "GET").then_some(())?;
    parts.next().map(str::to_owned)
}

/// What a request to the loopback port says: none when it is not the
/// redirect, else the code or why there is none.
fn callback(target: &str, state: &str) -> Option<std::result::Result<String, BrowserSignInFailed>> {
    let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != "/" {
        return None;
    }
    let field = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    if field("state").as_deref() != Some(state) {
        // Not this sign-in's answer: someone else's, or forged.
        return Some(Err(Error::Decode("the provider's answer is not for this sign-in".into()).into()));
    }
    Some(match (field("code"), field("error")) {
        (Some(code), None) => Ok(code),
        (_, Some(error)) => Err(BrowserSignInFailed::Refused(error)),
        (None, None) => Err(Error::Decode("the provider gave no code".into()).into()),
    })
}

fn answer(stream: &mut TcpStream, status: &str, text: &str) -> std::io::Result<()> {
    let body = format!("<!doctype html><meta charset=utf-8><title>Amana</title><p>{text}</p>");
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::{Duration, Instant};

    use super::{
        BrowserPages, BrowserSignInFailed, Error, PasswordRefused, Refusal, callback, challenge, random, wait_for_code,
    };

    const PAGES: BrowserPages = BrowserPages { signed_in: "Signed in.", failed: "Not signed in." };

    fn refusal(status: u16, error: &str) -> PasswordRefused {
        Refusal { status, error: error.into() }.of_password()
    }

    #[test]
    fn tells_why_a_password_was_refused() {
        assert_eq!(refusal(400, "invalid_grant"), PasswordRefused::WrongCredentials);
        assert_eq!(refusal(400, "interaction_required"), PasswordRefused::AccountNeedsBrowser);
        assert_eq!(refusal(400, "unsupported_grant_type"), PasswordRefused::ProviderNeedsBrowser);
        assert_eq!(refusal(429, "slow_down"), PasswordRefused::TooManyAttempts);
        assert_eq!(refusal(400, "invalid_request"), PasswordRefused::Refused);
        assert_eq!(refusal(400, ""), PasswordRefused::Refused);
    }

    #[test]
    fn derives_the_challenge_as_rfc_7636_shows() {
        // RFC 7636, appendix B.
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn makes_secrets_long_enough_and_never_twice() {
        let (one, two) = (random(), random());
        // 32 bytes: 43 characters, within PKCE's 43 to 128.
        assert_eq!(one.len(), 43);
        assert_ne!(one, two);
    }

    #[test]
    fn takes_the_code_only_with_this_sign_in_s_state() {
        assert_eq!(callback("/?code=abc&state=s1", "s1"), Some(Ok("abc".into())));
        let forged = |outcome| matches!(outcome, Some(Err(BrowserSignInFailed::Failed(Error::Decode(_)))));
        assert!(forged(callback("/?code=abc&state=other", "s1")));
        assert!(forged(callback("/?code=abc", "s1")));
        assert_eq!(
            callback("/?error=access_denied&state=s1", "s1"),
            Some(Err(BrowserSignInFailed::Refused("access_denied".into())))
        );
        assert_eq!(callback("/favicon.ico", "s1"), None);
    }

    #[test]
    fn waits_for_the_browser_on_the_loopback_port() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let browser = std::thread::spawn(move || {
            let visit = |target: &str| {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
                write!(stream, "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
                let mut page = String::new();
                stream.read_to_string(&mut page).unwrap();
                page
            };
            // A line without end, too long to be a request: dropped.
            let mut endless = TcpStream::connect(("127.0.0.1", port)).unwrap();
            let _ = endless.write_all(&vec![b'a'; 9 * 1024]);
            (visit("/favicon.ico"), visit("/?state=forged&code=other"), visit("/?state=s1&code=the-code"))
        });
        let code = wait_for_code(&listener, "s1", Instant::now() + Duration::from_secs(10), PAGES);
        let (favicon, forged, page) = browser.join().unwrap();
        assert_eq!(code, Ok("the-code".into()));
        assert!(favicon.starts_with("HTTP/1.1 404"));
        // Another sign-in's answer ends nothing: the real one still comes.
        assert!(forged.starts_with("HTTP/1.1 400"));
        assert!(page.starts_with("HTTP/1.1 200") && page.contains("Signed in."));
    }

    #[test]
    fn gives_up_after_the_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let result = wait_for_code(&listener, "s1", Instant::now() + Duration::from_millis(200), PAGES);
        assert_eq!(result, Err(BrowserSignInFailed::TooLong));
    }
}
