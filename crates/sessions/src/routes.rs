//! The sign-in over HTTP, under `/api/auth`, and the layer that lets every other route take a
//! session token as it takes the provider's token.
//!
//!   GET  /api/auth/authorize?redirect_uri&state&code_challenge&code_challenge_method=S256
//!                                  an app signs in: the web app back on Amana's own address, a
//!                                  desktop app back on its loopback port, the mobile app through
//!                                  its own scheme
//!   GET  /api/auth/callback        where the identity provider sends the browser back
//!   POST /api/auth/consent         the person allows an installed app, or not (consent, answer)
//!   POST /api/auth/token           the app claims its session token
//!                                  (grant_type=authorization_code, code, code_verifier, redirect_uri)
//!   POST /api/auth/password        an installed app signs in on its own screen, for its session
//!                                  token (username, password, app=desktop|mobile)
//!   GET  /api/auth/session         who the session is
//!   POST /api/auth/logout          ends the session: { endSession } to end the provider's too
//!
//! Every app sends its session token as `Authorization: Bearer`, and never sees the provider's
//! tokens.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::rejection::FormRejection;
use axum::extract::{ConnectInfo, Form, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::rules::{self, Kind, PasswordRefusal};
use crate::service::{Back, Callback, Client, PasswordRefused, Refused, Sessions};

/// Says who holds an access token, as the API sees them: their claims, or the status and error
/// the API answers with (a disabled person, a provider that does not answer).
pub type Who = Arc<dyn Fn(&str) -> Result<Value, (u16, Value)> + Send + Sync>;

#[derive(Clone)]
pub struct Auth {
    sessions: Arc<Sessions>,
    who: Who,
    /// The web app's address as the browser opens it, ending with `/`: where it is sent back.
    root: String,
    limits: Arc<Limits>,
    /// Proxies whose X-Forwarded-For is believed, as for the rest of the API.
    trusted_proxies: Arc<Vec<IpAddr>>,
    /// Whether the provider takes passwords from this service's client: no password is asked for
    /// otherwise.
    passwords: Arc<AtomicBool>,
}

impl Auth {
    /// `web_url` is the web app's address as the browser opens it, where it is sent back.
    pub fn new(sessions: Arc<Sessions>, who: Who, web_url: &str, trusted_proxies: Vec<IpAddr>) -> Result<Self, String> {
        let root = public_root(web_url)?;
        Ok(Self {
            sessions,
            who,
            root,
            limits: Arc::default(),
            trusted_proxies: Arc::new(trusted_proxies),
            passwords: Arc::default(),
        })
    }

    /// Takes passwords from the installed apps while `passwords` holds, as the provider says it
    /// takes them from this service's client.
    pub fn taking_passwords(mut self, passwords: Arc<AtomicBool>) -> Self {
        self.passwords = passwords;
        self
    }

    /// Whose a password is (their subject), as the provider says, while it takes passwords from
    /// this service: for a route that asks the person to prove they are there. Opens no session.
    pub async fn check_password(&self, username: &str, password: &str) -> Result<String, PasswordRefused> {
        if !self.passwords.load(Ordering::Relaxed) {
            return Err(PasswordRefused::NotOffered);
        }
        let (sessions, username, password) = (self.sessions.clone(), username.to_owned(), password.to_owned());
        // Carried through if the caller goes away: the provider's tokens are revoked, never left.
        let checking = tokio::spawn(async move { sessions.check_password(&username, &password, now()).await });
        checking.await.unwrap_or(Err(PasswordRefused::Unavailable))
    }

    /// The routes under `/api/auth`.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/authorize", get(authorize))
            .route("/callback", get(callback))
            .route("/consent", post(consent))
            .route("/token", post(token))
            .route("/password", post(password))
            .route("/session", get(session))
            .route("/logout", post(logout))
            .with_state(self.clone())
    }

    fn client_ip(&self, headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
        client_ip(headers, peer.ip(), &self.trusted_proxies)
    }
}

/// A request with several `Authorization` headers: which one would count?
struct Doubled;

