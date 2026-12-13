//! Settings, from the environment (see the sync service in compose.yaml).

use std::env;
use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

pub use amana_identity::config::{OidcConfig, ProviderConfig, ProviderKind};

use crate::http::Result;

pub struct Config {
    pub provider: ProviderConfig,
    pub stalwart: StalwartConfig,
    /// Mail domain whose accounts follow the realm.
    pub domain: String,
    pub oidc: OidcConfig,
    /// Antivirus milter the mail server passes every message to, if any.
    pub milter: Option<Milter>,
    /// Messages an account may send in an hour; none for no limit.
    pub send_limit: Option<u64>,
    /// Time between two synchronizations.
    pub interval: Duration,
    /// Where the identity provider's webhook deliveries arrive, if anywhere.
    pub webhook: Option<WebhookConfig>,
    /// The backend API for the web app, if served.
    pub api: Option<ApiConfig>,
    /// Signing in through this service (a backend for frontend), if offered.
    pub sessions: Option<SessionsConfig>,
}

/// Signing in through this service: it is the identity provider's client, keeps its tokens, and
/// gives the apps sessions (crates/sessions).
#[derive(Clone)]
pub struct SessionsConfig {
    /// Amana's address as the browser opens it: the provider sends people back under it.
    pub public_url: String,
    /// The confidential client this service signs people in as, and its secret.
    pub client_id: String,
    pub client_secret: String,
    /// Seals the provider's tokens in the database: 32 random bytes, in base64.
    pub session_key: String,
    /// The provider's realm, as this service reaches it.
    pub realm_url: String,
    pub issuer: String,
    pub jwks_url: String,
    pub trusted_proxies: Vec<IpAddr>,
    /// Whether the provider takes passwords from that client, as the setup last read it: the
    /// installed apps are offered to sign in with theirs only then. Shared by the setup and the API.
    pub passwords: Arc<AtomicBool>,
}

#[derive(Clone)]
pub struct ApiConfig {
    /// Address to listen on, as host:port. Plain HTTP: behind the web app's server or a TLS proxy.
    pub listen: String,
    /// Proxies in front of this service (the TLS proxy) whose X-Forwarded-For is believed: the
    /// address they add is the person's. Any other caller is known by its own address.
    pub trusted_proxies: Vec<IpAddr>,
}

#[derive(Clone)]
pub struct WebhookConfig {
    /// Address to listen on, as host:port.
    pub listen: String,
    /// Shared with the identity provider's webhook subscription: it signs every delivery.
    pub secret: String,
    /// PEM certificate chain and key to serve TLS with; plain HTTP behind a TLS proxy without them.
    pub tls_cert: Option<String>,
    pub tls_key: Option<String>,
}

#[derive(Clone)]
pub struct StalwartConfig {
    pub url: String,
    /// A mail server administrator: "user:password", or an API key.
    pub admin: String,
}

#[derive(Clone)]
pub struct Milter {
    pub host: String,
    pub port: u16,
}

