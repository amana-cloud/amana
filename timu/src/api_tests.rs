use axum::body::{Body, Bytes, to_bytes};
use axum::http::{HeaderMap, Request};
use base64::Engine;
use futures_util::{Stream, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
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

/// A file sent as the request's body, as the web app sends it.
async fn upload(app: &Router, path: &str, user: &str, content_type: &str, data: &'static [u8]) -> (StatusCode, Value) {
    let request = Request::post(path)
        .header(header::AUTHORIZATION, format!("Bearer {user}"))
        .header(header::CONTENT_TYPE, content_type)
        .body(Body::from(data))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 2_000_000).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// A person's event stream, as the web app opens it.
async fn events(app: &Router, user: &str) -> impl Stream<Item = Result<Bytes, axum::Error>> + Unpin {
    let request = Request::get("/timu/events")
        .header(header::AUTHORIZATION, format!("Bearer {user}"))
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "text/event-stream");
    response.into_body().into_data_stream()
}

/// The next event of a stream, its name and data, skipping the pings.
async fn next_event(stream: &mut (impl Stream<Item = Result<Bytes, axum::Error>> + Unpin)) -> (String, Value) {
    let mut buffer = String::new();
    loop {
        if let Some(end) = buffer.find("\n\n") {
            let frame: String = buffer.drain(..end + 2).collect();
            let field = |name: &str| frame.lines().find_map(|l| l.strip_prefix(name)).map(str::to_owned);
            if let (Some(name), Some(data)) = (field("event: "), field("data: ")) {
                return (name, serde_json::from_str(&data).unwrap());
            }
            continue;
        }
        let chunk = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next()).await;
        buffer.push_str(std::str::from_utf8(&chunk.expect("an event in time").unwrap().unwrap()).unwrap());
    }
}

async fn download(app: &Router, path: &str, user: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
    let request =
        Request::get(path).header(header::AUTHORIZATION, format!("Bearer {user}")).body(Body::empty()).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let (status, headers) = (response.status(), response.headers().clone());
    (status, headers, to_bytes(response.into_body(), 2_000_000).await.unwrap().to_vec())
}

/// Timu as the tests use it, its encryption offered, on a sync that knows a few people: its app,
/// its event hub and calls, and the server answering for sync.
struct Served {
    app: Router,
    hub: events::Hub,
    service: Arc<calls::LiveKit>,
    server: tokio::task::JoinHandle<()>,
}

