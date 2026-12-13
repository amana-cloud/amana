//! The sign-in over HTTP, under `/api/auth`, and the layer that lets every other route take a
//! session as it takes the provider's token.
//!
//!   GET  /api/auth/login?return=/path      the web app signs in, then comes back to that page
//!   GET  /api/auth/authorize?redirect_uri&state&code_challenge&code_challenge_method=S256
//!                                          a native app signs in, back to its loopback port
//!   GET  /api/auth/callback                where the identity provider sends the browser back
//!   POST /api/auth/consent                 the person allows a native app, or not (consent, answer)
//!   POST /api/auth/token                   a native app claims its session token
//!                                          (grant_type=authorization_code, code, code_verifier, redirect_uri)
//!   GET  /api/auth/session                 who the session is
//!   POST /api/auth/logout                  ends the session: { endSession } to end the provider's too
//!
//! The web app holds an HttpOnly cookie, the native apps a token they send as `Bearer`. Neither
//! ever sees the provider's tokens.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{ConnectInfo, Form, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::rules;
use crate::seal::random_secret;
use crate::service::{Back, Callback, Client, Refused, Sessions};

/// How long a browser keeps its sign-in cookie, renewed at each sign-in: longer than any sign-in,
/// so that one started now is never cut short by the cookie expiring.
const BROWSER_TTL: i64 = 30 * 24 * 60 * 60;

/// Says who holds an access token, as the API sees them: their claims, or the status and error
/// the API answers with (a disabled person, a provider that does not answer).
pub type Who = Arc<dyn Fn(&str) -> Result<Value, (u16, Value)> + Send + Sync>;

#[derive(Clone)]
pub struct Auth {
    sessions: Arc<Sessions>,
    who: Who,
    /// Amana's origin, as the browser opens it: the only one whose pages may change things with
    /// the session cookie.
    origin: String,
    /// Served over HTTPS: cookies are `Secure` and host-only (`__Host-`).
    secure: bool,
    limits: Arc<Limits>,
    /// Proxies whose X-Forwarded-For is believed, as for the rest of the API.
    trusted_proxies: Arc<Vec<IpAddr>>,
}

impl Auth {
    /// `public_url` is Amana's address as the browser opens it.
    pub fn new(
        sessions: Arc<Sessions>,
        who: Who,
        public_url: &str,
        trusted_proxies: Vec<IpAddr>,
    ) -> Result<Self, String> {
        let (origin, secure) = public_origin(public_url)?;
        Ok(Self { sessions, who, origin, secure, limits: Arc::default(), trusted_proxies: Arc::new(trusted_proxies) })
    }

    /// The routes under `/api/auth`.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/login", get(login))
            .route("/authorize", get(authorize))
            .route("/callback", get(callback))
            .route("/consent", post(consent))
            .route("/token", post(token))
            .route("/session", get(session))
            .route("/logout", post(logout))
            .with_state(self.clone())
    }

    fn session_cookie(&self) -> &'static str {
        if self.secure { "__Host-amana-session" } else { "amana-session" }
    }

    fn sign_in_cookie(&self) -> &'static str {
        if self.secure { "__Host-amana-sign-in" } else { "amana-sign-in" }
    }

    fn set_cookie(&self, name: &str, value: &str, same_site: &str, max_age: i64) -> HeaderValue {
        let secure = if self.secure { "; Secure" } else { "" };
        let cookie = format!("{name}={value}; Path=/; HttpOnly; SameSite={same_site}; Max-Age={max_age}{secure}");
        HeaderValue::from_str(&cookie).expect("a cookie of safe characters")
    }

    /// The session a request carries, and whether it came by cookie (the web app). A request may
    /// not carry two: whose would it be?
    fn credential(&self, headers: &HeaderMap) -> Result<Option<(String, bool)>, TwoCredentials> {
        let cookie = cookie(headers, self.session_cookie());
        let authorization = headers.get(header::AUTHORIZATION);
        match (cookie, authorization) {
            (Some(_), Some(_)) => Err(TwoCredentials),
            (Some(handle), None) => Ok(Some((handle, true))),
            (None, Some(value)) => {
                // A session token is 43 characters of base64url; the provider's tokens are JWTs,
                // which the routes check as before.
                let token = value.to_str().ok().and_then(bearer).filter(|t| t.len() == 43 && !t.contains('.'));
                Ok(token.map(|token| (token.to_owned(), false)))
            }
            (None, None) => Ok(None),
        }
    }

    fn client_ip(&self, headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
        client_ip(headers, peer.ip(), &self.trusted_proxies)
    }

    /// Removes Amana's own cookies from a request on its way to the routes behind, and the
    /// servers they relay to: they are for this service alone.
    fn strip_cookies(&self, headers: &mut HeaderMap) {
        let own = [self.session_cookie(), self.sign_in_cookie()];
        let kept: Vec<String> = headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .map(str::trim)
            .filter(|pair| {
                !pair.is_empty() && !own.iter().any(|name| pair.split_once('=').is_some_and(|(k, _)| k == *name))
            })
            .map(str::to_owned)
            .collect();
        headers.remove(header::COOKIE);
        if !kept.is_empty()
            && let Ok(value) = HeaderValue::from_str(&kept.join("; "))
        {
            headers.insert(header::COOKIE, value);
        }
    }
}

