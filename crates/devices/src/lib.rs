use axum::extract::{Path, State};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD};
use uuid::Uuid;

use axum::{
    Extension, Json, Router,
    http::StatusCode,
    routing::{get, put},
};
use serde::{Deserialize, Serialize};
pub use sqlx::PgPool;

/// Inserted by the host after it authenticates the enabled account.
#[derive(Clone)]
pub struct Subject(pub String);

/// Brings the device tables of this database up to date: once each, in order, whatever ran before.
pub async fn migrate(db: &PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    sqlx::migrate!("./migrations").run(db).await
}

pub fn router(db: PgPool) -> Router {
    Router::new()
        .route("/devices", get(list))
        .route("/devices/{id}", put(register).delete(forget))
        .route("/devices/{id}/keys", put(publish_keys))
        .with_state(db)
}

#[derive(Serialize, sqlx::FromRow)]
struct Device {
    id: Uuid,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ed25519: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    curve25519: Option<String>,
}

#[derive(Deserialize)]
struct Registration {
    name: String,
}

async fn list(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
) -> Result<Json<Vec<Device>>, StatusCode> {
    sqlx::query_as("SELECT id, name, ed25519, curve25519 FROM device WHERE subject = $1 ORDER BY created_at, id")
        .bind(subject)
        .fetch_all(&db)
        .await
        .map(Json)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn register(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    Json(input): Json<Registration>,
) -> Result<StatusCode, StatusCode> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    sqlx::query("INSERT INTO device (subject, id, name) VALUES ($1, $2, $3) ON CONFLICT (subject, id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()")
        .bind(subject)
        .bind(id)
        .bind(name)
        .execute(&db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn forget(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, StatusCode> {
    sqlx::query("DELETE FROM device WHERE subject = $1 AND id = $2")
        .bind(subject)
        .bind(id)
        .execute(&db)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdentityKeys {
    ed25519: String,
    curve25519: String,
}

async fn publish_keys(
    State(db): State<PgPool>,
    Extension(Subject(subject)): Extension<Subject>,
    Path(id): Path<Uuid>,
    Json(keys): Json<IdentityKeys>,
) -> Result<StatusCode, StatusCode> {
    for key in [&keys.ed25519, &keys.curve25519] {
        if key.len() != 43 || STANDARD_NO_PAD.decode(key).map_or(true, |bytes| bytes.len() != 32) {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    let mut tx = db.begin().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let published: Option<(Option<String>, Option<String>)> =
        sqlx::query_as("SELECT ed25519, curve25519 FROM device WHERE subject = $1 AND id = $2 FOR UPDATE")
            .bind(&subject)
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    // Told apart so that a client can re-register a forgotten device instead of rotating.
    let (ed25519, curve25519) = published.ok_or(StatusCode::NOT_FOUND)?;
    match publication(ed25519.as_deref().zip(curve25519.as_deref()), &keys) {
        Publication::Same => {}
        Publication::Other => return Err(StatusCode::CONFLICT),
        Publication::First => {
            sqlx::query(
                "UPDATE device SET ed25519 = $3, curve25519 = $4, updated_at = now() WHERE subject = $1 AND id = $2",
            )
            .bind(&subject)
            .bind(id)
            .bind(&keys.ed25519)
            .bind(&keys.curve25519)
            .execute(&mut *tx)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        }
    }
    tx.commit().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

/// What publishing identity keys does to a device.
#[derive(Debug, PartialEq)]
enum Publication {
    /// It had none: they become its keys.
    First,
    /// It has these already: nothing changes.
    Same,
    /// It has others: a device's keys are never replaced.
    Other,
}

fn publication(published: Option<(&str, &str)>, keys: &IdentityKeys) -> Publication {
    match published {
        None => Publication::First,
        Some((ed25519, curve25519)) if ed25519 == keys.ed25519 && curve25519 == keys.curve25519 => Publication::Same,
        Some(_) => Publication::Other,
    }
}

#[cfg(test)]
mod tests {
    use axum::body::{Body, to_bytes};
    use axum::http::Request;
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use super::*;

    /// The device API as the host serves it, the person named by a test header.
    fn app(db: PgPool) -> Router {
        router(db).layer(axum::middleware::from_fn(|mut request: Request<Body>, next: axum::middleware::Next| {
            let subject = request.headers()["x-subject"].to_str().unwrap().to_owned();
            request.extensions_mut().insert(Subject(subject));
            next.run(request)
        }))
    }

    async fn request(app: &Router, method: &str, path: &str, subject: &str, input: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("x-subject", subject)
            .header("content-type", "application/json")
            .body(Body::from(input.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 100_000).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    #[ignore = "requires an empty, disposable AMANA_TEST_DATABASE_URL"]
    async fn each_account_manages_its_own_devices() {
        let db = PgPool::connect(&std::env::var("AMANA_TEST_DATABASE_URL").unwrap()).await.unwrap();
        migrate(&db).await.unwrap();
        // Again: nothing to do.
        migrate(&db).await.unwrap();
        let app = app(db.clone());
        let devices = "/devices";
        let id = "550e8400-e29b-41d4-a716-446655440000";
        let device = format!("{devices}/{id}");
        assert_eq!(request(&app, "PUT", &device, "alice", json!({"name":" "})).await.0, StatusCode::BAD_REQUEST);
        for name in ["Laptop", " Laptop "] {
            assert_eq!(request(&app, "PUT", &device, "alice", json!({ "name": name })).await.0, StatusCode::NO_CONTENT);
        }
        let renamed: bool = sqlx::query_scalar("SELECT updated_at > created_at FROM device WHERE subject = 'alice'")
            .fetch_one(&db)
            .await
            .unwrap();
        assert!(renamed, "a device registered again keeps when it was created and tells when it changed");
        assert_eq!(request(&app, "GET", devices, "lea", Value::Null).await.1, json!([]));
        assert_eq!(request(&app, "DELETE", &device, "lea", Value::Null).await.0, StatusCode::NO_CONTENT);
        assert_eq!(
            request(&app, "GET", devices, "alice", Value::Null).await.1,
            json!([{ "id": id, "name": "Laptop" }])
        );
        let keys_path = format!("{device}/keys");
        let keys = json!({"ed25519": "A".repeat(43), "curve25519": "B".repeat(42) + "A"});
        for _ in 0..2 {
            assert_eq!(request(&app, "PUT", &keys_path, "alice", keys.clone()).await.0, StatusCode::NO_CONTENT);
        }
        assert_eq!(request(&app, "PUT", &keys_path, "lea", keys.clone()).await.0, StatusCode::NOT_FOUND);
        let mut invalid = keys.clone();
        invalid["curve25519"] = json!("invalid");
        assert_eq!(request(&app, "PUT", &keys_path, "alice", invalid).await.0, StatusCode::BAD_REQUEST);
        let mut replacement = keys.clone();
        replacement["ed25519"] = json!("C".repeat(42) + "A");
        assert_eq!(request(&app, "PUT", &keys_path, "alice", replacement).await.0, StatusCode::CONFLICT);
        let row = &request(&app, "GET", devices, "alice", Value::Null).await.1[0];
        assert_eq!(row["curve25519"], keys["curve25519"]);
        assert_eq!(row["ed25519"], keys["ed25519"]);
        assert_eq!(request(&app, "DELETE", &device, "alice", Value::Null).await.0, StatusCode::NO_CONTENT);
        assert_eq!(request(&app, "GET", devices, "alice", Value::Null).await.1, json!([]));
    }

    #[test]
    fn a_device_keeps_the_first_keys_it_publishes() {
        let keys = IdentityKeys { ed25519: "E".into(), curve25519: "C".into() };
        assert_eq!(publication(None, &keys), Publication::First);
        assert_eq!(publication(Some(("E", "C")), &keys), Publication::Same);
        assert_eq!(publication(Some(("E", "X")), &keys), Publication::Other);
        assert_eq!(publication(Some(("X", "C")), &keys), Publication::Other);
    }
}
