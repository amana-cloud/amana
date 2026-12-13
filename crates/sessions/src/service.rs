//! The sign-in, step by step: a browser is sent to the identity provider, comes back, and gets a
//! session; a native app claims its sign-in with its PKCE verifier and gets a session token; a
//! session is turned into the provider's access token for every request, renewed when it is about
//! to expire; signing out ends it here and at the provider.

use std::sync::Arc;

use amana_identity::auth::{Claims, Rejection, Verifier};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use uuid::Uuid;

use crate::provider::{Failure, Provider, Tokens};
use crate::rules;
use crate::seal::{Sealer, digest, random_secret};
use crate::store;

/// How long a sign-in may stay at the provider.
pub const SIGN_IN_TTL: i64 = 10 * 60;
/// How long a native app has to claim its sign-in once back.
pub const HANDOFF_TTL: i64 = 60;
/// How long a session lasts at most, renewed or not: then the person signs in again.
pub const SESSION_TTL: i64 = 90 * 24 * 60 * 60;
/// An access token this close to expiring is renewed before it is used.
const RENEW_MARGIN: i64 = 60;
/// Sign-ins under way past which new ones are refused: pages that start sign-ins without end
/// cannot fill the database.
const MAX_SIGN_INS: i64 = 10_000;

// What each sealed value is for: one never opens as another.
const PENDING: &str = "amana sign-in";
const REDEMPTION: &str = "amana handoff";
const TOKENS: &str = "amana session";

/// Who is signing in, and where they go back.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Client {
    /// The web app, back to one of its pages.
    Web { return_to: String },
    /// A native app, back to its loopback redirect with its own state, claiming the sign-in
    /// with the verifier of its challenge.
    Native { redirect: String, state: String, challenge: String },
}

#[derive(Serialize, Deserialize)]
struct Pending {
    verifier: String,
    nonce: String,
    client: Client,
}

#[derive(Serialize, Deserialize)]
struct Redemption {
    code: String,
    verifier: String,
    nonce: String,
}

/// What the provider sent the browser back with.
#[derive(Debug, Default, Deserialize)]
pub struct Callback {
    pub state: Option<String>,
    pub code: Option<String>,
    pub error: Option<String>,
    /// The issuer, which providers following RFC 9207 send: it must be ours.
    pub iss: Option<String>,
}

/// Where the browser goes once back from the provider.
#[derive(Debug, PartialEq, Eq)]
pub enum Back {
    /// Signed in: the session cookie, then the page it left from.
    Web { handle: String, expires_at: i64, return_to: String },
    /// To the native app, with its code or why there is none.
    Native { location: String },
    /// Back to the web app's page with why signing in did not work.
    WebFailed { return_to: String, error: String },
    /// Not a sign-in this browser started, or one that expired: nowhere to send it.
    Lost(&'static str),
    /// The provider or the database did not answer.
    Unavailable,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The code, verifier or session is not good: sign in again.
    Invalid,
    /// Too many sign-ins under way.
    Busy,
    /// The provider or the database did not answer: try again.
    Unavailable,
}

/// A request's session, as the API needs it.
#[derive(Debug, PartialEq, Eq)]
pub struct Signed {
    pub access_token: String,
}

pub struct Sessions {
    db: PgPool,
    sealer: Sealer,
    provider: Arc<Provider>,
    /// Checks the ID tokens the provider issues to this service.
    id_tokens: Arc<Verifier>,
}

impl Sessions {
    pub fn new(db: PgPool, sealer: Sealer, provider: Provider, id_tokens: Verifier) -> Self {
        Self { db, sealer, provider: Arc::new(provider), id_tokens: Arc::new(id_tokens) }
    }

    pub fn provider(&self) -> &Provider {
        &self.provider
    }

