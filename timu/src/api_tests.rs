use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request};
use serde_json::{Value, json};
use tower::ServiceExt;

use super::*;

async fn request(app: &Router, method: &str, path: &str, user: &str, input: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::AUTHORIZATION, format!("Bearer {user}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(input.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 2_000_000).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
#[ignore = "requires an empty, disposable TIMU_TEST_DATABASE_URL"]
async fn conversations_are_private_to_their_members() {
    let db = PgPool::connect(&env::var("TIMU_TEST_DATABASE_URL").unwrap()).await.unwrap();
    sqlx::raw_sql(include_str!("../migrations/0001_conversations.sql")).execute(&db).await.unwrap();
    let upstream = Router::new().route(
        "/api/me",
        get(|headers: HeaderMap| async move {
            let users = ["alice", "lea", "paul"];
            let token = headers[header::AUTHORIZATION].to_str().unwrap();
            let id = token.strip_prefix("Bearer ").unwrap();
            if !users.contains(&id) {
                return Err(StatusCode::UNAUTHORIZED);
            }
            let colleagues: Vec<_> = users.iter().filter(|user| **user != id).map(|id| json!({"id":id})).collect();
            Ok(Json(json!({"id": id, "colleagues":colleagues})))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app = router(&format!("http://{}", listener.local_addr().unwrap()), db);
    let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });

    let path = "/timu/conversations";
    let (a, b) = tokio::join!(
        request(&app, "POST", path, "alice", json!({"kind":"direct","members":["lea","lea"]})),
        request(&app, "POST", path, "lea", json!({"kind":"direct","members":["alice"]})),
    );
    let mut statuses = [a.0, b.0];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CREATED]);
    assert_eq!(a.1, b.1);
    let dm = a.1;
    assert_eq!(uuid::Uuid::parse_str(dm["id"].as_str().unwrap()).unwrap().get_version_num(), 7);
    assert_eq!(dm["members"], json!(["alice", "lea"]));
    assert_eq!(request(&app, "GET", path, "lea", Value::Null).await.1, json!([dm]));
    assert_eq!(request(&app, "GET", path, "paul", Value::Null).await.1, json!([]));
    let channel =
        request(&app, "POST", path, "alice", json!({"kind":"channel","name":" Support ","members":["paul"]})).await;
    assert_eq!(channel.0, StatusCode::CREATED);
    assert_eq!(channel.1["name"], "Support");
    assert_eq!(request(&app, "GET", path, "paul", Value::Null).await.1, json!([channel.1]));
    let older = format!("{path}?before={}", channel.1["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &older, "alice", Value::Null).await.1, json!([dm]));
    for invalid in [
        json!({"kind":"direct","members":["missing"]}),
        json!({"kind":"direct","members":["alice"]}),
        json!({"kind":"channel","name":" "}),
    ] {
        assert_eq!(request(&app, "POST", path, "alice", invalid).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(request(&app, "GET", path, "invalid", Value::Null).await.0, StatusCode::UNAUTHORIZED);
    server.abort();
}
