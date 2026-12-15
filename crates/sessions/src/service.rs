//! The sign-in, step by step, the same for every app: the browser is sent to the identity provider
//! and comes back here; the app is sent back with a code (an installed app once the person allows it),
//! which it claims with its PKCE verifier for a session token. A session is turned into the
//! provider's access token for every request, renewed by one request at a time when it is due;
//! signing out ends it here and at the provider.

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
use crate::rules::{self, Kind, PasswordRefusal};
use crate::seal::{Sealer, digest, random_secret};
use crate::store;

/// How long a sign-in may stay at the provider.
pub const SIGN_IN_TTL: i64 = 10 * 60;
/// How long the person has to allow an installed app.
pub const CONSENT_TTL: i64 = 5 * 60;
/// How long an app has to claim its sign-in once back.
pub const HANDOFF_TTL: i64 = 60;
/// How long a session lasts at most, renewed or not: then the person signs in again.
pub const SESSION_TTL: i64 = 90 * 24 * 60 * 60;
/// How long a request may hold a session's renewal. Past it, the renewal was abandoned (the
/// service stopped): the refresh token may be spent, so the session ends.
const RENEWAL_LEASE: i64 = 60;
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

/// Who is signing in, and where they go back: the app's redirect, its own state and its PKCE
/// challenge.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Client {
    pub kind: Kind,
    pub redirect: String,
    pub state: String,
    pub challenge: String,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    verifier: String,
    nonce: String,
    client: Client,
}

/// An installed app's sign-in, waiting for the person to allow it.
#[derive(Serialize, Deserialize)]
struct Consent {
    client: Client,
    grant: Grant,
}

/// Who signed in, with which app, and the provider's tokens: what a session starts from.
#[derive(Serialize, Deserialize)]
struct Grant {
    subject: String,
    kind: Kind,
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
    /// To the app, with its code or why there is none.
    App { location: String },
    /// An installed app asks to sign in as this person: ask them, with this consent's secret and
    /// the address the app will be sent back to.
    Consent { id: String, username: String, app: String },
    /// Not a sign-in under way, or one that expired: nowhere to send the browser.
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

/// Why signing in with a password gave no session.
#[derive(Debug, PartialEq, Eq)]
pub enum PasswordRefused {
    /// The provider refused the person, for this reason.
    Person(PasswordRefusal),
    /// This app may not sign in with a password: it signs in on the provider's page.
    NotOffered,
    /// The provider or the database did not answer, or answered wrong: try again later.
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

    /// Starts a sign-in: where to send the browser.
    pub async fn begin(&self, client: Client, now: i64) -> Result<String, Refused> {
        let (state, verifier, nonce) = (random_secret(), random_secret(), random_secret());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
        let pending = serde_json::to_vec(&Pending { verifier, nonce: nonce.clone(), client }).expect("JSON");
        let sealed = self.sealer.seal(PENDING, &pending);
        let started = store::start_sign_in(&self.db, &digest(&state), &sealed, now + SIGN_IN_TTL, now, MAX_SIGN_INS)
            .await
            .map_err(unavailable)?;
        if !started {
            return Err(Refused::Busy);
        }
        Ok(self.provider.authorize_url(&state, &challenge, &nonce))
    }

    /// The browser is back from the provider.
    pub async fn finish(&self, back: Callback, now: i64) -> Back {
        let Some(state) = back.state.as_deref() else { return Back::Lost("no state") };
        let (sealed, expires_at) = match store::take_sign_in(&self.db, &digest(state)).await {
            Ok(Some(taken)) => taken,
            Ok(None) => return Back::Lost("no such sign-in, or it already ended"),
            Err(error) => return log(error, Back::Unavailable),
        };
        if expires_at < now {
            return Back::Lost("this sign-in took too long");
        }
        let Some(pending) = self.sealer.open(PENDING, &sealed).and_then(|p| serde_json::from_slice::<Pending>(&p).ok())
        else {
            return Back::Lost("this sign-in cannot be read");
        };
        let client = pending.client;
        let error = match (&back.iss, &back.error, &back.code) {
            (Some(iss), _, _) if iss != self.provider.issuer() => Some("invalid_request".to_owned()),
            (_, Some(error), _) => Some(plain_error(error)),
            (_, None, None) => Some("invalid_request".to_owned()),
            _ => None,
        };
        if let Some(error) = error {
            return failed(&client, &error);
        }
        let code = back.code.unwrap_or_default();
        let (claims, tokens) = match self.redeem(&code, &pending.verifier, &pending.nonce, now).await {
            Ok(redeemed) => redeemed,
            Err(Refused::Invalid) => return failed(&client, "access_denied"),
            Err(_) => return Back::Unavailable,
        };
        let grant = Grant { subject: claims.subject.clone(), kind: client.kind, tokens };
        if !client.kind.installed() {
            return self.hand_off(client, grant, now).await;
        }
        // Any program of the device can start such a sign-in: it gets nothing until the person
        // allows it.
        // The ID token may leave the profile to the userinfo endpoint (issuerd's does): the page
        // names the person all the same, by their identifier at worst.
        let username = match claims.username {
            Some(username) => username,
            None => {
                let (provider, access, subject) =
                    (self.provider.clone(), grant.tokens.access.clone(), claims.subject.clone());
                let asked = blocking(move || provider.username(&access, &subject)).await;
                asked.ok().flatten().unwrap_or(claims.subject)
            }
        };
        let app = client.redirect.clone();
        let id = random_secret();
        let sealed = self.sealer.seal(CONSENT, &serde_json::to_vec(&Consent { client, grant }).expect("JSON"));
        match store::ask_consent(&self.db, &digest(&id), &sealed, now + CONSENT_TTL).await {
            Ok(()) => Back::Consent { id, username, app },
            Err(error) => log(error, Back::Unavailable),
        }
    }