    /// Starts a sign-in for this browser (its sign-in cookie, if it has one): where to send it,
    /// and the cookie to set when it had none.
    pub async fn begin(
        &self,
        browser: Option<&str>,
        client: Client,
        now: i64,
    ) -> Result<(String, Option<String>), Refused> {
        if store::sign_ins_under_way(&self.db).await.map_err(unavailable)? >= MAX_SIGN_INS {
            return Err(Refused::Busy);
        }
        let new_browser = browser.filter(|b| b.len() == 43).is_none().then(random_secret);
        let browser = new_browser.as_deref().or(browser).expect("a browser secret");
        let (state, verifier, nonce) = (random_secret(), random_secret(), random_secret());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
        let pending = serde_json::to_vec(&Pending { verifier, nonce: nonce.clone(), client }).expect("JSON");
        let sealed = self.sealer.seal(PENDING, &pending);
        store::start_sign_in(&self.db, &digest(&state), &digest(browser), &sealed, now + SIGN_IN_TTL)
            .await
            .map_err(unavailable)?;
        Ok((self.provider.authorize_url(&state, &challenge, &nonce), new_browser))
    }

    /// The browser is back from the provider.
    pub async fn finish(&self, browser: Option<&str>, back: Callback, now: i64) -> Back {
        let Some(state) = back.state.as_deref() else { return Back::Lost("no state") };
        let taken = match store::take_sign_in(&self.db, &digest(state)).await {
            Ok(Some(taken)) => taken,
            Ok(None) => return Back::Lost("no such sign-in, or it already ended"),
            Err(error) => return log(error, Back::Unavailable),
        };
        // Only the browser that started it may finish it: another one was sent here by someone
        // else, to sign it in as them (login CSRF).
        if browser.is_none_or(|browser| digest(browser) != taken.browser_digest) {
            return Back::Lost("this sign-in was started by another browser");
        }
        if taken.expires_at < now {
            return Back::Lost("this sign-in took too long");
        }
        let Some(pending) =
            self.sealer.open(PENDING, &taken.sealed).and_then(|plain| serde_json::from_slice::<Pending>(&plain).ok())
        else {
            return Back::Lost("this sign-in cannot be read");
        };
        let error = match (&back.iss, &back.error, &back.code) {
            (Some(iss), _, _) if iss != self.provider.issuer() => Some("invalid_request".to_owned()),
            (_, Some(error), _) => Some(error.clone()),
            (_, None, None) => Some("invalid_request".to_owned()),
            _ => None,
        };
        let code = back.code.unwrap_or_default();
        match (pending.client, error) {
            (Client::Web { return_to }, Some(error)) => Back::WebFailed { return_to, error: plain_error(&error) },
            (Client::Native { redirect, state, .. }, Some(error)) => {
                Back::Native { location: with_query(&redirect, &[("error", &plain_error(&error)), ("state", &state)]) }
            }
            (Client::Web { return_to }, None) => {
                match self.open(&code, &pending.verifier, &pending.nonce, "web", now).await {
                    Ok((handle, expires_at)) => Back::Web { handle, expires_at, return_to },
                    Err(Refused::Invalid) => Back::WebFailed { return_to, error: "access_denied".into() },
                    Err(_) => Back::Unavailable,
                }
            }
            (Client::Native { redirect, state, challenge }, None) => {
                // The provider's code is redeemed only when the app claims it: a sign-in the app
                // never claims leaves no tokens behind.
                let handoff = random_secret();
                let redemption = Redemption { code, verifier: pending.verifier, nonce: pending.nonce };
                let sealed = self.sealer.seal(REDEMPTION, &serde_json::to_vec(&redemption).expect("JSON"));
                match store::hand_off(&self.db, &digest(&handoff), &redirect, &challenge, &sealed, now + HANDOFF_TTL)
                    .await
                {
                    Ok(()) => {
                        Back::Native { location: with_query(&redirect, &[("code", &handoff), ("state", &state)]) }
                    }
                    Err(error) => log(error, Back::Unavailable),
                }
            }
        }
    }

