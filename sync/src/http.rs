//! HTTP plumbing shared by both clients.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use ureq::http::Response;
use ureq::{Agent, Body};

pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub type Result<T> = std::result::Result<T, Error>;

/// An agent that returns error statuses as responses: callers report them with the body.
pub fn agent() -> Agent {
    Agent::config_builder().http_status_as_error(false).timeout_global(Some(Duration::from_secs(30))).build().into()
}

/// Maps a transport error to one naming the service and its address.
pub fn unreachable<'a>(service: &'a str, url: &'a str) -> impl FnOnce(ureq::Error) -> Error + 'a {
    move |error| format!("{service} unreachable at {}: {error}", origin(url)).into()
}

/// The JSON body of a successful response; an error with the status and body otherwise.
pub fn json<T: DeserializeOwned>(what: &str, mut response: Response<Body>) -> Result<T> {
    let status = response.status();
    if !status.is_success() {
        let text = response.body_mut().read_to_string().unwrap_or_default();
        return Err(format!("{what}: {} {text}", status.as_u16()).into());
    }
    response.body_mut().read_json().map_err(|e| format!("{what}: {e}").into())
}

/// Seconds since the Unix epoch, as tokens and signatures count time.
pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn origin(url: &str) -> &str {
    let start = url.find("://").map_or(0, |i| i + 3);
    url[start..].find('/').map_or(url, |i| &url[..start + i])
}

#[cfg(test)]
mod tests {
    #[test]
    fn origin() {
        assert_eq!(super::origin("http://issuerd:8080/realms/master"), "http://issuerd:8080");
        assert_eq!(super::origin("http://stalwart:8080"), "http://stalwart:8080");
    }
}