    /// The person allows the installed app, or not.
    pub async fn answer(&self, consent: &str, allow: bool, now: i64) -> Back {
        let (sealed, expires_at) = match store::take_consent(&self.db, &digest(consent)).await {
            Ok(Some(taken)) => taken,
            Ok(None) => return Back::Lost("no such request, or it was already answered"),
            Err(error) => return log(error, Back::Unavailable),
        };
        let Some(consent) = self.sealer.open(CONSENT, &sealed).and_then(|p| serde_json::from_slice::<Consent>(&p).ok())
        else {
            return Back::Lost("this request cannot be read");
        };
        if expires_at < now || !allow {
            // Nobody will use these tokens: the provider forgets them too.
            self.revoke(consent.grant.tokens);
            if expires_at < now {
                return Back::Lost("this request took too long");
            }
            return failed(&consent.client, "access_denied");
        }
        self.hand_off(consent.client, consent.grant, now).await
    }

    /// Sends the app back with a code for its sign-in, good once, for a minute.
    async fn hand_off(&self, client: Client, grant: Grant, now: i64) -> Back {
        let code = random_secret();
        let sealed = self.sealer.seal(GRANT, &serde_json::to_vec(&grant).expect("JSON"));
        let handed =
            store::hand_off(&self.db, &digest(&code), &client.redirect, &client.challenge, &sealed, now + HANDOFF_TTL)
                .await;
        match handed {
            Ok(()) => {
                Back::App { location: with_query(&client.redirect, &[("code", &code), ("state", &client.state)]) }
            }
            Err(error) => log(error, Back::Unavailable),
        }
    }

    /// An app claims its sign-in: the session token, given once, to the app that proves it
    /// started the sign-in. The code is spent and the session opened together.
    pub async fn claim(&self, code: &str, verifier: &str, redirect: &str, now: i64) -> Result<(String, i64), Refused> {
        let code = digest(code);
        let mut tx = self.db.begin().await.map_err(unavailable)?;
        let Some(handoff) = store::lock_handoff(&mut tx, &code).await.map_err(unavailable)? else {
            return Err(Refused::Invalid);
        };
        if handoff.expires_at < now {
            return Err(Refused::Invalid);
        }
        // A wrong verifier or redirect leaves the handoff where it is: the app that started the
        // sign-in can still claim it.
        if handoff.redirect != redirect || !rules::answers(verifier, &handoff.challenge) {
            return Err(Refused::Invalid);
        }
        let grant = self
            .sealer
            .open(GRANT, &handoff.sealed)
            .and_then(|plain| serde_json::from_slice::<Grant>(&plain).ok())
            .ok_or(Refused::Invalid)?;
        store::drop_handoff(&mut tx, &code).await.map_err(unavailable)?;
        let opened = self.open_session(&mut tx, &grant, now).await?;
        tx.commit().await.map_err(unavailable)?;
        Ok(opened)
    }

    /// Opens a session for this grant: its token, given once, and when it ends.
    async fn open_session(
        &self,
        tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
        grant: &Grant,
        now: i64,
    ) -> Result<(String, i64), Refused> {
        let handle = random_secret();
        let expires_at = now + SESSION_TTL;
        let new = store::NewSession {
            id: Uuid::new_v4(),
            handle: &digest(&handle),
            subject: &grant.subject,
            kind: grant.kind.name(),
            sealed: &self.seal_tokens(&grant.tokens),
            renew_at: grant.tokens.renew_at,
            expires_at,
        };
        store::open_session(tx, new).await.map_err(unavailable)?;
        Ok((handle, expires_at))
    }

