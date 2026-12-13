//! The sign-in over HTTP, under `/api/auth`, and the layer that lets every other route take a
//! session as it takes the provider's token.
//!
//!   GET  /api/auth/login?return=/path      the web app signs in, then comes back to that page
//!   GET  /api/auth/authorize?redirect_uri&state&code_challenge&code_challenge_method=S256
//!                                          a native app signs in, back to its loopback port
//!   GET  /api/auth/callback                where the identity provider sends the browser back
//!   POST /api/auth/token                   a native app claims its session token
//!                                          (grant_type=authorization_code, code, code_verifier, redirect_uri)
//!   GET  /api/auth/session                 who the session is: { subject, username, roles }
//!   POST /api/auth/logout                  ends the session: { endSession } to end the provider's too
//!
//! The web app holds an HttpOnly cookie, the native apps a token they send as `Bearer`. Neither
//! ever sees the provider's tokens.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use amana_identity::auth::Verifier;
use axum::extract::{ConnectInfo, Form, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::rules;
use crate::service::{Back, Callback, Client, Refused, Sessions};

#[derive(Clone)]
pub struct Auth {
    sessions: Arc<Sessions>,
    /// Checks the access tokens, to say who a session is.
    access_tokens: Arc<Verifier>,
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
        access_tokens: Verifier,
        public_url: &str,
        trusted_proxies: Vec<IpAddr>,
    ) -> Result<Self, String> {
        let (origin, secure) = public_origin(public_url)?;
        Ok(Self {
            sessions,
            access_tokens: Arc::new(access_tokens),
            origin,
            secure,
            limits: Arc::default(),
            trusted_proxies: Arc::new(trusted_proxies),
        })
    }

    /// The routes under `/api/auth`.
    pub fn router(&self) -> Router {
        Router::new()
            .route("/login", get(login))
            .route("/authorize", get(authorize))
            .route("/callback", get(callback))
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

    /// The session a request carries, and whether it came by cookie (the web app).
    fn credential(&self, headers: &HeaderMap) -> Option<(String, bool)> {
        if let Some(handle) = cookie(headers, self.session_cookie()) {
            return Some((handle, true));
        }
        // A session token is 43 characters of base64url; the provider's tokens are JWTs, which
        // the routes check as before.
        let bearer = headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")?;
        (bearer.len() == 43 && !bearer.contains('.')).then(|| (bearer.to_owned(), false))
    }

    fn client_ip(&self, headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
        client_ip(headers, peer.ip(), &self.trusted_proxies)
    }
}

/// Lets the routes after it take a session: the cookie or session token is swapped for the
/// provider's access token, which they check as they always did. Requests without a session go
/// through untouched.
pub async fn authenticate(State(auth): State<Auth>, mut request: Request, next: Next) -> Response {
    let Some((handle, by_cookie)) = auth.credential(request.headers()) else {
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
            let headers = request.headers_mut();
            // The routes behind, and the servers they relay to, never see the session.
            headers.remove(header::COOKIE);
            let bearer = HeaderValue::from_str(&format!("Bearer {}", signed.access_token));
            match bearer {
                Ok(bearer) => headers.insert(header::AUTHORIZATION, bearer),
                Err(_) => return error(StatusCode::BAD_GATEWAY, "the identity provider gave an unusable token"),
            };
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
        return page(StatusCode::TOO_MANY_REQUESTS, PAGE_BUSY);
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
        return page(StatusCode::TOO_MANY_REQUESTS, PAGE_BUSY);
    }
    // Shown here rather than sent anywhere: a redirect that is not allowed is not followed.
    let Some(redirect) = asked.redirect_uri.as_deref().and_then(rules::native_redirect) else {
        return page(StatusCode::BAD_REQUEST, PAGE_INVALID);
    };
    let (Some(state), Some(challenge), Some("S256")) =
        (asked.state, asked.code_challenge, asked.code_challenge_method.as_deref())
    else {
        return page(StatusCode::BAD_REQUEST, PAGE_INVALID);
    };
    if !rules::is_client_state(&state) || !rules::is_challenge(&challenge) {
        return page(StatusCode::BAD_REQUEST, PAGE_INVALID);
    }
    begin(&auth, &headers, Client::Native { redirect, state, challenge }).await
}

async fn begin(auth: &Auth, headers: &HeaderMap, client: Client) -> Response {
    let browser = cookie(headers, auth.sign_in_cookie());
    match auth.sessions.begin(browser.as_deref(), client, now()).await {
        Ok((location, new_browser)) => {
            let mut response = redirect(&location);
            if let Some(browser) = new_browser {
                // Lax: it must come along when the provider sends the browser back.
                let max_age = crate::service::SIGN_IN_TTL;
                response
                    .headers_mut()
                    .insert(header::SET_COOKIE, auth.set_cookie(auth.sign_in_cookie(), &browser, "Lax", max_age));
            }
            response
        }
        Err(Refused::Busy) => page(StatusCode::SERVICE_UNAVAILABLE, PAGE_BUSY),
        Err(_) => page(StatusCode::SERVICE_UNAVAILABLE, PAGE_UNAVAILABLE),
    }
}

async fn callback(State(auth): State<Auth>, headers: HeaderMap, Query(back): Query<Callback>) -> Response {
    let browser = cookie(&headers, auth.sign_in_cookie());
    match auth.sessions.finish(browser.as_deref(), back, now()).await {
        Back::Web { handle, expires_at, return_to } => {
            let mut response = redirect(&return_to);
            let max_age = expires_at - now();
            response
                .headers_mut()
                .insert(header::SET_COOKIE, auth.set_cookie(auth.session_cookie(), &handle, "Strict", max_age));
            response
        }
        Back::WebFailed { return_to, error } => redirect(&with_sign_in_error(&return_to, &error)),
        Back::Native { location } => redirect(&location),
        Back::Lost(why) => {
            eprintln!("sessions: a browser came back from the provider with a sign-in it cannot finish: {why}");
            page(StatusCode::BAD_REQUEST, PAGE_LOST)
        }
        Back::Unavailable => page(StatusCode::SERVICE_UNAVAILABLE, PAGE_UNAVAILABLE),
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
    let Some((handle, _)) = auth.credential(&headers) else {
        return error(StatusCode::UNAUTHORIZED, "not signed in");
    };
    let signed = match auth.sessions.resolve(&handle, now()).await {
        Ok(signed) => signed,
        Err(Refused::Invalid) => return error(StatusCode::UNAUTHORIZED, "the session is over: sign in again"),
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "signing in is unavailable for now"),
    };
    let verifier = auth.access_tokens.clone();
    let checked = tokio::task::spawn_blocking(move || verifier.verify(&signed.access_token, now() as u64)).await;
    match checked {
        Ok(Ok(claims)) => no_store(
            StatusCode::OK,
            json!({ "subject": claims.subject, "username": claims.username, "roles": claims.roles }),
        ),
        _ => error(StatusCode::SERVICE_UNAVAILABLE, "the session's token could not be read"),
    }
}

async fn logout(State(auth): State<Auth>, headers: HeaderMap) -> Response {
    let Some((handle, by_cookie)) = auth.credential(&headers) else {
        return no_store(StatusCode::OK, json!({ "endSession": null }));
    };
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    // Signing someone out is a change too: not from another site's page.
    if by_cookie && !rules::same_origin(false, origin, &auth.origin) {
        return error(StatusCode::FORBIDDEN, "this request does not come from Amana's own pages");
    }
    let id_token = match auth.sessions.sign_out(&handle).await {
        Ok(id_token) => id_token,
        Err(_) => return error(StatusCode::SERVICE_UNAVAILABLE, "signing out is unavailable for now"),
    };
    let end_session = by_cookie.then(|| auth.sessions.provider().end_session_url(id_token.as_deref()));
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
    let mut url = url::Url::parse(&format!("http://amana{return_to}")).expect("a path checked by the rules");
    url.query_pairs_mut().append_pair("signInError", error);
    let fragment = url.fragment().map(|f| format!("#{f}")).unwrap_or_default();
    format!("{}?{}{fragment}", url.path(), url.query().unwrap_or_default())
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

fn no_store(status: StatusCode, body: serde_json::Value) -> Response {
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

const PAGE_INVALID: &str = "Cette demande de connexion n’est pas valable. / This sign-in request is not valid.";
const PAGE_LOST: &str = "Cette connexion n’est plus valable : revenez dans Amana pour réessayer. / This sign-in is no longer valid: go back to Amana to try again.";
const PAGE_BUSY: &str =
    "Trop de connexions en cours : réessayez dans un instant. / Too many sign-ins: try again shortly.";
const PAGE_UNAVAILABLE: &str = "La connexion est indisponible pour le moment. / Signing in is unavailable for now.";

fn page(status: StatusCode, text: &str) -> Response {
    let body = format!("<!doctype html><meta charset=utf-8><title>Amana</title><p>{text}</p>");
    let mut response = (status, body).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Requests a client may make in a minute, on the routes that start and claim sign-ins.
#[derive(Default)]
struct Limits {
    start: Limit<30>,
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
}