    /// A native app claims its sign-in: the session token, given once, to the app that proves
    /// it started the sign-in.
    pub async fn claim(&self, code: &str, verifier: &str, redirect: &str, now: i64) -> Result<(String, i64), Refused> {
        let code = digest(code);
        let mut tx = self.db.begin().await.map_err(unavailable)?;
        let Some(handoff) = store::lock_handoff(&mut tx, &code).await.map_err(unavailable)? else {
            return Err(Refused::Invalid);
        };
        if handoff.expires_at < now {
            store::drop_handoff(&mut tx, &code).await.map_err(unavailable)?;
            tx.commit().await.map_err(unavailable)?;
            return Err(Refused::Invalid);
        }
        // A wrong verifier or redirect leaves the handoff where it is: the app that started the
        // sign-in can still claim it.
        if handoff.redirect != redirect || !rules::answers(verifier, &handoff.challenge) {
            return Err(Refused::Invalid);
        }
        store::drop_handoff(&mut tx, &code).await.map_err(unavailable)?;
        tx.commit().await.map_err(unavailable)?;
        let redemption = self
            .sealer
            .open(REDEMPTION, &handoff.sealed)
            .and_then(|plain| serde_json::from_slice::<Redemption>(&plain).ok())
            .ok_or(Refused::Invalid)?;
        self.open(&redemption.code, &redemption.verifier, &redemption.nonce, "native", now).await
    }

    /// Redeems the provider's code and opens a session: its handle and when it ends.
    async fn open(
        &self,
        code: &str,
        verifier: &str,
        nonce: &str,
        kind: &str,
        now: i64,
    ) -> Result<(String, i64), Refused> {
        let (provider, id_tokens) = (self.provider.clone(), self.id_tokens.clone());
        let (code, verifier, nonce) = (code.to_owned(), verifier.to_owned(), nonce.to_owned());
        let checked = blocking(move || {
            let tokens = provider.redeem(&code, &verifier, now as u64).map_err(refused)?;
            let id_token = tokens.id_token.as_deref().ok_or(Refused::Invalid)?;
            let claims = id_tokens.verify_id_token(id_token, &nonce, now as u64).map_err(rejected)?;
            Ok((tokens, claims))
        })
        .await??;
        let (tokens, Claims { subject, .. }) = checked;
        let handle = random_secret();
        let expires_at = now + SESSION_TTL;
        store::open_session(
            &self.db,
            store::NewSession {
                id: Uuid::new_v4(),
                handle: &digest(&handle),
                subject: &subject,
                kind,
                sealed: &self.seal_tokens(&tokens),
                access_expires_at: tokens.access_expires_at as i64,
                expires_at,
            },
        )
        .await
        .map_err(unavailable)?;
        Ok((handle, expires_at))
    }

    /// The provider's access token for the session of this handle, renewed first when it is
    /// about to expire.
    pub async fn resolve(&self, handle: &str, now: i64) -> Result<Signed, Refused> {
        let found = store::session_by_handle(&self.db, &digest(handle)).await.map_err(unavailable)?;
        let session = found.filter(|s| s.expires_at >= now).ok_or(Refused::Invalid)?;
        if session.access_expires_at - RENEW_MARGIN > now {
            return Ok(Signed { access_token: self.open_tokens(&session.sealed)?.access });
        }
        // Renewed by one request at a time: the others wait here, then find it renewed.
        let mut tx = self.db.begin().await.map_err(unavailable)?;
        let session = store::lock_session(&mut tx, session.id).await.map_err(unavailable)?.ok_or(Refused::Invalid)?;
        let tokens = self.open_tokens(&session.sealed)?;
        if session.access_expires_at - RENEW_MARGIN > now {
            return Ok(Signed { access_token: tokens.access });
        }
        let refresh = tokens.refresh.ok_or(Refused::Invalid)?;
        let provider = self.provider.clone();
        match blocking(move || provider.refresh(&refresh, now as u64)).await? {
            Ok(renewed) => {
                let sealed = self.seal_tokens(&renewed);
                store::renew_session(&mut tx, session.id, &sealed, renewed.access_expires_at as i64)
                    .await
                    .map_err(unavailable)?;
                tx.commit().await.map_err(unavailable)?;
                Ok(Signed { access_token: renewed.access })
            }
            // The provider ended it (revoked, expired, the person disabled): so does Amana.
            Err(Failure::Refused(_)) => {
                store::drop_session(&mut tx, session.id).await.map_err(unavailable)?;
                tx.commit().await.map_err(unavailable)?;
                Err(Refused::Invalid)
            }
            Err(Failure::Unavailable(error)) => {
                eprintln!("sessions: {error}");
                Err(Refused::Unavailable)
            }
        }
    }

