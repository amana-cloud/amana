//! The identity provider, as the sign-in sees it: issuerd or Keycloak, whose OpenID Connect
//! endpoints have the same paths. The browser goes to its public address (the issuer); this
//! service calls it at the address it reaches it by. This service is a confidential client:
//! the provider's tokens are issued to it, and it authenticates with its secret.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ureq::Agent;

/// What the apps need: who signs in, and a session that outlives the provider's own.
pub const SCOPE: &str = "openid profile email offline_access";

/// The mail server's scopes, without which it refuses the token (mail, sending and filters;
/// calendars; contacts): asked for only where there is a mail server, as the provider has them only
/// there.
pub const MAIL_SCOPE: &str =
    "urn:ietf:params:oauth:scope:mail urn:ietf:params:oauth:scope:calendars urn:ietf:params:oauth:scope:contacts";

pub struct Provider {
    /// The issuer, as the browser reaches it and the tokens name it.
    issuer: String,
    /// The same realm, as this service reaches it.
    internal: String,
    client_id: String,
    client_secret: String,
    /// Where the provider sends the browser back: the only redirect it needs to know.
    callback: String,
    /// Where it sends the browser after signing out.
    signed_out: String,
    /// The scopes asked for: `SCOPE`, and `MAIL_SCOPE` with a mail server.
    scope: String,
    agent: Agent,
}

/// The longest an access token is trusted for, whatever the provider says: a day.
const MAX_LIFETIME: i64 = 24 * 60 * 60;

/// The provider's tokens, as the sessions keep them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tokens {
    pub access: String,
    pub refresh: Option<String>,
    pub id_token: Option<String>,
    /// When the access token is renewed before use, in Unix seconds: a little before it
    /// expires, so that it does not expire on its way.
    pub renew_at: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    /// The provider said no, with OAuth's error code: `invalid_grant` when the code or refresh
    /// token is spent, revoked or someone else's; another code when this service is refused.
    Refused(String),
    /// It could not be reached, or answered with an error of its own: the request did nothing.
    Unavailable(String),
    /// The request may have reached it, but no answer came back: a refresh token may have been
    /// spent for tokens that were lost.
    Ambiguous(String),
}

impl Failure {
    /// The grant itself is over: the session that held it ends.
    pub fn ends_the_grant(&self) -> bool {
        matches!(self, Self::Refused(code) if code == "invalid_grant")
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(error) => write!(f, "the identity provider refused: {error}"),
            Self::Unavailable(error) => write!(f, "the identity provider did not answer: {error}"),
            Self::Ambiguous(error) => write!(f, "the identity provider's answer was lost: {error}"),
        }
    }
}

/// Whether a request that failed this way may have reached the provider.
fn failed(error: ureq::Error) -> Failure {
    use ureq::{Error, Timeout};
    match error {
        // Never sent: nothing happened at the provider.
        Error::HostNotFound
        | Error::ConnectionFailed
        | Error::BadUri(_)
        | Error::Http(_)
        | Error::InvalidProxyUrl
        | Error::ConnectProxyFailed(_)
        | Error::Tls(_)
        | Error::TlsRequired
        | Error::Timeout(Timeout::Resolve | Timeout::Connect) => Failure::Unavailable(error.to_string()),
        // Refused or unreachable while connecting: nothing was sent either.
        Error::Io(ref io)
            if matches!(
                io.kind(),
                std::io::ErrorKind::ConnectionRefused
                    | std::io::ErrorKind::HostUnreachable
                    | std::io::ErrorKind::NetworkUnreachable
                    | std::io::ErrorKind::AddrNotAvailable
            ) =>
        {
            Failure::Unavailable(error.to_string())
        }
        // Sent, at least in part.
        error => Failure::Ambiguous(error.to_string()),
    }
}

#[derive(Deserialize)]
struct Answer {
    access_token: String,
    refresh_token: Option<String>,
    id_token: Option<String>,
    expires_in: u64,
}

impl Provider {
    /// `realm_url` is `{provider}/realms/{realm}` as this service reaches it; `public_url` is
    /// Amana's address as the browser opens it.
    /// `mail`: the instance has a mail server, whose scopes the tokens carry.
    pub fn new(
        issuer: &str,
        realm_url: &str,
        client_id: &str,
        client_secret: &str,
        public_url: &str,
        mail: bool,
    ) -> Self {
        let public_url = public_url.trim_end_matches('/');
        Self {
            scope: if mail { format!("{SCOPE} {MAIL_SCOPE}") } else { SCOPE.to_owned() },
            issuer: issuer.trim_end_matches('/').to_owned(),
            internal: realm_url.trim_end_matches('/').to_owned(),
            client_id: client_id.to_owned(),
            client_secret: client_secret.to_owned(),
            callback: format!("{public_url}/api/auth/callback"),
            signed_out: format!("{public_url}/"),
            agent: Agent::config_builder()
                .http_status_as_error(false)
                .timeout_global(Some(Duration::from_secs(20)))
                .build()
                .into(),
        }
    }

    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Where the browser signs in, for a sign-in of this `state`, PKCE `challenge` and `nonce`.
    pub fn authorize_url(&self, state: &str, challenge: &str, nonce: &str) -> String {
        let mut url = url::Url::parse(&format!("{}/protocol/openid-connect/auth", self.issuer))
            .expect("the issuer is an absolute URL");
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", &self.callback)
            .append_pair("scope", &self.scope)
            .append_pair("state", state)
            .append_pair("nonce", nonce)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        url.into()
    }

