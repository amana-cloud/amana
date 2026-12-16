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
    /// What its administrators call it, in place of its address; none when
    /// they gave no name.
    pub name: Option<String>,
    /// Where its logo is, over HTTPS; none when they gave none.
    pub logo_url: Option<String>,
    /// Where Timu answers, when the server says it is elsewhere than under
    /// `origin`; none when it is under it.
    pub timu_url: Option<String>,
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
    name: Option<String>,
    logo_url: Option<String>,
    timu_url: Option<String>,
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
        let name = described.name.map(|name| name.trim().to_owned()).filter(|name| !name.is_empty());
        // Fetched without the session, and never in plain HTTP.
        let logo_url = described
            .logo_url
            .filter(|url| url::Url::parse(url).is_ok_and(|url| url.scheme() == "https" && url.host_str().is_some()));
        // Held to the same rules as Amana's own address: the session goes over it.
        let timu_url = described.timu_url.as_deref().and_then(origin_of);
        Ok((Self { origin: server.origin().to_owned(), sign_in, name, logo_url, timu_url }, public))
    }

    /// Where Timu answers: at the address the server gives, else under its own.
    pub fn timu_origin(&self) -> &str {
        self.timu_url.as_deref().unwrap_or(&self.origin)
    }

    /// Its logo, as an image the app can show: a `data:` address. None when
    /// it has none, or it cannot be fetched, is too large or does not decode.
    /// Blocks.
    pub fn logo(&self) -> Option<std::sync::Arc<str>> {
        let url = self.logo_url.as_deref()?;
        match fetch_logo(url) {
            Ok(logo) => Some(logo.into()),
            Err(error) => {
                log::warn!("the logo of {} at {url}: {error}", self.origin);
                None
            }
        }
    }

    /// The server's routes for signing in, under its address.
    pub fn sign_in_server(&self) -> Option<Server> {
        let sign_in = self.sign_in.as_ref()?;
        Some(Server::new(&format!("{}{}", self.origin, sign_in.path)))
    }
}

/// The largest logo the app takes, in bytes.
const LOGO_LIMIT: u64 = 512 * 1024;

/// The image at `url`, as a `data:` address: fetched without any token, as
/// the logo is public and may be on another server, not waited for long.
fn fetch_logo(url: &str) -> std::result::Result<String, String> {
    use base64::Engine;
    let agent = ureq::Agent::config_builder()
        .timeout_connect(Some(std::time::Duration::from_secs(3)))
        .timeout_global(Some(std::time::Duration::from_secs(8)))
        // Wherever a redirect takes it, never over plain HTTP.
        .https_only(true)
        .max_redirects(3)
        .build()
        .new_agent();
    let mut response = agent.get(url).call().map_err(|error| error.to_string())?;
    let content_type = response.headers().get("content-type").and_then(|value| value.to_str().ok()).unwrap_or_default();
    let content_type = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    if !content_type.starts_with("image/") {
        return Err(format!("not an image: {content_type:?}"));
    }
    let bytes = response.body_mut().with_config().limit(LOGO_LIMIT).read_to_vec().map_err(|error| error.to_string())?;
    if !decodes(&content_type, &bytes) {
        return Err(format!("an image that does not decode, as {content_type}"));
    }
    Ok(format!("data:{content_type};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// Whether `bytes` are an image the app can draw: one the person would
/// otherwise see as nothing at all, in place of the instance's initials.
fn decodes(content_type: &str, bytes: &[u8]) -> bool {
    if content_type == "image/svg+xml" {
        return usvg::Tree::from_data(bytes, &usvg::Options::default()).is_ok();
    }
    image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .is_ok_and(|reader| reader.format().is_some() && reader.decode().is_ok())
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
    fn reads_the_name_and_logo_its_administrators_gave_it() {
        let named = serving(
            r#"{"signIn":{"version":1,"path":"/api/auth"},"name":"  Mairie de Lyon ","logoUrl":"https://example.org/logo.svg"}"#,
        );
        let found = super::Instance::discover(&named).unwrap();
        assert_eq!(found.name.as_deref(), Some("Mairie de Lyon"));
        assert_eq!(found.logo_url.as_deref(), Some("https://example.org/logo.svg"));
        // A blank name is none, and a logo in plain HTTP is never fetched.
        let unnamed = serving(
            r#"{"signIn":{"version":1,"path":"/api/auth"},"name":" ","logoUrl":"http://example.org/logo.svg"}"#,
        );
        let found = super::Instance::discover(&unnamed).unwrap();
        assert_eq!((found.name, found.logo_url), (None, None));
    }

    #[test]
    fn calls_timu_where_the_server_says_it_answers() {
        let elsewhere = serving(r#"{"signIn":{"version":1,"path":"/api/auth"},"timuUrl":"https://timu.example.org/"}"#);
        let found = super::Instance::discover(&elsewhere).unwrap();
        assert_eq!(found.timu_origin(), "https://timu.example.org");
        // Under its own address when it gives none, or one in plain HTTP away from this computer.
        for body in [
            r#"{"signIn":{"version":1,"path":"/api/auth"}}"#,
            r#"{"signIn":{"version":1,"path":"/api/auth"},"timuUrl":"http://timu.example.org"}"#,
        ] {
            let server = serving(body);
            assert_eq!(super::Instance::discover(&server).unwrap().timu_origin(), server, "{body}");
        }
    }

    #[test]
    fn takes_a_logo_only_once_it_decodes() {
        let png = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, PIXEL).unwrap();
        assert!(super::decodes("image/png", &png));
        assert!(!super::decodes("image/png", &png[..png.len() / 2]), "cut short");
        assert!(!super::decodes("image/png", b"<html>not found</html>"));
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>"#;
        assert!(super::decodes("image/svg+xml", svg));
        assert!(!super::decodes("image/svg+xml", b"<svg"));
    }

    /// One transparent pixel, in PNG.
    const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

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
