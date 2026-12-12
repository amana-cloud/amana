//! Checks the access tokens the web app sends to the API: signed by the identity provider (keys
//! from its JWKS), issued by it to the web app, not expired. Any OpenID Connect provider works:
//! EdDSA (Ed25519) and RS256 signatures are supported.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::signature::{self, RsaPublicKeyComponents, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::Value;
use ureq::Agent;

use crate::http::{self, Result};

/// Clock difference tolerated between the provider and this service.
const LEEWAY_SECS: u64 = 30;
/// Keys are read again after this long: a key the provider withdrew stops being trusted then.
const MAX_AGE: Duration = Duration::from_secs(5 * 60);
/// A token signed with an unknown key (the provider rotated them) reads the keys again, at most
/// this often: forged key ids cannot make this service hammer the provider.
const RETRY_EVERY: Duration = Duration::from_secs(10);

/// Who sent a request, as their token says.
#[derive(Debug, Clone, PartialEq)]
pub struct Claims {
    pub subject: String,
    pub username: Option<String>,
    /// Realm roles (`realm_access.roles`).
    pub roles: Vec<String>,
    /// Issued to an agent (`agent_audience`), not to an app the person uses: kept out of what only
    /// the person does themselves, the administration first.
    pub agent: bool,
}

#[derive(Debug, PartialEq)]
pub enum Rejection {
    /// Not a token this service accepts: malformed, badly signed, expired, or for someone else.
    Invalid(&'static str),
    /// The keys could not be read: the provider may be down.
    Unavailable(String),
}

#[derive(Clone)]
enum Key {
    Ed25519(Vec<u8>),
    Rsa { n: Vec<u8>, e: Vec<u8> },
}

pub struct Verifier {
    jwks_url: String,
    issuer: String,
    audience: String,
    /// The client agents act through (the MCP server's), when agents are let in.
    agent_audience: Option<String>,
    agent: Agent,
    keys: Mutex<KeyCache>,
}

#[derive(Default)]
struct KeyCache {
    /// Keys by id.
    keys: HashMap<String, Key>,
    /// When they were read.
    fetched: Option<Instant>,
    /// When they were last asked for, whether that worked or not.
    tried: Option<Instant>,
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: Option<String>,
}

#[derive(Deserialize)]
struct Payload {
    iss: String,
    #[serde(default)]
    aud: Value,
    exp: u64,
    nbf: Option<u64>,
    sub: String,
    preferred_username: Option<String>,
    realm_access: Option<RealmAccess>,
    /// Keycloak-compatible providers say what the token is for: `Bearer` for an access token,
    /// `ID` for an ID token.
    typ: Option<String>,
}

#[derive(Deserialize)]
struct RealmAccess {
    #[serde(default)]
    roles: Vec<String>,
}

impl Verifier {
    pub fn new(jwks_url: String, issuer: String, audience: String) -> Self {
        Self { jwks_url, issuer, audience, agent_audience: None, agent: http::agent(), keys: Mutex::default() }
    }

    /// Also accepts tokens issued to agents' client, marked as such (`Claims::agent`).
    pub fn with_agent_audience(mut self, audience: Option<String>) -> Self {
        self.agent_audience = audience;
        self
    }

    /// The issuer tokens must come from.
    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    /// The client tokens must be issued to: the one the apps sign in with.
    pub fn audience(&self) -> &str {
        &self.audience
    }

