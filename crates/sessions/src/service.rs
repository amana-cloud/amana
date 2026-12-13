//! The sign-in, step by step: a browser is sent to the identity provider and comes back; the web
//! app gets a session; a native app, once the person allows it, claims its sign-in with its PKCE
//! verifier and gets a session token. A session is turned into the provider's access token for
//! every request, renewed by one request at a time when it is due; signing out ends it here and at
//! the provider.

use std::sync::Arc;
use std::time::{Duration, Instant};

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
/// How long the person has to allow a native app.
pub const CONSENT_TTL: i64 = 5 * 60;
/// How long a native app has to claim its sign-in once allowed.
pub const HANDOFF_TTL: i64 = 60;
/// How long a session lasts at most, renewed or not: then the person signs in again.
pub const SESSION_TTL: i64 = 90 * 24 * 60 * 60;
/// How long a request may hold a session's renewal: past it, another may take it over.
const RENEWAL_LEASE: i64 = 30;
/// How long a request waits for another to renew the session it needs.
const RENEWAL_WAIT: Duration = Duration::from_secs(25);
/// Sign-ins under way past which new ones are refused: pages that start sign-ins without end
/// cannot fill the database.
const MAX_SIGN_INS: i64 = 10_000;

// What each sealed value is for: one never opens as another.
const PENDING: &str = "amana sign-in";
const CONSENT: &str = "amana consent";
const GRANT: &str = "amana handoff";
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

/// A native app's sign-in, waiting for the person to allow the app.
#[derive(Serialize, Deserialize)]
struct Consent {
    redirect: String,
    state: String,
    challenge: String,
    grant: Grant,
}

/// Who signed in, and the provider's tokens: what a native app's session starts from.
#[derive(Serialize, Deserialize)]
struct Grant {
    subject: String,
    tokens: Tokens,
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

/// Where the browser goes once back from the provider, or once the person answered.
#[derive(Debug, PartialEq, Eq)]
pub enum Back {
    /// Signed in: the session cookie, then the page it left from.
    Web { handle: String, expires_at: i64, return_to: String },
    /// Back to the web app's page with why signing in did not work.
    WebFailed { return_to: String, error: String },
    /// A native app asks to sign in as this person: ask them, with this consent's secret.
    Consent { id: String, username: String },
    /// To the native app, with its code or why there is none.
    Native { location: String },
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

    /// Starts a sign-in for the browser of this sign-in cookie: where to send it.
    pub async fn begin(&self, browser: &str, client: Client, now: i64) -> Result<String, Refused> {
        let (state, verifier, nonce) = (random_secret(), random_secret(), random_secret());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
        let pending = serde_json::to_vec(&Pending { verifier, nonce: nonce.clone(), client }).expect("JSON");
        let sealed = self.sealer.seal(PENDING, &pending);
        let started = store::start_sign_in(
            &self.db,
            &digest(&state),
            &digest(browser),
            &sealed,
            now + SIGN_IN_TTL,
            now,
            MAX_SIGN_INS,
        )
        .await
        .map_err(unavailable)?;
        if !started {
            return Err(Refused::Busy);
        }
        Ok(self.provider.authorize_url(&state, &challenge, &nonce))
    }

