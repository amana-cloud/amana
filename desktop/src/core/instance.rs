//! The Amana server the person uses, and how its sync service signs people
//! in, as it describes itself at `/api/instance`.

use serde::Deserialize;

use super::http::{Result, Server};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Instance {
    /// Where Amana answers, as the person opens it in a browser.
    pub origin: String,
    /// How its sync service signs people in; none for a server that does
    /// not yet, where the app cannot sign in.
    pub sign_in: Option<SignIn>,
}

/// Signing in through the sync service, as the app speaks it (version 1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignIn {
    /// Where its routes are, under the origin: `/api/auth`.
    pub path: String,
    /// Whether it takes the password typed in the app; otherwise the person
    /// signs in on the provider's page, in the browser.
    pub password: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Described {
    sign_in: Option<DescribedSignIn>,
}

#[derive(Deserialize)]
struct DescribedSignIn {
    version: u32,
    path: String,
    #[serde(default)]
    password: bool,
}

impl Instance {
    /// Asks the server at `origin` how to sign in to it.
    pub fn discover(origin: &str) -> Result<Self> {
        let server = Server::new(origin);
        let described: Described = server.get("/api/instance", None)?;
        let sign_in = described.sign_in.and_then(|it| {
            // Another version, or a path that is not the server's own: not one this app speaks.
            (it.version == 1 && it.path.starts_with('/') && !it.path.starts_with("//"))
                .then(|| SignIn { path: it.path.trim_end_matches('/').to_owned(), password: it.password })
        });
        Ok(Self { origin: server.origin().to_owned(), sign_in })
    }

    /// The server's routes for signing in, under its address.
    pub fn sign_in_server(&self) -> Option<Server> {
        let sign_in = self.sign_in.as_ref()?;
        Some(Server::new(&format!("{}{}", self.origin, sign_in.path)))
    }
}

/// The address the person typed, as an origin: `https://` when no scheme is
/// given, lowercase, without a trailing slash. None when it cannot be one, or
/// is plain HTTP elsewhere than on this computer: the password and the
/// session token go over it.
pub fn origin_of(address: &str) -> Option<String> {
    let typed = address.trim();
    let with_scheme = if typed.contains("://") { typed.to_owned() } else { format!("https://{typed}") };
    let url = url::Url::parse(&with_scheme).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() || url.query().is_some() {
        return None;
    }
    let local = match url.host()? {
        url::Host::Domain(name) => name == "localhost",
        url::Host::Ipv4(address) => address.is_loopback(),
        url::Host::Ipv6(address) => address.is_loopback(),
    };
    if url.scheme() == "http" && !local {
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
        // Plain HTTP only on this computer, for development.
        assert_eq!(origin_of("http://amana.example.org"), None);
        assert_eq!(origin_of("http://localhost:5317").as_deref(), Some("http://localhost:5317"));
        assert_eq!(origin_of("https://example.org/?q=1"), None);
    }
}
