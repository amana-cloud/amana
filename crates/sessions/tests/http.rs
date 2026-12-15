//! The sign-in over HTTP, through the router and the layer the API's routes sit behind: the
//! redirects, the consent page, the session token, and the token the routes behind receive.
//!
//! Needs AMANA_TEST_DATABASE_URL, as tests/flow.rs.

mod common;

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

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
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

/// The sign-in routes, and a route behind the layer that answers with the token it received.
async fn app() -> Router {
    let bench = bench(300).await;
    // As the API's gate: the provider's access token, checked.
    let verifier = Arc::new(SIGNER.verifier(ISSUER, "amana-web"));
    let who: Who = Arc::new(move |token| {
        verifier
            .verify(token, *NOW as u64)
            .map(|claims| json!({ "subject": claims.subject, "username": claims.username, "roles": claims.roles }))
            .map_err(|_| (401, json!({ "error": "invalid token" })))
    });
    let auth = Auth::new(bench.sessions, who, AMANA, vec![]).unwrap().taking_passwords(Arc::new(AtomicBool::new(true)));
    let echo = |headers: HeaderMap| async move {
        headers.get(header::AUTHORIZATION).map(|v| v.to_str().unwrap().to_owned()).unwrap_or_default()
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

fn encoded(text: &str) -> String {
    url::form_urlencoded::byte_serialize(text.as_bytes()).collect()
}

/// Starts a sign-in back to `redirect`: where the provider sends the browser back.
async fn start(app: &Router, redirect: &str) -> String {
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER));
    let authorize = format!(
        "/api/auth/authorize?redirect_uri={}&state=s1&code_challenge={challenge}&code_challenge_method=S256",
        encoded(redirect)
    );
    let started = get_(app, &authorize, &[]).await;
    assert_eq!(started.status(), StatusCode::SEE_OTHER);
    assert_eq!(header(&started, header::SET_COOKIE), "", "no cookie");
    let asked = query(header(&started, header::LOCATION));
    format!("/api/auth/callback?state={}&code={}", asked["state"], asked["nonce"])
}

/// The code the app is sent back with.
fn code_in(response: &Response, redirect: &str) -> String {
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let location = header(response, header::LOCATION);
    assert!(location.starts_with(&format!("{redirect}?")), "{location}");
    let sent = query(location);
    assert_eq!(sent["state"], "s1");
    sent["code"].clone()
}

async fn claim(app: &Router, code: &str, verifier: &str, redirect: &str) -> Response {
    let body = format!(
        "grant_type=authorization_code&code={code}&code_verifier={verifier}&redirect_uri={}",
        encoded(redirect)
    );
    send(app, "POST", "/api/auth/token", &[], &body).await
}