    /// The browser is back from the provider.
    pub async fn finish(&self, browser: Option<&str>, back: Callback, now: i64) -> Back {
        let (Some(state), Some(browser)) = (back.state.as_deref(), browser) else {
            return Back::Lost("no sign-in started in this browser");
        };
        // Only the browser that started it may finish it: another one was sent here by someone
        // else, to sign it in as them (login CSRF). It does not spend the sign-in either.
        let (sealed, expires_at) = match store::take_sign_in(&self.db, &digest(state), &digest(browser)).await {
            Ok(Some(taken)) => taken,
            Ok(None) => return Back::Lost("no such sign-in in this browser, or it already ended"),
            Err(error) => return log(error, Back::Unavailable),
        };
        if expires_at < now {
            return Back::Lost("this sign-in took too long");
        }
        let Some(pending) = self.sealer.open(PENDING, &sealed).and_then(|p| serde_json::from_slice::<Pending>(&p).ok())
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
        let redeemed = match error {
            Some(error) => Err(plain_error(&error)),
            None => match self.redeem(&code, &pending.verifier, &pending.nonce, now).await {
                Ok(redeemed) => Ok(redeemed),
                Err(Refused::Invalid) => Err("access_denied".to_owned()),
                Err(_) => return Back::Unavailable,
            },
        };
        match (pending.client, redeemed) {
            (Client::Web { return_to }, Err(error)) => Back::WebFailed { return_to, error },
            (Client::Native { redirect, state, .. }, Err(error)) => {
                Back::Native { location: with_query(&redirect, &[("error", &error), ("state", &state)]) }
            }
            (Client::Web { return_to }, Ok((claims, tokens))) => {
                match self.start_session(&claims.subject, "web", &tokens, now).await {
                    Ok((handle, expires_at)) => Back::Web { handle, expires_at, return_to },
                    Err(_) => Back::Unavailable,
                }
            }
            // An app on this computer started it: it gets nothing until the person allows it.
            (Client::Native { redirect, state, challenge }, Ok((claims, tokens))) => {
                let username = claims.username.clone().unwrap_or_else(|| claims.subject.clone());
                let consent = Consent { redirect, state, challenge, grant: Grant { subject: claims.subject, tokens } };
                let id = random_secret();
                let sealed = self.sealer.seal(CONSENT, &serde_json::to_vec(&consent).expect("JSON"));
                match store::ask_consent(&self.db, &digest(&id), &digest(browser), &sealed, now + CONSENT_TTL).await {
                    Ok(()) => Back::Consent { id, username },
                    Err(error) => log(error, Back::Unavailable),
                }
            }
        }
    }

