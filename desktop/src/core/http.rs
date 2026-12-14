//! Talking to the Amana server: JSON over HTTP, with the session's token.

use std::fmt;
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;

/// Why a call failed, as the app must tell them apart.
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// The token is missing, expired or revoked: the session must be renewed.
    Unauthorized,
    /// The server answered with another error status.
    Status(u16),
    /// The server refused, saying why (409 and 429, as Amana's API words them: `password-wrong`,
    /// `too-many`…).
    Refused(u16, String),
    /// The server could not be reached, or the connection broke.
    Network(String),
    /// The answer was not what the API says.
    Decode(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unauthorized => write!(f, "the session is no longer accepted"),
            Self::Status(status) => write!(f, "the server answered {status}"),
            Self::Refused(status, reason) => write!(f, "the server answered {status}: {reason}"),
            Self::Network(error) => write!(f, "the server could not be reached: {error}"),
            Self::Decode(error) => write!(f, "unexpected answer from the server: {error}"),
        }
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

/// The server at `origin`, as the person opens it in a browser: `/api` and
/// `/timu` are under it.
#[derive(Clone)]
pub struct Server {
    origin: String,
    agent: ureq::Agent,
}

impl Server {
    pub fn new(origin: &str) -> Self {
        Self::connecting_within(origin, Duration::from_secs(10))
    }

    /// A server tried in passing, which the app does without if it does not
    /// connect quickly.
    pub fn tried(origin: &str) -> Self {
        Self::connecting_within(origin, Duration::from_secs(3))
    }