impl Doubled {
    fn refused(self) -> Response {
        error(StatusCode::BAD_REQUEST, "a request carries one Authorization header at most")
    }
}

/// The session token a request carries: 43 characters of base64url sent as a bearer token. The
/// provider's tokens, JWTs, are not one: the routes check them as before.
fn session_token(headers: &HeaderMap) -> Result<Option<String>, Doubled> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (value, None) = (values.next(), values.next()) else { return Err(Doubled) };
    let Some(value) = value.and_then(|v| v.to_str().ok()) else { return Ok(None) };
    let Some((scheme, token)) = value.split_once(' ') else { return Ok(None) };
    let token = token.trim();
    let session = scheme.eq_ignore_ascii_case("Bearer") && token.len() == 43 && !token.contains('.');
    Ok(session.then(|| token.to_owned()))
}

/// Lets the routes after it take a session token: it is swapped for the provider's access
/// token, which they check as they always did. Requests without one go through untouched.
pub async fn authenticate(State(auth): State<Auth>, mut request: Request, next: Next) -> Response {
    let handle = match session_token(request.headers()) {
        Ok(Some(handle)) => handle,
        Ok(None) => return next.run(request).await,
        Err(doubled) => return doubled.refused(),
    };
    match auth.sessions.resolve(&handle, now()).await {
        Ok(signed) => {
            let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {}", signed.access_token)) else {
                return error(StatusCode::BAD_GATEWAY, "the identity provider gave an unusable token");
            };
            request.headers_mut().insert(header::AUTHORIZATION, bearer);
            next.run(request).await
        }
        Err(Refused::Invalid) => error(StatusCode::UNAUTHORIZED, "the session is over: sign in again"),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "signing in is unavailable for now"),
    }
}

#[derive(Deserialize)]
struct Authorize {
    redirect_uri: Option<String>,
    state: Option<String>,
    code_challenge: Option<String>,
    code_challenge_method: Option<String>,
}

async fn authorize(
    State(auth): State<Auth>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(asked): Query<Authorize>,
) -> Response {
    if !auth.limits.start.allow(auth.client_ip(&headers, peer)) {
        return page(&headers, StatusCode::TOO_MANY_REQUESTS, Text::Busy);
    }
    // Shown here rather than sent anywhere: a redirect that is not allowed is not followed.
    let Some((redirect, kind)) = asked.redirect_uri.as_deref().and_then(|r| rules::redirect(r, &auth.root)) else {
        return page(&headers, StatusCode::BAD_REQUEST, Text::Invalid);
    };
    let (Some(state), Some(challenge), Some("S256")) =
        (asked.state, asked.code_challenge, asked.code_challenge_method.as_deref())
    else {
        return page(&headers, StatusCode::BAD_REQUEST, Text::Invalid);
    };
    if !rules::is_client_state(&state) || !rules::is_challenge(&challenge) {
        return page(&headers, StatusCode::BAD_REQUEST, Text::Invalid);
    }
    match auth.sessions.begin(Client { kind, redirect, state, challenge }, now()).await {
        Ok(location) => redirect_to(&location),
        Err(Refused::Busy) => page(&headers, StatusCode::SERVICE_UNAVAILABLE, Text::Busy),
        Err(_) => page(&headers, StatusCode::SERVICE_UNAVAILABLE, Text::Unavailable),
    }
}

async fn callback(
    State(auth): State<Auth>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(back): Query<Callback>,
) -> Response {
    if !auth.limits.back.allow(auth.client_ip(&headers, peer)) {
        return page(&headers, StatusCode::TOO_MANY_REQUESTS, Text::Busy);
    }
    let back = auth.sessions.finish(back, now()).await;
    answer(&headers, back)
}

#[derive(Deserialize)]
struct Answer {
    consent: String,
    answer: String,
}

async fn consent(
    State(auth): State<Auth>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Form(answered): Form<Answer>,
) -> Response {
    if !auth.limits.back.allow(auth.client_ip(&headers, peer)) {
        return page(&headers, StatusCode::TOO_MANY_REQUESTS, Text::Busy);
    }
    let back = auth.sessions.answer(&answered.consent, answered.answer == "allow", now()).await;
    answer(&headers, back)
}