/// A request carrying the session cookie and a token: whose would it be?
struct TwoCredentials;

impl TwoCredentials {
    fn refused(self) -> Response {
        error(StatusCode::BAD_REQUEST, "a request carries the session cookie or a token, not both")
    }
}

/// The token of an `Authorization: Bearer` header, whatever the case of the scheme (RFC 9110).
fn bearer(value: &str) -> Option<&str> {
    let (scheme, token) = value.split_once(' ')?;
    scheme.eq_ignore_ascii_case("Bearer").then(|| token.trim())
}

/// Lets the routes after it take a session: the cookie or session token is swapped for the
/// provider's access token, which they check as they always did. Requests without a session go
/// through with the provider's token they carry, if any, never with Amana's cookies.
pub async fn authenticate(State(auth): State<Auth>, mut request: Request, next: Next) -> Response {
    let credential = match auth.credential(request.headers()) {
        Ok(credential) => credential,
        Err(two) => return two.refused(),
    };
    auth.strip_cookies(request.headers_mut());
    let Some((handle, by_cookie)) = credential else {
        return next.run(request).await;
    };
    if by_cookie {
        let safe = matches!(*request.method(), Method::GET | Method::HEAD | Method::OPTIONS);
        let origin = request.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok());
        if !rules::same_origin(safe, origin, &auth.origin) {
            return error(StatusCode::FORBIDDEN, "this request does not come from Amana's own pages");
        }
    }
    match auth.sessions.resolve(&handle, now()).await {
        Ok(signed) => {
            let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {}", signed.access_token)) else {
                return error(StatusCode::BAD_GATEWAY, "the identity provider gave an unusable token");
            };
            request.headers_mut().insert(header::AUTHORIZATION, bearer);
            next.run(request).await
        }
        Err(Refused::Invalid) => {
            let mut response = error(StatusCode::UNAUTHORIZED, "the session is over: sign in again");
            if by_cookie {
                response
                    .headers_mut()
                    .insert(header::SET_COOKIE, auth.set_cookie(auth.session_cookie(), "", "Strict", 0));
            }
            response
        }
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "signing in is unavailable for now"),
    }
}

#[derive(Deserialize)]
struct Login {
    #[serde(rename = "return")]
    return_to: Option<String>,
}

