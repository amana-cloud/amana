//! What the tests share: a database of their own and a fake identity provider.
#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use amana_identity::auth::testing::Signer;
use amana_sessions::provider::Provider;
use amana_sessions::seal::{Sealer, random_secret};
use amana_sessions::service::{Callback, Sessions};
use serde_json::json;
use sqlx::PgPool;

pub const ISSUER: &str = "http://issuerd.localhost:8592/realms/amana";
pub const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

/// The time the tests run at: the routes read the clock, so the tokens follow it.
pub static NOW: LazyLock<i64> =
    LazyLock::new(|| SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64);

/// Signs the fake provider's ID tokens; the sessions trust it.
pub static SIGNER: LazyLock<Signer> = LazyLock::new(Signer::new);

/// What the fake provider was asked, and how it answers.
#[derive(Default)]
pub struct Provided {
    pub redeemed: usize,
    /// Refresh requests, granted or not.
    pub refresh_attempts: usize,
    /// Refresh requests granted.
    pub refreshes: usize,
    pub revoked: Vec<String>,
    /// The one refresh token it takes: it rotates them, and refuses one already used, as issuerd.
    pub latest_refresh: String,
    /// How it answers the next refresh request, instead of granting it: `invalid_client`,
    /// `invalid_grant` or `unreadable`.
    pub next_refresh: Option<&'static str>,
    /// Holds its answers to renewals while set, as a slow provider.
    pub hold_refresh: bool,
    /// Password grants asked for.
    pub passwords: usize,
    /// Refuses the password grant to this service, as a provider that does not offer it.
    pub no_password_grant: bool,
}

/// A token endpoint and a revocation endpoint. A code it redeems is taken as the nonce of the ID
/// token it issues: the tests send it the nonce they read in the sign-in's address.
pub fn fake_provider(expires_in: u64) -> (String, Arc<Mutex<Provided>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/realms/amana", listener.local_addr().unwrap());
    let provided = Arc::new(Mutex::new(Provided::default()));
    let state = provided.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut reader = BufReader::new(stream.unwrap());
            let (mut line, mut length, mut bearer) = (String::new(), 0, String::new());
            reader.read_line(&mut line).unwrap();
            let path = line.split_whitespace().nth(1).unwrap_or_default().to_owned();
            loop {
                line.clear();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if let Some(value) = line.strip_prefix("authorization: Bearer ") {
                    bearer = value.trim().to_owned();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let form: HashMap<String, String> = url::form_urlencoded::parse(&body).into_owned().collect();
            let (status, answer) =
                if path.ends_with("/userinfo") { userinfo(&bearer) } else { answer(&state, &path, &form, expires_in) };
            let mut stream = reader.into_inner();
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                answer.len()
            );
        }
    });
    (url, provided)
}

fn answer(
    shared: &Mutex<Provided>,
    path: &str,
    form: &HashMap<String, String>,
    expires_in: u64,
) -> (&'static str, String) {
    let mut state = shared.lock().unwrap();
    if form.get("client_secret").map(String::as_str) != Some("s3cret") {
        return ("401 Unauthorized", json!({ "error": "invalid_client" }).to_string());
    }
    if path.ends_with("/revoke") {
        state.revoked.push(form["token"].clone());
        return ("200 OK", "{}".into());
    }
    if form["grant_type"] == "password" {
        state.passwords += 1;
        if state.no_password_grant {
            return ("400 Bad Request", json!({ "error": "unauthorized_client" }).to_string());
        }
        // camille's password is "right"; the other people's accounts each have a problem.
        let refusal = match (form["username"].as_str(), form["password"].as_str()) {
            ("camille", "right") | ("with-nonce", _) => None,
            ("temporary", _) => Some("Account is not fully set up"),
            ("disabled", _) => Some("Account disabled"),
            _ => Some("Invalid user credentials"),
        };
        if let Some(description) = refusal {
            let refusal = json!({ "error": "invalid_grant", "error_description": description });
            return ("400 Bad Request", refusal.to_string());
        }
        state.latest_refresh = "refresh-0".into();
        let mut claims = json!({
            "iss": ISSUER, "aud": "amana", "sub": "u1", "typ": "ID", "preferred_username": "camille",
            "exp": *NOW as u64 + 300, "iat": *NOW as u64,
        });
        // A nonce nobody sent: the ID token of another sign-in.
        if form["username"] == "with-nonce" {
            claims["nonce"] = json!("replayed");
        }
        let tokens = json!({
            "access_token": access_token(0), "refresh_token": "refresh-0",
            "id_token": SIGNER.token(&claims), "expires_in": expires_in,
        });
        return ("200 OK", tokens.to_string());
    }
    if form["grant_type"] == "authorization_code" {
        state.redeemed += 1;
        state.latest_refresh = "refresh-0".into();
        // The profile left to the userinfo endpoint, as issuerd does once an access token is given.
        let id_token = SIGNER.token(&json!({
            "iss": ISSUER, "aud": "amana", "sub": "u1", "typ": "ID",
            "exp": *NOW as u64 + 300, "iat": *NOW as u64, "nonce": form["code"],
        }));
        let tokens = json!({
            "access_token": access_token(0), "refresh_token": "refresh-0",
            "id_token": id_token, "expires_in": expires_in,
        });
        return ("200 OK", tokens.to_string());
    }
    state.refresh_attempts += 1;
    while state.hold_refresh {
        drop(state);
        std::thread::sleep(Duration::from_millis(10));
        state = shared.lock().unwrap();
    }
    match state.next_refresh.take() {
        Some("invalid_client") => return ("401 Unauthorized", json!({ "error": "invalid_client" }).to_string()),
        Some("invalid_grant") => return ("400 Bad Request", json!({ "error": "invalid_grant" }).to_string()),
        Some("unreadable") => return ("200 OK", "not json".into()),
        _ => {}
    }
    if form["refresh_token"] != state.latest_refresh {
        return ("400 Bad Request", json!({ "error": "invalid_grant" }).to_string());
    }
    state.refreshes += 1;
    let n = state.refreshes;
    state.latest_refresh = format!("refresh-{n}");
    drop(state);
    // Slow, so that requests racing on a session all find it renewing.
    std::thread::sleep(Duration::from_millis(200));
    let tokens = json!({ "access_token": access_token(n), "refresh_token": format!("refresh-{n}"), "expires_in": 300 });
    ("200 OK", tokens.to_string())
}

