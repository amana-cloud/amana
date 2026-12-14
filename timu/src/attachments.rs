//! Files sent to a conversation: their content in object storage, under the attachment's id, and
//! what they are in the database. A file is scanned by the antivirus, when one is set, before it is
//! stored. It is sent with a message afterwards, and read by the conversation's members only. In an
//! encrypted conversation, its sender's app encrypts it first: Timu keeps it nameless, untyped and
//! unscanned, its name, type and key in the encrypted message that carries it.

use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::Response;
use object_store::{ObjectStore, ObjectStoreExt, PutPayload, path::Path as Key};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, PgPool};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use uuid::Uuid;

use crate::conversations::{member_of, writable_by};
use crate::domain::{self, File};
use crate::error::Error;
use crate::{App, Person};

/// The largest file, in bytes.
pub(crate) const MAX_SIZE: usize = 25_000_000;
/// The most files one message carries.
pub(crate) const MAX_PER_MESSAGE: usize = 10;
/// What an encrypted file is to Timu, whatever its sender named it.
const ENCRYPTED_NAME: &str = "encrypted";
const ENCRYPTED_TYPE: &str = "application/octet-stream";

/// Where files are kept, and the antivirus that checks them first (clamd's `host:port`), if any.
#[derive(Clone)]
pub(crate) struct Files {
    pub(crate) store: Arc<dyn ObjectStore>,
    pub(crate) clamd: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, FromRow)]
pub(crate) struct Attachment {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) content_type: String,
    pub(crate) size: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Upload {
    /// The file's name, as the person's computer has it.
    name: String,
    /// Encrypted by the app, for an encrypted conversation: said by it, never assumed.
    #[serde(default)]
    encrypted: bool,
}