    /// The claims of a valid token.
    pub fn verify(&self, token: &str, now: u64) -> std::result::Result<Claims, Rejection> {
        let mut parts = token.split('.');
        let (Some(header), Some(payload), Some(signature), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(Rejection::Invalid("not a JWT"));
        };
        let header: Header = decode_json(header)?;
        let kid = header.kid.ok_or(Rejection::Invalid("no key id"))?;
        let key = self.key(&kid)?;
        let signature = URL_SAFE_NO_PAD.decode(signature).map_err(|_| Rejection::Invalid("malformed signature"))?;
        let signed = &token.as_bytes()[..header_len(token)];
        let valid = match (header.alg.as_str(), &key) {
            ("EdDSA", Key::Ed25519(public)) => {
                UnparsedPublicKey::new(&signature::ED25519, public).verify(signed, &signature).is_ok()
            }
            ("RS256", Key::Rsa { n, e }) => RsaPublicKeyComponents { n, e }
                .verify(&signature::RSA_PKCS1_2048_8192_SHA256, signed, &signature)
                .is_ok(),
            _ => return Err(Rejection::Invalid("unsupported algorithm for this key")),
        };
        if !valid {
            return Err(Rejection::Invalid("bad signature"));
        }
        let payload: Payload = decode_json(payload)?;
        let agent = self.check(&payload, now)?;
        Ok(Claims {
            subject: payload.sub,
            username: payload.preferred_username,
            roles: payload.realm_access.map(|r| r.roles).unwrap_or_default(),
            agent,
        })
    }

    /// Whether the token was issued to an agent, once it is known to be one this service accepts.
    fn check(&self, payload: &Payload, now: u64) -> std::result::Result<bool, Rejection> {
        if payload.iss != self.issuer {
            return Err(Rejection::Invalid("issued by someone else"));
        }
        let audiences = match &payload.aud {
            Value::String(one) => vec![one.as_str()],
            Value::Array(many) => many.iter().filter_map(Value::as_str).collect(),
            _ => vec![],
        };
        // A token for both the apps and agents is taken as an agent's: the narrower of the two.
        let agent = self.agent_audience.as_deref().is_some_and(|agent| audiences.contains(&agent));
        if !agent && !audiences.contains(&self.audience.as_str()) {
            return Err(Rejection::Invalid("issued to another client"));
        }
        // An ID token is issued to the same client with the same roles, but it proves who signed in
        // to the web app, not that the web app may call an API: only access tokens are accepted.
        // Providers that do not say (no `typ`) are trusted on audience and signature alone.
        if payload.typ.as_deref().is_some_and(|typ| !typ.eq_ignore_ascii_case("Bearer")) {
            return Err(Rejection::Invalid("not an access token"));
        }
        if payload.exp + LEEWAY_SECS < now {
            return Err(Rejection::Invalid("expired"));
        }
        if payload.nbf.is_some_and(|nbf| nbf > now + LEEWAY_SECS) {
            return Err(Rejection::Invalid("not valid yet"));
        }
        Ok(agent)
    }

    /// The key of that id, reading the provider's keys again when they are old or it is unknown
    /// (they rotate).
    fn key(&self, kid: &str) -> std::result::Result<Key, Rejection> {
        let mut cache = self.keys.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let stale = cache.fetched.is_none_or(|fetched| fetched.elapsed() >= MAX_AGE);
        let may_try = cache.tried.is_none_or(|tried| tried.elapsed() >= RETRY_EVERY);
        if (stale || !cache.keys.contains_key(kid)) && may_try {
            cache.tried = Some(Instant::now());
            match self.fetch_keys() {
                Ok(keys) => {
                    cache.keys = keys;
                    cache.fetched = Some(Instant::now());
                }
                Err(error) => return Err(Rejection::Unavailable(error.to_string())),
            }
        } else if stale {
            // Old keys may include a withdrawn one: none is trusted until they are read again.
            return Err(Rejection::Unavailable("the keys are out of date and were just asked for".into()));
        }
        cache.keys.get(kid).cloned().ok_or(Rejection::Invalid("unknown key"))
    }

    fn fetch_keys(&self) -> Result<HashMap<String, Key>> {
        #[derive(Deserialize)]
        struct Jwks {
            keys: Vec<Value>,
        }
        let response = self.agent.get(&self.jwks_url).call().map_err(http::unreachable("JWKS", &self.jwks_url))?;
        let jwks: Jwks = http::json("JWKS", response)?;
        Ok(jwks.keys.iter().filter_map(parse_key).collect())
    }

