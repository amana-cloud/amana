//! The mail server's JMAP, relayed for the web app: the only way in to the mail server over HTTP.
//!
//! Requests under /jmap go to the mail server as they came, with the person's own token: the mail
//! server checks it and applies their rights. Bodies stream both ways, so attachments are never held
//! in memory and the push channel (server-sent events) stays open for as long as the app listens.
//! The relay reads no message and holds no rights of its own.
//!
//! Only bearer tokens pass: a password (Basic) is refused here, so the mail server's administration,
//! which shares the same JMAP endpoint, cannot be reached from outside. Paths that could step out of
//! /jmap once the mail server decodes them (`..`, encoded slashes) are not relayed either.

use std::future::{Future, poll_fn};
use std::net::{IpAddr, SocketAddr};
use std::pin::{Pin, pin};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{Body, Bytes, HttpBody};
use axum::extract::Request;
use axum::http::uri::{Authority, Scheme};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Uri, header};
use axum::response::Response;
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;

use http_body_util::BodyExt;

use crate::http::Result;

/// Headers that describe one connection, not the message: never passed on (RFC 9110 §7.6.1).
const HOP_BY_HOP: [HeaderName; 8] = [
    header::CONNECTION,
    HeaderName::from_static("keep-alive"),
    header::PROXY_AUTHENTICATE,
    header::PROXY_AUTHORIZATION,
    header::TE,
    header::TRAILER,
    header::TRANSFER_ENCODING,
    header::UPGRADE,
];

const X_FORWARDED_FOR: HeaderName = HeaderName::from_static("x-forwarded-for");

/// How long the mail server may take to start answering once the request is all sent: an upload
/// takes the time it needs before. Once it answers, the body is not bounded either: a push channel
/// stays open as long as the app listens.
const ANSWER_WITHIN: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct Relay {
    client: Client<HttpsConnector<HttpConnector>, Body>,
    scheme: Scheme,
    authority: Authority,
    /// The path the mail server is served under, without a trailing slash; empty at the root.
    base: String,
    /// Proxies whose X-Forwarded-For is believed (API_TRUSTED_PROXIES).
    trusted_proxies: Vec<IpAddr>,
}

