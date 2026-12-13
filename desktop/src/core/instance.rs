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
    /// Where Amana is opened, which may not be the address asked.
    public_url: Option<String>,
}

#[derive(Deserialize)]
struct DescribedSignIn {
    version: u32,
    path: String,
    #[serde(default)]
    password: bool,
}

impl Instance {
    /// Asks the server at `origin` how to sign in to it. A server that says
    /// Amana is opened at another address, such as the sync service on its
    /// own port behind the proxy, is left for that address, where every route
    /// and TLS are; if that one cannot be reached, this one stays.
    pub fn discover(origin: &str) -> Result<Self> {
        let (instance, public) = Self::ask(Server::new(origin))?;
        let Some(public) = public.filter(|public| *public != instance.origin) else { return Ok(instance) };
        match Self::ask(Server::tried(&public)) {
            // The same Amana says so there too: another one would sign the person in elsewhere.
            Ok((there, said)) if said.as_deref() == Some(public.as_str()) => Ok(there),
            Ok(_) => {
                log::warn!("Amana says it is opened at {public}, which says otherwise: staying at {origin}");
                Ok(instance)
            }
            Err(error) => {
                log::warn!("Amana says it is opened at {public}, which does not answer ({error}): staying at {origin}");
                Ok(instance)
            }
        }
    }

    /// The server, and the public address it gives, if it can be one.
    fn ask(server: Server) -> Result<(Self, Option<String>)> {
        let described: Described = server.get("/api/instance", None)?;
        let sign_in = described.sign_in.and_then(|it| {
            // Another version, or a path that is not the server's own: not one this app speaks.
            (it.version == 1 && it.path.starts_with('/') && !it.path.starts_with("//"))
                .then(|| SignIn { path: it.path.trim_end_matches('/').to_owned(), password: it.password })
        });
        // Held to the same rules as a typed address: never plain HTTP elsewhere than here.
        let public = described.public_url.as_deref().and_then(origin_of);
        Ok((Self { origin: server.origin().to_owned(), sign_in }, public))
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

    /// A server answering `/api/instance` with `body`, for every request it gets.
    fn serving(body: &'static str) -> String {
        serving_with(|_| body)
    }

    /// The same, the body made once the server's own address is known.
    fn serving_with(body: impl FnOnce(&str) -> &'static str) -> String {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let body = body(&origin);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(&stream);
                let mut line = String::new();
                while reader.read_line(&mut line).is_ok_and(|read| read > 2) {
                    line.clear();
                }
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        origin
    }

    /// The body of `/api/instance`, giving `public` as Amana's public address; leaked, as the
    /// fake server answers with it for ever.
    fn describing(public: &str, password: bool) -> &'static str {
        Box::leak(
            format!(r#"{{"signIn":{{"version":1,"path":"/api/auth","password":{password}}},"publicUrl":"{public}"}}"#)
                .into_boxed_str(),
        )
    }

    /// A server that gives its own address as Amana's public address.
    fn public_server(password: bool) -> String {
        serving_with(|origin| describing(origin, password))
    }

    #[test]
    fn goes_to_the_public_address_the_server_gives() {
        let public = public_server(true);
        let service = serving(describing(&format!("{public}/"), false));
        let found = super::Instance::discover(&service).unwrap();
        assert_eq!(found.origin, public);
        assert!(found.sign_in.unwrap().password, "as the public address describes itself");
    }

    #[test]
    fn stays_where_it_was_asked_when_the_public_address_is_another_amana() {
        // It gives no public address, or another one: not the Amana that sent the app there.
        for other in [r#"{"signIn":{"version":1,"path":"/api/auth"}}"#, describing("https://other.example.org", true)] {
            let public = serving(other);
            let service = serving(describing(&public, false));
            assert_eq!(super::Instance::discover(&service).unwrap().origin, service, "{other}");
        }
    }

    #[test]
    fn stays_where_it_was_asked_when_the_public_address_does_not_answer_or_cannot_be_one() {
        for public in ["http://127.0.0.1:9", "http://amana.example.org", "not an address"] {
            let service = serving(describing(public, false));
            assert_eq!(super::Instance::discover(&service).unwrap().origin, service, "{public}");
        }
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