    #[cfg(any(test, feature = "testing"))]
    fn with_keys(issuer: &str, audience: &str, keys: HashMap<String, Key>) -> Self {
        let verifier = Self::new(String::new(), issuer.into(), audience.into());
        *verifier.keys.lock().unwrap() = KeyCache { keys, fetched: Some(Instant::now()), tried: Some(Instant::now()) };
        verifier
    }
}

/// A signing key of a JWKS; keys for encryption or of other types are left out.
fn parse_key(jwk: &Value) -> Option<(String, Key)> {
    if jwk["use"].as_str().is_some_and(|u| u != "sig") {
        return None;
    }
    let field = |name: &str| jwk[name].as_str().and_then(|v| URL_SAFE_NO_PAD.decode(v).ok());
    let key = match (jwk["kty"].as_str()?, jwk["crv"].as_str()) {
        ("OKP", Some("Ed25519")) => Key::Ed25519(field("x")?),
        ("RSA", _) => Key::Rsa { n: field("n")?, e: field("e")? },
        _ => return None,
    };
    Some((jwk["kid"].as_str()?.to_owned(), key))
}

/// Length of `header.payload`, the part the signature covers.
fn header_len(token: &str) -> usize {
    token.rfind('.').unwrap_or(token.len())
}

fn decode_json<T: serde::de::DeserializeOwned>(part: &str) -> std::result::Result<T, Rejection> {
    let bytes = URL_SAFE_NO_PAD.decode(part).map_err(|_| Rejection::Invalid("malformed token"))?;
    serde_json::from_slice(&bytes).map_err(|_| Rejection::Invalid("malformed token"))
}

#[cfg(test)]
mod tests {
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::json;

    use super::*;

    const ISSUER: &str = "http://issuerd.localhost:8080/realms/amana";
    const NOW: u64 = 1_795_612_489;

    fn key_pair() -> Ed25519KeyPair {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap()
    }

    fn verifier(pair: &Ed25519KeyPair) -> Verifier {
        let keys = HashMap::from([("k1".to_owned(), Key::Ed25519(pair.public_key().as_ref().to_vec()))]);
        Verifier::with_keys(ISSUER, "amana-web", keys)
    }

    fn token(pair: &Ed25519KeyPair, header: Value, payload: Value) -> String {
        let encode = |v: &Value| URL_SAFE_NO_PAD.encode(serde_json::to_vec(v).unwrap());
        let signed = format!("{}.{}", encode(&header), encode(&payload));
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(pair.sign(signed.as_bytes())))
    }

    fn payload() -> Value {
        json!({
            "iss": ISSUER, "aud": "amana-web", "exp": NOW + 300, "sub": "u1",
            "preferred_username": "moi", "realm_access": { "roles": ["amana-admin"] }
        })
    }

    fn header() -> Value {
        json!({ "alg": "EdDSA", "kid": "k1", "typ": "JWT" })
    }

    #[test]
    fn accepts_a_token_from_the_provider_for_the_web_app() {
        let pair = key_pair();
        let claims = verifier(&pair).verify(&token(&pair, header(), payload()), NOW).unwrap();
        assert_eq!(
            claims,
            Claims {
                subject: "u1".into(),
                username: Some("moi".into()),
                roles: vec!["amana-admin".into()],
                agent: false
            }
        );
    }