/// Whether a path is the mail server's to answer: under /jmap, with nothing that a decoding server
/// could read as another place.
pub fn relayed(path: &str) -> bool {
    if path != "/jmap" && !path.starts_with("/jmap/") {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains("%2f") || lower.contains("%5c") || path.contains('\\') {
        return false;
    }
    !lower.split('/').map(|segment| segment.replace("%2e", ".")).any(|segment| segment == "." || segment == "..")
}

impl Relay {
    /// To the mail server at this base URL, as the sync reaches it (STALWART_URL).
    pub fn new(url: &str, trusted_proxies: Vec<IpAddr>) -> Result<Self> {
        let uri: Uri = url.parse()?;
        let (Some(scheme), Some(authority)) = (uri.scheme().cloned(), uri.authority().cloned()) else {
            return Err(format!("mail server URL {url}: scheme and host needed").into());
        };
        if scheme != Scheme::HTTP && scheme != Scheme::HTTPS {
            return Err(format!("mail server URL {url}: http or https needed").into());
        }
        let mut http = HttpConnector::new();
        http.set_connect_timeout(Some(Duration::from_secs(10)));
        http.enforce_http(false);
        let connector = HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(Arc::new(rustls::crypto::ring::default_provider()))?
            .https_or_http()
            .enable_http1()
            .wrap_connector(http);
        Ok(Self {
            client: Client::builder(TokioExecutor::new()).build(connector),
            scheme,
            authority,
            base: uri.path().trim_end_matches('/').to_owned(),
            trusted_proxies,
        })
    }

    /// The mail server's address for a request's path and query.
    fn target(&self, uri: &Uri) -> Option<Uri> {
        let path = uri.path_and_query().map_or("/jmap", |p| p.as_str());
        let path = format!("{}{path}", self.base);
        Uri::builder().scheme(self.scheme.clone()).authority(self.authority.clone()).path_and_query(path).build().ok()
    }

    /// Passes a request from `peer` to the mail server, and its answer back.
    pub async fn forward(&self, request: Request, peer: SocketAddr) -> Response {
        let (mut parts, body) = request.into_parts();
        if !bearer(&parts.headers) {
            return refusal(401, "a bearer token is required");
        }
        let Some(target) = self.target(&parts.uri) else { return refusal(400, "invalid request target") };
        parts.uri = target;
        strip_hop_by_hop(&mut parts.headers);
        // The client sets it from the URI.
        parts.headers.remove(header::HOST);
        // The browser's cookies are for the site, not for the mail server behind it.
        parts.headers.remove(header::COOKIE);
        // The mail server bans and rate-limits by this address (set up to read it): the person's own,
        // so one person's mistakes are not everyone's.
        let client = client_ip(peer.ip(), &parts.headers, &self.trusted_proxies);
        parts.headers.insert(X_FORWARDED_FOR, HeaderValue::from_str(&client.to_string()).expect("an IP address"));

        let (body, sent) = Sent::new(body);
        let request = self.client.request(Request::from_parts(parts, Body::new(body)));
        let answer = match answered(request, sent, ANSWER_WITHIN).await {
            Some(Ok(answer)) => answer,
            Some(Err(error)) => {
                eprintln!("relay: {error}");
                return refusal(502, "the mail server did not answer");
            }
            None => return refusal(504, "the mail server did not answer in time"),
        };
        let (mut parts, body) = answer.into_parts();
        strip_hop_by_hop(&mut parts.headers);
        bearer_challenge_only(&mut parts.headers);
        Response::from_parts(parts, Body::new(body))
    }
}

impl Relay {
    /// A request to the mail server made by this service for a person, with their own token
    /// (`headers`' Authorization, a bearer one only): the calendar's occurrences are computed from
    /// what it answers (calendar.rs). Its status, and its JSON (null when it sent none).
    pub async fn call(
        &self,
        method: axum::http::Method,
        path: &str,
        headers: &HeaderMap,
        peer: SocketAddr,
        body: Option<&serde_json::Value>,
    ) -> std::result::Result<(u16, serde_json::Value), String> {
        if !bearer(headers) {
            return Ok((401, serde_json::json!({ "error": "a bearer token is required" })));
        }
        let uri: Uri = path.parse().map_err(|e| format!("{path}: {e}"))?;
        let target = self.target(&uri).ok_or("invalid request target")?;
        let mut request = Request::builder().method(method).uri(target);
        let client = client_ip(peer.ip(), headers, &self.trusted_proxies);
        request = request
            .header(header::AUTHORIZATION, headers.get(header::AUTHORIZATION).expect("a bearer token").clone())
            .header(X_FORWARDED_FOR, client.to_string())
            .header(header::ACCEPT, "application/json");
        let body = match body {
            Some(json) => {
                request = request.header(header::CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(json).map_err(|e| e.to_string())?)
            }
            None => Body::empty(),
        };
        let request = request.body(body).map_err(|e| e.to_string())?;
        let answer = tokio::time::timeout(ANSWER_WITHIN, self.client.request(request))
            .await
            .map_err(|_| "the mail server did not answer in time".to_owned())?
            .map_err(|e| format!("the mail server did not answer: {e}"))?;
        let status = answer.status().as_u16();
        let bytes = http_body_util::Limited::new(answer.into_body(), MAX_ANSWER)
            .collect()
            .await
            .map_err(|e| format!("the mail server's answer could not be read: {e}"))?
            .to_bytes();
        let json = if bytes.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
        };
        Ok((status, json))
    }
}

/// The most a JMAP answer read here may weigh: a calendar's events, not an attachment.
const MAX_ANSWER: usize = 64 * 1024 * 1024;

