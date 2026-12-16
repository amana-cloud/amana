mod attachments;
mod calls;
mod conversations;
mod domain;
mod emoji;
mod error;
mod events;
mod messages;
mod migrations;
mod presence;
mod quiet;
mod view;

use std::{env, sync::Arc, time::Duration};

use axum::extract::{DefaultBodyLimit, FromRequestParts, State};
use axum::http::{StatusCode, header, request::Parts};
use axum::{
    Json, Router,
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, postgres::PgPoolOptions};
use ureq::Agent;

#[derive(Clone)]
struct App {
    calls: Option<Arc<calls::LiveKit>>,
    me_url: String,
    agent: Agent,
    db: PgPool,
    /// Where attachments are kept; none when no storage is set, and attachments are refused.
    files: Option<attachments::Files>,
    /// Where the changes heard from the database reach the open event streams.
    events: events::Hub,
    /// Conversations may be encrypted end to end (TIMU_ENCRYPTION): offered once every client of
    /// the deployment reads them.
    encryption: bool,
}

#[derive(Serialize, Deserialize)]
struct Person {
    id: String,
    #[serde(default, skip_serializing)]
    colleagues: Vec<Colleague>,
    /// Administers the organization (sync's /api/me): manages every channel.
    #[serde(default)]
    admin: bool,
    /// The organization's groups, each with its members: a message names them with @.
    #[serde(default, skip_serializing)]
    groups: Vec<Group>,
}

#[derive(Deserialize)]
struct Group {
    id: String,
    members: Vec<String>,
}

#[derive(Deserialize)]
struct Colleague {
    id: String,
}

impl FromRequestParts<App> for Person {
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, state: &App) -> Result<Self, StatusCode> {
        let headers = &parts.headers;
        let agent = state.agent.clone();
        let me_url = state.me_url.clone();
        let (scheme, token) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split_once(' '))
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if !scheme.eq_ignore_ascii_case("bearer") || token.trim().is_empty() {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let bearer = format!("Bearer {token}");
        tokio::task::spawn_blocking(move || {
            let mut response = agent
                .get(&me_url)
                .header("Authorization", bearer)
                .call()
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            match response.status() {
                StatusCode::OK => response.body_mut().read_json::<Person>().map_err(|_| StatusCode::BAD_GATEWAY),
                StatusCode::UNAUTHORIZED => Err(StatusCode::UNAUTHORIZED),
                StatusCode::FORBIDDEN => Err(StatusCode::FORBIDDEN),
                _ => Err(StatusCode::SERVICE_UNAVAILABLE),
            }
        })
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
    }
}

/// The person, and what this Timu offers them.
#[derive(Serialize)]
struct Me {
    #[serde(flatten)]
    person: Person,
    /// They may encrypt conversations end to end.
    encryption: bool,
}

async fn me(person: Person, State(state): State<App>) -> Json<Me> {
    Json(Me { person, encryption: state.encryption })
}

