//! The sign-in over HTTP, through the router and the layer the API's routes sit behind: cookies,
//! redirects, the consent page, the checks a request with the session cookie must pass, and the
//! token the routes behind receive.
//!
//! Needs AMANA_TEST_DATABASE_URL, as tests/flow.rs.

mod common;

use std::net::SocketAddr;
use std::sync::Arc;

use amana_sessions::routes::{Auth, Who, authenticate};
use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request, StatusCode, header};
use axum::response::Response;
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use common::{ISSUER, NOW, SIGNER, bench, generation, query};
use serde_json::json;
use sha2::{Digest, Sha256};
use tower::ServiceExt;

const AMANA: &str = "https://amana.example.org";

/// The sign-in routes, and a route behind the layer that answers with the token and cookies it
/// received.
async fn app() -> Router {
    let (sessions, _) = bench(300).await;
    // As the API's gate: the provider's access token, checked.
    let verifier = Arc::new(SIGNER.verifier(ISSUER, "amana-web"));
    let who: Who = Arc::new(move |token| {
        verifier
            .verify(token, *NOW as u64)
            .map(|claims| json!({ "subject": claims.subject, "username": claims.username, "roles": claims.roles }))
            .map_err(|_| (401, json!({ "error": "invalid token" })))
    });
    let auth = Auth::new(sessions, who, AMANA, vec![]).unwrap();
    let echo = |headers: HeaderMap| async move {
        let bearer = headers.get(header::AUTHORIZATION).map(|v| v.to_str().unwrap().to_owned());
        let cookie = headers.get(header::COOKIE).map(|v| v.to_str().unwrap().to_owned());
        format!("{}|{}", bearer.unwrap_or_default(), cookie.unwrap_or_default())
    };
    Router::new()
        .route("/api/echo", get(echo).post(echo))
        .layer(axum::middleware::from_fn_with_state(auth.clone(), authenticate))
        .nest("/api/auth", auth.router())
}

async fn send(app: &Router, method: &str, uri: &str, headers: &[(&str, &str)], body: &str) -> Response {
    let mut request = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    if !body.is_empty() {
        request = request.header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    }
    let mut request = request.body(Body::from(body.to_owned())).unwrap();
    request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([192, 0, 2, 1], 40000))));
    app.clone().oneshot(request).await.unwrap()
}

async fn get_(app: &Router, uri: &str, headers: &[(&str, &str)]) -> Response {
    send(app, "GET", uri, headers, "").await
}

async fn text(response: Response) -> String {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}

fn header(response: &Response, name: header::HeaderName) -> &str {
    response.headers().get(name).map(|v| v.to_str().unwrap()).unwrap_or_default()
}

/// `name=value` of a Set-Cookie, and its attributes.
fn set_cookie(response: &Response) -> (String, String) {
    let cookie = header(response, header::SET_COOKIE);
    let (pair, attributes) = cookie.split_once(';').unwrap();
    (pair.to_owned(), attributes.to_owned())
}

/// Starts a sign-in at `start`: where the provider was asked to send the browser back, and the
/// browser's sign-in cookie.
async fn start(app: &Router, start: &str) -> (String, String) {
    let started = get_(app, start, &[]).await;
    assert_eq!(started.status(), StatusCode::SEE_OTHER);
    let (browser, attributes) = set_cookie(&started);
    assert!(browser.starts_with("__Host-amana-sign-in="));
    assert!(attributes.contains("HttpOnly") && attributes.contains("SameSite=Lax") && attributes.contains("Secure"));
    assert!(attributes.contains("Path=/") && !attributes.contains("Domain"));
    let asked = query(header(&started, header::LOCATION));
    (format!("/api/auth/callback?state={}&code={}", asked["state"], asked["nonce"]), browser)
}