    /// Where the browser goes to end its session at the provider, then comes back to Amana. The
    /// session's ID token tells the provider which session to end, so that it does not ask the
    /// person to confirm (OpenID Connect RP-Initiated Logout); it is the provider's own, and opens
    /// no API.
    pub fn end_session_url(&self, id_token: Option<&str>) -> String {
        let mut url = url::Url::parse(&format!("{}/protocol/openid-connect/logout", self.issuer))
            .expect("the issuer is an absolute URL");
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("client_id", &self.client_id).append_pair("post_logout_redirect_uri", &self.signed_out);
            if let Some(id_token) = id_token {
                query.append_pair("id_token_hint", id_token);
            }
        }
        url.into()
    }

    /// The tokens for the code the provider sent back, with the verifier of its PKCE challenge.
    pub fn redeem(&self, code: &str, verifier: &str, now: i64) -> Result<Tokens, Failure> {
        let answer = self.token(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &self.callback),
            ("code_verifier", verifier),
        ])?;
        Ok(tokens(answer, None, now))
    }

    /// The tokens for a person's username and password (the password grant, RFC 6749 §4.3): this
    /// service signs them in as its own client. Refused, with the provider's error code and
    /// description, for the rules to tell why.
    pub fn password(&self, username: &str, password: &str, now: i64) -> Result<Tokens, (Failure, String)> {
        let answer = self.exchange(&[
            ("grant_type", "password"),
            ("username", username),
            ("password", password),
            ("scope", &self.scope),
        ])?;
        Ok(tokens(answer, None, now))
    }

    /// New tokens for a session. The provider may keep the refresh token, or the ID token, without
    /// sending them again.
    pub fn refresh(&self, previous: &Tokens, now: i64) -> Result<Tokens, Failure> {
        let refresh = previous.refresh.as_deref().ok_or_else(|| Failure::Refused("invalid_grant".into()))?;
        let answer = self.token(&[("grant_type", "refresh_token"), ("refresh_token", refresh)])?;
        Ok(tokens(answer, Some(previous), now))
    }

    /// Revokes a session's refresh token at the provider (RFC 7009).
    pub fn revoke(&self, refresh: &str) -> Result<(), Failure> {
        let response = self
            .agent
            .post(format!("{}/protocol/openid-connect/revoke", self.internal))
            .send_form([
                ("token", refresh),
                ("token_type_hint", "refresh_token"),
                ("client_id", &self.client_id),
                ("client_secret", &self.client_secret),
            ])
            .map_err(failed)?;
        match response.status().as_u16() {
            200..=299 => Ok(()),
            status => Err(Failure::Unavailable(format!("revocation answered {status}"))),
        }
    }

    /// The username of the person holding this access token, as the provider's userinfo endpoint
    /// gives it (OpenID Connect Core §5.3), for a provider whose ID tokens leave the profile out,
    /// as issuerd's do. None when it gives none, or speaks of another person than `subject`
    /// (§5.3.2).
    pub fn username(&self, access: &str, subject: &str) -> Option<String> {
        let mut response = self
            .agent
            .get(format!("{}/protocol/openid-connect/userinfo", self.internal))
            .header("authorization", format!("Bearer {access}"))
            .header("accept", "application/json")
            .call()
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        #[derive(Deserialize)]
        struct UserInfo {
            sub: String,
            preferred_username: Option<String>,
        }
        let info: UserInfo = response.body_mut().read_json().ok()?;
        if info.sub != subject {
            return None;
        }
        info.preferred_username.filter(|name| !name.is_empty())
    }

    fn token(&self, fields: &[(&str, &str)]) -> Result<Answer, Failure> {
        self.exchange(fields).map_err(|(failure, _)| failure)
    }

    /// A request to the token endpoint; refused, with the error's description too.
    fn exchange(&self, fields: &[(&str, &str)]) -> Result<Answer, (Failure, String)> {
        let unexplained = |failure| (failure, String::new());
        let client = [("client_id", self.client_id.as_str()), ("client_secret", self.client_secret.as_str())];
        let mut response = self
            .agent
            .post(format!("{}/protocol/openid-connect/token", self.internal))
            .send_form(fields.iter().copied().chain(client))
            .map_err(|error| unexplained(failed(error)))?;
        match response.status().as_u16() {
            // Answered, but unreadable: the provider did grant, so the tokens are lost.
            200..=299 => {
                response.body_mut().read_json().map_err(|error| unexplained(Failure::Ambiguous(error.to_string())))
            }
            // RFC 6749 §5.2: the grant is spent, or the client was refused.
            400 | 401 => {
                #[derive(Deserialize, Default)]
                struct Refusal {
                    #[serde(default)]
                    error: String,
                    #[serde(default)]
                    error_description: String,
                }
                let refusal: Refusal = response.body_mut().read_json().unwrap_or_default();
                Err((Failure::Refused(refusal.error), refusal.error_description))
            }
            // A gateway between: the provider may have granted, its answer lost on the way.
            status @ (502 | 504) => {
                Err(unexplained(Failure::Ambiguous(format!("the token endpoint answered {status}"))))
            }
            status => Err(unexplained(Failure::Unavailable(format!("the token endpoint answered {status}")))),
        }
    }
}