    /// Ends the session of this handle here, then at the provider. Its ID token, to end the
    /// browser's session at the provider too.
    pub async fn sign_out(&self, handle: &str) -> Result<Option<String>, Refused> {
        let Some(session) = store::close_session(&self.db, &digest(handle)).await.map_err(unavailable)? else {
            return Ok(None);
        };
        let tokens = self.open_tokens(&session.sealed)?;
        if let Some(refresh) = tokens.refresh {
            let provider = self.provider.clone();
            // Ended here whatever the provider says: it only keeps a token nobody holds anymore.
            match blocking(move || provider.revoke(&refresh)).await {
                Ok(Ok(())) => {}
                Ok(Err(failure)) => eprintln!("sessions: could not revoke a session's refresh token: {failure}"),
                Err(_) => eprintln!("sessions: could not revoke a session's refresh token"),
            }
        }
        Ok(tokens.id_token)
    }

    /// Forgets what expired, every few minutes.
    pub fn expire_regularly(self: &Arc<Self>, now: fn() -> i64) {
        let sessions = self.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(std::time::Duration::from_secs(300));
            loop {
                every.tick().await;
                if let Err(error) = store::expire(&sessions.db, now()).await {
                    eprintln!("sessions: could not forget expired sign-ins: {error}");
                }
            }
        });
    }

    fn seal_tokens(&self, tokens: &Tokens) -> Vec<u8> {
        self.sealer.seal(TOKENS, &serde_json::to_vec(tokens).expect("JSON"))
    }

    fn open_tokens(&self, sealed: &[u8]) -> Result<Tokens, Refused> {
        // Sealed under another key (SESSION_KEY changed): the session is lost, not broken.
        self.sealer.open(TOKENS, sealed).and_then(|plain| serde_json::from_slice(&plain).ok()).ok_or(Refused::Invalid)
    }
}

/// An error code fit for a URL the app reads: the provider's, if it is one of OAuth's.
fn plain_error(error: &str) -> String {
    if !error.is_empty() && error.len() <= 64 && error.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
        error.to_owned()
    } else {
        "server_error".to_owned()
    }
}

fn with_query(base: &str, pairs: &[(&str, &str)]) -> String {
    let mut url = url::Url::parse(base).expect("a redirect checked by the rules");
    url.query_pairs_mut().extend_pairs(pairs);
    url.into()
}

/// Runs a call to the provider on a thread of its own.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, Refused> {
    tokio::task::spawn_blocking(work).await.map_err(|_| Refused::Unavailable)
}

fn refused(failure: Failure) -> Refused {
    match failure {
        Failure::Refused(_) => Refused::Invalid,
        Failure::Unavailable(error) => {
            eprintln!("sessions: {error}");
            Refused::Unavailable
        }
    }
}

fn rejected(rejection: Rejection) -> Refused {
    match rejection {
        Rejection::Invalid(why) => {
            eprintln!("sessions: the provider's ID token was refused: {why}");
            Refused::Invalid
        }
        Rejection::Unavailable(error) => {
            eprintln!("sessions: {error}");
            Refused::Unavailable
        }
    }
}

fn unavailable(error: sqlx::Error) -> Refused {
    log(error, Refused::Unavailable)
}

fn log<T>(error: sqlx::Error, answer: T) -> T {
    eprintln!("sessions: database: {error}");
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_on_oauth_error_codes_only() {
        assert_eq!(plain_error("access_denied"), "access_denied");
        assert_eq!(plain_error("<script>"), "server_error");
        assert_eq!(plain_error(""), "server_error");
    }

    #[test]
    fn sends_a_native_app_its_code_and_state_in_the_query() {
        assert_eq!(
            with_query("http://127.0.0.1:5000/", &[("code", "c d"), ("state", "s&t")]),
            "http://127.0.0.1:5000/?code=c+d&state=s%26t"
        );
    }
}
