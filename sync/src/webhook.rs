//! Receives the identity provider's webhook deliveries: a change to a user or a group of the realm
//! wakes the sync, so the mail server follows within seconds instead of at the next round.
//!
//! issuerd signs each delivery with HMAC-SHA256 over `{timestamp}.{body}` and sends it as
//! `x-issuerd-signature: t={timestamp},v1={hex}`. It only delivers to HTTPS URLs: the listener
//! serves TLS itself when given a certificate, plain HTTP behind a TLS proxy otherwise.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::Sender;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ring::hmac;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde::Deserialize;

use crate::config::WebhookConfig;
use crate::http::Result;

/// Deliveries older or newer than this are refused: a captured one cannot be replayed later.
const TOLERANCE_SECS: u64 = 300;
/// issuerd's events are small; anything larger is not one of them.
const MAX_BODY: usize = 1 << 20;
/// Deliveries handled at once. issuerd sends a few at a time; beyond this, a connection is closed
/// at once, so a flood of them cannot exhaust the service's threads and memory.
const MAX_CONNECTIONS: usize = 8;
/// A delivery, TLS handshake included, is read and answered within this.
const DEADLINE: Duration = Duration::from_secs(10);

/// Starts listening in the background. Each relevant event sends on `wake`.
pub fn listen(config: WebhookConfig, realm: String, wake: Sender<()>) -> Result<()> {
    let tls = match (&config.tls_cert, &config.tls_key) {
        (Some(cert), Some(key)) => Some(tls_config(cert, key)?),
        _ => None,
    };
    let listener =
        TcpListener::bind(&config.listen).map_err(|e| format!("webhook listener on {}: {e}", config.listen))?;
    let scheme = if tls.is_some() { "https" } else { "http" };
    println!("sync: webhook deliveries on {scheme}://{}", config.listen);
    let key = Arc::new(hmac::Key::new(hmac::HMAC_SHA256, config.secret.as_bytes()));
    let realm = Arc::new(realm);
    let active = Arc::new(AtomicUsize::new(0));
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            // Refused by closing it: issuerd retries a delivery that failed.
            let Some(slot) = Slot::take(&active) else { continue };
            let (tls, key, realm, wake) = (tls.clone(), key.clone(), realm.clone(), wake.clone());
            thread::spawn(move || {
                let _slot = slot;
                if let Err(error) = serve(stream, tls, &key, &realm, &wake) {
                    eprintln!("webhook: {error}");
                }
            });
        }
    });
    Ok(())
}

/// One of the connections handled at once, given back when dropped.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(active: &Arc<AtomicUsize>) -> Option<Self> {
        // Counted first, so it is given back by the drop even when over the limit.
        let slot = Slot(active.clone());
        (active.fetch_add(1, Ordering::AcqRel) < MAX_CONNECTIONS).then_some(slot)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn tls_config(cert: &str, key: &str) -> Result<Arc<ServerConfig>> {
    let certs = CertificateDer::pem_file_iter(cert)
        .and_then(|certs| certs.collect::<std::result::Result<Vec<_>, _>>())
        .map_err(|e| format!("WEBHOOK_TLS_CERT {cert}: {e}"))?;
    let key = PrivateKeyDer::from_pem_file(key).map_err(|e| format!("WEBHOOK_TLS_KEY {key}: {e}"))?;
    let config = ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    Ok(Arc::new(config))
}

fn serve(
    stream: TcpStream,
    tls: Option<Arc<ServerConfig>>,
    key: &hmac::Key,
    realm: &str,
    wake: &Sender<()>,
) -> Result<()> {
    let mut stream = Deadline::new(stream, DEADLINE);
    match tls {
        Some(config) => {
            let mut stream = StreamOwned::new(ServerConnection::new(config)?, stream);
            exchange(&mut stream, key, realm, wake)?;
            stream.conn.send_close_notify();
            stream.flush()?;
        }
        None => exchange(&mut stream, key, realm, wake)?,
    }
    Ok(())
}

/// A connection that must be done with by a deadline: a timeout on each read alone lets a client
/// sending a byte now and then hold its connection, and its slot, for as long as it likes.
struct Deadline {
    stream: TcpStream,
    end: Instant,
}

impl Deadline {
    fn new(stream: TcpStream, within: Duration) -> Self {
        Self { stream, end: Instant::now() + within }
    }