    #[test]
    fn tells_an_agents_token_apart_and_takes_it_only_when_agents_are_let_in() {
        let pair = key_pair();
        let with_audience = |aud: Value| {
            let mut payload = payload();
            payload["aud"] = aud;
            token(&pair, header(), payload)
        };
        let agents = verifier(&pair).with_agent_audience(Some("amana-mcp".into()));
        assert!(!agents.verify(&with_audience(json!("amana-web")), NOW).unwrap().agent);
        assert!(agents.verify(&with_audience(json!("amana-mcp")), NOW).unwrap().agent);
        // Both audiences: the narrower, an agent's.
        assert!(agents.verify(&with_audience(json!(["amana-web", "amana-mcp"])), NOW).unwrap().agent);
        assert_eq!(
            agents.verify(&with_audience(json!("other")), NOW),
            Err(Rejection::Invalid("issued to another client"))
        );
        // Agents not let in: their token is another client's.
        assert_eq!(
            verifier(&pair).verify(&with_audience(json!("amana-mcp")), NOW),
            Err(Rejection::Invalid("issued to another client"))
        );
    }

    #[test]
    fn accepts_an_access_token_that_says_so() {
        let pair = key_pair();
        let mut payload = payload();
        payload["typ"] = json!("Bearer");
        assert!(verifier(&pair).verify(&token(&pair, header(), payload), NOW).is_ok());
    }

    #[test]
    fn accepts_an_audience_list() {
        let pair = key_pair();
        let mut payload = payload();
        payload["aud"] = json!(["account", "amana-web"]);
        assert!(verifier(&pair).verify(&token(&pair, header(), payload), NOW).is_ok());
    }

    #[test]
    fn rejects_forged_expired_or_misdirected_tokens() {
        let pair = key_pair();
        let verifier = verifier(&pair);
        let with = |field: &str, value: Value| {
            let mut payload = payload();
            payload[field] = value;
            token(&pair, header(), payload)
        };
        let forged = token(&key_pair(), header(), payload());
        let cases = [
            (forged, "bad signature"),
            (with("exp", json!(NOW - LEEWAY_SECS - 1)), "expired"),
            (with("iss", json!("http://elsewhere/realms/amana")), "issued by someone else"),
            (with("aud", json!("account")), "issued to another client"),
            (with("nbf", json!(NOW + 3600)), "not valid yet"),
            (token(&pair, json!({ "alg": "none", "kid": "k1" }), payload()), "unsupported algorithm for this key"),
            (token(&pair, json!({ "alg": "EdDSA", "kid": "k2" }), payload()), "unknown key"),
            (with("typ", json!("ID")), "not an access token"),
            ("a.b".to_owned(), "not a JWT"),
        ];
        for (token, reason) in cases {
            assert_eq!(verifier.verify(&token, NOW), Err(Rejection::Invalid(reason)), "{reason}");
        }
    }