/// Signs a browser in through the routes: its session cookie, as `name=value`.
async fn sign_in(app: &Router) -> String {
    let (back, browser) = start(app, "/api/auth/login?return=/mail").await;
    let finished = get_(app, &back, &[("cookie", &browser)]).await;
    assert_eq!(finished.status(), StatusCode::SEE_OTHER);
    assert_eq!(header(&finished, header::LOCATION), "/mail");
    assert_eq!(header(&finished, header::REFERRER_POLICY), "no-referrer");
    let (session, attributes) = set_cookie(&finished);
    assert!(session.starts_with("__Host-amana-session="));
    assert!(attributes.contains("HttpOnly") && attributes.contains("SameSite=Strict") && attributes.contains("Secure"));
    session
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_routes_behind_get_the_provider_s_token_and_never_amana_s_cookies() {
    let app = app().await;
    let session = sign_in(&app).await;
    let with_other = format!("{session}; theme=dark");
    let echoed = text(get_(&app, "/api/echo", &[("cookie", &with_other)]).await).await;
    let (bearer, cookie) = echoed.split_once('|').unwrap();
    assert_eq!(generation(bearer.strip_prefix("Bearer ").unwrap()), 0);
    assert_eq!(cookie, "theme=dark");

    // Without a session, a request goes through with its own token, as before, never with
    // Amana's cookies.
    let pending = "__Host-amana-sign-in=abc; theme=dark";
    let echoed = text(get_(&app, "/api/echo", &[("authorization", "Bearer a.b.c"), ("cookie", pending)]).await).await;
    assert_eq!(echoed, "Bearer a.b.c|theme=dark");
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_request_with_the_cookie_and_a_token_is_refused() {
    let app = app().await;
    let session = sign_in(&app).await;
    let both = get_(&app, "/api/echo", &[("cookie", &session), ("authorization", "Bearer a.b.c")]).await;
    assert_eq!(both.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn another_site_s_page_cannot_change_things_with_the_cookie() {
    let app = app().await;
    let session = sign_in(&app).await;
    let forged = send(&app, "POST", "/api/echo", &[("cookie", &session), ("origin", "https://evil.example")], "").await;
    assert_eq!(forged.status(), StatusCode::FORBIDDEN);
    let unsaid = send(&app, "POST", "/api/echo", &[("cookie", &session)], "").await;
    assert_eq!(unsaid.status(), StatusCode::FORBIDDEN);
    let own = send(&app, "POST", "/api/echo", &[("cookie", &session), ("origin", AMANA)], "").await;
    assert_eq!(own.status(), StatusCode::OK);
    // Signing out is a change too.
    let forged =
        send(&app, "POST", "/api/auth/logout", &[("cookie", &session), ("origin", "https://evil.example")], "").await;
    assert_eq!(forged.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_session_says_who_it_is_then_signs_out_here_and_at_the_provider() {
    let app = app().await;
    let session = sign_in(&app).await;
    let who: serde_json::Value =
        serde_json::from_str(&text(get_(&app, "/api/auth/session", &[("cookie", &session)]).await).await).unwrap();
    assert_eq!((who["subject"].as_str(), who["username"].as_str()), (Some("u1"), Some("camille")));
    assert_eq!(who["roles"], json!(["amana-admin"]));

    let out = send(&app, "POST", "/api/auth/logout", &[("cookie", &session), ("origin", AMANA)], "").await;
    assert_eq!(out.status(), StatusCode::OK);
    let (cleared, attributes) = set_cookie(&out);
    assert_eq!(cleared, "__Host-amana-session=");
    assert!(attributes.contains("Max-Age=0"));
    let out: serde_json::Value = serde_json::from_str(&text(out).await).unwrap();
    let end_session = out["endSession"].as_str().unwrap();
    assert!(end_session.starts_with(&format!("{ISSUER}/protocol/openid-connect/logout?")));
    assert!(!end_session.contains("id_token_hint"));

    assert_eq!(get_(&app, "/api/echo", &[("cookie", &session)]).await.status(), StatusCode::UNAUTHORIZED);
}

/// The consent page's hidden field: the consent to answer.
fn consent_of(page: &str) -> String {
    let start = page.find("name=consent value=\"").unwrap() + "name=consent value=\"".len();
    page[start..start + page[start..].find('"').unwrap()].to_owned()
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_native_app_signs_in_once_the_person_allows_it() {
    let app = app().await;
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier));
    let redirect = "http%3A%2F%2F127.0.0.1%3A5000%2F";
    let authorize = format!(
        "/api/auth/authorize?redirect_uri={redirect}&state=s1&code_challenge={challenge}&code_challenge_method=S256"
    );
    let (back, browser) = start(&app, &authorize).await;
    let asked = get_(&app, &back, &[("cookie", &browser), ("accept-language", "fr-FR,fr;q=0.9")]).await;
    assert_eq!(asked.status(), StatusCode::OK);
    assert_eq!(header(&asked, header::X_FRAME_OPTIONS), "DENY");
    assert!(header(&asked, header::CONTENT_SECURITY_POLICY).contains("frame-ancestors 'none'"));
    let page = text(asked).await;
    assert!(page.contains("<strong>camille</strong>") && page.contains("Autoriser"));
    let consent = consent_of(&page);

    // Another site's page cannot answer for the person.
    let allow = format!("consent={consent}&answer=allow");
    let forged =
        send(&app, "POST", "/api/auth/consent", &[("cookie", &browser), ("origin", "https://evil.example")], &allow)
            .await;
    assert_eq!(forged.status(), StatusCode::FORBIDDEN);

    let allowed = send(&app, "POST", "/api/auth/consent", &[("cookie", &browser), ("origin", AMANA)], &allow).await;
    assert_eq!(allowed.status(), StatusCode::SEE_OTHER);
    let location = header(&allowed, header::LOCATION).to_owned();
    assert!(location.starts_with("http://127.0.0.1:5000/?"));
    let sent = query(&location);
    assert_eq!(sent["state"], "s1");

    let claim = |verifier: &str| {
        format!("grant_type=authorization_code&code={}&code_verifier={verifier}&redirect_uri={redirect}", sent["code"])
    };
    let refused =
        send(&app, "POST", "/api/auth/token", &[], &claim("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXK")).await;
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    assert_eq!(text(refused).await, r#"{"error":"invalid_grant"}"#);

    let granted = send(&app, "POST", "/api/auth/token", &[], &claim(verifier)).await;
    assert_eq!(granted.status(), StatusCode::OK);
    assert_eq!(header(&granted, header::CACHE_CONTROL), "no-store");
    let granted: serde_json::Value = serde_json::from_str(&text(granted).await).unwrap();
    let token = granted["access_token"].as_str().unwrap().to_owned();
    assert_eq!(token.len(), 43);

    // Sent as a bearer token, whatever the case of the scheme.
    let echoed = text(get_(&app, "/api/echo", &[("authorization", &format!("bearer {token}"))]).await).await;
    assert_eq!(generation(echoed.split_once('|').unwrap().0.strip_prefix("Bearer ").unwrap()), 0);
    // The session token needs no Origin: no browser sends it by itself.
    let written = send(&app, "POST", "/api/echo", &[("authorization", &format!("Bearer {token}"))], "").await;
    assert_eq!(written.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_native_sign_in_goes_nowhere_but_a_loopback_port() {
    let app = app().await;
    let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    for redirect in ["https%3A%2F%2Fevil.example%2F", "http%3A%2F%2F127.0.0.1%3A5000%2Fx", "amana%3A%2F%2Fauth"] {
        let start = format!(
            "/api/auth/authorize?redirect_uri={redirect}&state=s1&code_challenge={challenge}&code_challenge_method=S256"
        );
        let refused = get_(&app, &start, &[]).await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST, "{redirect}");
        assert_eq!(header(&refused, header::LOCATION), "");
    }
    let plain = "/api/auth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2F&state=s1&code_challenge=abc&code_challenge_method=plain";
    assert_eq!(get_(&app, plain, &[]).await.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_callback_without_the_browser_s_cookie_signs_nobody_in_and_spends_nothing() {
    let app = app().await;
    let (back, browser) = start(&app, "/api/auth/login").await;
    let lost = get_(&app, &back, &[]).await;
    assert_eq!(lost.status(), StatusCode::BAD_REQUEST);
    assert_eq!(header(&lost, header::SET_COOKIE), "");
    let finished = get_(&app, &back, &[("cookie", &browser)]).await;
    assert_eq!(finished.status(), StatusCode::SEE_OTHER);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_cancelled_sign_in_stays_on_amana_whatever_page_it_asked_to_return_to() {
    let app = app().await;
    let (back, browser) = start(&app, "/api/auth/login?return=/a/..//evil.example").await;
    let state = &back[back.find("state=").unwrap()..back.find("&code").unwrap()];
    let cancelled =
        get_(&app, &format!("/api/auth/callback?{state}&error=access_denied"), &[("cookie", &browser)]).await;
    assert_eq!(header(&cancelled, header::LOCATION), "/?signInError=access_denied");
}