/// A request body that says when it has all been read.
struct Sent {
    inner: Body,
    done: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Sent {
    fn new(inner: Body) -> (Self, tokio::sync::oneshot::Receiver<()>) {
        let (done, sent) = tokio::sync::oneshot::channel();
        let mut body = Self { inner, done: Some(done) };
        // An empty body may never be read at all.
        if body.inner.is_end_stream() {
            body.finish();
        }
        (body, sent)
    }

    fn finish(&mut self) {
        if let Some(done) = self.done.take() {
            let _ = done.send(());
        }
    }
}

impl HttpBody for Sent {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<std::result::Result<http_body::Frame<Bytes>, Self::Error>>> {
        let frame = Pin::new(&mut self.inner).poll_frame(cx);
        if matches!(frame, Poll::Ready(None | Some(Err(_)))) {
            self.finish();
        }
        frame
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.inner.size_hint()
    }
}

/// The answer, or none when it has not come `within` this long after the request was all `sent`.
async fn answered<T>(
    answer: impl Future<Output = T>,
    sent: tokio::sync::oneshot::Receiver<()>,
    within: Duration,
) -> Option<T> {
    let mut answer = pin!(answer);
    let mut deadline = pin!(async {
        // A body dropped unread (the request failed) counts as sent: the answer is near.
        let _ = sent.await;
        tokio::time::sleep(within).await;
    });
    poll_fn(|cx| {
        if let Poll::Ready(answer) = answer.as_mut().poll(cx) {
            return Poll::Ready(Some(answer));
        }
        deadline.as_mut().poll(cx).map(|()| None)
    })
    .await
}

/// Who is asking: the caller, or the address a trusted proxy in front saw (the last it added); an
/// address any other caller writes is not believed.
fn client_ip(peer: IpAddr, headers: &HeaderMap, trusted_proxies: &[IpAddr]) -> IpAddr {
    if !trusted_proxies.contains(&peer) {
        return peer;
    }
    let mut chain = headers.get_all(X_FORWARDED_FOR).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(','));
    chain.next_back().and_then(|last| last.trim().parse().ok()).unwrap_or(peer)
}

fn bearer(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (Some(value), None) = (values.next(), values.next()) else { return false };
    value.as_bytes().get(..7).is_some_and(|scheme| scheme.eq_ignore_ascii_case(b"bearer "))
}

fn strip_hop_by_hop(headers: &mut HeaderMap) {
    // And those the connection header names.
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|name| HeaderName::try_from(name.trim()).ok())
        .collect();
    for name in HOP_BY_HOP.iter().chain(&named) {
        headers.remove(name);
    }
}