    /// Signs a person in with their username and password, for an installed app that asked for
    /// them on its own screen: this service asks the provider, as its client, and the app gets a
    /// session token, never the provider's tokens. The web app signs in on the provider's page.
    pub async fn sign_in_with_password(
        &self,
        username: &str,
        password: &str,
        kind: Kind,
        now: i64,
    ) -> Result<(String, i64), PasswordRefused> {
        if !kind.installed() {
            return Err(PasswordRefused::NotOffered);
        }
        let (claims, tokens) = self.password_grant(username, password, now).await?;
        let grant = Grant { subject: claims.subject, kind, tokens };
        let opened = async {
            let mut tx = self.db.begin().await.map_err(unavailable)?;
            let opened = self.open_session(&mut tx, &grant, now).await?;
            tx.commit().await.map_err(unavailable)?;
            Ok::<_, Refused>(opened)
        }
        .await;
        opened.map_err(|_| {
            self.revoke(grant.tokens);
            PasswordRefused::Unavailable
        })
    }

    /// Whose a password is (their subject), as the provider says when given it: proof that the
    /// person is there, which opens no session. The provider's tokens are revoked at once.
    pub async fn check_password(&self, username: &str, password: &str, now: i64) -> Result<String, PasswordRefused> {
        let (claims, tokens) = self.password_grant(username, password, now).await?;
        self.revoke(tokens);
        Ok(claims.subject)
    }

    /// The provider's tokens for a username and password, and who its ID token says they are.
    async fn password_grant(
        &self,
        username: &str,
        password: &str,
        now: i64,
    ) -> Result<(Claims, Tokens), PasswordRefused> {
        if !rules::is_credentials(username, password) {
            return Err(PasswordRefused::Person(PasswordRefusal::Wrong));
        }
        let (provider, id_tokens) = (self.provider.clone(), self.id_tokens.clone());
        let (username, password) = (username.to_owned(), password.to_owned());
        blocking(move || {
            let tokens = provider.password(&username, &password, now).map_err(|(failure, description)| {
                let refusal = match &failure {
                    Failure::Refused(code) => rules::password_refusal(code, &description),
                    _ => None,
                };
                refusal.map(PasswordRefused::Person).unwrap_or_else(|| {
                    // This service's configuration, or the provider's state: not the person's doing.
                    eprintln!("sessions: signing in with a password: {failure}");
                    PasswordRefused::Unavailable
                })
            })?;
            let checked = tokens
                .id_token
                .as_deref()
                .ok_or(Rejection::Invalid("no ID token"))
                .and_then(|id_token| id_tokens.verify_id_token(id_token, None, now.max(0) as u64));
            match checked {
                Ok(claims) => Ok((claims, tokens)),
                Err(rejection) => {
                    eprintln!("sessions: the provider's ID token was refused: {rejection:?}");
                    // Nobody will use these tokens.
                    if let Some(refresh) = &tokens.refresh {
                        let _ = provider.revoke(refresh);
                    }
                    Err(PasswordRefused::Unavailable)
                }
            }
        })
        .await
        .map_err(|_| PasswordRefused::Unavailable)?
    }

    /// Redeems the provider's code and checks its ID token.
    async fn redeem(&self, code: &str, verifier: &str, nonce: &str, now: i64) -> Result<(Claims, Tokens), Refused> {
        let (provider, id_tokens) = (self.provider.clone(), self.id_tokens.clone());
        let (code, verifier, nonce) = (code.to_owned(), verifier.to_owned(), nonce.to_owned());
        blocking(move || {
            let tokens = provider.redeem(&code, &verifier, now).map_err(refused)?;
            let id_token = tokens.id_token.as_deref().ok_or(Refused::Invalid)?;
            let claims = id_tokens.verify_id_token(id_token, Some(&nonce), now.max(0) as u64).map_err(rejected)?;
            Ok((claims, tokens))
        })
        .await?
    }