fn optional(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

/// A comma-separated list of IP addresses; empty when unset.
fn addresses(name: &str) -> Result<Vec<IpAddr>> {
    let Some(list) = optional(name) else { return Ok(Vec::new()) };
    list.split(',')
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(|a| a.parse().map_err(|_| format!("{name}: \"{a}\" is not an IP address").into()))
        .collect()
}

fn required(name: &str) -> Result<String> {
    optional(name).ok_or_else(|| format!("{name} must be set").into())
}

fn parse_milter(value: &str) -> Result<Milter> {
    let invalid = || format!("MILTER must be host:port, got \"{value}\"");
    let (host, port) = value.split_once(':').ok_or_else(invalid)?;
    let port = port.parse().map_err(|_| invalid())?;
    if host.is_empty() {
        return Err(invalid().into());
    }
    Ok(Milter { host: host.to_owned(), port })
}

fn webhook() -> Result<Option<WebhookConfig>> {
    let Some(listen) = optional("WEBHOOK_LISTEN") else { return Ok(None) };
    let (tls_cert, tls_key) = (optional("WEBHOOK_TLS_CERT"), optional("WEBHOOK_TLS_KEY"));
    if tls_cert.is_some() != tls_key.is_some() {
        return Err("WEBHOOK_TLS_CERT and WEBHOOK_TLS_KEY go together".into());
    }
    Ok(Some(WebhookConfig { listen, secret: required("WEBHOOK_SECRET")?, tls_cert, tls_key }))
}

/// `PUBLIC_URL`, `OIDC_LOGIN_CLIENT_ID`, `OIDC_LOGIN_CLIENT_SECRET` and `SESSION_KEY`: all or none.
fn sessions(provider: &ProviderConfig, oidc: &OidcConfig, api: Option<&ApiConfig>) -> Result<Option<SessionsConfig>> {
    const NAMES: [&str; 4] = ["PUBLIC_URL", "OIDC_LOGIN_CLIENT_ID", "OIDC_LOGIN_CLIENT_SECRET", "SESSION_KEY"];
    let values = NAMES.map(optional);
    if values.iter().all(Option::is_none) {
        return Ok(None);
    }
    let missing: Vec<_> = NAMES.iter().zip(&values).filter(|(_, v)| v.is_none()).map(|(n, _)| *n).collect();
    if !missing.is_empty() {
        return Err(format!("signing in through this service needs {} too", missing.join(", ")).into());
    }
    let Some(api) = api else { return Err("PUBLIC_URL: signing in is served by the API: set API_LISTEN".into()) };
    if optional("AMANA_DATABASE_URL").is_none() {
        return Err("PUBLIC_URL: sessions are kept in Amana's database: set AMANA_DATABASE_URL".into());
    }
    let [public_url, client_id, client_secret, session_key] = values.map(Option::unwrap);
    amana_sessions::seal::Sealer::from_base64(&session_key).map_err(|error| error.to_string())?;
    Ok(Some(SessionsConfig {
        public_url: public_url.trim_end_matches('/').to_owned(),
        client_id,
        client_secret,
        session_key,
        realm_url: format!("{}/realms/{}", provider.url, provider.realm),
        issuer: oidc.issuer.clone(),
        jwks_url: oidc.jwks_url.clone(),
        trusted_proxies: api.trusted_proxies.clone(),
        passwords: Arc::default(),
    }))
}

pub fn load() -> Result<Config> {
    let provider = ProviderConfig::from_env()?;
    let webhook = webhook()?;
    if webhook.is_some() && !provider.kind.sends_webhooks() {
        let name = provider.kind.name();
        return Err(format!("WEBHOOK_LISTEN: {name} sends no webhooks; leave it unset").into());
    }
    let interval = match optional("SYNC_INTERVAL") {
        Some(v) => v.parse().map_err(|_| format!("SYNC_INTERVAL must be a number of seconds, got \"{v}\""))?,
        None => 30,
    };
    let send_limit = match optional("SEND_LIMIT") {
        Some(v) => v.parse().map_err(|_| format!("SEND_LIMIT must be a number of messages, got \"{v}\""))?,
        None => 100,
    };
    let oidc = OidcConfig::from_env(&provider)?;
    let api = match optional("API_LISTEN") {
        Some(listen) => Some(ApiConfig { listen, trusted_proxies: addresses("API_TRUSTED_PROXIES")? }),
        None => None,
    };
    let sessions = sessions(&provider, &oidc, api.as_ref())?;
    Ok(Config {
        oidc,
        provider,
        stalwart: StalwartConfig {
            url: required("STALWART_URL")?.trim_end_matches('/').to_owned(),
            admin: required("STALWART_ADMIN")?,
        },
        domain: required("MAIL_DOMAIN")?,
        milter: optional("MILTER").as_deref().map(parse_milter).transpose()?,
        send_limit: (send_limit > 0).then_some(send_limit),
        interval: Duration::from_secs(interval),
        webhook,
        api,
        sessions,
    })
}
