//! The Amana server the person uses, and where its people sign in, as it
//! describes itself at `/api/instance`.

use serde::Deserialize;

use super::http::{Result, Server};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Instance {
    /// Where Amana answers, as the person opens it in a browser.
    pub origin: String,
    /// The OpenID Connect provider to sign in with.
    pub issuer: String,
    /// The public client the apps sign in as.
    pub client_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Described {
    issuer: String,
    client_id: String,
}

impl Instance {
    /// Asks the server at `origin` how to sign in to it.
    pub fn discover(origin: &str) -> Result<Self> {
        let server = Server::new(origin);
        let described: Described = server.get("/api/instance", None)?;
        Ok(Self { origin: server.origin().to_owned(), issuer: described.issuer, client_id: described.client_id })
    }
}

/// The address the person typed, as an origin: `https://` when no scheme is
/// given, lowercase, without a trailing slash. None when it cannot be one.
pub fn origin_of(address: &str) -> Option<String> {
    let typed = address.trim();
    let with_scheme = if typed.contains("://") { typed.to_owned() } else { format!("https://{typed}") };
    let url = url::Url::parse(&with_scheme).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() || url.query().is_some() {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    Some(format!("{origin}{path}"))
}

#[cfg(test)]
mod tests {
    use super::origin_of;

    #[test]
    fn makes_an_origin_of_what_the_person_typed() {
        assert_eq!(origin_of("amana.example.org").as_deref(), Some("https://amana.example.org"));
        assert_eq!(origin_of(" HTTPS://Amana.Example.org/ ").as_deref(), Some("https://amana.example.org"));
        assert_eq!(origin_of("http://127.0.0.1:5317").as_deref(), Some("http://127.0.0.1:5317"));
        assert_eq!(origin_of("https://example.org/amana/").as_deref(), Some("https://example.org/amana"));
    }

    #[test]
    fn refuses_what_cannot_be_a_server() {
        assert_eq!(origin_of(""), None);
        assert_eq!(origin_of("ftp://example.org"), None);
        assert_eq!(origin_of("https://example.org/?q=1"), None);
    }
}