/// Claims a code: the session token, as the app sends it.
async fn session_token(app: &Router, code: &str, redirect: &str) -> String {
    let granted = claim(app, code, VERIFIER, redirect).await;
    assert_eq!(granted.status(), StatusCode::OK);
    assert_eq!(header(&granted, header::CACHE_CONTROL), "no-store");
    let granted: serde_json::Value = serde_json::from_str(&text(granted).await).unwrap();
    assert_eq!(granted["token_type"], "Bearer");
    format!("Bearer {}", granted["access_token"].as_str().unwrap())
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_web_app_signs_in_and_the_routes_behind_get_the_provider_s_token() {
    let app = app().await;
    let redirect = "https://amana.example.org/";
    let back = start(&app, redirect).await;
    let code = code_in(&get_(&app, &back, &[]).await, redirect);
    let bearer = session_token(&app, &code, redirect).await;

    let echoed = text(get_(&app, "/api/echo", &[("authorization", &bearer)]).await).await;
    assert_eq!(generation(echoed.strip_prefix("Bearer ").unwrap()), 0);
    // No Origin needed: no browser sends the token by itself.
    assert_eq!(send(&app, "POST", "/api/echo", &[("authorization", &bearer)], "").await.status(), StatusCode::OK);
    // Without a session token, a request goes through untouched: the provider's token, as before.
    assert_eq!(text(get_(&app, "/api/echo", &[("authorization", "Bearer a.b.c")]).await).await, "Bearer a.b.c");

    let who: serde_json::Value =
        serde_json::from_str(&text(get_(&app, "/api/auth/session", &[("authorization", &bearer)]).await).await)
            .unwrap();
    assert_eq!((who["subject"].as_str(), who["username"].as_str()), (Some("u1"), Some("camille")));
    assert_eq!(who["roles"], json!(["amana-admin"]));

    let out = send(&app, "POST", "/api/auth/logout", &[("authorization", &bearer)], "").await;
    assert_eq!(out.status(), StatusCode::OK);
    let out: serde_json::Value = serde_json::from_str(&text(out).await).unwrap();
    let end_session = out["endSession"].as_str().unwrap();
    assert!(end_session.starts_with(&format!("{ISSUER}/protocol/openid-connect/logout?")));
    // With the session's ID token: the provider ends its session without asking.
    assert!(end_session.contains("id_token_hint="));
    assert_eq!(get_(&app, "/api/echo", &[("authorization", &bearer)]).await.status(), StatusCode::UNAUTHORIZED);
}

/// The consent page's hidden field: the consent to answer.
fn consent_of(page: &str) -> String {
    let start = page.find("name=consent value=\"").unwrap() + "name=consent value=\"".len();
    page[start..start + page[start..].find('"').unwrap()].to_owned()
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_desktop_app_signs_in_once_the_person_allows_it() {
    let app = app().await;
    let redirect = "http://127.0.0.1:5000/";
    let back = start(&app, redirect).await;
    let asked = get_(&app, &back, &[("accept-language", "fr-FR,fr;q=0.9")]).await;
    assert_eq!(asked.status(), StatusCode::OK);
    assert_eq!(header(&asked, header::X_FRAME_OPTIONS), "DENY");
    assert!(header(&asked, header::CONTENT_SECURITY_POLICY).contains("frame-ancestors 'none'"));
    let page = text(asked).await;
    assert!(page.contains("<strong>camille</strong>") && page.contains("Autoriser"));
    assert!(page.contains("<code>http://127.0.0.1:5000/</code>"));

    let allow = format!("consent={}&answer=allow", consent_of(&page));
    let code = code_in(&send(&app, "POST", "/api/auth/consent", &[], &allow).await, redirect);

    let refused = claim(&app, &code, "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXK", redirect).await;
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    assert_eq!(text(refused).await, r#"{"error":"invalid_grant"}"#);
    let bearer = session_token(&app, &code, redirect).await;
    // Whatever the case of the scheme.
    let lower = bearer.replacen("Bearer", "bearer", 1);
    let echoed = text(get_(&app, "/api/echo", &[("authorization", &lower)]).await).await;
    assert_eq!(generation(echoed.strip_prefix("Bearer ").unwrap()), 0);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_mobile_app_signs_in_through_its_scheme_once_the_person_allows_it() {
    let app = app().await;
    let redirect = "test.amana.mobile:/auth";
    let back = start(&app, redirect).await;
    let page = text(get_(&app, &back, &[("accept-language", "en")]).await).await;
    // Named as the provider's userinfo endpoint says, its ID token leaving the profile out.
    assert!(page.contains("<strong>camille</strong>") && page.contains("on this device"), "{page}");
    assert!(page.contains("<code>test.amana.mobile:/auth</code>"));
    let allow = format!("consent={}&answer=allow", consent_of(&page));
    let code = code_in(&send(&app, "POST", "/api/auth/consent", &[], &allow).await, redirect);
    let bearer = session_token(&app, &code, redirect).await;
    let who = get_(&app, "/api/auth/session", &[("authorization", &bearer)]).await;
    assert_eq!(who.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_sign_in_goes_nowhere_but_amana_or_a_loopback_port() {
    let app = app().await;
    let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    for redirect in [
        "https://evil.example/",
        "https://amana.example.org/a/..//evil.example",
        "https://amana.example.org/mail",
        "https://amana.example.org/?x=1",
        "http://127.0.0.1:5000/x",
        "amana://auth",
    ] {
        let start = format!(
            "/api/auth/authorize?redirect_uri={}&state=s1&code_challenge={challenge}&code_challenge_method=S256",
            encoded(redirect)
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
async fn an_installed_app_signs_in_with_a_password_as_oauth_answers() {
    let app = app().await;
    let password = |body: &'static str| send(&app, "POST", "/api/auth/password", &[], body);

    let signed = password("username=camille&password=right&app=desktop").await;
    assert_eq!(signed.status(), StatusCode::OK);
    assert_eq!(signed.headers()[header::CACHE_CONTROL], "no-store");
    let body: serde_json::Value = serde_json::from_str(&text(signed).await).unwrap();
    assert_eq!(body["token_type"], "Bearer");
    let handle = body["access_token"].as_str().unwrap().to_owned();
    // The routes behind get the provider's token for it.
    let echoed = text(get_(&app, "/api/echo", &[("authorization", &format!("Bearer {handle}"))]).await).await;
    assert_eq!(generation(echoed.strip_prefix("Bearer ").unwrap()), 0);

    let error = |response: Response| async move {
        let status = response.status();
        let body: serde_json::Value = serde_json::from_str(&text(response).await).unwrap();
        (status, body["error"].as_str().unwrap().to_owned())
    };
    let bad = |code: &str| (StatusCode::BAD_REQUEST, code.to_owned());
    assert_eq!(error(password("username=camille&password=wrong&app=mobile").await).await, bad("invalid_grant"));
    assert_eq!(error(password("username=temporary&password=x&app=mobile").await).await, bad("interaction_required"));
    // Disabled or unknown, the answer is the same: nobody learns which accounts exist.
    assert_eq!(error(password("username=disabled&password=x&app=mobile").await).await, bad("invalid_grant"));
    // The web app signs in on the provider's page; an app must say which it is.
    assert_eq!(error(password("username=camille&password=right&app=web").await).await, bad("invalid_request"));
    assert_eq!(error(password("username=camille&password=right").await).await, bad("invalid_request"));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn no_password_is_taken_while_the_provider_takes_none_from_this_service() {
    let bench = bench(300).await;
    let provided = bench.provided.clone();
    let who: Who = Arc::new(|_| Ok(json!({})));
    let passwords = Arc::new(AtomicBool::new(false));
    let auth = Auth::new(bench.sessions, who, AMANA, vec![]).unwrap().taking_passwords(passwords.clone());
    let app = Router::new().nest("/api/auth", auth.router());
    let password = || send(&app, "POST", "/api/auth/password", &[], "username=camille&password=right&app=mobile");

    let refused = password().await;
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    assert!(text(refused).await.contains("unsupported_grant_type"));
    assert_eq!(provided.lock().unwrap().passwords, 0);
    // Once the provider takes them, as the setup reads it.
    passwords.store(true, std::sync::atomic::Ordering::Relaxed);
    assert_eq!(password().await.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn passwords_are_guessed_ten_times_a_minute_at_most() {
    let app = app().await;
    for _ in 0..10 {
        let response =
            send(&app, "POST", "/api/auth/password", &[], "username=camille&password=wrong&app=mobile").await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    let response = send(&app, "POST", "/api/auth/password", &[], "username=camille&password=right&app=mobile").await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_token_endpoint_answers_as_oauth_says() {
    let app = app().await;
    let malformed = send(&app, "POST", "/api/auth/token", &[], "grant_type=authorization_code").await;
    assert_eq!(malformed.status(), StatusCode::BAD_REQUEST);
    assert_eq!(header(&malformed, header::PRAGMA), "no-cache");
    assert_eq!(text(malformed).await, r#"{"error":"invalid_request"}"#);
    let other = "grant_type=password&code=c&code_verifier=v&redirect_uri=r";
    assert_eq!(
        text(send(&app, "POST", "/api/auth/token", &[], other).await).await,
        r#"{"error":"unsupported_grant_type"}"#
    );
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_request_with_two_authorization_headers_is_refused() {
    let app = app().await;
    let unknown = format!("Bearer {}", "A".repeat(43));
    let both = get_(&app, "/api/echo", &[("authorization", &unknown), ("authorization", "Bearer a.b.c")]).await;
    assert_eq!(both.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn an_unknown_session_token_is_refused() {
    let app = app().await;
    let unknown = format!("Bearer {}", "A".repeat(43));
    assert_eq!(get_(&app, "/api/echo", &[("authorization", &unknown)]).await.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        get_(&app, "/api/auth/session", &[("authorization", &unknown)]).await.status(),
        StatusCode::UNAUTHORIZED
    );
}