async fn login(
    State(auth): State<Auth>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(asked): Query<Login>,
) -> Response {
    if !auth.limits.start.allow(auth.client_ip(&headers, peer)) {
        return page(&headers, StatusCode::TOO_MANY_REQUESTS, Text::Busy);
    }
    let client = Client::Web { return_to: rules::return_path(asked.return_to.as_deref()) };
    begin(&auth, &headers, client).await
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
    let Some(redirect) = asked.redirect_uri.as_deref().and_then(rules::native_redirect) else {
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
    begin(&auth, &headers, Client::Native { redirect, state, challenge }).await
}

async fn begin(auth: &Auth, headers: &HeaderMap, client: Client) -> Response {
    // The browser keeps one sign-in cookie, renewed each time: its sign-ins in several tabs share
    // it.
    let browser = cookie(headers, auth.sign_in_cookie()).filter(|b| b.len() == 43).unwrap_or_else(random_secret);
    match auth.sessions.begin(&browser, client, now()).await {
        Ok(location) => {
            let mut response = redirect(&location);
            // Lax: it must come along when the provider sends the browser back.
            let cookie = auth.set_cookie(auth.sign_in_cookie(), &browser, "Lax", BROWSER_TTL);
            response.headers_mut().insert(header::SET_COOKIE, cookie);
            response
        }
        Err(Refused::Busy) => page(headers, StatusCode::SERVICE_UNAVAILABLE, Text::Busy),
        Err(_) => page(headers, StatusCode::SERVICE_UNAVAILABLE, Text::Unavailable),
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
    let browser = cookie(&headers, auth.sign_in_cookie());
    let back = auth.sessions.finish(browser.as_deref(), back, now()).await;
    answer(&auth, &headers, back)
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
    // Answered on Amana's own page: another site cannot answer for the person.
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !rules::same_origin(false, origin, &auth.origin) {
        return page(&headers, StatusCode::FORBIDDEN, Text::Invalid);
    }
    let browser = cookie(&headers, auth.sign_in_cookie());
    let allow = answered.answer == "allow";
    let back = auth.sessions.answer(browser.as_deref(), &answered.consent, allow, now()).await;
    answer(&auth, &headers, back)
}

/// Where the browser goes next.
fn answer(auth: &Auth, headers: &HeaderMap, back: Back) -> Response {
    match back {
        Back::Web { handle, expires_at, return_to } => {
            let mut response = redirect(&return_to);
            let max_age = expires_at - now();
            response
                .headers_mut()
                .insert(header::SET_COOKIE, auth.set_cookie(auth.session_cookie(), &handle, "Strict", max_age));
            response
        }
        Back::WebFailed { return_to, error } => redirect(&with_sign_in_error(&return_to, &error)),
        Back::Consent { id, username } => consent_page(headers, &id, &username),
        Back::Native { location } => redirect(&location),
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
    Form(claim): Form<Claim>,
) -> Response {
    if !auth.limits.claim.allow(auth.client_ip(&headers, peer)) {
        return oauth_error(StatusCode::TOO_MANY_REQUESTS, "slow_down");
    }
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

async fn session(State(auth): State<Auth>, headers: HeaderMap) -> Response {
    let handle = match auth.credential(&headers) {
        Ok(Some((handle, _))) => handle,
        Ok(None) => return error(StatusCode::UNAUTHORIZED, "not signed in"),
        Err(two) => return two.refused(),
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
    let (handle, by_cookie) = match auth.credential(&headers) {
        Ok(Some(credential)) => credential,
        Ok(None) => return no_store(StatusCode::OK, json!({ "endSession": null })),
        Err(two) => return two.refused(),
    };
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    // Signing someone out is a change too: not from another site's page.
    if by_cookie && !rules::same_origin(false, origin, &auth.origin) {
        return error(StatusCode::FORBIDDEN, "this request does not come from Amana's own pages");
    }
    if auth.sessions.sign_out(&handle).await.is_err() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "signing out is unavailable for now");
    }
    let end_session = by_cookie.then(|| auth.sessions.provider().end_session_url());
    let mut response = no_store(StatusCode::OK, json!({ "endSession": end_session }));
    if by_cookie {
        response.headers_mut().insert(header::SET_COOKIE, auth.set_cookie(auth.session_cookie(), "", "Strict", 0));
    }
    response
}

/// Amana's origin from its public address, and whether it is served over HTTPS: required, but
/// for an address of this machine, as in development.
fn public_origin(public_url: &str) -> Result<(String, bool), String> {
    let url = url::Url::parse(public_url).map_err(|_| format!("PUBLIC_URL is not a URL: {public_url}"))?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err("PUBLIC_URL must be https (plain http only for 127.0.0.1 or localhost)".into());
    }
    Ok((url.origin().ascii_serialization(), url.scheme() == "https"))
}

/// The value of a cookie of the request.
fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(key, _)| *key == name)
        .map(|(_, value)| value.to_owned())
        .filter(|value| !value.is_empty())
}