    /// The time left, or an error once there is none.
    fn left(&self) -> std::io::Result<Duration> {
        let left = self.end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "request deadline passed"));
        }
        Ok(left)
    }
}

impl Read for Deadline {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.stream.set_read_timeout(Some(self.left()?))?;
        self.stream.read(buffer)
    }
}

impl Write for Deadline {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        self.stream.set_write_timeout(Some(self.left()?))?;
        self.stream.write(buffer)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

/// Reads one request, answers it, and wakes the sync when it carries a relevant event.
fn exchange(stream: &mut (impl Read + Write), key: &hmac::Key, realm: &str, wake: &Sender<()>) -> Result<()> {
    let (status, relevant) = match read_request(&mut *stream) {
        Ok(request) => handle(&request, key, realm, now()),
        Err(_) => (400, false),
    };
    let reason = match status {
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        _ => "Method Not Allowed",
    };
    write!(stream, "HTTP/1.1 {status} {reason}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")?;
    stream.flush()?;
    if relevant {
        // The main loop may have stopped: nothing left to wake then.
        let _ = wake.send(());
    }
    Ok(())
}

#[derive(Debug)]
struct Request {
    method: String,
    signature: Option<String>,
    body: Vec<u8>,
}

fn read_request(stream: impl Read) -> Result<Request> {
    let mut reader = BufReader::new(stream.take(MAX_BODY as u64 + 16 * 1024));
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let method = line.split_whitespace().next().ok_or("empty request")?.to_owned();
    let (mut length, mut signature) = (0, None);
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Err("request ends before its headers do".into());
        }
        let header = line.trim_end();
        if header.is_empty() {
            break;
        }
        let Some((name, value)) = header.split_once(':') else { continue };
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            length = value.parse().map_err(|_| "invalid content-length")?;
        } else if name.eq_ignore_ascii_case("x-issuerd-signature") {
            signature = Some(value.to_owned());
        }
    }
    if length > MAX_BODY {
        return Err("body too large".into());
    }
    // Grows with what arrives: a Content-Length alone does not reserve the memory it announces.
    let mut body = Vec::new();
    reader.take(length as u64).read_to_end(&mut body)?;
    if body.len() < length {
        return Err("request ends before its body does".into());
    }
    Ok(Request { method, signature, body })
}

/// The response status, and whether the sync should run now.
fn handle(request: &Request, key: &hmac::Key, realm: &str, now: u64) -> (u16, bool) {
    if request.method != "POST" {
        return (405, false);
    }
    let Some(signature) = &request.signature else { return (401, false) };
    if !verify(signature, &request.body, key, now) {
        return (401, false);
    }
    // A signed body that is not an event we know: accepted, so it is not delivered again.
    let relevant = serde_json::from_slice::<Event>(&request.body).is_ok_and(|event| event.concerns(realm));
    (204, relevant)
}

/// Checks `t={timestamp},v1={hex}[,v1=…]` against the body: one matching v1 is enough, which
/// lets the secret be rotated.
fn verify(signature: &str, body: &[u8], key: &hmac::Key, now: u64) -> bool {
    let mut timestamp = None;
    let mut candidates = Vec::new();
    for part in signature.split(',') {
        match part.trim().split_once('=') {
            Some(("t", t)) => timestamp = Some(t),
            Some(("v1", v)) => candidates.push(v),
            _ => {}
        }
    }
    let Some(t) = timestamp else { return false };
    let Ok(sent) = t.parse::<u64>() else { return false };
    if sent.abs_diff(now) > TOLERANCE_SECS {
        return false;
    }
    let message = [t.as_bytes(), b".", body].concat();
    candidates.iter().filter_map(|v| hex(v)).any(|tag| hmac::verify(key, &message, &tag).is_ok())
}

fn hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok()).collect()
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// The fields of an issuerd event the sync looks at.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    /// ADMIN for a change made through the admin API or console; USER for sign-ins and the like.
    kind: String,
    realm_name: Option<String>,
    resource_type: Option<String>,
}

