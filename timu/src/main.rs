use std::{env, io, time::Duration};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::{Json, Router, routing::get};
use serde::{Deserialize, Serialize};
use ureq::Agent;

#[derive(Clone)]
struct Sync {
    me_url: String,
    agent: Agent,
}

#[derive(Serialize, Deserialize)]
struct Person {
    id: String,
}

async fn me(State(sync): State<Sync>, headers: HeaderMap) -> Result<Json<Person>, StatusCode> {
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
        let mut response = sync
            .agent
            .get(&sync.me_url)
            .header("Authorization", bearer)
            .call()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        match response.status() {
            StatusCode::OK => response.body_mut().read_json::<Person>().map(Json).map_err(|_| StatusCode::BAD_GATEWAY),
            StatusCode::UNAUTHORIZED => Err(StatusCode::UNAUTHORIZED),
            StatusCode::FORBIDDEN => Err(StatusCode::FORBIDDEN),
            _ => Err(StatusCode::SERVICE_UNAVAILABLE),
        }
    })
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
}

fn router(sync_url: &str) -> Router {
    let agent = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(10)))
        .build()
        .into();
    let sync = Sync { me_url: format!("{}/api/me", sync_url.trim_end_matches('/')), agent };
    Router::new().route("/timu/health", get(|| async { StatusCode::OK })).route("/timu/me", get(me)).with_state(sync)
}

#[tokio::main]
async fn main() -> io::Result<()> {
    let listen = env::var("TIMU_LISTEN").unwrap_or_else(|_| "127.0.0.1:8591".into());
    let sync = env::var("SYNC_URL").unwrap_or_else(|_| "http://127.0.0.1:8590".into());
    let listener = tokio::net::TcpListener::bind(listen).await?;
    eprintln!("Timu listening on {}", listener.local_addr()?);
    axum::serve(listener, router(&sync)).await
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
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
        let app = router(&format!("http://{}", listener.local_addr().unwrap()));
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