/// The web app's page with why signing in did not work, as `signInError`.
fn with_sign_in_error(return_to: &str, error: &str) -> String {
    let mut url = url::Url::parse(&format!("https://amana.invalid{return_to}")).expect("a path checked by the rules");
    url.query_pairs_mut().append_pair("signInError", error);
    url[url::Position::BeforePath..].to_owned()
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

fn redirect(location: &str) -> Response {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    headers.insert(header::LOCATION, HeaderValue::from_str(location).expect("a URL"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    // The provider's address carries the sign-in's state: it must not leak to the next page.
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response
}

fn no_store(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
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
fn consent_page(headers: &HeaderMap, consent: &str, username: &str) -> Response {
    let username = escape(username);
    let (title, said, allow, deny) = if french(headers) {
        (
            "Autoriser une application ?",
            format!(
                "Une application de cet ordinateur demande à se connecter à Amana avec le compte <strong>{username}</strong>. \
                 Autorisez-la seulement si vous venez de lancer cette connexion depuis une application Amana."
            ),
            "Autoriser",
            "Refuser",
        )
    } else {
        (
            "Allow an app?",
            format!(
                "An app on this computer asks to sign in to Amana as <strong>{username}</strong>. \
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
        HeaderValue::from_static("default-src 'none'; form-action 'self'; frame-ancestors 'none'"),
    );
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/// Requests a client may make in a minute, on the routes that start, finish and claim sign-ins.
#[derive(Default)]
struct Limits {
    start: Limit<30>,
    back: Limit<30>,
    claim: Limit<30>,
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

    #[test]
    fn reads_a_cookie_among_others() {
        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, HeaderValue::from_static("a=1; amana-session=h1"));
        headers.append(header::COOKIE, HeaderValue::from_static("b=2"));
        assert_eq!(cookie(&headers, "amana-session").as_deref(), Some("h1"));
        assert_eq!(cookie(&headers, "b").as_deref(), Some("2"));
        assert_eq!(cookie(&headers, "amana"), None);
    }

    #[test]
    fn reads_a_bearer_token_whatever_the_case_of_its_scheme() {
        assert_eq!(bearer("Bearer abc"), Some("abc"));
        assert_eq!(bearer("bearer abc"), Some("abc"));
        assert_eq!(bearer("BEARER abc"), Some("abc"));
        assert_eq!(bearer("Basic abc"), None);
        assert_eq!(bearer("Bearer"), None);
    }

    #[test]
    fn tells_the_web_app_why_it_is_back_without_signing_in() {
        assert_eq!(with_sign_in_error("/", "access_denied"), "/?signInError=access_denied");
        assert_eq!(with_sign_in_error("/mail?x=1#top", "server_error"), "/mail?x=1&signInError=server_error#top");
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
        assert_eq!(public_origin("https://amana.example.org/"), Ok(("https://amana.example.org".into(), true)));
        assert_eq!(public_origin("http://127.0.0.1:5317"), Ok(("http://127.0.0.1:5317".into(), false)));
        assert_eq!(public_origin("http://localhost:5317/"), Ok(("http://localhost:5317".into(), false)));
        assert!(public_origin("http://amana.example.org").is_err());
        assert!(public_origin("not a url").is_err());
    }

    #[test]
    fn shows_names_as_text_never_as_markup() {
        assert_eq!(escape("<b>\"camille\" & 'co'</b>"), "&lt;b&gt;&quot;camille&quot; &amp; &#39;co&#39;&lt;/b&gt;");
    }
}