    /// The person allows the native app, or not.
    pub async fn answer(&self, browser: Option<&str>, consent: &str, allow: bool, now: i64) -> Back {
        let Some(browser) = browser else { return Back::Lost("no sign-in started in this browser") };
        let (sealed, expires_at) = match store::take_consent(&self.db, &digest(consent), &digest(browser)).await {
            Ok(Some(taken)) => taken,
            Ok(None) => return Back::Lost("no such request in this browser, or it was already answered"),
            Err(error) => return log(error, Back::Unavailable),
        };
        let Some(consent) =
            self.sealer.open(CONSENT, &sealed).and_then(|plain| serde_json::from_slice::<Consent>(&plain).ok())
        else {
            return Back::Lost("this request cannot be read");
        };
        if expires_at < now || !allow {
            // Nobody will use these tokens: the provider forgets them too.
            self.revoke(consent.grant.tokens);
            if expires_at < now {
                return Back::Lost("this request took too long");
            }
            let pairs = [("error", "access_denied"), ("state", consent.state.as_str())];
            return Back::Native { location: with_query(&consent.redirect, &pairs) };
        }
        let code = random_secret();
        let sealed = self.sealer.seal(GRANT, &serde_json::to_vec(&consent.grant).expect("JSON"));
        let handed = store::hand_off(
            &self.db,
            &digest(&code),
            &consent.redirect,
            &consent.challenge,
            &sealed,
            now + HANDOFF_TTL,
        )
        .await;
        match handed {
            Ok(()) => {
                Back::Native { location: with_query(&consent.redirect, &[("code", &code), ("state", &consent.state)]) }
            }
            Err(error) => log(error, Back::Unavailable),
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
        let grant = self
            .sealer
            .open(GRANT, &handoff.sealed)
            .and_then(|plain| serde_json::from_slice::<Grant>(&plain).ok())
            .ok_or(Refused::Invalid)?;
        self.start_session(&grant.subject, "native", &grant.tokens, now).await
    }

    /// Redeems the provider's code and checks its ID token.
    async fn redeem(&self, code: &str, verifier: &str, nonce: &str, now: i64) -> Result<(Claims, Tokens), Refused> {
        let (provider, id_tokens) = (self.provider.clone(), self.id_tokens.clone());
        let (code, verifier, nonce) = (code.to_owned(), verifier.to_owned(), nonce.to_owned());
        blocking(move || {
            let tokens = provider.redeem(&code, &verifier, now).map_err(refused)?;
            let id_token = tokens.id_token.as_deref().ok_or(Refused::Invalid)?;
            let claims = id_tokens.verify_id_token(id_token, &nonce, now.max(0) as u64).map_err(rejected)?;
            Ok((claims, tokens))
        })
        .await?
    }

    /// Opens a session: its handle and when it ends.
    async fn start_session(
        &self,
        subject: &str,
        kind: &str,
        tokens: &Tokens,
        now: i64,
    ) -> Result<(String, i64), Refused> {
        let handle = random_secret();
        let expires_at = now + SESSION_TTL;
        let new = store::NewSession {
            id: Uuid::new_v4(),
            handle: &digest(&handle),
            subject,
            kind,
            sealed: &self.seal_tokens(tokens),
            renew_at: tokens.renew_at,
            expires_at,
        };
        store::open_session(&self.db, new).await.map_err(unavailable)?;
        Ok((handle, expires_at))
    }

    /// The provider's access token for the session of this handle, renewed first when it is due.
    /// One request renews it; the others wait for it without holding a database connection.
    pub async fn resolve(&self, handle: &str, now: i64) -> Result<Signed, Refused> {
        let found = store::session_by_handle(&self.db, &digest(handle)).await.map_err(unavailable)?;
        let mut session = found.filter(|s| s.expires_at >= now).ok_or(Refused::Invalid)?;
        let deadline = Instant::now() + RENEWAL_WAIT;
        loop {
            if session.renew_at > now {
                return Ok(Signed { access_token: self.open_tokens(&session.sealed)?.access });
            }
            let free = session.renewing_until.is_none_or(|until| until < now);
            if free {
                let claimed = store::claim_renewal(&self.db, session.id, session.generation, now, now + RENEWAL_LEASE)
                    .await
                    .map_err(unavailable)?;
                if let Some(sealed) = claimed {
                    return self.renew(session.id, session.generation, &sealed, now).await;
                }
            }
            if Instant::now() > deadline {
                return Err(Refused::Unavailable);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            session = store::session_by_id(&self.db, session.id).await.map_err(unavailable)?.ok_or(Refused::Invalid)?;
        }
    }

    /// Renews the session's tokens, the renewal being this request's.
    async fn renew(&self, id: Uuid, generation: i64, sealed: &[u8], now: i64) -> Result<Signed, Refused> {
        let tokens = self.open_tokens(sealed)?;
        let provider = self.provider.clone();
        match blocking(move || provider.refresh(&tokens, now)).await? {
            Ok(renewed) => {
                let kept =
                    store::finish_renewal(&self.db, id, generation, &self.seal_tokens(&renewed), renewed.renew_at)
                        .await
                        .map_err(unavailable)?;
                if kept {
                    Ok(Signed { access_token: renewed.access })
                } else {
                    // Signed out while renewing: the new tokens are nobody's.
                    self.revoke(renewed);
                    Err(Refused::Invalid)
                }
            }
            // The provider ended it (revoked, expired, the person disabled): so does Amana.
            Err(failure) if failure.ends_the_grant() => {
                store::drop_session(&self.db, id).await.map_err(unavailable)?;
                Err(Refused::Invalid)
            }
            // The refresh token may be spent for tokens that never came back: sending it again
            // could get every token of the session revoked. The person signs in again.
            Err(Failure::Ambiguous(error)) => {
                eprintln!("sessions: a session ends, its renewal's answer was lost: {error}");
                store::drop_session(&self.db, id).await.map_err(unavailable)?;
                Err(Refused::Invalid)
            }
            // Not the session's fault: it stays, for another request to renew.
            Err(failure) => {
                eprintln!("sessions: {failure}");
                store::release_renewal(&self.db, id, generation).await.map_err(unavailable)?;
                Err(Refused::Unavailable)
            }
        }
    }

    /// Ends the session of this handle here, and asks the provider to revoke its refresh token.
    /// A renewal under way finds it gone, and revokes what it got.
    pub async fn sign_out(&self, handle: &str) -> Result<(), Refused> {
        if let Some(session) = store::close_session(&self.db, &digest(handle)).await.map_err(unavailable)? {
            self.revoke(self.open_tokens(&session.sealed)?);
        }
        Ok(())
    }

    /// Asks the provider to revoke these tokens' refresh token, in the background: done here
    /// whatever it answers, as nobody holds it anymore.
    fn revoke(&self, tokens: Tokens) {
        let Some(refresh) = tokens.refresh else { return };
        let provider = self.provider.clone();
        tokio::task::spawn_blocking(move || {
            if let Err(failure) = provider.revoke(&refresh) {
                eprintln!("sessions: could not revoke a refresh token at the provider: {failure}");
            }
        });
    }

    /// Forgets what expired, every few minutes.
    pub fn expire_regularly(self: &Arc<Self>, now: fn() -> i64) {
        let sessions = self.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_secs(300));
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
        failure => {
            eprintln!("sessions: {failure}");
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
