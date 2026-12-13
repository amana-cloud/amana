//! What the tests share: a database of their own and a fake identity provider.
#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, LazyLock, Mutex};

use amana_identity::auth::testing::Signer;
use amana_sessions::provider::Provider;
use amana_sessions::seal::{Sealer, random_secret};
use amana_sessions::service::{Callback, Sessions};
use serde_json::json;
use sqlx::PgPool;

pub const ISSUER: &str = "http://issuerd.localhost:8592/realms/amana";
pub const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
pub const NOW: i64 = 1_800_000_000;

/// Signs the fake provider's ID tokens; the sessions trust it.
pub static SIGNER: LazyLock<Signer> = LazyLock::new(Signer::new);

/// What the fake provider was asked, and how it answers.
#[derive(Default)]
pub struct Provided {
    pub redeemed: usize,
    pub refreshes: usize,
    pub revoked: Vec<String>,
    /// Refresh tokens it refuses, as if revoked.
    pub refused: Vec<String>,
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
            let (mut line, mut length) = (String::new(), 0);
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
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let form: HashMap<String, String> = url::form_urlencoded::parse(&body).into_owned().collect();
            let mut state = state.lock().unwrap();
            let (status, answer) = if form.get("client_secret").map(String::as_str) != Some("s3cret") {
                ("401 Unauthorized", json!({ "error": "invalid_client" }))
            } else if path.ends_with("/revoke") {
                state.revoked.push(form["token"].clone());
                ("200 OK", json!({}))
            } else if form["grant_type"] == "authorization_code" {
                state.redeemed += 1;
                let id_token = SIGNER.token(&json!({
                    "iss": ISSUER, "aud": "amana", "sub": "u1", "typ": "ID",
                    "exp": NOW as u64 + 300, "nonce": form["code"],
                }));
                let tokens = json!({
                    "access_token": access_token(0), "refresh_token": "refresh-0",
                    "id_token": id_token, "expires_in": expires_in,
                });
                ("200 OK", tokens)
            } else if state.refused.contains(&form["refresh_token"]) {
                ("400 Bad Request", json!({ "error": "invalid_grant" }))
            } else {
                state.refreshes += 1;
                let n = state.refreshes;
                // Slow, so that requests racing on a session all find it renewing.
                std::thread::sleep(std::time::Duration::from_millis(200));
                let tokens = json!({
                    "access_token": access_token(n), "refresh_token": format!("refresh-{n}"), "expires_in": 300,
                });
                ("200 OK", tokens)
            };
            let answer = answer.to_string();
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

/// An access token of the fake provider, numbered by renewal: 0 when signing in.
fn access_token(generation: usize) -> String {
    SIGNER.token(&json!({
        "iss": ISSUER, "aud": "amana-web", "sub": "u1", "typ": "Bearer", "exp": NOW as u64 + 3600,
        "preferred_username": "moi", "realm_access": { "roles": ["amana-admin"] }, "generation": generation,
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

pub async fn bench(expires_in: u64) -> (Arc<Sessions>, Arc<Mutex<Provided>>) {
    let (url, provided) = fake_provider(expires_in);
    let provider = Provider::new(ISSUER, &url, "amana", "s3cret", "https://amana.example.org");
    let id_tokens = SIGNER.verifier(ISSUER, "amana");
    let sessions = Sessions::new(database().await, Sealer::from_base64(KEY).unwrap(), provider, id_tokens);
    (Arc::new(sessions), provided)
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
