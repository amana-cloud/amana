//! Requests made to other servers on a person's behalf, so that their browser never makes them: the
//! remote images of a message they chose to show (GET /api/image), and one-click unsubscribing from
//! a mailing list (POST /api/unsubscribe, RFC 8058). The sender sees this service, not the person's
//! address, browser or cookies.
//!
//! A sender chooses these URLs, so they are kept to the public internet: only http(s) on the default
//! ports, and every address a name resolves to is checked before connecting (loopback, private,
//! link-local, unique-local, multicast and other special ranges refused, which covers the Docker
//! network the services share). The check runs in the connector's resolver, on the very addresses
//! it connects to: a name cannot resolve to a public address for the check and a private one for the
//! connection. Redirects are followed by hand, each one checked the same way.

use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderValue, Method, Request, StatusCode, Uri, header};
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::connect::dns::Name;
use hyper_util::rt::TokioExecutor;

/// Larger images are refused: a message's images are a few hundred kilobytes at most.
const MAX_IMAGE: usize = 5 * 1024 * 1024;
/// A whole fetch, redirects and body included.
const WITHIN: Duration = Duration::from_secs(10);
const MAX_REDIRECTS: usize = 3;
/// The same for everyone: nothing that tells the sender more than "a mail client".
const USER_AGENT: &str = "Mozilla/5.0 (compatible; Amana)";
/// The image types the web app shows (client/src/images.ts): raster only, never SVG.
const RASTER: [&str; 6] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"];

/// Why a request was not made, or failed.
#[derive(Debug, PartialEq)]
pub enum Refused {
    /// Not an http(s) URL on a default port.
    InvalidUrl,
    /// The host is, or resolves to, an address off the public internet.
    Forbidden,
    /// The answer is not a raster image.
    NotAnImage,
    TooLarge,
    /// The server could not be reached, or answered with an error.
    Failed(String),
    TimedOut,
}

impl Refused {
    /// The status and message the API answers with.
    pub fn reply(&self) -> (u16, String) {
        match self {
            Refused::InvalidUrl => (422, "an http or https URL on the default port is required".into()),
            Refused::Forbidden => (403, "this address is not on the public internet".into()),
            Refused::NotAnImage => (415, "the answer is not an image".into()),
            Refused::TooLarge => (413, "the image is too large".into()),
            Refused::Failed(why) => (502, format!("the server did not answer: {why}")),
            Refused::TimedOut => (504, "the server did not answer in time".into()),
        }
    }
}

/// Which addresses may be reached. Only tests lift the rules, to talk to a server of their own.
#[derive(Clone, Copy)]
struct Rules {
    private_addresses: bool,
    any_port: bool,
    /// Unsubscribing over plain http: RFC 8058 requires https.
    plain_http: bool,
}

const STRICT: Rules = Rules { private_addresses: false, any_port: false, plain_http: false };

#[derive(Clone)]
pub struct Outbound {
    client: Client<HttpsConnector<HttpConnector<Guard>>, Full<Bytes>>,
    rules: Rules,
}

impl Outbound {
    pub fn new() -> Self {
        Self::with(STRICT)
    }

    /// Reaches any address and port: for tests, whose servers listen on the loopback.
    #[cfg(test)]
    pub fn unguarded() -> Self {
        Self::with(Rules { private_addresses: true, any_port: true, plain_http: true })
    }

    fn with(rules: Rules) -> Self {
        let mut http = HttpConnector::new_with_resolver(Guard { rules });
        http.set_connect_timeout(Some(Duration::from_secs(5)));
        http.enforce_http(false);
        let connector = HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(Arc::new(rustls::crypto::ring::default_provider()))
            .expect("the ring provider supports TLS 1.2 and 1.3")
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        Self { client: Client::builder(TokioExecutor::new()).build(connector), rules }
    }

    /// A remote image: its type (one of RASTER) and content.
    pub async fn image(&self, url: &str) -> Result<(&'static str, Bytes), Refused> {
        tokio::time::timeout(WITHIN, self.fetch_image(url)).await.unwrap_or(Err(Refused::TimedOut))
    }