    /// The provider's access token for the session of this handle, renewed first when it is due.
    /// One request renews it; the others wait for it without holding a database connection.
    pub async fn resolve(&self, handle: &str, now: i64) -> Result<Signed, Refused> {
        let found = store::session_by_handle(&self.db, &digest(handle)).await.map_err(unavailable)?;
        let mut session = found.ok_or(Refused::Invalid)?;
        let started = Instant::now();
        loop {
            // The clock moves while waiting.
            let now = now + started.elapsed().as_secs() as i64;
            if session.expires_at < now {
                return Err(Refused::Invalid);
            }
            if session.renew_at > now {
                return Ok(Signed { access_token: self.open_tokens(&session.sealed)?.access });
            }
            match session.renewal {
                None => {
                    let attempt = Uuid::new_v4();
                    let claimed =
                        store::claim_renewal(&self.db, session.id, session.generation, attempt, now + RENEWAL_LEASE)
                            .await
                            .map_err(unavailable)?;
                    if let Some(sealed) = claimed {
                        return self.renew(session.id, attempt, &sealed, now).await;
                    }
                }
                // Abandoned: the request renewing it stopped, maybe after the provider spent the
                // refresh token. Sending it again could get every token of the session revoked.
                Some((attempt, until)) if until < now => {
                    eprintln!("sessions: a session ends, its renewal was abandoned");
                    if let Some(sealed) =
                        store::end_abandoned(&self.db, session.id, attempt).await.map_err(unavailable)?
                    {
                        self.revoke(self.open_tokens(&sealed)?);
                    }
                    return Err(Refused::Invalid);
                }
                Some(_) => {}
            }
            if started.elapsed() > RENEWAL_WAIT {
                return Err(Refused::Unavailable);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            session = store::session_by_id(&self.db, session.id).await.map_err(unavailable)?.ok_or(Refused::Invalid)?;
        }
    }

    /// Renews the session's tokens, the renewal being this attempt's.
    async fn renew(&self, id: Uuid, attempt: Uuid, sealed: &[u8], now: i64) -> Result<Signed, Refused> {
        let tokens = self.open_tokens(sealed)?;
        let provider = self.provider.clone();
        match blocking(move || provider.refresh(&tokens, now)).await? {
            Ok(renewed) => {
                let sealed = self.seal_tokens(&renewed);
                let kept = store::finish_renewal(&self.db, id, attempt, &sealed, renewed.renew_at, now)
                    .await
                    .map_err(unavailable)?;
                if kept {
                    Ok(Signed { access_token: renewed.access })
                } else {
                    // Signed out, or ended, while renewing: the new tokens are nobody's.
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
                store::release_renewal(&self.db, id, attempt).await.map_err(unavailable)?;
                Err(Refused::Unavailable)
            }
        }
    }

    /// Ends the session of this handle here, and asks the provider to revoke its refresh token.
    /// A renewal under way finds it gone, and revokes what it got. Its ID token, to end the
    /// browser's session at the provider too.
    pub async fn sign_out(&self, handle: &str) -> Result<Option<String>, Refused> {
        let Some(sealed) = store::close_session(&self.db, &digest(handle)).await.map_err(unavailable)? else {
            return Ok(None);
        };
        let tokens = self.open_tokens(&sealed)?;
        let id_token = tokens.id_token.clone();
        self.revoke(tokens);
        Ok(id_token)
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

    /// Forgets what expired, and revokes the tokens nobody claimed or used: table by table, each
    /// one's tokens revoked before the next is forgotten.
    pub async fn expire(&self, now: i64) -> Result<usize, Refused> {
        let mut count = 0;
        for table in store::EXPIRING {
            let expired = store::expire(&self.db, table, now).await.map_err(unavailable)?;
            count += expired.len();
            for sealed in expired {
                let tokens = match table {
                    "consent" => self.open::<Consent>(CONSENT, &sealed).map(|c| c.grant.tokens),
                    "handoff" => self.open::<Grant>(GRANT, &sealed).map(|g| g.tokens),
                    "session" => self.open_tokens(&sealed).ok(),
                    _ => None,
                };
                if let Some(tokens) = tokens {
                    self.revoke(tokens);
                }
            }
        }
        Ok(count)
    }

    fn open<T: serde::de::DeserializeOwned>(&self, context: &str, sealed: &[u8]) -> Option<T> {
        self.sealer.open(context, sealed).and_then(|plain| serde_json::from_slice(&plain).ok())
    }

    /// Forgets what expired, every few minutes.
    pub fn expire_regularly(self: &Arc<Self>, now: fn() -> i64) {
        let sessions = self.clone();
        tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_secs(300));
            loop {
                every.tick().await;
                if sessions.expire(now()).await.is_err() {
                    eprintln!("sessions: could not forget what expired");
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

/// Back to the app with why there is no code.
fn failed(client: &Client, error: &str) -> Back {
    Back::App { location: with_query(&client.redirect, &[("error", error), ("state", &client.state)]) }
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
    fn sends_an_app_its_code_and_state_in_the_query() {
        assert_eq!(
            with_query("http://127.0.0.1:5000/", &[("code", "c d"), ("state", "s&t")]),
            "http://127.0.0.1:5000/?code=c+d&state=s%26t"
        );
    }
}