fn router(
    sync_url: &str,
    db: PgPool,
    files: Option<attachments::Files>,
    events: events::Hub,
    calls: Option<Arc<calls::LiveKit>>,
    encryption: bool,
) -> Router {
    let agent = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let me_url = format!("{}/api/me", sync_url.trim_end_matches('/'));
    let state = App { calls, me_url, agent, db, files, events, encryption };
    Router::new()
        .route("/timu/health", get(|| async { StatusCode::OK }))
        .route("/timu/calls/incoming", get(calls::incoming))
        .route("/timu/calls/{call}/dismiss", post(calls::dismiss))
        .route("/timu/conversations/{id}/call", get(calls::current).post(calls::start))
        .route("/timu/conversations/{id}/call/{call}/join", post(calls::join))
        .route("/timu/livekit/webhook", post(calls::webhook))
        .route("/timu/search", get(messages::search))
        .route("/timu/me", get(me))
        .route("/timu/conversations/{id}/typing", post(events::typing))
        .route("/timu/events", get(events::stream))
        .route("/timu/conversations", get(conversations::list).post(conversations::open))
        .route("/timu/conversations/public", get(conversations::discover))
        .route("/timu/conversations/{id}/join", post(conversations::join))
        .route(
            "/timu/conversations/{id}",
            get(conversations::show).patch(conversations::manage).delete(conversations::delete),
        )
        .route("/timu/conversations/{id}/leave", post(conversations::leave))
        .route("/timu/conversations/{id}/encryption", post(conversations::encrypt))
        .route("/timu/conversations/{id}/preferences", axum::routing::patch(conversations::preferences))
        .route("/timu/do-not-disturb", get(quiet::read).put(quiet::write))
        .route("/timu/emoji", get(emoji::list).post(emoji::add).layer(DefaultBodyLimit::max(emoji::MAX_SIZE + 1)))
        .route("/timu/emoji/{name}", get(emoji::image).delete(emoji::remove))
        .route("/timu/presence", get(presence::everyone).post(presence::seen))
        .route("/timu/me/status", axum::routing::put(presence::set_status).delete(presence::clear_status))
        .route("/timu/me/away", axum::routing::put(presence::set_away))
        .route("/timu/admin/channels", get(conversations::administered))
        .route("/timu/conversations/{id}/messages", get(messages::history).post(messages::send))
        .route("/timu/conversations/{id}/read", post(messages::read))
        .route(
            "/timu/conversations/{id}/messages/{message}",
            axum::routing::patch(messages::change).delete(messages::delete),
        )
        .route("/timu/conversations/{id}/messages/{root}/replies", get(messages::replies))
        .route("/timu/conversations/{id}/messages/{root}/read", post(messages::read_thread))
        .route("/timu/conversations/{id}/messages/{root}/reactions", post(messages::react))
        .route(
            "/timu/conversations/{id}/attachments",
            post(attachments::upload).layer(DefaultBodyLimit::max(attachments::MAX_SIZE)),
        )
        .route("/timu/conversations/{id}/attachments/{attachment}", get(attachments::download))
        .route("/timu/unread", get(messages::unread))
        .route("/timu/notifications", get(messages::notifications))
        .route("/timu/notifications/read", post(messages::read_notifications))
        .with_state(state)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let listen = env::var("TIMU_LISTEN").unwrap_or_else(|_| "127.0.0.1:8591".into());
    let sync = env::var("SYNC_URL").unwrap_or_else(|_| "http://127.0.0.1:8590".into());
    let url = env::var("TIMU_DATABASE_URL").unwrap_or_else(|_| "postgresql:///timu?user=timu".into());
    let db = PgPoolOptions::new().connect_lazy(&url)?;
    migrations::run(&db).await?;
    let files = files()?;
    if let Some(files) = &files {
        tokio::spawn(attachments::remove_unsent(db.clone(), files.clone()));
    } else {
        eprintln!("Timu: no TIMU_S3_BUCKET, attachments are refused");
    }
    let calls = calls::LiveKit::from_env()?.map(Arc::new);
    if let Some(service) = calls.clone() {
        tokio::spawn(calls::reconcile_loop(db.clone(), service));
    }
    let hub = events::Hub::new();
    tokio::spawn(events::relay(db.clone(), hub.clone()));
    let listener = tokio::net::TcpListener::bind(listen).await?;
    eprintln!("Timu listening on {}", listener.local_addr()?);
    let encryption = env::var("TIMU_ENCRYPTION").is_ok_and(|value| value == "on");
    if encryption {
        eprintln!("Timu: conversations may be encrypted end to end");
    }
    let mut app = router(&sync, db, files, hub, calls, encryption);
    // The web app, when it is served at its own address, calls Timu from there.
    if let Some(web_url) = env::var("WEB_URL").ok().filter(|v| !v.is_empty()) {
        app = app.layer(cors(&web_url)?);
        eprintln!("Timu: called by the web app at {web_url}");
    }
    Ok(axum::serve(listener, app).await?)
}

/// Lets the web app, served at its own address `web_url` (`WEB_URL`), call Timu (CORS). It sends a
/// bearer token, never cookies: no credentials are allowed.
fn cors(web_url: &str) -> Result<tower_http::cors::CorsLayer, Box<dyn std::error::Error>> {
    use axum::http::{HeaderName, HeaderValue, Method, Uri};
    let invalid = || format!("WEB_URL must be an http(s) address, got \"{web_url}\"");
    let uri: Uri = web_url.parse().map_err(|_| invalid())?;
    let (Some(scheme), Some(authority)) = (uri.scheme_str(), uri.authority()) else { return Err(invalid().into()) };
    if !matches!(scheme, "http" | "https") || authority.as_str().contains('@') {
        return Err(invalid().into());
    }
    let origin = HeaderValue::from_str(&format!("{scheme}://{}", authority.as_str().to_ascii_lowercase()))?;
    Ok(tower_http::cors::CorsLayer::new()
        .allow_origin(origin)
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::PATCH, Method::DELETE])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            HeaderName::from_static("x-amana-device"),
        ])
        .expose_headers([header::RETRY_AFTER])
        .max_age(Duration::from_secs(600)))
}