    async fn fetch_image(&self, url: &str) -> Result<(&'static str, Bytes), Refused> {
        let mut uri = self.checked(url)?;
        for _ in 0..=MAX_REDIRECTS {
            let request = Request::get(&uri)
                .header(header::ACCEPT, "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8")
                .body(Full::default())
                .map_err(|_| Refused::InvalidUrl)?;
            let answer = self.send(request).await?;
            if answer.status().is_redirection() {
                let location = answer.headers().get(header::LOCATION).and_then(|v| v.to_str().ok());
                let next = location.and_then(|l| resolve(&uri, l)).ok_or(Refused::Failed("bad redirect".into()))?;
                uri = self.checked(&next)?;
                continue;
            }
            if !answer.status().is_success() {
                return Err(Refused::Failed(format!("status {}", answer.status().as_u16())));
            }
            let declared = answer.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
            let kind = raster(declared).ok_or(Refused::NotAnImage)?;
            let length = answer.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok());
            if length.and_then(|l| l.parse::<usize>().ok()).is_some_and(|l| l > MAX_IMAGE) {
                return Err(Refused::TooLarge);
            }
            let body = Limited::new(answer.into_body(), MAX_IMAGE).collect().await.map_err(|error| {
                if error.downcast_ref::<LengthLimitError>().is_some() {
                    Refused::TooLarge
                } else {
                    Refused::Failed("the body could not be read".into())
                }
            })?;
            return Ok((kind, body.to_bytes()));
        }
        Err(Refused::Failed("too many redirects".into()))
    }

    /// Unsubscribes with a List-Unsubscribe-Post one-click URL: the status the list's server answered.
    /// No redirect is followed: RFC 8058 has the server answer the POST itself.
    pub async fn unsubscribe(&self, url: &str) -> Result<u16, Refused> {
        let uri = self.checked(url)?;
        if uri.scheme_str() != Some("https") && !self.rules.plain_http {
            return Err(Refused::InvalidUrl);
        }
        let request = Request::post(&uri)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Full::new(Bytes::from_static(b"List-Unsubscribe=One-Click")))
            .map_err(|_| Refused::InvalidUrl)?;
        let send = async {
            let answer = self.send(request).await?;
            let status = answer.status();
            if status.is_success() { Ok(status.as_u16()) } else { Err(Refused::Failed(format!("status {status}"))) }
        };
        tokio::time::timeout(WITHIN, send).await.unwrap_or(Err(Refused::TimedOut))
    }

    async fn send(
        &self,
        mut request: Request<Full<Bytes>>,
    ) -> Result<axum::http::Response<hyper::body::Incoming>, Refused> {
        // No cookie, no referrer: only what any client sends.
        request.headers_mut().insert(header::USER_AGENT, HeaderValue::from_static(USER_AGENT));
        self.client.request(request).await.map_err(|error| {
            let forbidden = std::error::Error::source(&error)
                .and_then(|e| e.source())
                .and_then(|e| e.downcast_ref::<io::Error>())
                .is_some_and(|e| e.kind() == io::ErrorKind::PermissionDenied);
            if forbidden { Refused::Forbidden } else { Refused::Failed(error.to_string()) }
        })
    }

    /// The URL, if it may be requested: http(s), a default port, and an IP address only if public
    /// (a name is checked once resolved, by the Guard).
    fn checked(&self, url: &str) -> Result<Uri, Refused> {
        let uri: Uri = url.parse().map_err(|_| Refused::InvalidUrl)?;
        let scheme = uri.scheme_str().ok_or(Refused::InvalidUrl)?;
        if scheme != "http" && scheme != "https" {
            return Err(Refused::InvalidUrl);
        }
        let authority = uri.authority().ok_or(Refused::InvalidUrl)?;
        // A user name in the URL is a classic trick to make a host read as another.
        if authority.as_str().contains('@') {
            return Err(Refused::InvalidUrl);
        }
        if let Some(port) = authority.port_u16()
            && !self.rules.any_port
            && port != if scheme == "https" { 443 } else { 80 }
        {
            return Err(Refused::InvalidUrl);
        }
        let host = authority.host().trim_start_matches('[').trim_end_matches(']');
        if let Ok(ip) = host.parse::<IpAddr>()
            && !self.rules.private_addresses
            && !public(ip)
        {
            return Err(Refused::Forbidden);
        }
        Ok(uri)
    }
}