/// Where the browser goes next.
fn answer(headers: &HeaderMap, back: Back) -> Response {
    match back {
        Back::App { location } => redirect_to(&location),
        Back::Consent { id, username, app } => consent_page(headers, &id, &username, &app),
        Back::Lost(_) => page(headers, StatusCode::BAD_REQUEST, Text::Lost),
        Back::Unavailable => page(headers, StatusCode::SERVICE_UNAVAILABLE, Text::Unavailable),
    }
}

#[derive(Deserialize)]
struct Claim {
    grant_type: String,
    code: String,
    code_verifier: String,
    redirect_uri: String,
}

async fn token(
    State(auth): State<Auth>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    claim: Result<Form<Claim>, FormRejection>,
) -> Response {
    if !auth.limits.claim.allow(auth.client_ip(&headers, peer)) {
        return oauth_error(StatusCode::TOO_MANY_REQUESTS, "slow_down");
    }
    // A form that is not OAuth's gets OAuth's answer (RFC 6749 §5.2).
    let Ok(Form(claim)) = claim else { return oauth_error(StatusCode::BAD_REQUEST, "invalid_request") };
    if claim.grant_type != "authorization_code" {
        return oauth_error(StatusCode::BAD_REQUEST, "unsupported_grant_type");
    }
    match auth.sessions.claim(&claim.code, &claim.code_verifier, &claim.redirect_uri, now()).await {
        Ok((handle, expires_at)) => no_store(
            StatusCode::OK,
            json!({ "access_token": handle, "token_type": "Bearer", "expires_in": expires_at - now() }),
        ),
        Err(Refused::Invalid) => oauth_error(StatusCode::BAD_REQUEST, "invalid_grant"),
        Err(_) => oauth_error(StatusCode::SERVICE_UNAVAILABLE, "temporarily_unavailable"),
    }
}

#[derive(Deserialize)]
struct Credentials {
    username: String,
    password: String,
    /// The installed app signing in: `desktop` or `mobile`.
    app: String,
}

/// An installed app signs a person in on its own screen: their username and password, for a
/// session token, answered as the token endpoint answers (RFC 6749 §5). `interaction_required`
/// and `unsupported_grant_type` send the person to the provider's page, through `/authorize`.
async fn password(
    State(auth): State<Auth>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    credentials: Result<Form<Credentials>, FormRejection>,
) -> Response {
    if !auth.limits.password.allow(auth.client_ip(&headers, peer)) {
        return oauth_error(StatusCode::TOO_MANY_REQUESTS, "slow_down");
    }
    // The provider would refuse it: not even asked, so that no password travels for nothing.
    if !auth.passwords.load(Ordering::Relaxed) {
        return oauth_error(StatusCode::BAD_REQUEST, "unsupported_grant_type");
    }
    let Ok(Form(credentials)) = credentials else { return oauth_error(StatusCode::BAD_REQUEST, "invalid_request") };
    let kind = match credentials.app.as_str() {
        "desktop" => Kind::Desktop,
        "mobile" => Kind::Mobile,
        _ => return oauth_error(StatusCode::BAD_REQUEST, "invalid_request"),
    };
    // In a task of its own, carried through if the app goes away meanwhile: the provider's tokens
    // then belong to a session nobody holds, revoked when it expires, never to nobody.
    let sessions = auth.sessions.clone();
    let signing = tokio::spawn(async move {
        sessions.sign_in_with_password(&credentials.username, &credentials.password, kind, now()).await
    });
    let signed = signing.await.unwrap_or(Err(PasswordRefused::Unavailable));
    match signed {
        Ok((handle, expires_at)) => no_store(
            StatusCode::OK,
            json!({ "access_token": handle, "token_type": "Bearer", "expires_in": expires_at - now() }),
        ),
        // A disabled account is told apart from a wrong password only in the logs: the provider
        // may refuse it before checking the password, which would tell anyone it exists.
        Err(PasswordRefused::Person(refusal @ (PasswordRefusal::Wrong | PasswordRefusal::Disabled))) => {
            if refusal == PasswordRefusal::Disabled {
                eprintln!("sessions: a password was refused: the account is disabled");
            }
            oauth_error(StatusCode::BAD_REQUEST, "invalid_grant")
        }
        Err(PasswordRefused::Person(PasswordRefusal::NotReady)) => {
            oauth_error(StatusCode::BAD_REQUEST, "interaction_required")
        }
        Err(PasswordRefused::Person(PasswordRefusal::NotOffered) | PasswordRefused::NotOffered) => {
            oauth_error(StatusCode::BAD_REQUEST, "unsupported_grant_type")
        }
        Err(PasswordRefused::Unavailable) => oauth_error(StatusCode::SERVICE_UNAVAILABLE, "temporarily_unavailable"),
    }
}