fn tokens(answer: Answer, previous: Option<&Tokens>, now: i64) -> Tokens {
    Tokens {
        access: answer.access_token,
        refresh: answer.refresh_token.or_else(|| previous.and_then(|p| p.refresh.clone())),
        id_token: answer.id_token.or_else(|| previous.and_then(|p| p.id_token.clone())),
        renew_at: renew_at(answer.expires_in, now),
    }
}

/// When to renew an access token that lasts `expires_in` seconds: a minute before it expires, or
/// halfway for a short one, so that a fresh token is never already due.
fn renew_at(expires_in: u64, now: i64) -> i64 {
    let lifetime = i64::try_from(expires_in).unwrap_or(MAX_LIFETIME).clamp(1, MAX_LIFETIME);
    let margin = (lifetime / 2).min(60);
    now.saturating_add(lifetime - margin)
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    use super::*;

    fn provider(internal: &str) -> Provider {
        Provider::new(
            "http://issuerd.localhost:8592/realms/amana",
            internal,
            "amana",
            "s3cret",
            "https://amana.example.org/",
            true,
        )
    }

    #[test]
    fn sends_the_browser_to_the_public_issuer_and_back_to_the_callback() {
        let url =
            url::Url::parse(&provider("http://issuerd:8592/realms/amana").authorize_url("st", "ch", "no")).unwrap();
        assert_eq!(url.origin().ascii_serialization(), "http://issuerd.localhost:8592");
        assert_eq!(url.path(), "/realms/amana/protocol/openid-connect/auth");
        let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(query["redirect_uri"], "https://amana.example.org/api/auth/callback");
        assert_eq!(query["client_id"], "amana");
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(
            (query["state"].as_str(), query["code_challenge"].as_str(), query["nonce"].as_str()),
            ("st", "ch", "no")
        );
        assert!(query["scope"].contains("offline_access") && query["scope"].contains("scope:mail"));
        // The secret never goes through the browser.
        assert!(!url.as_str().contains("s3cret"));

        let logout = provider("x").end_session_url(Some("id.token"));
        assert!(logout.starts_with("http://issuerd.localhost:8592/realms/amana/protocol/openid-connect/logout?"));
        assert!(logout.contains("post_logout_redirect_uri=https%3A%2F%2Famana.example.org%2F"));
        assert!(logout.contains("client_id=amana") && logout.contains("id_token_hint=id.token"));
        assert!(!provider("x").end_session_url(None).contains("id_token_hint"));
    }

    /// A token endpoint that answers once with `status` and `body`, and gives the form it got.
    fn token_endpoint(status: &str, body: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/realms/amana", listener.local_addr().unwrap());
        let status = status.to_owned();
        let served = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let (mut line, mut length) = (String::new(), 0);
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.split_whitespace().nth(1), Some("/realms/amana/protocol/openid-connect/token"));
            loop {
                line.clear();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
            }
            let mut form = vec![0; length];
            reader.read_exact(&mut form).unwrap();
            let mut stream = reader.into_inner();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            String::from_utf8(form).unwrap()
        });
        (url, served)
    }

    #[test]
    fn asks_for_the_mail_server_s_scopes_only_where_there_is_one() {
        // The provider has them only with a mail server: asked for without one, it refuses the
        // sign-in (invalid_scope).
        let body = r#"{"access_token":"a","refresh_token":"r","expires_in":300,"token_type":"Bearer"}"#;
        for mail in [true, false] {
            let (url, served) = token_endpoint("200 OK", body);
            let issuer = "http://issuerd.localhost:8592/realms/amana";
            let provider = Provider::new(issuer, &url, "amana", "s3cret", "https://amana.example.org/", mail);
            provider.password("camille", "pw", 1000).unwrap();
            let form = served.join().unwrap();
            let asked = form.split('&').find_map(|pair| pair.strip_prefix("scope=")).unwrap();
            assert!(asked.starts_with("openid+profile+email+offline_access"), "{asked}");
            assert_eq!(asked.contains("scope%3Amail"), mail, "{asked}");
            let browser = url::Url::parse(&provider.authorize_url("st", "ch", "no")).unwrap();
            let query: std::collections::HashMap<_, _> = browser.query_pairs().into_owned().collect();
            assert_eq!(query["scope"].contains("scope:mail"), mail);
        }
    }

    #[test]
    fn redeems_a_code_as_a_confidential_client() {
        let (url, served) = token_endpoint(
            "200 OK",
            r#"{"access_token":"a","refresh_token":"r","id_token":"i","expires_in":300,"token_type":"Bearer"}"#,
        );
        let tokens = provider(&url).redeem("the-code", "the-verifier", 1000).unwrap();
        assert_eq!(
            tokens,
            Tokens { access: "a".into(), refresh: Some("r".into()), id_token: Some("i".into()), renew_at: 1240 }
        );
        let form = served.join().unwrap();
        for field in [
            "grant_type=authorization_code",
            "code=the-code",
            "code_verifier=the-verifier",
            "client_id=amana",
            "client_secret=s3cret",
            "redirect_uri=https%3A%2F%2Famana.example.org%2Fapi%2Fauth%2Fcallback",
        ] {
            assert!(form.split('&').any(|pair| pair == field), "{field} in {form}");
        }
    }

    fn previous() -> Tokens {
        Tokens { access: "a1".into(), refresh: Some("r1".into()), id_token: Some("i1".into()), renew_at: 0 }
    }

    #[test]
    fn keeps_the_tokens_the_provider_does_not_send_again() {
        let (url, served) = token_endpoint("200 OK", r#"{"access_token":"a2","expires_in":300}"#);
        let tokens = provider(&url).refresh(&previous(), 10).unwrap();
        assert_eq!((tokens.refresh.as_deref(), tokens.id_token.as_deref()), (Some("r1"), Some("i1")));
        let form = served.join().unwrap();
        assert!(form.contains("grant_type=refresh_token") && form.contains("refresh_token=r1"));
    }

    #[test]
    fn renews_a_minute_early_or_halfway_and_never_trusts_a_lifetime_beyond_a_day() {
        assert_eq!(renew_at(300, 1000), 1240);
        assert_eq!(renew_at(60, 1000), 1030);
        assert_eq!(renew_at(1, 1000), 1001);
        assert_eq!(renew_at(0, 1000), 1001);
        assert_eq!(renew_at(u64::MAX, 1000), 1000 + MAX_LIFETIME - 60);
        assert_eq!(renew_at(300, i64::MAX - 10), i64::MAX);
    }

    #[test]
    fn tells_a_spent_grant_from_a_refusal_of_this_service_and_from_silence() {
        let (url, served) = token_endpoint("400 Bad Request", r#"{"error":"invalid_grant"}"#);
        assert!(provider(&url).refresh(&previous(), 10).unwrap_err().ends_the_grant());
        served.join().unwrap();
        // A secret that changed is this service's problem: the sessions stay.
        let (url, served) = token_endpoint("401 Unauthorized", r#"{"error":"invalid_client"}"#);
        let refused = provider(&url).refresh(&previous(), 10).unwrap_err();
        assert_eq!(refused, Failure::Refused("invalid_client".into()));
        assert!(!refused.ends_the_grant());
        served.join().unwrap();
        let (url, served) = token_endpoint("503 Service Unavailable", "{}");
        assert!(matches!(provider(&url).refresh(&previous(), 10), Err(Failure::Unavailable(_))));
        served.join().unwrap();
        let (url, served) = token_endpoint("504 Gateway Timeout", "{}");
        assert!(matches!(provider(&url).refresh(&previous(), 10), Err(Failure::Ambiguous(_))));
        served.join().unwrap();
        // Nobody listening: never sent.
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/realms/amana", closed.local_addr().unwrap());
        drop(closed);
        assert!(matches!(provider(&url).refresh(&previous(), 10), Err(Failure::Unavailable(_))));
    }

    #[test]
    fn takes_an_unreadable_grant_as_lost_tokens() {
        let (url, served) = token_endpoint("200 OK", "not json");
        assert!(matches!(provider(&url).refresh(&previous(), 10), Err(Failure::Ambiguous(_))));
        served.join().unwrap();
    }
}