impl Default for Outbound {
    fn default() -> Self {
        Self::new()
    }
}

/// The media type, as the web app shows it, when it is a raster image's.
fn raster(content_type: &str) -> Option<&'static str> {
    let bare = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let bare = if bare == "image/jpg" || bare == "image/pjpeg" { "image/jpeg".to_owned() } else { bare };
    RASTER.into_iter().find(|r| *r == bare)
}

/// A redirect's Location, made absolute against the URL that answered it.
fn resolve(base: &Uri, location: &str) -> Option<String> {
    if location.starts_with("http://") || location.starts_with("https://") {
        return Some(location.to_owned());
    }
    let scheme = base.scheme_str()?;
    let authority = base.authority()?.as_str();
    if let Some(rest) = location.strip_prefix("//") {
        return Some(format!("{scheme}://{rest}"));
    }
    if location.starts_with('/') {
        return Some(format!("{scheme}://{authority}{location}"));
    }
    let directory = base.path().rsplit_once('/').map_or("", |(dir, _)| dir);
    Some(format!("{scheme}://{authority}{directory}/{location}"))
}

/// Whether an address is on the public internet: not loopback, private, link-local, unique-local,
/// multicast, shared (CGNAT), reserved, documentation or benchmarking space.
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => {
            // An IPv4 address written as IPv6 reaches that IPv4 address.
            if let Some(v4) = v6.to_ipv4_mapped() {
                return public_v4(v4);
            }
            let first = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || first & 0xfe00 == 0xfc00 // unique local, fc00::/7
                || first & 0xffc0 == 0xfe80 // link-local, fe80::/10
                || first & 0xffc0 == 0xfec0 // site-local, fec0::/10
                || first == 0x2001 && v6.segments()[1] == 0x0db8 // documentation
                || first == 0x0064 && v6.segments()[1] == 0xff9b // NAT64, maps to IPv4
                || first == 0x2002 // 6to4, maps to IPv4
                || v6.segments()[..6] == [0; 6]) // IPv4-compatible, deprecated
        }
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_unspecified()
        || ip.is_documentation()
        || a == 0
        || a >= 240 // reserved
        || a == 100 && (64..128).contains(&b) // shared address space (CGNAT)
        || a == 192 && b == 0 && c == 0 // IETF protocol assignments
        || a == 198 && (18..20).contains(&b)) // benchmarking
}

/// The connector's resolver: a name's addresses, minus the ones off the public internet; an error
/// when none is left.
#[derive(Clone)]
struct Guard {
    rules: Rules,
}

type Resolving = Pin<Box<dyn Future<Output = io::Result<std::vec::IntoIter<SocketAddr>>> + Send>>;

impl tower_service::Service<Name> for Guard {
    type Response = std::vec::IntoIter<SocketAddr>;
    type Error = io::Error;
    type Future = Resolving;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, name: Name) -> Self::Future {
        let rules = self.rules;
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            let allowed: Vec<SocketAddr> =
                found.filter(|address| rules.private_addresses || public(address.ip())).collect();
            if allowed.is_empty() {
                return Err(io::Error::new(io::ErrorKind::PermissionDenied, "no public address"));
            }
            Ok(allowed.into_iter())
        })
    }
}