async fn serve(db: &PgPool) -> Served {
    migrations::run(db).await.unwrap();
    let upstream = Router::new().route(
        "/api/me",
        get(|headers: HeaderMap| async move {
            let users = ["alice", "lea", "paul", "root", "nina", "omar", "pia"];
            let token = headers[header::AUTHORIZATION].to_str().unwrap();
            let id = token.strip_prefix("Bearer ").unwrap();
            if !users.contains(&id) {
                return Err(StatusCode::UNAUTHORIZED);
            }
            let colleagues: Vec<_> = users.iter().filter(|user| **user != id).map(|id| json!({"id":id})).collect();
            // Root administers the organization.
            let groups = json!([{"id":"g-equipe","name":"equipe","members":["lea","paul"]}]);
            Ok(Json(json!({"id": id, "colleagues":colleagues, "admin": id == "root", "groups": groups})))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let files = attachments::Files { store: Arc::new(object_store::memory::InMemory::new()), clamd: None };
    let hub = events::Hub::new();
    let host = format!("http://{}", listener.local_addr().unwrap());
    // The Twirp mock returns an empty protobuf Room and ListRoomsResponse.
    let upstream = upstream
        .route("/twirp/livekit.RoomService/CreateRoom", post(|| async { StatusCode::OK }))
        .route("/twirp/livekit.RoomService/ListRooms", post(|| async { StatusCode::OK }));
    let service = Arc::new(calls::LiveKit::new("ws://localhost".into(), &host, "test".into(), "test-secret".into()));
    let app = router(&host, db.clone(), Some(files), hub.clone(), Some(service.clone()), true);
    let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
    Served { app, hub, service, server }
}

#[tokio::test]
#[ignore = "requires an empty, disposable TIMU_TEST_DATABASE_URL"]
async fn conversations_are_private_to_their_members() {
    let db = PgPool::connect(&env::var("TIMU_TEST_DATABASE_URL").unwrap()).await.unwrap();
    let Served { app, hub, service, server } = serve(&db).await;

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
    let call_path = format!("{path}/{}/call", dm["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &call_path, "lea", Value::Null).await.1["id"], Value::Null);
    let (a, b) = tokio::join!(
        request(&app, "POST", &call_path, "alice", Value::Null),
        request(&app, "POST", &call_path, "lea", Value::Null)
    );
    assert_eq!(a, b);
    assert_eq!(a.0, StatusCode::OK);
    let call = a.1.as_str().unwrap();
    let join = format!("{call_path}/{call}/join");
    for (method, path) in [("GET", &call_path), ("POST", &call_path), ("POST", &join)] {
        assert_eq!(request(&app, method, path, "paul", Value::Null).await.0, StatusCode::NOT_FOUND);
    }
    let incoming = "/timu/calls/incoming";
    let alice_invites = request(&app, "GET", incoming, "alice", Value::Null).await.1;
    let (recipient, caller) = if alice_invites == json!([]) { ("lea", "alice") } else { ("alice", "lea") };
    let invites = request(&app, "GET", incoming, recipient, Value::Null).await.1;
    assert_eq!(invites.as_array().unwrap().len(), 1);
    assert_eq!(invites[0]["id"], call);
    assert_eq!(invites[0]["caller"], caller);
    for user in ["paul", caller] {
        assert_eq!(request(&app, "GET", incoming, user, Value::Null).await.1, json!([]));
    }
    for user in ["alice", "lea"] {
        let (code, admission) = request(&app, "POST", &join, user, Value::Null).await;
        assert_eq!(code, StatusCode::OK);
        let claims = livekit_api::access_token::TokenVerifier::with_api_key("test", "test-secret")
            .verify(admission["token"].as_str().unwrap())
            .unwrap();
        assert_eq!(claims.sub, user);
        assert!(claims.video.room_join && !claims.video.room_admin);
        assert_eq!(claims.video.room, format!("timu-{call}"));
    }
    assert_eq!(
        request(
            &app,
            "POST",
            "/timu/livekit/webhook",
            "alice",
            json!({"event":"room_finished","room":{"name":format!("timu-{call}")}})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(request(&app, "GET", &call_path, "alice", Value::Null).await.1["id"], call);
    assert_eq!(request(&app, "GET", incoming, recipient, Value::Null).await.1, json!([]));
    calls::reconcile(&db, &service).await.unwrap();
    assert_eq!(request(&app, "POST", &join, "alice", Value::Null).await.0, StatusCode::NOT_FOUND);
    let (code, next) = request(&app, "POST", &call_path, "alice", Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_ne!(next, call);
    let invitations = request(&app, "GET", incoming, "lea", Value::Null).await.1;
    assert_eq!(invitations[0]["id"], next);
    let dismiss = format!("/timu/calls/{}/dismiss", next.as_str().unwrap());
    assert_eq!(request(&app, "POST", &dismiss, "paul", Value::Null).await.0, StatusCode::NO_CONTENT);
    assert_eq!(request(&app, "GET", incoming, "lea", Value::Null).await.1, invitations);
    assert_eq!(request(&app, "POST", &dismiss, "lea", Value::Null).await.0, StatusCode::NO_CONTENT);
    assert_eq!(request(&app, "GET", incoming, "lea", Value::Null).await.1, json!([]));
    let webhook = format!(r#"{{"event":"room_finished","room":{{"name":"timu-{call}"}}}}"#);
    let digest = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(webhook.as_bytes()));
    let signature = livekit_api::access_token::AccessToken::with_api_key("test", "test-secret")
        .with_sha256(&digest)
        .to_jwt()
        .unwrap();
    let deliver = |body: String| {
        app.clone().oneshot(
            Request::post("/timu/livekit/webhook")
                .header(header::AUTHORIZATION, &signature)
                .body(Body::from(body))
                .unwrap(),
        )
    };
    assert_eq!(
        deliver(webhook.replace(call, next.as_str().unwrap())).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    // A genuine delayed (or repeated) finish for an old call cannot remove its replacement.
    for _ in 0..2 {
        assert_eq!(deliver(webhook.clone()).await.unwrap().status(), StatusCode::NO_CONTENT);
    }
    assert_eq!(request(&app, "GET", &call_path, "lea", Value::Null).await.1["id"], next);
    let channel =
        request(&app, "POST", path, "alice", json!({"kind":"channel","name":" Support ","members":["paul"]})).await;
    assert_eq!(channel.0, StatusCode::CREATED);
    assert_eq!(channel.1["name"], "Support");
    let channel_call = format!("{path}/{}/call", channel.1["id"].as_str().unwrap());
    assert_eq!(request(&app, "POST", &channel_call, "alice", Value::Null).await.0, StatusCode::NOT_FOUND);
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
    // Events: Léa and Paul listen; once the database is heard, everyone is told to read again.
    let (mut lea_events, mut paul_events) = (events(&app, "lea").await, events(&app, "paul").await);
    let relay = tokio::spawn(events::relay(db.clone(), hub));
    assert_eq!(next_event(&mut lea_events).await, ("resync".into(), json!({})));
    assert_eq!(next_event(&mut paul_events).await, ("resync".into(), json!({})));
    let (status, root) = request(&app, "POST", &messages, "alice", json!({"body":"Salut Léa"})).await;
    assert_eq!(status, StatusCode::CREATED);
    // Léa hears of Alice's message, Paul, not a member, does not: his next event is his channel's.
    let told = json!({"kind":"message","conversation_id":dm["id"],"message_id":root["id"]});
    assert_eq!(next_event(&mut lea_events).await, ("message".into(), told));
    let support = format!("{path}/{}/messages", channel.1["id"].as_str().unwrap());
    let (_, note) = request(&app, "POST", &support, "alice", json!({"body":"Bienvenue"})).await;
    let (name, data) = next_event(&mut paul_events).await;
    assert_eq!((name.as_str(), &data["message_id"]), ("message", &note["id"]));
    // What Paul reads is for him alone: Léa's next event is Alice's next message.
    let read = format!("{path}/{}/read", channel.1["id"].as_str().unwrap());
    assert_eq!(request(&app, "POST", &read, "paul", json!({"message_id":note["id"]})).await.0, StatusCode::NO_CONTENT);
    let told = json!({"kind":"read","conversation_id":channel.1["id"]});
    assert_eq!(next_event(&mut paul_events).await, ("read".into(), told));
    let dm_id = uuid::Uuid::parse_str(dm["id"].as_str().unwrap()).unwrap();
    events::publish(&db, events::Event::conversation(dm_id)).await.unwrap();
    assert_eq!(next_event(&mut lea_events).await.0, "conversation");
    // An emoji put on a message, then taken off: Léa sees both.
    let eyes = format!("{messages}/{}/reactions", root["id"].as_str().unwrap());
    let told = json!({"kind":"reaction","conversation_id":dm["id"],"message_id":root["id"]});
    for active in [true, false] {
        let input = json!({"emoji":"👀","active":active});
        assert_eq!(request(&app, "POST", &eyes, "alice", input).await.0, StatusCode::NO_CONTENT);
        assert_eq!(next_event(&mut lea_events).await, ("reaction".into(), told.clone()));
    }
    drop((lea_events, paul_events));
    relay.abort();
    assert_eq!(uuid::Uuid::parse_str(root["id"].as_str().unwrap()).unwrap().get_version_num(), 7);
    assert_eq!(root["conversation_id"], dm["id"]);
    assert_eq!(root["author_subject"], "alice");
    assert_eq!(root["body"], "Salut Léa");
    assert!(root["created_at_ms"].is_i64());
    let (status, reply) = request(&app, "POST", &messages, "lea", json!({"body":"Salut","parent_id":root["id"]})).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(reply["parent_id"], root["id"]);
    // The conversation shows the message, its reply counted; the reply is in the thread.
    let history = request(&app, "GET", &messages, "lea", Value::Null).await.1;
    assert_eq!(history.as_array().unwrap().len(), 1);
    assert_eq!((&history[0]["id"], &history[0]["reply_count"]), (&root["id"], &json!(1)));
    assert_eq!(history[0]["last_reply_at_ms"], reply["created_at_ms"]);
    let older = format!("{messages}?before={}", root["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &older, "alice", Value::Null).await.1, json!([]));
    let thread = format!("{messages}/{}/replies", root["id"].as_str().unwrap());
    let replies = request(&app, "GET", &thread, "alice", Value::Null).await.1;
    let ids: Vec<_> = replies.as_array().unwrap().iter().map(|m| m["id"].clone()).collect();
    assert_eq!(ids, [root["id"].clone(), reply["id"].clone()]);
    // Reactions: one per person and emoji, shown with who put them, taken off by their author.
    let reactions = format!("{messages}/{}/reactions", root["id"].as_str().unwrap());
    for (user, emoji) in [("lea", "👍"), ("alice", "👍"), ("lea", "🎉"), ("lea", "👍")] {
        let input = json!({"emoji":emoji,"active":true});
        assert_eq!(request(&app, "POST", &reactions, user, input).await.0, StatusCode::NO_CONTENT);
    }
    let shown = request(&app, "GET", &messages, "alice", Value::Null).await.1;
    assert_eq!(
        shown[0]["reactions"],
        json!([{"emoji":"👍","subjects":["lea","alice"]},{"emoji":"🎉","subjects":["lea"]}])
    );
    let off = json!({"emoji":"🎉","active":false});
    assert_eq!(request(&app, "POST", &reactions, "lea", off).await.0, StatusCode::NO_CONTENT);
    assert_eq!(
        request(&app, "GET", &thread, "lea", Value::Null).await.1[0]["reactions"],
        json!([{"emoji":"👍","subjects":["lea","alice"]}])
    );
    for (user, input) in [
        ("paul", json!({"emoji":"👍","active":true})),
        ("lea", json!({"emoji":" ","active":true})),
        ("lea", json!({"emoji":"x".repeat(33),"active":true})),
    ] {
        let status = request(&app, "POST", &reactions, user, input).await.0;
        assert!(matches!(status, StatusCode::NOT_FOUND | StatusCode::BAD_REQUEST), "{user}: {status}");
    }
    let not_a_thread = format!("{messages}/{}/replies", reply["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &not_a_thread, "alice", Value::Null).await.0, StatusCode::NOT_FOUND);
    assert_eq!(request(&app, "GET", &thread, "paul", Value::Null).await.0, StatusCode::NOT_FOUND);
    for denied in [("GET", Value::Null), ("POST", json!({"body":"Hi"}))] {
        assert_eq!(request(&app, denied.0, &messages, "paul", denied.1).await.0, StatusCode::NOT_FOUND);
    }
    // Search finds a member's messages, never those of a conversation the caller is not in.
    let found = request(&app, "GET", "/timu/search?q=SALUT", "lea", Value::Null).await.1;
    let found: Vec<_> = found.as_array().unwrap().iter().map(|hit| hit["id"].clone()).collect();
    assert!(found.contains(&root["id"]) && found.contains(&reply["id"]), "{found:?}");
    assert_eq!(request(&app, "GET", "/timu/search?q=SALUT", "paul", Value::Null).await, (StatusCode::OK, json!([])));
    // Typing is told by members only.
    let typing = format!("{path}/{}/typing", dm["id"].as_str().unwrap());
    assert_eq!(request(&app, "POST", &typing, "lea", json!({"active":true})).await.0, StatusCode::NO_CONTENT);
    assert_eq!(request(&app, "POST", &typing, "paul", json!({"active":true})).await.0, StatusCode::NOT_FOUND);
    // Nobody manages a direct conversation, not even its members: its people stay who they are.
    let dm_settings = format!("{path}/{}", dm["id"].as_str().unwrap());
    for change in [json!({"visibility":"public"}), json!({"add_members":["paul"]})] {
        assert_eq!(request(&app, "PATCH", &dm_settings, "alice", change).await.0, StatusCode::NOT_FOUND);
    }
    let alice_rooms = request(&app, "GET", path, "alice", Value::Null).await.1;
    let unchanged = alice_rooms.as_array().unwrap().iter().find(|c| c["id"] == dm["id"]).unwrap();
    assert_eq!((&unchanged["members"], &unchanged["visibility"]), (&json!(["alice", "lea"]), &json!("private")));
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
        json!([{"id":channel.1["id"],"name":"Support","description":""}])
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

    // Unread messages and mentions, per member.
    let notes =
        request(&app, "POST", path, "alice", json!({"kind":"channel","name":"Notes","members":["lea","paul"]})).await;
    let notes_id = notes.1["id"].clone();
    let notes_messages = format!("{path}/{}/messages", notes_id.as_str().unwrap());
    let mention = json!({"body":"@lea tu regardes ?","mentions":["lea","alice","outsider"]});
    let (status, sent) = request(&app, "POST", &notes_messages, "alice", mention).await;
    assert_eq!(status, StatusCode::CREATED);
    let unread_in =
        |rows: Value| rows.as_array().unwrap().iter().find(|row| row["conversation_id"] == notes_id).cloned();
    let unread = |user: &'static str| {
        let app = app.clone();
        async move { unread_in(request(&app, "GET", "/timu/unread", user, Value::Null).await.1) }
    };
    assert_eq!(unread("lea").await, Some(json!({"conversation_id":notes_id,"unread":1,"mentions":1})));
    assert_eq!(unread("paul").await, Some(json!({"conversation_id":notes_id,"unread":1,"mentions":0})));
    assert_eq!(unread("alice").await, None);
    let notifications = |user: &'static str| {
        let app = app.clone();
        async move { request(&app, "GET", "/timu/notifications", user, Value::Null).await.1 }
    };
    // A reply notifies who wrote in the thread, and the thread's read clears it.
    let alice = notifications("alice").await;
    let answered = alice.as_array().unwrap().iter().find(|n| n["message_id"] == reply["id"]).unwrap();
    assert_eq!(
        (&answered["kind"], &answered["thread_id"], &answered["read"]),
        (&json!("reply"), &root["id"], &json!(false))
    );
    let thread_read = format!("{messages}/{}/read", root["id"].as_str().unwrap());
    assert_eq!(request(&app, "POST", &thread_read, "alice", Value::Null).await.0, StatusCode::NO_CONTENT);
    let alice = notifications("alice").await;
    assert!(alice.as_array().unwrap().iter().filter(|n| n["message_id"] == reply["id"]).all(|n| n["read"] == true));
    assert_eq!(request(&app, "POST", &thread_read, "paul", Value::Null).await.0, StatusCode::NOT_FOUND);
    let lea = notifications("lea").await;
    assert_eq!(lea[0]["message_id"], sent["id"]);
    assert_eq!((&lea[0]["kind"], &lea[0]["conversation_kind"]), (&json!("mention"), &json!("channel")));
    assert_eq!(
        (&lea[0]["name"], &lea[0]["author_subject"], &lea[0]["read"]),
        (&json!("Notes"), &json!("alice"), &json!(false))
    );
    // A direct conversation notifies its other members of every message.
    assert!(lea.as_array().unwrap().iter().any(|n| n["message_id"] == root["id"] && n["kind"] == "direct"));
    // A channel message without a mention, and one's own messages, notify no one.
    assert!(notifications("paul").await.as_array().unwrap().iter().all(|n| n["message_id"] != sent["id"]));
    assert!(notifications("alice").await.as_array().unwrap().iter().all(|n| n["message_id"] != sent["id"]));
    let read = format!("{path}/{}/read", notes_id.as_str().unwrap());
    let seen = json!({"message_id":sent["id"]});
    assert_eq!(request(&app, "POST", &read, "lea", seen.clone()).await.0, StatusCode::NO_CONTENT);
    assert_eq!(unread("lea").await, None);
    assert_eq!(notifications("lea").await[0]["read"], true);
    let direct = notifications("lea").await.as_array().unwrap().iter().find(|n| n["read"] == false).cloned().unwrap();
    let mark = json!({"ids":[direct["id"]]});
    assert_eq!(request(&app, "POST", "/timu/notifications/read", "lea", mark).await.0, StatusCode::NO_CONTENT);
    assert!(
        notifications("lea")
            .await
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n["id"] == direct["id"])
            .all(|n| n["read"] == true)
    );
    assert_eq!(request(&app, "POST", "/timu/notifications/read", "lea", json!({})).await.0, StatusCode::NO_CONTENT);
    assert!(notifications("lea").await.as_array().unwrap().iter().all(|n| n["read"] == true));
    let elsewhere = json!({"message_id":root["id"]});
    assert_eq!(request(&app, "POST", &read, "lea", elsewhere).await.0, StatusCode::NOT_FOUND);
    // Someone added later starts with the history read.
    let (_, later) = request(&app, "POST", path, "alice", json!({"kind":"channel","name":"Later"})).await;
    let later_path = format!("{path}/{}", later["id"].as_str().unwrap());
    request(&app, "POST", &format!("{later_path}/messages"), "alice", json!({"body":"Avant Paul"})).await;
    request(&app, "PATCH", &later_path, "alice", json!({"add_members":["paul"]})).await;
    let paul_unread = request(&app, "GET", "/timu/unread", "paul", Value::Null).await.1;
    assert!(paul_unread.as_array().unwrap().iter().all(|row| row["conversation_id"] != later["id"]));

    // Attachments: sent to the conversation, then carried by a message, read by its members only.
    let dm_path = format!("{path}/{}", dm["id"].as_str().unwrap());
    let files = format!("{dm_path}/attachments");
    let (status, file) =
        upload(&app, &format!("{files}?name=Devis%20%C3%A9t%C3%A9.pdf"), "alice", "application/pdf", b"%PDF-1.7").await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        (&file["name"], &file["content_type"], &file["size"]),
        (&json!("Devis été.pdf"), &json!("application/pdf"), &json!(8))
    );
    let (_, image) = upload(&app, &format!("{files}?name=photo.png"), "alice", "image/png", b"\x89PNG").await;
    let file_path = format!("{files}/{}", file["id"].as_str().unwrap());
    // Not sent yet: its uploader's alone.
    assert_eq!(download(&app, &file_path, "alice").await.0, StatusCode::OK);
    assert_eq!(download(&app, &file_path, "lea").await.0, StatusCode::NOT_FOUND);
    for refused in [("paul", "?name=a.txt"), ("alice", "?name=%2E%2E"), ("alice", "")] {
        assert_ne!(
            upload(&app, &format!("{files}{}", refused.1), refused.0, "text/plain", b"x").await.0,
            StatusCode::CREATED
        );
    }
    assert_eq!(
        upload(&app, &format!("{files}?name=vide.txt"), "alice", "text/plain", b"").await.0,
        StatusCode::BAD_REQUEST
    );
    // Only its uploader sends it, once, in its own conversation.
    let dm_messages = format!("{dm_path}/messages");
    let carried = json!({"body":"", "attachments":[file["id"], image["id"]]});
    assert_eq!(request(&app, "POST", &dm_messages, "lea", carried.clone()).await.0, StatusCode::BAD_REQUEST);
    let notes_messages = format!("{path}/{}/messages", notes_id.as_str().unwrap());
    assert_eq!(request(&app, "POST", &notes_messages, "alice", carried.clone()).await.0, StatusCode::BAD_REQUEST);
    let (status, message) = request(&app, "POST", &dm_messages, "alice", carried.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(message["body"], "");
    let names: Vec<_> = message["attachments"].as_array().unwrap().iter().map(|a| a["name"].clone()).collect();
    assert_eq!(names, [json!("Devis été.pdf"), json!("photo.png")]);
    assert_eq!(request(&app, "POST", &dm_messages, "alice", carried).await.0, StatusCode::BAD_REQUEST);
    let history = request(&app, "GET", &dm_messages, "lea", Value::Null).await.1;
    assert_eq!(history[0]["attachments"], message["attachments"]);
    // Read by the members: a document downloaded, an image shown; nobody else.
    let (status, headers, body) = download(&app, &file_path, "lea").await;
    assert_eq!((status, body.as_slice()), (StatusCode::OK, &b"%PDF-1.7"[..]));
    assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
    assert_eq!(
        headers[header::CONTENT_DISPOSITION],
        "attachment; filename=\"Devis _t_.pdf\"; filename*=UTF-8''Devis%20%C3%A9t%C3%A9.pdf"
    );
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    let image_path = format!("{files}/{}", image["id"].as_str().unwrap());
    let (_, headers, _) = download(&app, &image_path, "lea").await;
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert!(headers[header::CONTENT_DISPOSITION].to_str().unwrap().starts_with("inline;"));
    assert_eq!(download(&app, &file_path, "paul").await.0, StatusCode::NOT_FOUND);
    let elsewhere = format!("{path}/{}/attachments/{}", notes_id.as_str().unwrap(), file["id"].as_str().unwrap());
    assert_eq!(download(&app, &elsewhere, "alice").await.0, StatusCode::NOT_FOUND);
    // Nothing at all: refused.
    assert_eq!(request(&app, "POST", &dm_messages, "alice", json!({"body":" "})).await.0, StatusCode::BAD_REQUEST);

    // A reply quotes from where it is posted: in a thread, from the thread; outside, from outside.
    let (_, question) = request(&app, "POST", &notes_messages, "lea", json!({"body":"Question"})).await;
    let in_thread = json!({"body":"Réponse","parent_id":question["id"]});
    let (_, answer) = request(&app, "POST", &notes_messages, "paul", in_thread).await;
    let from_outside = json!({"body":"Cité","reply_to_id":answer["id"]});
    assert_eq!(request(&app, "POST", &notes_messages, "alice", from_outside).await.0, StatusCode::NOT_FOUND);
    let from_inside = json!({"body":"Cité","parent_id":question["id"],"reply_to_id":answer["id"]});
    let (status, quoting) = request(&app, "POST", &notes_messages, "alice", from_inside).await;
    assert_eq!((status, &quoting["quote"]["id"]), (StatusCode::CREATED, &answer["id"]));
    // Reading the conversation past a thread's reply leaves it to be read in the thread.
    let (_, after) = request(&app, "POST", &notes_messages, "alice", json!({"body":"Ensuite"})).await;
    let seen = json!({"message_id":after["id"]});
    assert_eq!(request(&app, "POST", &read, "lea", seen).await.0, StatusCode::NO_CONTENT);
    let lea = notifications("lea").await;
    let answered = lea.as_array().unwrap().iter().find(|n| n["message_id"] == answer["id"]).unwrap();
    assert_eq!((&answered["kind"], &answered["read"]), (&json!("reply"), &json!(false)));
    // The read marker does not move back.
    let earlier = json!({"message_id":question["id"]});
    assert_eq!(request(&app, "POST", &read, "lea", earlier).await.0, StatusCode::NO_CONTENT);
    assert_eq!(unread("lea").await, None);

    // A channel is managed by its managers, its creator first, and by the organization's administrators.
    let open = json!({"kind":"channel","name":"Équipe","description":" Pour l'équipe ","members":["lea","paul"]});
    let (_, team) = request(&app, "POST", path, "alice", open).await;
    assert_eq!((&team["description"], &team["managers"]), (&json!("Pour l'équipe"), &json!(["alice"])));
    let team_path = format!("{path}/{}", team["id"].as_str().unwrap());
    let team_messages = format!("{team_path}/messages");
    let (_, said) = request(&app, "POST", &team_messages, "lea", json!({"body":"Bonjour l'équipe"})).await;
    let answer = json!({"body":"Bonjour","parent_id":said["id"],"reply_to_id":said["id"]});
    request(&app, "POST", &team_messages, "paul", answer).await;
    let said_reactions = format!("{team_messages}/{}/reactions", said["id"].as_str().unwrap());
    request(&app, "POST", &said_reactions, "alice", json!({"emoji":"👍","active":true})).await;
    // A member who does not manage it cannot change it.
    assert_eq!(request(&app, "PATCH", &team_path, "lea", json!({"name":"Mien"})).await.0, StatusCode::NOT_FOUND);
    let change = json!({"name":" Produit ","description":"Le produit","add_managers":["lea"]});
    let (status, renamed) = request(&app, "PATCH", &team_path, "alice", change).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!((&renamed["name"], &renamed["description"]), (&json!("Produit"), &json!("Le produit")));
    assert_eq!(renamed["managers"], json!(["alice", "lea"]));
    // Managers are named among its members.
    let outsider = json!({"add_managers":["root"]});
    assert_eq!(request(&app, "PATCH", &team_path, "alice", outsider).await.0, StatusCode::BAD_REQUEST);
    // Léa, a manager now, takes Paul out: he no longer reads it.
    let (_, without) = request(&app, "PATCH", &team_path, "lea", json!({"remove_members":["paul"]})).await;
    assert_eq!(without["members"], json!(["alice", "lea"]));
    assert_eq!(request(&app, "GET", &team_messages, "paul", Value::Null).await.0, StatusCode::NOT_FOUND);
    // An administrator manages a private channel they are not in, and lists every channel; nobody else does.
    let (status, back) = request(&app, "PATCH", &team_path, "root", json!({"add_members":["paul"]})).await;
    assert_eq!((status, &back["members"]), (StatusCode::OK, &json!(["alice", "lea", "paul"])));
    let everything = request(&app, "GET", "/timu/admin/channels", "root", Value::Null).await.1;
    let listed = everything.as_array().unwrap().iter().find(|c| c["id"] == team["id"]).unwrap().clone();
    assert_eq!((&listed["member_count"], &listed["member"]), (&json!(3), &json!(false)));
    assert_eq!(request(&app, "GET", "/timu/admin/channels", "alice", Value::Null).await.0, StatusCode::FORBIDDEN);
    // They read its settings, not a direct conversation's; a member reads theirs.
    assert_eq!(request(&app, "GET", &team_path, "root", Value::Null).await.1["name"], "Produit");
    assert_eq!(request(&app, "GET", &team_path, "lea", Value::Null).await.0, StatusCode::OK);
    let dm_path = format!("{path}/{}", dm["id"].as_str().unwrap());
    assert_eq!(request(&app, "GET", &dm_path, "root", Value::Null).await.0, StatusCode::NOT_FOUND);
    // Nor does an administrator manage a direct conversation.
    let dm_settings = format!("{path}/{}", dm["id"].as_str().unwrap());
    assert_eq!(request(&app, "PATCH", &dm_settings, "root", json!({"name":"x"})).await.0, StatusCode::NOT_FOUND);
    // Archived, it is read and not written to, until it is brought back.
    let (_, archived) = request(&app, "PATCH", &team_path, "alice", json!({"archived":true})).await;
    assert_eq!(archived["archived"], true);
    assert_eq!(request(&app, "GET", &team_messages, "lea", Value::Null).await.0, StatusCode::OK);
    assert_eq!(request(&app, "POST", &team_messages, "lea", json!({"body":"Encore"})).await.0, StatusCode::CONFLICT);
    let thumbs = json!({"emoji":"🎉","active":true});
    assert_eq!(request(&app, "POST", &said_reactions, "lea", thumbs).await.0, StatusCode::CONFLICT);
    let typing = format!("{team_path}/typing");
    assert_eq!(request(&app, "POST", &typing, "lea", json!({"active":true})).await.0, StatusCode::CONFLICT);
    assert_eq!(request(&app, "PATCH", &team_path, "alice", json!({"name":"X"})).await.0, StatusCode::CONFLICT);
    let reopen = json!({"archived":false,"name":"Produit 2"});
    let (_, reopened) = request(&app, "PATCH", &team_path, "alice", reopen).await;
    assert_eq!((&reopened["archived"], &reopened["name"]), (&json!(false), &json!("Produit 2")));
    // Each member hears it at their level: Léa every message, Paul nothing once he muted it.
    let preferences = format!("{team_path}/preferences");
    let all = json!({"notify":"all"});
    assert_eq!(request(&app, "PATCH", &preferences, "lea", all).await.0, StatusCode::NO_CONTENT);
    let muted = json!({"muted":true});
    assert_eq!(request(&app, "PATCH", &preferences, "paul", muted).await.0, StatusCode::NO_CONTENT);
    assert_eq!(request(&app, "PATCH", &preferences, "root", json!({"muted":true})).await.0, StatusCode::NOT_FOUND);
    let lea_rooms = request(&app, "GET", path, "lea", Value::Null).await.1;
    let mine = lea_rooms.as_array().unwrap().iter().find(|c| c["id"] == team["id"]).unwrap().clone();
    assert_eq!((&mine["notify"], &mine["muted"]), (&json!("all"), &json!(false)));
    let (_, plain) =
        request(&app, "POST", &team_messages, "alice", json!({"body":"Point d'étape","mentions":["paul"]})).await;
    let heard = |user: &'static str| {
        let app = app.clone();
        let plain = plain["id"].clone();
        async move {
            let all = request(&app, "GET", "/timu/notifications", user, Value::Null).await.1;
            all.as_array().unwrap().iter().find(|n| n["message_id"] == plain).map(|n| n["kind"].clone())
        }
    };
    assert_eq!(heard("lea").await, Some(json!("message")));
    assert_eq!(heard("paul").await, None);
    // Back to the channel's own level.
    let back = json!({"notify":"default","muted":false});
    assert_eq!(request(&app, "PATCH", &preferences, "lea", back).await.0, StatusCode::NO_CONTENT);
    // Not to be disturbed: kept for each of the person's devices.
    assert_eq!(
        request(&app, "GET", "/timu/do-not-disturb", "lea", Value::Null).await.1,
        json!({"paused_until_ms":null,"schedule":null})
    );
    let later =
        (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() + 3_600_000) as i64;
    let quiet = json!({"paused_until_ms":later,"schedule":{"from":"22:00","to":"08:00","days":[1,2,3,4,5],"zone":"Europe/Paris"}});
    assert_eq!(request(&app, "PUT", "/timu/do-not-disturb", "lea", quiet.clone()).await.0, StatusCode::NO_CONTENT);
    assert_eq!(request(&app, "GET", "/timu/do-not-disturb", "lea", Value::Null).await.1, quiet);
    let wrong = json!({"paused_until_ms":null,"schedule":{"from":"8h","to":"08:00","days":[1],"zone":"UTC"}});
    assert_eq!(request(&app, "PUT", "/timu/do-not-disturb", "lea", wrong).await.0, StatusCode::BAD_REQUEST);
    // Presence: Léa's app says she is around, with a status; Paul sees both, until she appears away.
    let presence_of = |user: &'static str, of: &'static str| {
        let app = app.clone();
        async move {
            let all = request(&app, "GET", "/timu/presence", user, Value::Null).await.1;
            all.as_array().unwrap().iter().find(|p| p["subject"] == of).cloned()
        }
    };
    assert_eq!(request(&app, "POST", "/timu/presence", "lea", Value::Null).await.0, StatusCode::NO_CONTENT);
    let leave_status = json!({"emoji":"🌴","text":"En congé","until_ms":null});
    assert_eq!(request(&app, "PUT", "/timu/me/status", "lea", leave_status.clone()).await.0, StatusCode::NO_CONTENT);
    let lea_seen = presence_of("paul", "lea").await.unwrap();
    assert_eq!((&lea_seen["active"], &lea_seen["status"]), (&json!(true), &leave_status));
    assert_eq!(request(&app, "PUT", "/timu/me/away", "lea", json!({"away":true})).await.0, StatusCode::NO_CONTENT);
    assert_eq!(presence_of("paul", "lea").await.unwrap()["active"], false);
    // She alone is told she chose it.
    assert_eq!(presence_of("lea", "lea").await.unwrap()["away"], true);
    assert!(presence_of("paul", "lea").await.unwrap().get("away").is_none());
    // A status past its end is gone, and one cleared too.
    let ended = json!({"emoji":"🗓️","text":"En réunion","until_ms":1});
    assert_eq!(request(&app, "PUT", "/timu/me/status", "lea", ended).await.0, StatusCode::NO_CONTENT);
    assert!(presence_of("paul", "lea").await.unwrap().get("status").is_none());
    assert_eq!(request(&app, "DELETE", "/timu/me/status", "lea", Value::Null).await.0, StatusCode::NO_CONTENT);
    assert!(presence_of("paul", "lea").await.unwrap().get("status").is_none());
    let empty = json!({"emoji":"","text":"","until_ms":null});
    assert_eq!(request(&app, "PUT", "/timu/me/status", "lea", empty).await.0, StatusCode::BAD_REQUEST);
    // The organization's own emojis: anyone adds one under a free name; its author or an administrator takes it off.
    let (status, added) = upload(&app, "/timu/emoji?name=shipit", "lea", "image/png", b"\x89PNG").await;
    assert_eq!((status, &added["name"]), (StatusCode::CREATED, &json!("shipit")));
    assert_eq!(upload(&app, "/timu/emoji?name=shipit", "paul", "image/png", b"\x89PNG").await.0, StatusCode::CONFLICT);
    assert_eq!(
        upload(&app, "/timu/emoji?name=Ship%20it", "paul", "image/png", b"\x89PNG").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(upload(&app, "/timu/emoji?name=texte", "paul", "text/plain", b"x").await.0, StatusCode::BAD_REQUEST);
    let listed = request(&app, "GET", "/timu/emoji", "paul", Value::Null).await.1;
    assert_eq!(listed, json!([{"name":"shipit","uploader_subject":"lea"}]));
    let (status, headers, body) = download(&app, "/timu/emoji/shipit", "paul").await;
    assert_eq!((status, body.as_slice()), (StatusCode::OK, &b"\x89PNG"[..]));
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(request(&app, "DELETE", "/timu/emoji/shipit", "paul", Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(request(&app, "DELETE", "/timu/emoji/shipit", "root", Value::Null).await.0, StatusCode::NO_CONTENT);
    assert_eq!(download(&app, "/timu/emoji/shipit", "paul").await.0, StatusCode::NOT_FOUND);
    // A group, everyone in the channel or those around are named with @, as a mention each.
    let (_, room_for_all) =
        request(&app, "POST", path, "alice", json!({"kind":"channel","name":"Groupes","members":["lea","paul"]})).await;
    let room_messages = format!("{path}/{}/messages", room_for_all["id"].as_str().unwrap());
    let mentioned = |user: &'static str, message: Value| {
        let app = app.clone();
        async move {
            let all = request(&app, "GET", "/timu/notifications", user, Value::Null).await.1;
            all.as_array().unwrap().iter().any(|n| n["message_id"] == message["id"] && n["kind"] == "mention")
        }
    };
    let (_, to_group) =
        request(&app, "POST", &room_messages, "alice", json!({"body":"@equipe","groups":["g-equipe"]})).await;
    assert!(mentioned("lea", to_group.clone()).await && mentioned("paul", to_group).await);
    let (_, to_all) =
        request(&app, "POST", &room_messages, "alice", json!({"body":"@channel","broadcast":"channel"})).await;
    assert!(mentioned("lea", to_all.clone()).await && mentioned("paul", to_all).await);
    // Léa appears away: @here names Paul only, whose app says he is around.
    request(&app, "POST", "/timu/presence", "paul", Value::Null).await;
    let (_, to_here) = request(&app, "POST", &room_messages, "alice", json!({"body":"@here","broadcast":"here"})).await;
    assert!(!mentioned("lea", to_here.clone()).await && mentioned("paul", to_here).await);
    let unknown = json!({"body":"@inconnu","groups":["g-inconnu"]});
    assert_eq!(request(&app, "POST", &room_messages, "alice", unknown).await.0, StatusCode::BAD_REQUEST);
    // Its author changes a message, which shows as edited; nobody else changes it.
    let said_path = format!("{team_messages}/{}", said["id"].as_str().unwrap());
    let (status, fixed) = request(&app, "PATCH", &said_path, "lea", json!({"body":"Bonjour à toute l'équipe"})).await;
    assert_eq!((status, &fixed["body"]), (StatusCode::OK, &json!("Bonjour à toute l'équipe")));
    assert!(fixed["edited_at_ms"].is_i64());
    assert_eq!(request(&app, "PATCH", &said_path, "alice", json!({"body":"Non"})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(request(&app, "PATCH", &said_path, "lea", json!({"body":" "})).await.0, StatusCode::BAD_REQUEST);
    // Deleted by its author, a message with a thread stays, emptied; without one, it goes.
    let (_, lone) = request(&app, "POST", &team_messages, "lea", json!({"body":"Oups"})).await;
    let lone_path = format!("{team_messages}/{}", lone["id"].as_str().unwrap());
    assert_eq!(request(&app, "DELETE", &lone_path, "alice", Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(request(&app, "DELETE", &lone_path, "lea", Value::Null).await.0, StatusCode::NO_CONTENT);
    let shown = request(&app, "GET", &team_messages, "alice", Value::Null).await.1;
    assert!(shown.as_array().unwrap().iter().all(|m| m["id"] != lone["id"]));
    // An administrator deletes a channel's message, member or not.
    assert_eq!(request(&app, "DELETE", &said_path, "root", Value::Null).await.0, StatusCode::NO_CONTENT);
    let shown = request(&app, "GET", &team_messages, "alice", Value::Null).await.1;
    let kept = shown.as_array().unwrap().iter().find(|m| m["id"] == said["id"]).unwrap().clone();
    assert_eq!((&kept["deleted"], &kept["body"], &kept["reactions"]), (&json!(true), &json!(""), &json!([])));
    assert_eq!(kept["reply_count"], 1);
    // Not a direct conversation's: the administrator does not even see it.
    let (_, private) = request(&app, "POST", &messages, "alice", json!({"body":"Entre nous"})).await;
    let private_path = format!("{messages}/{}", private["id"].as_str().unwrap());
    assert_eq!(request(&app, "DELETE", &private_path, "root", Value::Null).await.0, StatusCode::NOT_FOUND);
    // An announcement channel: its managers post, the others answer in threads.
    let (_, announced) = request(&app, "PATCH", &team_path, "alice", json!({"posting":"managers"})).await;
    assert_eq!(announced["posting"], "managers");
    let hello = json!({"body":"Bonjour"});
    assert_eq!(request(&app, "POST", &team_messages, "paul", hello.clone()).await.0, StatusCode::FORBIDDEN);
    let question = json!({"body":"Une question","parent_id":said["id"]});
    assert_eq!(request(&app, "POST", &team_messages, "paul", question).await.0, StatusCode::CREATED);
    assert_eq!(request(&app, "POST", &team_messages, "lea", hello).await.0, StatusCode::CREATED);
    // Paul leaves it; nobody leaves a direct conversation.
    assert_eq!(
        request(&app, "POST", &format!("{team_path}/leave"), "paul", Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    let paul_rooms = request(&app, "GET", path, "paul", Value::Null).await.1;
    assert!(paul_rooms.as_array().unwrap().iter().all(|c| c["id"] != team["id"]));
    assert_eq!(
        request(&app, "POST", &format!("{dm_settings}/leave"), "alice", Value::Null).await.0,
        StatusCode::BAD_REQUEST
    );
    // Only an administrator deletes it, with all that was said in it; a direct conversation, never.
    assert_eq!(request(&app, "DELETE", &team_path, "alice", Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(request(&app, "DELETE", &dm_settings, "root", Value::Null).await.0, StatusCode::NOT_FOUND);
    assert_eq!(request(&app, "DELETE", &team_path, "root", Value::Null).await.0, StatusCode::NO_CONTENT);
    assert_eq!(request(&app, "GET", &team_messages, "alice", Value::Null).await.0, StatusCode::NOT_FOUND);
    let alice_rooms = request(&app, "GET", path, "alice", Value::Null).await.1;
    assert!(alice_rooms.as_array().unwrap().iter().all(|c| c["id"] != team["id"]));
    server.abort();
}

/// A Megolm event as a device sends it: what Timu keeps without reading it.
fn sealed(ciphertext: &str) -> Value {
    json!({"algorithm": "m.megolm.v1.aes-sha2", "ciphertext": ciphertext, "session_id": "s1",
           "sender_key": "k1", "device_id": "d1"})
}

/// The franking tag sent with an encrypted message: what a report would check its content against.
const TAG: &str = "8J+Ruu+4j+KAjfCfkagg8J+RqeKAjfCfkajimaDvuI8=";

#[tokio::test]
#[ignore = "requires an empty, disposable TIMU_TEST_DATABASE_URL"]
async fn an_encrypted_conversation_keeps_what_its_server_cannot_read() {
    let db = PgPool::connect(&env::var("TIMU_TEST_DATABASE_URL").unwrap()).await.unwrap();
    let Served { app, server, .. } = serve(&db).await;
    assert_eq!(request(&app, "GET", "/timu/me", "nina", Value::Null).await.1["encryption"], true);
    let (_, dm) =
        request(&app, "POST", "/timu/conversations", "nina", json!({"kind":"direct","members":["omar"]})).await;
    let dm_path = format!("/timu/conversations/{}", dm["id"].as_str().unwrap());
    // In clear yet: text alone, and a file the antivirus could read.
    let early = json!({"franking_tag": TAG, "encrypted": sealed("AwgAEi")});
    assert_eq!(request(&app, "POST", &format!("{dm_path}/messages"), "nina", early).await.0, StatusCode::BAD_REQUEST);
    let (_, clear_file) =
        upload(&app, &format!("{dm_path}/attachments?name=plan.pdf"), "nina", "application/pdf", b"%PDF").await;
    let early_file = format!("{dm_path}/attachments?name=x&encrypted=true");
    assert_eq!(upload(&app, &early_file, "nina", "application/octet-stream", b"\x01").await.0, StatusCode::CONFLICT);
    // Encrypted by a member, for good, said by whom and from when; nobody else sees it.
    let encryption = format!("{dm_path}/encryption");
    assert_eq!(request(&app, "POST", &encryption, "alice", Value::Null).await.0, StatusCode::NOT_FOUND);
    let (status, encrypted) = request(&app, "POST", &encryption, "omar", Value::Null).await;
    assert_eq!(
        (status, &encrypted["encrypted"], &encrypted["encrypted_by"]),
        (StatusCode::OK, &json!(true), &json!("omar"))
    );
    assert!(encrypted["encrypted_at_ms"].as_i64().is_some());
    // Nina is told, as a notification of the conversation itself; read with the conversation.
    let told = request(&app, "GET", "/timu/notifications", "nina", Value::Null).await.1;
    let notice = told.as_array().unwrap().iter().find(|n| n["kind"] == "encrypted").unwrap().clone();
    assert_eq!((&notice["conversation_id"], &notice["author_subject"]), (&dm["id"], &json!("omar")));
    assert_eq!((&notice["message_id"], &notice["read"]), (&Value::Null, &json!(false)));
    let omar_told = request(&app, "GET", "/timu/notifications", "omar", Value::Null).await.1;
    assert!(omar_told.as_array().unwrap().iter().all(|n| n["kind"] != "encrypted"), "not the one who did it");
    assert_eq!(request(&app, "POST", &encryption, "nina", Value::Null).await.1["encrypted_by"], "omar");
    // Opened again, encrypted or not, it is the one they share.
    let again = json!({"kind":"direct","members":["nina"],"encrypted":true});
    assert_eq!(request(&app, "POST", "/timu/conversations", "omar", again).await.1["id"], dm["id"]);
    // Opened encrypted between people who share none: encrypted from its first message.
    let (status, fresh) = request(
        &app,
        "POST",
        "/timu/conversations",
        "nina",
        json!({"kind":"direct","members":["pia"],"encrypted":true}),
    )
    .await;
    assert_eq!((status, &fresh["encrypted_by"]), (StatusCode::CREATED, &json!("nina")));
    let (messages, files) = (format!("{dm_path}/messages"), format!("{dm_path}/attachments"));
    // Text is refused: the server would read it.
    assert_eq!(request(&app, "POST", &messages, "nina", json!({"body":"Salut"})).await.0, StatusCode::BAD_REQUEST);
    let both = json!({"body":"Salut","franking_tag": TAG, "encrypted": sealed("AwgAEi")});
    assert_eq!(request(&app, "POST", &messages, "nina", both).await.0, StatusCode::BAD_REQUEST);
    let olm = json!({"franking_tag": TAG, "encrypted": {"algorithm":"m.olm.v1.curve25519-aes-sha2","ciphertext":"c","session_id":"s"}});
    assert_eq!(request(&app, "POST", &messages, "nina", olm).await.0, StatusCode::BAD_REQUEST);
    // A file sent now is kept nameless, untyped; one sent before goes with no encrypted message.
    let (_, file) =
        upload(&app, &format!("{files}?name=secret.pdf&encrypted=true"), "nina", "application/pdf", b"\x01\x02").await;
    // Sent as it is by an app that does not encrypt: refused, not kept readable.
    let plain = upload(&app, &format!("{files}?name=clair.pdf"), "nina", "application/pdf", b"%PDF").await;
    assert_eq!(plain.0, StatusCode::CONFLICT);
    assert_eq!((&file["name"], &file["content_type"]), (&json!("encrypted"), &json!("application/octet-stream")));
    let carrying_clear = json!({"franking_tag": TAG, "encrypted": sealed("AwgAEi"), "attachments": [clear_file["id"]]});
    assert_eq!(request(&app, "POST", &messages, "nina", carrying_clear).await.0, StatusCode::BAD_REQUEST);
    let message = json!({"franking_tag": TAG, "encrypted": sealed("AwgAEi"), "attachments": [file["id"]]});
    // Without its franking tag, it could never be reported.
    let untagged = json!({"encrypted": sealed("AwgAEi")});
    assert_eq!(request(&app, "POST", &messages, "nina", untagged).await.0, StatusCode::BAD_REQUEST);
    let (status, said) = request(&app, "POST", &messages, "nina", message).await;
    assert_eq!(status, StatusCode::CREATED);
    let kept: Vec<u8> = sqlx::query_scalar("SELECT franking_tag FROM message WHERE id = $1::uuid")
        .bind(said["id"].as_str().unwrap())
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(base64::engine::general_purpose::STANDARD.encode(kept), TAG);
    assert_eq!((&said["body"], &said["encrypted"]), (&json!(""), &sealed("AwgAEi")));
    // Read back as it came, quoted with nothing of its text.
    let reply = json!({"franking_tag": TAG, "encrypted": sealed("BwgAEi"), "reply_to_id": said["id"]});
    let (_, answer) = request(&app, "POST", &messages, "omar", reply).await;
    assert_eq!((&answer["quote"]["excerpt"], &answer["quote"]["encrypted"]), (&json!(""), &sealed("AwgAEi")));
    let history = request(&app, "GET", &messages, "omar", Value::Null).await.1;
    assert!(history.as_array().unwrap().iter().any(|m| m["encrypted"] == sealed("AwgAEi")));
    // Changed encrypted too.
    let said_path = format!("{messages}/{}", said["id"].as_str().unwrap());
    assert_eq!(request(&app, "PATCH", &said_path, "nina", json!({"body":"Oups"})).await.0, StatusCode::BAD_REQUEST);
    let (status, changed) =
        request(&app, "PATCH", &said_path, "nina", json!({"franking_tag": TAG, "encrypted": sealed("CwgAEi")})).await;
    assert_eq!((status, &changed["encrypted"]), (StatusCode::OK, &sealed("CwgAEi")));
    // Neither found by a search nor shown in a notification.
    let found = request(&app, "GET", "/timu/search?q=CwgAEi", "nina", Value::Null).await.1;
    assert_eq!(found, json!([]));
    let notified = request(&app, "GET", "/timu/notifications", "omar", Value::Null).await.1;
    let notice = notified.as_array().unwrap().iter().find(|n| n["message_id"] == said["id"]).unwrap();
    assert_eq!((&notice["body"], &notice["encrypted"]), (&json!(""), &json!(true)));

    // A public channel is never encrypted; an encrypted channel stays private, its managers' alone.
    let channel = |visibility: &str| json!({"kind":"channel","name":"Projet","visibility":visibility,"members":["omar"],"encrypted":true});
    assert_eq!(
        request(&app, "POST", "/timu/conversations", "nina", channel("public")).await.0,
        StatusCode::BAD_REQUEST
    );
    let open_channel = json!({"kind":"channel","name":"Ouvert","visibility":"public"});
    let (_, public) = request(&app, "POST", "/timu/conversations", "nina", open_channel).await;
    let public_path = format!("/timu/conversations/{}", public["id"].as_str().unwrap());
    let public_encryption = format!("{public_path}/encryption");
    assert_eq!(request(&app, "POST", &public_encryption, "nina", Value::Null).await.0, StatusCode::CONFLICT);
    let (status, private) = request(&app, "POST", "/timu/conversations", "nina", channel("private")).await;
    assert_eq!((status, &private["encrypted"]), (StatusCode::CREATED, &json!(true)));
    let private_path = format!("/timu/conversations/{}", private["id"].as_str().unwrap());
    // A channel in clear is encrypted by its managers, not by its other members.
    let clear_channel = json!({"kind":"channel","name":"Equipe","visibility":"private","members":["omar"]});
    let (_, team) = request(&app, "POST", "/timu/conversations", "nina", clear_channel).await;
    let team_path = format!("/timu/conversations/{}", team["id"].as_str().unwrap());
    let team_encryption = format!("{team_path}/encryption");
    assert_eq!(request(&app, "POST", &team_encryption, "omar", Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(request(&app, "POST", &team_encryption, "nina", Value::Null).await.1["encrypted"], true);
    let made_public = json!({"visibility":"public"});
    assert_eq!(request(&app, "PATCH", &private_path, "nina", made_public).await.0, StatusCode::CONFLICT);
    let root_joins = json!({"add_members":["root"]});
    assert_eq!(request(&app, "PATCH", &private_path, "root", root_joins.clone()).await.0, StatusCode::NOT_FOUND);
    assert_eq!(request(&app, "PATCH", &private_path, "nina", root_joins).await.0, StatusCode::OK);
    // Gone, for the tests on the same database.
    for channel in [&public_path, &private_path, &team_path] {
        assert_eq!(request(&app, "DELETE", channel, "root", Value::Null).await.0, StatusCode::NO_CONTENT);
    }
    server.abort();
}