/// A member sends a file to a conversation: the request's body, of the type its `Content-Type`
/// says. It belongs to nobody else until a message carries it.
pub(crate) async fn upload(
    person: Person,
    State(state): State<App>,
    Path(id): Path<Uuid>,
    Query(upload): Query<Upload>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Attachment>), Error> {
    let files = state.files.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let name = file_name(&upload.name).ok_or(StatusCode::BAD_REQUEST)?;
    let content_type = content_type(headers.get(header::CONTENT_TYPE));
    if body.is_empty() {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    writable_by(&state.db, id, &person.id).await?;
    // A file sent as it is to an encrypted conversation, by an app that does not encrypt, would be
    // kept readable and unscanned; an encrypted one to another, unscanned and unreadable.
    let encrypted = crate::messages::encrypted(&mut *state.db.acquire().await?, id).await?;
    if upload.encrypted != encrypted {
        return Err(StatusCode::CONFLICT.into());
    }
    // What it is stays with its sender: the server keeps bytes it cannot read.
    let (name, content_type) =
        if encrypted { (ENCRYPTED_NAME.to_owned(), ENCRYPTED_TYPE.to_owned()) } else { (name, content_type) };
    if let Some(clamd) = files.clamd.as_ref().filter(|_| !encrypted) {
        match scan(clamd, &body).await {
            Ok(Verdict::Clean) => {}
            Ok(Verdict::Infected) => return Err(StatusCode::UNPROCESSABLE_ENTITY.into()),
            Err(error) => {
                eprintln!("Timu: antivirus at {clamd}: {error}");
                return Err(StatusCode::SERVICE_UNAVAILABLE.into());
            }
        }
    }
    let attachment: Attachment = sqlx::query_as(
        "INSERT INTO attachment (conversation_id, uploader_subject, name, content_type, size, encrypted)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, content_type, size",
    )
    .bind(id)
    .bind(&person.id)
    .bind(&name)
    .bind(&content_type)
    .bind(body.len() as i64)
    .bind(encrypted)
    .fetch_one(&state.db)
    .await?;
    if let Err(error) = files.store.put(&key(attachment.id), PutPayload::from_bytes(body)).await {
        eprintln!("Timu: storing attachment {}: {error}", attachment.id);
        let _ = sqlx::query("DELETE FROM attachment WHERE id=$1").bind(attachment.id).execute(&state.db).await;
        return Err(StatusCode::SERVICE_UNAVAILABLE.into());
    }
    Ok((StatusCode::CREATED, Json(attachment)))
}

/// A file of a conversation, to its members: one sent with a message, or not yet sent by the caller.
pub(crate) async fn download(
    person: Person,
    State(state): State<App>,
    Path((id, attachment)): Path<(Uuid, Uuid)>,
) -> Result<Response, Error> {
    let files = state.files.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    member_of(&state.db, id, &person.id).await?;
    let (name, content_type, uploader, sent, encrypted): (String, String, String, bool, bool) = sqlx::query_as(
        "SELECT name, content_type, uploader_subject, message_id IS NOT NULL, encrypted FROM attachment
         WHERE id = $1 AND conversation_id = $2",
    )
    .bind(attachment)
    .bind(id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(StatusCode::NOT_FOUND)?;
    if !domain::may_open(&person.id, &File { uploader: &uploader, sent, encrypted }) {
        return Err(StatusCode::NOT_FOUND.into());
    }
    let object = files.store.get(&key(attachment)).await.map_err(|error| {
        eprintln!("Timu: reading attachment {attachment}: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    let size = object.meta.size;
    let mut response = Response::new(Body::from_stream(object.into_stream()));
    let headers = response.headers_mut();
    // Shown in the page only for images a browser cannot run: anything else is downloaded, and
    // nothing it holds runs on Amana's origin.
    let inline = INLINE.contains(&content_type.as_str());
    let shown_as = if inline { content_type.as_str() } else { "application/octet-stream" };
    headers
        .insert(header::CONTENT_TYPE, HeaderValue::from_str(shown_as).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(header::CONTENT_DISPOSITION, disposition(inline, &name));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
    // The content of an id never changes; only its members may keep it.
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=86400"));
    Ok(response)
}

/// Image types shown in the page; anything else is downloaded.
pub(crate) const INLINE: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/// How long a file waits for a message to carry it before it is removed.
const UNSENT: Duration = Duration::from_secs(24 * 3600);

/// Files never sent with a message are removed once they have waited too long, every hour.
pub(crate) async fn remove_unsent(db: PgPool, files: Files) {
    let mut every = tokio::time::interval(Duration::from_secs(3600));
    loop {
        every.tick().await;
        let removed: Result<Vec<Uuid>, _> = sqlx::query_scalar(
            "DELETE FROM attachment WHERE message_id IS NULL AND created_at < now() - make_interval(secs => $1)
             RETURNING id",
        )
        .bind(UNSENT.as_secs_f64())
        .fetch_all(&db)
        .await;
        match removed {
            Ok(ids) => {
                forget(&files, &ids).await;
            }
            Err(error) => eprintln!("Timu: listing unsent attachments: {error}"),
        }
    }
}

/// Removes the stored content of files no message carries any more; one that cannot be removed
/// is told of and left behind.
pub(crate) async fn forget(files: &Files, ids: &[Uuid]) {
    for id in ids {
        if let Err(error) = files.store.delete(&key(*id)).await {
            eprintln!("Timu: removing attachment {id}: {error}");
        }
    }
}

fn key(id: Uuid) -> Key {
    Key::from(id.to_string())
}

/// The name kept for a file: its last path segment, without control characters, at most 255.
fn file_name(name: &str) -> Option<String> {
    let name = name.rsplit(['/', '\\']).next()?.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.chars().any(char::is_control)
        || name.chars().count() > 255
    {
        return None;
    }
    Some(name.to_owned())
}

/// The media type the file came with, without its parameters; `application/octet-stream` for none
/// or one that is not a type.
fn content_type(value: Option<&HeaderValue>) -> String {
    let fallback = || "application/octet-stream".to_owned();
    let Some(value) = value.and_then(|v| v.to_str().ok()) else { return fallback() };
    let essence = value.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let token = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(&b));
    match essence.split_once('/') {
        Some((kind, sub)) if token(kind) && token(sub) && essence.len() <= 255 => essence,
        _ => fallback(),
    }
}

/// `Content-Disposition` with the file's name: plain ASCII for old clients, UTF-8 for the others.
fn disposition(inline: bool, name: &str) -> HeaderValue {
    let ascii: String =
        name.chars().map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' }).collect();
    let encoded: String = name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    let kind = if inline { "inline" } else { "attachment" };
    HeaderValue::from_str(&format!("{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}"))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"))
}

#[derive(Debug, PartialEq)]
pub(crate) enum Verdict {
    Clean,
    Infected,
}

/// Asks clamd about the file (its INSTREAM command): clean, infected, or an error when it could not tell.
pub(crate) async fn scan(clamd: &str, data: &[u8]) -> Result<Verdict, String> {
    let exchange = async {
        let mut stream = TcpStream::connect(clamd).await.map_err(|e| e.to_string())?;
        stream.write_all(b"zINSTREAM\0").await.map_err(|e| e.to_string())?;
        for chunk in data.chunks(64 * 1024) {
            stream.write_all(&(chunk.len() as u32).to_be_bytes()).await.map_err(|e| e.to_string())?;
            stream.write_all(chunk).await.map_err(|e| e.to_string())?;
        }
        stream.write_all(&0u32.to_be_bytes()).await.map_err(|e| e.to_string())?;
        let mut reply = Vec::new();
        stream.read_to_end(&mut reply).await.map_err(|e| e.to_string())?;
        Ok::<_, String>(reply)
    };
    let reply = tokio::time::timeout(Duration::from_secs(60), exchange).await.map_err(|_| "no answer".to_owned())??;
    let reply = String::from_utf8_lossy(&reply);
    let reply = reply.trim_end_matches(['\0', '\n']);
    if reply.ends_with(" OK") {
        Ok(Verdict::Clean)
    } else if reply.ends_with(" FOUND") {
        Ok(Verdict::Infected)
    } else {
        Err(reply.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_keeps_its_own_name_only() {
        assert_eq!(file_name("Devis été.pdf").as_deref(), Some("Devis été.pdf"));
        assert_eq!(file_name("C:\\Users\\léa\\photo.png").as_deref(), Some("photo.png"));
        assert_eq!(file_name("../../etc/passwd").as_deref(), Some("passwd"));
        for refused in ["", " ", "..", "dir/", "a\nb", &"x".repeat(256)] {
            assert_eq!(file_name(refused), None, "{refused:?}");
        }
    }

    #[test]
    fn a_type_is_kept_without_its_parameters_or_replaced() {
        let of = |v: &str| content_type(Some(&HeaderValue::from_str(v).unwrap()));
        assert_eq!(of("Image/PNG"), "image/png");
        assert_eq!(of("text/plain; charset=utf-8"), "text/plain");
        assert_eq!(of("nonsense"), "application/octet-stream");
        assert_eq!(of("text/<script>"), "application/octet-stream");
        assert_eq!(content_type(None), "application/octet-stream");
    }

    #[test]
    fn a_name_is_given_to_old_and_new_clients_alike() {
        assert_eq!(
            disposition(false, "Devis \"été\".pdf"),
            "attachment; filename=\"Devis __t__.pdf\"; filename*=UTF-8''Devis%20%22%C3%A9t%C3%A9%22.pdf"
        );
        assert_eq!(disposition(true, "a.png"), "inline; filename=\"a.png\"; filename*=UTF-8''a.png");
    }

    #[tokio::test]
    async fn the_antivirus_says_whether_a_file_is_clean() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut received = Vec::new();
                let mut buffer = [0u8; 4096];
                // Until the empty chunk that ends the stream.
                while !received.ends_with(&[0, 0, 0, 0]) {
                    let n = socket.read(&mut buffer).await.unwrap();
                    received.extend_from_slice(&buffer[..n]);
                }
                let infected = received.windows(5).any(|w| w == b"EICAR");
                let reply: &[u8] = if infected { b"stream: Eicar-Signature FOUND\0" } else { b"stream: OK\0" };
                socket.write_all(reply).await.unwrap();
            }
        });
        assert_eq!(scan(&address, b"Bonjour").await, Ok(Verdict::Clean));
        assert_eq!(scan(&address, b"X5O EICAR test").await, Ok(Verdict::Infected));
        assert!(scan("127.0.0.1:1", b"Bonjour").await.is_err());
    }
}
