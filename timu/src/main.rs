mod conversations;
mod messages;

use std::{env, time::Duration};

use axum::extract::FromRequestParts;
use axum::http::{StatusCode, header, request::Parts};
use axum::{
    Json, Router,
    routing::{get, patch, post},
};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, postgres::PgPoolOptions};
use ureq::Agent;

#[derive(Clone)]
struct App {
    me_url: String,
    agent: Agent,
    db: PgPool,
}

#[derive(Serialize, Deserialize)]
struct Person {
    id: String,
    #[serde(default, skip_serializing)]
    colleagues: Vec<Colleague>,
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

async fn me(person: Person) -> Json<Person> {
    Json(person)
}

fn router(sync_url: &str, db: PgPool) -> Router {
    let agent = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let state = App { me_url: format!("{}/api/me", sync_url.trim_end_matches('/')), agent, db };
    Router::new()
        .route("/timu/health", get(|| async { StatusCode::OK }))
        .route("/timu/me", get(me))
        .route("/timu/conversations", get(conversations::list).post(conversations::open))
        .route("/timu/conversations/public", get(conversations::discover))
        .route("/timu/conversations/{id}/join", post(conversations::join))
        .route("/timu/conversations/{id}", patch(conversations::manage))
        .route("/timu/conversations/{id}/messages", get(messages::history).post(messages::send))
        .route("/timu/conversations/{id}/read", post(messages::read))
        .route("/timu/conversations/{id}/messages/{root}/replies", get(messages::replies))
        .route("/timu/conversations/{id}/messages/{root}/read", post(messages::read_thread))
        .route("/timu/conversations/{id}/messages/{root}/reactions", post(messages::react))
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
    let listener = tokio::net::TcpListener::bind(listen).await?;
    eprintln!("Timu listening on {}", listener.local_addr()?);
    Ok(axum::serve(listener, router(&sync, db)).await?)
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::{HeaderMap, Request};
    use tower::ServiceExt;

    use super::*;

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
        let app = router(&format!("http://{}", listener.local_addr().unwrap()), db);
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
        assert_eq!(&to_bytes(response.into_body(), 100).await.unwrap()[..], br#"{"id":"u1"}"#);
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