impl Event {
    /// A change to the realm's users (including their group memberships) or groups.
    fn concerns(&self, realm: &str) -> bool {
        self.kind == "ADMIN"
            && self.realm_name.as_deref() == Some(realm)
            && matches!(self.resource_type.as_deref(), Some("USER" | "GROUP"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &[u8] = b"webhook-secret";
    const NOW: u64 = 1_795_612_489;

    fn key() -> hmac::Key {
        hmac::Key::new(hmac::HMAC_SHA256, SECRET)
    }

    fn sign(t: u64, body: &str) -> String {
        let tag = hmac::sign(&key(), format!("{t}.{body}").as_bytes());
        let hex: String = tag.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        format!("t={t},v1={hex}")
    }

    fn event(kind: &str, realm: &str, resource: &str) -> String {
        format!(
            r#"{{"schemaVersion":1,"kind":"{kind}","realmName":"{realm}","operationType":"ACTION","resourceType":"{resource}","resourcePath":"users/u1"}}"#
        )
    }

    fn request(body: &str, signature: Option<String>) -> Request {
        Request { method: "POST".into(), signature, body: body.as_bytes().to_vec() }
    }

    #[test]
    fn signed_change_to_a_user_or_group_wakes_the_sync() {
        for resource in ["USER", "GROUP"] {
            let body = event("ADMIN", "amana", resource);
            assert_eq!(handle(&request(&body, Some(sign(NOW, &body))), &key(), "amana", NOW), (204, true));
        }
    }

    #[test]
    fn other_events_are_accepted_without_waking_it() {
        for body in [
            event("ADMIN", "amana", "ROLE"),
            event("ADMIN", "other", "USER"),
            event("USER", "amana", "USER"),
            "not json".to_owned(),
        ] {
            assert_eq!(handle(&request(&body, Some(sign(NOW, &body))), &key(), "amana", NOW), (204, false));
        }
    }

    #[test]
    fn unsigned_forged_or_stale_deliveries_are_refused() {
        let body = event("ADMIN", "amana", "USER");
        let forged = sign(NOW, &event("ADMIN", "amana", "GROUP"));
        let stale = sign(NOW - TOLERANCE_SECS - 1, &body);
        for signature in [None, Some(forged), Some(stale), Some("t=x,v1=00".into()), Some("v1=00".into())] {
            assert_eq!(handle(&request(&body, signature), &key(), "amana", NOW), (401, false));
        }
    }

    #[test]
    fn any_matching_signature_is_enough() {
        let body = event("ADMIN", "amana", "USER");
        let signature = sign(NOW, &body).replace("v1=", "v1=00ff,v1=");
        assert!(verify(&signature, body.as_bytes(), &key(), NOW));
    }

    #[test]
    fn only_post_is_allowed() {
        let mut get = request("", None);
        get.method = "GET".into();
        assert_eq!(handle(&get, &key(), "amana", NOW), (405, false));
    }

    #[test]
    fn only_so_many_deliveries_are_handled_at_once() {
        let active = Arc::new(AtomicUsize::new(0));
        let slots: Vec<Slot> = (0..MAX_CONNECTIONS).map_while(|_| Slot::take(&active)).collect();
        assert_eq!(slots.len(), MAX_CONNECTIONS);
        assert!(Slot::take(&active).is_none());
        drop(slots);
        assert!(Slot::take(&active).is_some());
    }

    #[test]
    fn a_client_trickling_its_request_is_cut_off_at_the_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        thread::spawn(move || {
            let mut client = TcpStream::connect(address).unwrap();
            // Each byte well within a read timeout, the whole never done.
            for byte in "POST / HTTP/1.1\r\nContent-Length: 4\r\n\r\nbody".bytes() {
                if client.write_all(&[byte]).is_err() {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
        });
        let (stream, _) = listener.accept().unwrap();
        let started = Instant::now();
        assert!(read_request(Deadline::new(stream, Duration::from_millis(300))).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn reads_a_request() {
        let raw =
            "POST /hook HTTP/1.1\r\nHost: sync\r\nContent-Length: 4\r\nX-Issuerd-Signature: t=1,v1=ab\r\n\r\nbody";
        let request = read_request(raw.as_bytes()).unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.signature.as_deref(), Some("t=1,v1=ab"));
        assert_eq!(request.body, b"body");
    }

    #[test]
    fn refuses_a_truncated_or_oversized_request() {
        assert!(read_request("POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\nshort".as_bytes()).is_err());
        let huge = format!("POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n", MAX_BODY + 1);
        assert!(read_request(huge.as_bytes()).is_err());
    }
}