async fn session(State(auth): State<Auth>, headers: HeaderMap) -> Response {
    let handle = match session_token(&headers) {
        Ok(Some(handle)) => handle,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "not signed in"),
        Err(doubled) => return doubled.refused(),
    };
    let signed = match auth.sessions.resolve(&handle, now()).await {
        Ok(signed) => signed,
        Err(Refused::Invalid) => return error(StatusCode::UNAUTHORIZED, "the session is over: sign in again"),
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "signing in is unavailable for now"),
    };
    // Who the API says it is: a disabled person is refused here as everywhere.
    let who = auth.who.clone();
    match tokio::task::spawn_blocking(move || who(&signed.access_token)).await {
        Ok(Ok(claims)) => no_store(StatusCode::OK, claims),
        Ok(Err((status, body))) => no_store(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), body),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "the session could not be checked"),
    }
}

async fn logout(State(auth): State<Auth>, headers: HeaderMap) -> Response {
    let handle = match session_token(&headers) {
        Ok(Some(handle)) => handle,
        Ok(None) => return no_store(StatusCode::OK, json!({ "endSession": null })),
        Err(doubled) => return doubled.refused(),
    };
    let Ok(id_token) = auth.sessions.sign_out(&handle).await else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "signing out is unavailable for now");
    };
    // Where to end the browser's session at the provider too, for the app that wants it.
    let end_session = auth.sessions.provider().end_session_url(id_token.as_deref());
    no_store(StatusCode::OK, json!({ "endSession": end_session }))
}

/// The web app's address (`WEB_URL`, else `PUBLIC_URL`), ending with `/`. It must be HTTPS, but
/// for an address of this machine, as in development.
fn public_root(public_url: &str) -> Result<String, String> {
    let url = url::Url::parse(public_url).map_err(|_| format!("the web app's address is not a URL: {public_url}"))?;
    if url.scheme() != "https" && !(url.scheme() == "http" && this_machine(&url)) {
        return Err("the web app's address must be https (plain http only for an address of this machine)".into());
    }
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() {
        return Err("the web app's address must be plain, without query, fragment or user".into());
    }
    let root = url.as_str();
    Ok(if root.ends_with('/') { root.to_owned() } else { format!("{root}/") })
}

/// Whether the address never leaves this machine: a loopback address, or `localhost` and the names
/// under it, which are reserved for it (RFC 6761) and which browsers treat as secure.
fn this_machine(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            name == "localhost" || name.ends_with(".localhost")
        }
        None => false,
    }
}

/// The person's address: the peer, or what trusted proxies say it is.
fn client_ip(headers: &HeaderMap, peer: IpAddr, trusted: &[IpAddr]) -> IpAddr {
    if !trusted.contains(&peer) {
        return peer;
    }
    let forwarded: Vec<IpAddr> = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|a| a.trim().parse().ok())
        .collect();
    // The last address no trusted proxy is the one that reached the first proxy.
    forwarded.into_iter().rev().find(|a| !trusted.contains(a)).unwrap_or(peer)
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