    fn connecting_within(origin: &str, connect: Duration) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_connect(Some(connect))
            // An answer that never comes must not hold the app: the event stream lifts it.
            .timeout_global(Some(Duration::from_secs(30)))
            // Not followed: a redirect could take the token elsewhere, or to plain HTTP.
            .max_redirects(0)
            // An error status is an answer to read, not a failure of the call.
            .http_status_as_error(false)
            .build()
            .new_agent();
        Self { origin: origin.trim_end_matches('/').to_owned(), agent }
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.origin)
    }

    pub fn get<T: DeserializeOwned>(&self, path: &str, token: Option<&str>) -> Result<T> {
        let mut request = self.agent.get(self.url(path));
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        read(request.call())
    }

    pub fn post<B: Serialize, T: DeserializeOwned>(&self, path: &str, token: &str, body: &B) -> Result<T> {
        let response =
            self.agent.post(self.url(path)).header("Authorization", format!("Bearer {token}")).send_json(body);
        read(response)
    }

    /// Sends `bytes` of `content_type` as the request's body, a file's for
    /// instance, with time for a large one to go up.
    pub fn post_bytes<T: DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<T> {
        let response = self
            .agent
            .post(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", content_type)
            .config()
            .timeout_global(Some(Duration::from_secs(180)))
            .build()
            .send(bytes);
        read(response)
    }

    /// A file the server keeps, an image for instance: its type, as the
    /// server says it, and its bytes, at most `limit` of them.
    pub fn get_bytes(&self, path: &str, token: &str, limit: u64) -> Result<(String, Vec<u8>)> {
        let mut response = self
            .agent
            .get(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .call()
            .map_err(|error| Error::Network(error.to_string()))?;
        check(response.status().as_u16())?;
        let content_type =
            response.headers().get("content-type").and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
        let bytes = response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|error| Error::Network(error.to_string()))?;
        Ok((content_type, bytes))
    }

    pub fn patch<B: Serialize, T: DeserializeOwned>(&self, path: &str, token: &str, body: &B) -> Result<T> {
        let response =
            self.agent.patch(self.url(path)).header("Authorization", format!("Bearer {token}")).send_json(body);
        read(response)
    }

    /// Changes what is at `path` with `body`; the answer has no body to read.
    pub fn patch_empty<B: Serialize>(&self, path: &str, token: &str, body: &B) -> Result<()> {
        let response = self
            .agent
            .patch(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .send_json(body)
            .map_err(|error| Error::Network(error.to_string()))?;
        check(response.status().as_u16()).map(|_| ())
    }

    /// Puts `body` at `path`; the answer has no body to read.
    pub fn put_empty<B: Serialize>(&self, path: &str, token: &str, body: &B) -> Result<()> {
        let response = self
            .agent
            .put(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .send_json(body)
            .map_err(|error| Error::Network(error.to_string()))?;
        check(response.status().as_u16()).map(|_| ())
    }

    /// Deletes what is at `path`; the answer has no body to read.
    pub fn delete(&self, path: &str, token: &str) -> Result<()> {
        let response = self
            .agent
            .delete(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .call()
            .map_err(|error| Error::Network(error.to_string()))?;
        check(response.status().as_u16()).map(|_| ())
    }

    /// A call whose answer has no body to read.
    pub fn post_empty<B: Serialize>(&self, path: &str, token: &str, body: &B) -> Result<()> {
        let response = self
            .agent
            .post(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .send_json(body)
            .map_err(|error| Error::Network(error.to_string()))?;
        check(response.status().as_u16()).map(|_| ())
    }

    /// A call as this computer's device: `device` its ID and secret, which
    /// the server asks for on top of the session to act as it; `body` sent
    /// as JSON, already written. The answer's bytes, unread: the crypto
    /// SDK reads them. `wait` is how long the server may hold it, as the
    /// device's sync does.
    pub fn as_device(
        &self,
        method: &str,
        path: &str,
        token: &str,
        device: Option<(&str, &str)>,
        body: Option<&[u8]>,
        wait: Duration,
    ) -> Result<Vec<u8>> {
        let mut request = ureq::http::Request::builder()
            .method(method)
            .uri(self.url(path))
            .header("Authorization", format!("Bearer {token}"));
        if let Some((id, secret)) = device {
            request = request.header("x-amana-device", format!("{id} {secret}"));
        }
        if body.is_some() {
            request = request.header("Content-Type", "application/json");
        }
        let request =
            request.body(body.unwrap_or_default().to_vec()).map_err(|error| Error::Network(error.to_string()))?;
        let request =
            self.agent.configure_request(request).timeout_global(Some(wait + Duration::from_secs(30))).build();
        let mut response = self.agent.run(request).map_err(|error| Error::Network(error.to_string()))?;
        let status = response.status().as_u16();
        if matches!(status, 409 | 429) {
            let answer: serde_json::Value = response.body_mut().read_json().unwrap_or_default();
            if let Some(reason) = answer["reason"].as_str() {
                return Err(Error::Refused(status, reason.to_owned()));
            }
        }
        check(status)?;
        response.body_mut().read_to_vec().map_err(|error| Error::Network(error.to_string()))
    }

    /// A long-lived answer to read as it comes, as the event stream is.
    pub fn stream(&self, path: &str, token: &str) -> Result<impl std::io::Read + use<>> {
        let response = self
            .agent
            .get(self.url(path))
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "text/event-stream")
            .config()
            // The stream ends on its own after a while: no limit on the whole of it.
            .timeout_global(None)
            // But the server writes at least every 20 seconds: silent for two of
            // those, the stream is taken as dead, as the web client takes it.
            .timeout_per_read(Some(Duration::from_secs(45)))
            .build()
            .call()
            .map_err(|error| Error::Network(error.to_string()))?;
        check(response.status().as_u16())?;
        Ok(response.into_body().into_reader())
    }
}

fn check(status: u16) -> Result<u16> {
    match status {
        200..=299 => Ok(status),
        401 => Err(Error::Unauthorized),
        status => Err(Error::Status(status)),
    }
}

fn read<T: DeserializeOwned>(
    response: std::result::Result<ureq::http::Response<ureq::Body>, ureq::Error>,
) -> Result<T> {
    let mut response = response.map_err(|error| Error::Network(error.to_string()))?;
    check(response.status().as_u16())?;
    response.body_mut().read_json().map_err(|error| Error::Decode(error.to_string()))
}