/// The S3 bucket attachments are kept in, from TIMU_S3_*, and the antivirus from TIMU_CLAMD.
fn files() -> Result<Option<attachments::Files>, Box<dyn std::error::Error>> {
    let var = |name: &str| env::var(name).ok().filter(|v| !v.is_empty());
    let Some(bucket) = var("TIMU_S3_BUCKET") else { return Ok(None) };
    let required = |name: &str| var(name).ok_or_else(|| format!("{name} must be set with TIMU_S3_BUCKET"));
    let url = required("TIMU_S3_URL")?;
    let store = object_store::aws::AmazonS3Builder::new()
        .with_bucket_name(bucket)
        .with_endpoint(&url)
        .with_allow_http(url.starts_with("http://"))
        .with_region(var("TIMU_S3_REGION").unwrap_or_else(|| "us-east-1".into()))
        .with_access_key_id(required("TIMU_S3_ACCESS_KEY")?)
        .with_secret_access_key(required("TIMU_S3_SECRET_KEY")?)
        // Self-hosted storage names the bucket in the path, not as a subdomain.
        .with_virtual_hosted_style_request(false)
        .build()?;
    Ok(Some(attachments::Files { store: Arc::new(store), clamd: var("TIMU_CLAMD") }))
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::{HeaderMap, Request};
    use tower::ServiceExt;

    use super::*;

    #[tokio::test]
    async fn the_web_app_at_its_own_address_may_call_and_no_other_origin() {
        let app = Router::new()
            .route("/timu/health", get(|| async { StatusCode::OK }))
            .layer(cors("https://amana.example.com/").unwrap());
        let call = |origin: &'static str, preflight: bool| {
            let mut request = Request::builder().uri("/timu/health").header(header::ORIGIN, origin);
            if preflight {
                request = request
                    .method("OPTIONS")
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
                    .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "authorization");
            }
            app.clone().oneshot(request.body(Body::empty()).unwrap())
        };
        let answered = call("https://amana.example.com", false).await.unwrap();
        assert_eq!(answered.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://amana.example.com");
        let preflight = call("https://amana.example.com", true).await.unwrap();
        assert_eq!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://amana.example.com");
        assert!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS].to_str().unwrap().contains("authorization"));
        let elsewhere = call("https://elsewhere.example.com", false).await.unwrap();
        // Told the web app's origin, not its own: the browser keeps the answer from it.
        assert_eq!(elsewhere.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "https://amana.example.com");
        assert!(cors("amana.example.com").is_err());
    }

    #[tokio::test]
    async fn health_is_public_and_me_uses_the_users_sync_session() {
        let upstream = Router::new().route(
            "/api/me",
            get(|headers: HeaderMap| async move {
                match headers[header::AUTHORIZATION].to_str().unwrap() {
                    "Bearer active" => (StatusCode::OK, r#"{"id":"u1","colleagues":[]}"#),
                    "Bearer disabled" => (StatusCode::FORBIDDEN, ""),
                    _ => (StatusCode::UNAUTHORIZED, ""),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let db = PgPoolOptions::new().connect_lazy("postgresql:///timu").unwrap();
        let app =
            router(&format!("http://{}", listener.local_addr().unwrap()), db, None, events::Hub::new(), None, false);
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let call = |path, token: Option<&str>| {
            let mut request = Request::get(path);
            if let Some(token) = token {
                request = request.header(header::AUTHORIZATION, token);
            }
            app.clone().oneshot(request.body(Body::empty()).unwrap())
        };
        assert_eq!(call("/timu/health", None).await.unwrap().status(), StatusCode::OK);
        let response = call("/timu/me", Some("Bearer active")).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            &to_bytes(response.into_body(), 100).await.unwrap()[..],
            br#"{"id":"u1","admin":false,"encryption":false}"#
        );
        for (token, status) in [
            (None, StatusCode::UNAUTHORIZED),
            (Some("Bearer invalid"), StatusCode::UNAUTHORIZED),
            (Some("Bearer disabled"), StatusCode::FORBIDDEN),
        ] {
            assert_eq!(call("/timu/me", token).await.unwrap().status(), status);
        }
        server.abort();
        let _ = server.await;
        assert_eq!(call("/timu/me", Some("Bearer active")).await.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
    }
}

#[cfg(test)]
mod api_tests;