fn redirect_to(location: &str) -> Response {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    headers.insert(header::LOCATION, HeaderValue::from_str(location).expect("a URL"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // The address carries a code or a state: it must not leak to the next page.
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response
}

fn no_store(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // For HTTP/1.0 caches too (RFC 6749 §5.1).
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

fn error(status: StatusCode, message: &str) -> Response {
    no_store(status, json!({ "error": message }))
}

fn oauth_error(status: StatusCode, code: &str) -> Response {
    no_store(status, json!({ "error": code }))
}

/// What the sign-in's own pages say.
#[derive(Clone, Copy)]
enum Text {
    Invalid,
    Lost,
    Busy,
    Unavailable,
}

/// French unless the browser prefers English: Amana's two languages.
fn french(headers: &HeaderMap) -> bool {
    let accepted = headers.get(header::ACCEPT_LANGUAGE).and_then(|v| v.to_str().ok()).unwrap_or_default();
    !accepted.trim_start().to_ascii_lowercase().starts_with("en")
}

impl Text {
    fn say(self, french: bool) -> &'static str {
        match (self, french) {
            (Self::Invalid, true) => "Cette demande de connexion n’est pas valable.",
            (Self::Invalid, false) => "This sign-in request is not valid.",
            (Self::Lost, true) => "Cette connexion n’est plus valable : revenez dans Amana pour réessayer.",
            (Self::Lost, false) => "This sign-in is no longer valid: go back to Amana to try again.",
            (Self::Busy, true) => "Trop de connexions en cours : réessayez dans un instant.",
            (Self::Busy, false) => "Too many sign-ins: try again shortly.",
            (Self::Unavailable, true) => "La connexion est indisponible pour le moment.",
            (Self::Unavailable, false) => "Signing in is unavailable for now.",
        }
    }
}

fn page(headers: &HeaderMap, status: StatusCode, text: Text) -> Response {
    html(status, &format!("<p>{}</p>", text.say(french(headers))))
}

/// Asks the person whether the app that started this sign-in may use their account.
fn consent_page(headers: &HeaderMap, consent: &str, username: &str, app: &str) -> Response {
    let (username, app) = (escape(username), escape(app));
    let (title, said, allow, deny) = if french(headers) {
        (
            "Autoriser une application ?",
            format!(
                "Une application de cet appareil demande à se connecter à Amana avec le compte <strong>{username}</strong>, qui lui sera transmis à l’adresse <code>{app}</code>. \
                 Autorisez-la seulement si vous venez de lancer cette connexion depuis une application Amana."
            ),
            "Autoriser",
            "Refuser",
        )
    } else {
        (
            "Allow an app?",
            format!(
                "An app on this device asks to sign in to Amana as <strong>{username}</strong>, sent to it at <code>{app}</code>. \
                 Allow it only if you just started this sign-in from an Amana app."
            ),
            "Allow",
            "Deny",
        )
    };
    let form = format!(
        "<h1>{title}</h1><p>{said}</p>\
         <form method=post action=/api/auth/consent>\
         <input type=hidden name=consent value=\"{}\">\
         <button name=answer value=allow>{allow}</button> <button name=answer value=deny>{deny}</button>\
         </form>",
        escape(consent)
    );
    html(StatusCode::OK, &form)
}

fn html(status: StatusCode, body: &str) -> Response {
    let body = format!("<!doctype html><meta charset=utf-8><title>Amana</title>{body}");
    let mut response = (status, body).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // Never inside another site's frame, where it could be clicked unseen.
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'"),
    );
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// Requests a client may make in a minute, on the routes that start, finish and claim sign-ins,
/// and that take a password: few there, as each is a guess.
#[derive(Default)]
struct Limits {
    start: Limit<30>,
    back: Limit<30>,
    claim: Limit<30>,
    password: Limit<10>,
}

/// At most `N` requests a minute per address, and `N * 50` in all.
#[derive(Default)]
struct Limit<const N: u32> {
    window: Mutex<Window>,
}

#[derive(Default)]
struct Window {
    started: Option<Instant>,
    total: u32,
    by_address: HashMap<IpAddr, u32>,
}

impl<const N: u32> Limit<N> {
    fn allow(&self, address: IpAddr) -> bool {
        let mut window = self.window.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if window.started.is_none_or(|started| started.elapsed() >= Duration::from_secs(60)) {
            *window = Window { started: Some(Instant::now()), ..Window::default() };
        }
        if window.total >= N * 50 {
            return false;
        }
        let count = window.by_address.entry(address).or_default();
        if *count >= N {
            return false;
        }
        *count += 1;
        window.total += 1;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_authorization(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, HeaderValue::from_str(value).unwrap());
        headers
    }

    #[test]
    fn takes_a_session_token_whatever_the_case_of_the_scheme_and_leaves_jwts_alone() {
        let token = "A".repeat(43);
        let read = |headers: &HeaderMap| session_token(headers).ok().flatten();
        assert_eq!(read(&with_authorization(&format!("Bearer {token}"))), Some(token.clone()));
        assert_eq!(read(&with_authorization(&format!("bearer {token}"))), Some(token.clone()));
        assert_eq!(read(&with_authorization("Bearer a.b.c")), None);
        assert_eq!(read(&with_authorization(&format!("Basic {token}"))), None);
        assert_eq!(read(&HeaderMap::new()), None);
        // Two of them: neither counts, the request is refused.
        let mut two = with_authorization(&format!("Bearer {token}"));
        two.append(header::AUTHORIZATION, HeaderValue::from_static("Bearer a.b.c"));
        assert!(session_token(&two).is_err());
    }

    #[test]
    fn believes_forwarded_addresses_from_trusted_proxies_only() {
        let proxy: IpAddr = "10.0.0.1".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static("6.6.6.6, 203.0.113.7"));
        assert_eq!(client_ip(&headers, proxy, &[proxy]), "203.0.113.7".parse::<IpAddr>().unwrap());
        let other: IpAddr = "198.51.100.1".parse().unwrap();
        assert_eq!(client_ip(&headers, other, &[proxy]), other);
    }

    #[test]
    fn limits_each_address_then_everyone() {
        let limit = Limit::<2>::default();
        let (one, two): (IpAddr, IpAddr) = ("192.0.2.1".parse().unwrap(), "192.0.2.2".parse().unwrap());
        assert!(limit.allow(one) && limit.allow(one));
        assert!(!limit.allow(one));
        assert!(limit.allow(two));
        let everyone = Limit::<1>::default();
        for i in 0..50u8 {
            assert!(everyone.allow(IpAddr::from([192, 0, 2, i])));
        }
        assert!(!everyone.allow(IpAddr::from([192, 0, 2, 200])));
    }

    #[test]
    fn takes_only_an_https_address_or_a_local_one() {
        assert_eq!(public_root("https://amana.example.org"), Ok("https://amana.example.org/".into()));
        assert_eq!(public_root("https://example.org/amana"), Ok("https://example.org/amana/".into()));
        assert_eq!(public_root("http://127.0.0.1:5317"), Ok("http://127.0.0.1:5317/".into()));
        assert_eq!(public_root("http://localhost:5317/"), Ok("http://localhost:5317/".into()));
        // Any address of this machine, as several local instances have.
        assert_eq!(public_root("http://deux.localhost:5327"), Ok("http://deux.localhost:5327/".into()));
        assert_eq!(public_root("http://127.0.0.2:5317"), Ok("http://127.0.0.2:5317/".into()));
        assert_eq!(public_root("http://[::1]:5317"), Ok("http://[::1]:5317/".into()));
        assert!(public_root("http://amana.example.org").is_err());
        // Only names under localhost: not one that merely ends with its letters.
        assert!(public_root("http://evillocalhost").is_err());
        assert!(public_root("http://localhost.example.org").is_err());
        assert!(public_root("http://128.0.0.1").is_err());
        assert!(public_root("https://amana.example.org/?x=1").is_err());
        assert!(public_root("not a url").is_err());
    }

    #[test]
    fn shows_names_as_text_never_as_markup() {
        assert_eq!(escape("<b>\"camille\" & 'co'</b>"), "&lt;b&gt;&quot;camille&quot; &amp; &#39;co&#39;&lt;/b&gt;");
    }
}