/// The value of a query parameter, percent-decoded.
pub fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    query?.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == name).then(|| percent_decode(value)).flatten()
    })
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// The answer for an image: its own type, never sniffed, never run as a page if opened on its own.
pub fn image_response(kind: &'static str, content: Bytes) -> axum::response::Response {
    let mut response = axum::response::Response::new(axum::body::Body::from(content));
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=3600"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; sandbox"));
    *response.status_mut() = StatusCode::OK;
    response
}

/// Whether a request is one of the routes this module answers, and with which method.
pub fn route(path: &str) -> Option<Method> {
    match path.trim_end_matches('/') {
        "/api/image" => Some(Method::GET),
        "/api/unsubscribe" => Some(Method::POST),
        _ => None,
    }
}

/// A stand-in for the servers a message points to, on a local port: answers by path, and keeps
/// the head (lowercased) of every request it gets.
#[cfg(test)]
pub struct FakeRemote {
    pub address: SocketAddr,
    pub seen: Arc<std::sync::Mutex<Vec<String>>>,
}

#[cfg(test)]
impl FakeRemote {
    pub const PNG: &'static [u8] = b"\x89PNG\r\n\x1a\nfake";

    pub fn start() -> Self {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut head = String::new();
                while !head.ends_with("\r\n\r\n") {
                    if reader.read_line(&mut head).unwrap_or(0) == 0 {
                        break;
                    }
                }
                let head = head.to_lowercase();
                let length = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .map_or(0, |n| n.trim().parse().unwrap());
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                let path = head.split(' ').nth(1).unwrap_or("/").to_owned();
                record.lock().unwrap().push(format!("{head}{}", String::from_utf8_lossy(&body)));
                let (status, kind, content): (&str, &str, &[u8]) = match path.as_str() {
                    "/logo.png" => ("200 OK", "image/png", Self::PNG),
                    "/vector.svg" => ("200 OK", "image/svg+xml", b"<svg/>"),
                    "/page" => ("200 OK", "text/html", b"<script>steal()</script>"),
                    "/moved" => ("302 Found\r\nlocation: /logo.png", "text/plain", b""),
                    "/huge.png" => ("200 OK\r\ncontent-length: 99999999", "image/png", b""),
                    "/unsubscribe" => ("200 OK", "text/plain", b"done"),
                    _ => ("404 Not Found", "text/plain", b""),
                };
                let length = if status.contains("content-length") {
                    String::new()
                } else {
                    format!("content-length: {}\r\n", content.len())
                };
                let _ =
                    write!(stream, "HTTP/1.1 {status}\r\ncontent-type: {kind}\r\n{length}connection: close\r\n\r\n");
                let _ = stream.write_all(content);
            }
        });
        Self { address, seen }
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.address)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
    }

    #[test]
    fn an_image_comes_back_with_its_type_followed_through_a_redirect_without_cookies() {
        let remote = FakeRemote::start();
        let outbound = Outbound::unguarded();
        let (kind, content) = runtime().block_on(outbound.image(&remote.url("/moved"))).unwrap();
        assert_eq!(kind, "image/png");
        assert_eq!(&content[..], FakeRemote::PNG);
        let seen = remote.seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 2);
        for head in seen {
            assert!(head.contains(&format!("user-agent: {}", USER_AGENT.to_lowercase())));
            assert!(!head.contains("cookie") && !head.contains("referer") && !head.contains("authorization"));
        }
    }

    #[test]
    fn what_is_not_a_raster_image_or_too_large_is_refused() {
        let remote = FakeRemote::start();
        let outbound = Outbound::unguarded();
        let runtime = runtime();
        assert_eq!(runtime.block_on(outbound.image(&remote.url("/page"))), Err(Refused::NotAnImage));
        assert_eq!(runtime.block_on(outbound.image(&remote.url("/vector.svg"))), Err(Refused::NotAnImage));
        assert_eq!(runtime.block_on(outbound.image(&remote.url("/huge.png"))), Err(Refused::TooLarge));
        assert!(matches!(runtime.block_on(outbound.image(&remote.url("/missing.png"))), Err(Refused::Failed(_))));
    }

    #[test]
    fn only_public_addresses_pass() {
        for refused in [
            "127.0.0.1",
            "10.1.2.3",
            "172.18.0.5", // Docker's default networks
            "192.168.1.1",
            "169.254.169.254", // cloud metadata
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fd00::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
        ] {
            assert!(!public(refused.parse().unwrap()), "{refused} should be refused");
        }
        for allowed in ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"] {
            assert!(public(allowed.parse().unwrap()), "{allowed} should pass");
        }
    }

    #[test]
    fn only_http_urls_on_default_ports_to_public_hosts_are_requested() {
        let outbound = Outbound::new();
        assert!(outbound.checked("https://images.example/logo.png").is_ok());
        assert!(outbound.checked("http://images.example:80/logo.png").is_ok());
        assert_eq!(outbound.checked("ftp://images.example/logo.png"), Err(Refused::InvalidUrl));
        assert_eq!(outbound.checked("file:///etc/passwd"), Err(Refused::InvalidUrl));
        assert_eq!(outbound.checked("https://images.example:8443/logo.png"), Err(Refused::InvalidUrl));
        assert_eq!(outbound.checked("http://user@images.example/"), Err(Refused::InvalidUrl));
        assert_eq!(outbound.checked("http://127.0.0.1/"), Err(Refused::Forbidden));
        assert_eq!(outbound.checked("http://[::1]/"), Err(Refused::Forbidden));
        assert_eq!(outbound.checked("http://169.254.169.254/latest/meta-data"), Err(Refused::Forbidden));
    }

    #[test]
    fn a_name_resolving_to_the_loopback_is_refused() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let outbound = Outbound::new();
        assert_eq!(runtime.block_on(outbound.image("http://localhost/logo.png")), Err(Refused::Forbidden));
    }

    #[test]
    fn unsubscribing_posts_the_one_click_body_and_needs_https() {
        let remote = FakeRemote::start();
        let runtime = runtime();
        assert_eq!(runtime.block_on(Outbound::unguarded().unsubscribe(&remote.url("/unsubscribe"))), Ok(200));
        let seen = remote.seen.lock().unwrap().clone();
        assert!(seen[0].starts_with("post /unsubscribe "));
        assert!(seen[0].contains("content-type: application/x-www-form-urlencoded"));
        assert!(seen[0].ends_with("\r\n\r\nList-Unsubscribe=One-Click"));
        // A redirect is the list server's mistake: not followed.
        assert!(runtime.block_on(Outbound::unguarded().unsubscribe(&remote.url("/moved"))).is_err());
        assert_eq!(
            runtime.block_on(Outbound::new().unsubscribe("http://list.example/unsubscribe")),
            Err(Refused::InvalidUrl)
        );
    }

    #[test]
    fn only_raster_types_are_images() {
        assert_eq!(raster("image/PNG; charset=binary"), Some("image/png"));
        assert_eq!(raster("image/jpg"), Some("image/jpeg"));
        assert_eq!(raster("image/svg+xml"), None);
        assert_eq!(raster("text/html"), None);
    }

    #[test]
    fn redirects_resolve_against_the_url_that_answered() {
        let base: Uri = "https://a.example/img/logo.png".parse().unwrap();
        assert_eq!(resolve(&base, "https://b.example/x").as_deref(), Some("https://b.example/x"));
        assert_eq!(resolve(&base, "//c.example/y").as_deref(), Some("https://c.example/y"));
        assert_eq!(resolve(&base, "/z.png").as_deref(), Some("https://a.example/z.png"));
        assert_eq!(resolve(&base, "w.png").as_deref(), Some("https://a.example/img/w.png"));
    }

    #[test]
    fn query_parameters_are_decoded() {
        let query = Some("x=1&url=https%3A%2F%2Fa.example%2Fi.png%3Fs%3D2");
        assert_eq!(query_param(query, "url").as_deref(), Some("https://a.example/i.png?s=2"));
        assert_eq!(query_param(query, "missing"), None);
    }
}
