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
    sqlx::raw_sql(include_str!("../migrations/0002_channel_visibility.sql")).execute(&db).await.unwrap();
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
    let messages = format!("{path}/{}/messages", dm["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &messages, "lea", Value::Null).await, (StatusCode::OK, json!([])));
    let (status, root) = request(&app, "POST", &messages, "alice", json!({"body":"Salut Léa"})).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(uuid::Uuid::parse_str(root["id"].as_str().unwrap()).unwrap().get_version_num(), 7);
    assert_eq!(root["conversation_id"], dm["id"]);
    assert_eq!(root["author_subject"], "alice");
    assert_eq!(root["body"], "Salut Léa");
    assert!(root["created_at_ms"].is_i64());
    let (status, reply) = request(&app, "POST", &messages, "lea", json!({"body":"Salut","parent_id":root["id"]})).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(reply["parent_id"], root["id"]);
    assert_eq!(request(&app, "GET", &messages, "lea", Value::Null).await.1, json!([reply, root]));
    let older = format!("{messages}?before={}", reply["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &older, "alice", Value::Null).await.1, json!([root]));
    for denied in [("GET", Value::Null), ("POST", json!({"body":"Hi"}))] {
        assert_eq!(request(&app, denied.0, &messages, "paul", denied.1).await.0, StatusCode::NOT_FOUND);
    }
    let other = format!("{path}/{}/messages", channel.1["id"].as_str().unwrap());
    for (where_, payload) in [
        (&other, json!({"body":"Cross channel","parent_id":root["id"]})),
        (&messages, json!({"body":"Nested","parent_id":reply["id"]})),
        (&messages, json!({"body":"  "})),
    ] {
        assert_eq!(request(&app, "POST", where_, "alice", payload).await.0, StatusCode::BAD_REQUEST);
    }
    let room = format!("{path}/{}", channel.1["id"].as_str().unwrap());
    let browse = format!("{path}/public");
    let join = format!("{room}/join");
    assert_eq!(request(&app, "GET", &browse, "lea", Value::Null).await.1, json!([]));
    assert_eq!(request(&app, "POST", &join, "lea", Value::Null).await.0, StatusCode::NOT_FOUND);
    let public = json!({"visibility":"public"});
    assert_eq!(request(&app, "PATCH", &room, "paul", public.clone()).await.0, StatusCode::NOT_FOUND);
    assert_eq!(request(&app, "PATCH", &room, "alice", public).await.1["visibility"], "public");
    assert_eq!(
        request(&app, "GET", &browse, "lea", Value::Null).await.1,
        json!([{"id":channel.1["id"],"name":"Support"}])
    );
    assert_eq!(request(&app, "GET", &other, "lea", Value::Null).await.0, StatusCode::NOT_FOUND);
    for _ in 0..2 {
        assert_eq!(
            request(&app, "POST", &join, "lea", Value::Null).await.1["members"],
            json!(["alice", "lea", "paul"])
        );
    }
    assert_eq!(request(&app, "GET", &browse, "lea", Value::Null).await.1, json!([]));
    assert_eq!(request(&app, "GET", &other, "lea", Value::Null).await.0, StatusCode::OK);
    let private = json!({"visibility":"private"});
    assert_eq!(request(&app, "PATCH", &room, "alice", private).await.1["visibility"], "private");
    let created =
        request(&app, "POST", path, "alice", json!({"kind":"channel","name":"Planning","visibility":"public"})).await;
    assert_eq!(created.0, StatusCode::CREATED);
    let planning = format!("{path}/{}", created.1["id"].as_str().unwrap());
    let private = json!({"visibility":"private","add_members":["paul"]});
    assert_eq!(request(&app, "PATCH", &planning, "alice", private).await.1["members"], json!(["alice", "paul"]));
    assert_eq!(request(&app, "GET", &browse, "lea", Value::Null).await.1, json!([]));
    assert_eq!(request(&app, "POST", &format!("{planning}/join"), "lea", Value::Null).await.0, StatusCode::NOT_FOUND);
    server.abort();
}