    #[test]
    fn a_tampered_payload_breaks_the_signature() {
        let pair = key_pair();
        let token = token(&pair, header(), payload());
        let mut parts: Vec<&str> = token.split('.').collect();
        let mut tampered = payload();
        tampered["realm_access"] = json!({ "roles": ["amana-admin", "super"] });
        let encoded = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&tampered).unwrap());
        parts[1] = &encoded;
        assert_eq!(verifier(&pair).verify(&parts.join("."), NOW), Err(Rejection::Invalid("bad signature")));
    }

    /// A provider publishing these keys; counts how often they are read.
    fn jwks_server(keys: Vec<(&str, &Ed25519KeyPair)>) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read, Write};
        let jwks = json!({ "keys": keys.iter().map(|(kid, pair)| json!({
            "kid": kid, "kty": "OKP", "crv": "Ed25519", "use": "sig",
            "x": URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()),
        })).collect::<Vec<_>>() })
        .to_string();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/certs", listener.local_addr().unwrap());
        let reads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = reads.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut request = [0; 4096];
                let _ = stream.read(&mut request);
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let head =
                    format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}", jwks.len());
                let _ = write!(stream, "{head}\r\nconnection: close\r\n\r\n{jwks}");
            }
        });
        (url, reads)
    }

    fn cached(url: String, keys: HashMap<String, Key>, age: Duration) -> Verifier {
        let verifier = Verifier::new(url, ISSUER.into(), "amana-web".into());
        let then = Instant::now().checked_sub(age).unwrap();
        *verifier.keys.lock().unwrap() = KeyCache { keys, fetched: Some(then), tried: Some(then) };
        verifier
    }

    #[test]
    fn a_key_the_provider_withdrew_is_no_longer_trusted_once_the_keys_are_old() {
        let (old, new) = (key_pair(), key_pair());
        let (url, reads) = jwks_server(vec![("k2", &new)]);
        let keys = HashMap::from([("k1".to_owned(), Key::Ed25519(old.public_key().as_ref().to_vec()))]);
        let verifier = cached(url, keys, MAX_AGE + Duration::from_secs(1));

        assert_eq!(verifier.verify(&token(&old, header(), payload()), NOW), Err(Rejection::Invalid("unknown key")));
        let header = json!({ "alg": "EdDSA", "kid": "k2" });
        assert!(verifier.verify(&token(&new, header, payload()), NOW).is_ok());
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn a_new_key_is_read_at_once_and_unknown_ones_at_most_every_few_seconds() {
        let (old, new) = (key_pair(), key_pair());
        let (url, reads) = jwks_server(vec![("k1", &old), ("k2", &new)]);
        let keys = HashMap::from([("k1".to_owned(), Key::Ed25519(old.public_key().as_ref().to_vec()))]);
        let verifier = cached(url, keys, RETRY_EVERY + Duration::from_secs(1));

        let rotated = token(&new, json!({ "alg": "EdDSA", "kid": "k2" }), payload());
        assert!(verifier.verify(&rotated, NOW).is_ok());
        let unknown = token(&new, json!({ "alg": "EdDSA", "kid": "k9" }), payload());
        for _ in 0..3 {
            assert_eq!(verifier.verify(&unknown, NOW), Err(Rejection::Invalid("unknown key")));
        }
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn reads_signing_keys_from_a_jwks() {
        let keys: HashMap<_, _> = [
            json!({ "kid": "ed", "kty": "OKP", "crv": "Ed25519", "use": "sig", "x": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" }),
            json!({ "kid": "rsa", "kty": "RSA", "alg": "RS256", "n": "sXch", "e": "AQAB" }),
            json!({ "kid": "enc", "kty": "RSA", "use": "enc", "n": "sXch", "e": "AQAB" }),
            json!({ "kid": "ec", "kty": "EC", "crv": "P-256", "x": "AA", "y": "AA" }),
        ]
        .iter()
        .filter_map(parse_key)
        .collect();
        let mut ids: Vec<_> = keys.keys().map(String::as_str).collect();
        ids.sort();
        assert_eq!(ids, ["ed", "rsa"]);
    }
}

/// Signs tokens with a key of its own, and gives the verifier that trusts it.
#[cfg(any(test, feature = "testing"))]
pub mod testing {
    use std::collections::HashMap;

    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use serde_json::{Value, json};

    use super::{Key, Verifier};

    pub struct Signer(Ed25519KeyPair);

    impl Default for Signer {
        fn default() -> Self {
            Self::new()
        }
    }

    impl Signer {
        pub fn new() -> Self {
            let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
            Self(Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap())
        }

        pub fn verifier(&self, issuer: &str, audience: &str) -> Verifier {
            let keys = HashMap::from([("test".to_owned(), Key::Ed25519(self.0.public_key().as_ref().to_vec()))]);
            Verifier::with_keys(issuer, audience, keys)
        }

        pub fn token(&self, payload: &Value) -> String {
            let encode = |v: &Value| URL_SAFE_NO_PAD.encode(serde_json::to_vec(v).unwrap());
            let signed = format!("{}.{}", encode(&json!({ "alg": "EdDSA", "kid": "test" })), encode(payload));
            format!("{signed}.{}", URL_SAFE_NO_PAD.encode(self.0.sign(signed.as_bytes())))
        }
    }
}