/// A password is never accepted through the relay, so the browser is never invited to offer one:
/// when the mail server offers Basic, in any of its challenges, the answer asks for a token only.
fn bearer_challenge_only(headers: &mut HeaderMap) {
    let offers_basic = headers.get_all(header::WWW_AUTHENTICATE).iter().any(|value| {
        value.to_str().map_or(true, |v| {
            v.split(',')
                .any(|part| part.trim_start().split(' ').next().is_some_and(|s| s.eq_ignore_ascii_case("basic")))
        })
    });
    if offers_basic {
        headers.insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
}

fn refusal(status: u16, message: &str) -> Response {
    crate::api::response((status, serde_json::json!({ "error": message })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap()
    }

    #[test]
    fn a_body_says_when_it_has_all_been_read() {
        runtime().block_on(async {
            let (body, mut sent) = Sent::new(Body::from("attachment"));
            assert!(sent.try_recv().is_err());
            assert_eq!(body.collect().await.unwrap().to_bytes(), "attachment");
            assert!(sent.try_recv().is_ok());
            // Nothing to read: sent from the start.
            let (_body, mut sent) = Sent::new(Body::empty());
            assert!(sent.try_recv().is_ok());
        });
    }

    #[test]
    fn the_wait_for_the_answer_starts_once_the_request_is_sent() {
        let ms = Duration::from_millis;
        runtime().block_on(async {
            // A slow upload, then a prompt answer: answered, though it all took longer than the wait.
            let (done, sent) = tokio::sync::oneshot::channel();
            let upload = async {
                tokio::time::sleep(ms(150)).await;
                let _ = done.send(());
                tokio::time::sleep(ms(20)).await;
                "answer"
            };
            assert_eq!(answered(upload, sent, ms(100)).await, Some("answer"));

            // All sent, then no answer within the wait.
            let (done, sent) = tokio::sync::oneshot::channel();
            done.send(()).unwrap();
            assert_eq!(answered(tokio::time::sleep(ms(300)), sent, ms(50)).await, None);
        });
    }

    #[test]
    fn only_bearer_tokens_pass() {
        let with = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, HeaderValue::from_str(value).unwrap());
            bearer(&headers)
        };
        assert!(with("Bearer abc"));
        assert!(with("bearer abc"));
        assert!(!with("Basic YWRtaW46eA=="));
        assert!(!with("Bearer"));
        assert!(!bearer(&HeaderMap::new()));
        let mut two = HeaderMap::new();
        two.append(header::AUTHORIZATION, HeaderValue::from_static("Bearer abc"));
        two.append(header::AUTHORIZATION, HeaderValue::from_static("Basic YWRtaW46eA=="));
        assert!(!bearer(&two));
    }

    #[test]
    fn only_paths_that_stay_under_jmap_are_relayed() {
        for path in ["/jmap", "/jmap/", "/jmap/session", "/jmap/download/a1/b2/report..final.pdf", "/jmap/eventsource/"]
        {
            assert!(relayed(path), "{path}");
        }
        for path in [
            "/jmapx",
            "/api/me",
            "/",
            "/jmap/..",
            "/jmap/../api/principal",
            "/jmap/./session",
            "/jmap/%2e%2e/admin",
            "/jmap/%2E./admin",
            "/jmap/a%2fb",
            "/jmap/a%5Cb",
            "/jmap/a\\b",
        ] {
            assert!(!relayed(path), "{path}");
        }
    }

    #[test]
    fn connection_headers_are_not_passed_on() {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONNECTION, HeaderValue::from_static("keep-alive, x-hop"));
        headers.insert(HeaderName::from_static("x-hop"), HeaderValue::from_static("1"));
        headers.insert(header::TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        strip_hop_by_hop(&mut headers);
        assert_eq!(headers.keys().collect::<Vec<_>>(), [header::CONTENT_TYPE]);
    }

    #[test]
    fn the_browser_is_never_asked_for_a_password() {
        let challenges = |values: &[&'static str]| {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append(header::WWW_AUTHENTICATE, HeaderValue::from_static(value));
            }
            bearer_challenge_only(&mut headers);
            headers.get_all(header::WWW_AUTHENTICATE).iter().map(|v| v.to_str().unwrap().to_owned()).collect::<Vec<_>>()
        };
        assert_eq!(challenges(&["Basic realm=\"mail\"", "Bearer realm=\"mail\""]), ["Bearer"]);
        assert_eq!(challenges(&["Bearer realm=\"mail\", Basic realm=\"mail\""]), ["Bearer"]);
        assert_eq!(challenges(&["basic realm=\"mail\""]), ["Bearer"]);
        // Kept as the mail server wrote it when it asks for a token only.
        assert_eq!(
            challenges(&["Bearer realm=\"mail\", error=\"invalid_token\""]),
            ["Bearer realm=\"mail\", error=\"invalid_token\""]
        );
        assert!(challenges(&[]).is_empty());
    }

    #[test]
    fn the_mail_server_is_reached_where_the_sync_reaches_it() {
        let target = |base: &str, path: &str| {
            Relay::new(base, vec![]).unwrap().target(&path.parse().unwrap()).unwrap().to_string()
        };
        assert_eq!(target("http://stalwart:8080", "/jmap/session?x=1"), "http://stalwart:8080/jmap/session?x=1");
        assert_eq!(target("https://mail.example.com/", "/jmap/"), "https://mail.example.com/jmap/");
        assert_eq!(target("http://gateway/mail/", "/jmap/upload/a1/"), "http://gateway/mail/jmap/upload/a1/");
        assert!(Relay::new("stalwart:8080/jmap", vec![]).is_err());
        assert!(Relay::new("ftp://stalwart", vec![]).is_err());
    }

    #[test]
    fn the_person_s_address_is_believed_only_from_a_trusted_proxy() {
        let proxy: IpAddr = "10.0.0.2".parse().unwrap();
        let person: IpAddr = "203.0.113.9".parse().unwrap();
        let with = |values: &[&'static str]| {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append(X_FORWARDED_FOR, HeaderValue::from_static(value));
            }
            headers
        };
        // The proxy appends what it saw; what came before is the caller's own writing.
        let forwarded = with(&["198.51.100.1, 203.0.113.9"]);
        assert_eq!(client_ip(proxy, &forwarded, &[proxy]), person);
        assert_eq!(client_ip(proxy, &with(&["198.51.100.1", "203.0.113.9"]), &[proxy]), person);
        assert_eq!(client_ip(person, &forwarded, &[proxy]), person);
        assert_eq!(client_ip(proxy, &forwarded, &[]), proxy);
        assert_eq!(client_ip(proxy, &HeaderMap::new(), &[proxy]), proxy);
        assert_eq!(client_ip(proxy, &with(&["not-an-address"]), &[proxy]), proxy);
    }
}