/// The userinfo endpoint: who holds a token of this provider.
fn userinfo(bearer: &str) -> (&'static str, String) {
    if bearer.is_empty() {
        return ("401 Unauthorized", json!({ "error": "invalid_token" }).to_string());
    }
    ("200 OK", json!({ "sub": "u1", "preferred_username": "camille" }).to_string())
}

/// An access token of the fake provider, numbered by renewal: 0 when signing in.
fn access_token(generation: usize) -> String {
    SIGNER.token(&json!({
        "iss": ISSUER, "aud": "amana-web", "sub": "u1", "typ": "Bearer", "exp": *NOW as u64 + 3600,
        "preferred_username": "camille", "realm_access": { "roles": ["amana-admin"] }, "generation": generation,
    }))
}

/// Which renewal an access token of the fake provider comes from.
pub fn generation(access_token: &str) -> u64 {
    use base64::Engine;
    let payload = access_token.split('.').nth(1).unwrap();
    let payload: serde_json::Value =
        serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
    payload["generation"].as_u64().unwrap()
}

/// A database of its own, brought up to date.
pub async fn database() -> PgPool {
    let url = std::env::var("AMANA_TEST_DATABASE_URL").unwrap();
    let admin = PgPool::connect(&url).await.unwrap();
    let name: String = format!("sessions_{}", random_secret()).to_lowercase().replace('-', "_");
    sqlx::query(&format!("CREATE DATABASE {name}")).execute(&admin).await.unwrap();
    let db = PgPool::connect(&format!("{}/{name}", &url[..url.rfind('/').unwrap()])).await.unwrap();
    amana_database::migrate(&db).await.unwrap();
    db
}

pub struct Bench {
    pub sessions: Arc<Sessions>,
    pub provided: Arc<Mutex<Provided>>,
    pub db: PgPool,
}

pub async fn bench(expires_in: u64) -> Bench {
    let (url, provided) = fake_provider(expires_in);
    let provider = Provider::new(ISSUER, &url, "amana", "s3cret", "https://amana.example.org", true);
    let id_tokens = SIGNER.verifier(ISSUER, "amana");
    let db = database().await;
    let sessions = Sessions::new(db.clone(), Sealer::from_base64(KEY).unwrap(), provider, id_tokens);
    Bench { sessions: Arc::new(sessions), provided, db }
}

/// Waits until the fake provider was asked to renew a session.
pub async fn renewal_asked(provided: &Mutex<Provided>) {
    for _ in 0..100 {
        if provided.lock().unwrap().refresh_attempts > 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the provider was never asked to renew");
}

pub fn query(url: &str) -> HashMap<String, String> {
    url::Url::parse(url).unwrap().query_pairs().into_owned().collect()
}

/// What the provider sends the browser back with, for the sign-in started at `authorize`: the
/// fake provider takes the nonce as the code.
pub fn back_from(authorize: &str) -> Callback {
    let asked = query(authorize);
    Callback { state: Some(asked["state"].clone()), code: Some(asked["nonce"].clone()), ..Callback::default() }
}

/// Waits for the background revocations to reach the fake provider.
pub async fn revoked(provided: &Mutex<Provided>, count: usize) -> Vec<String> {
    for _ in 0..50 {
        if provided.lock().unwrap().revoked.len() >= count {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    provided.lock().unwrap().revoked.clone()
}
