//! Settings, from the environment (see the sync service in docker-compose.yml).

use std::env;
use std::net::IpAddr;
use std::time::Duration;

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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ProviderKind {
    Issuerd,
    Keycloak,
}

impl ProviderKind {
    pub fn name(self) -> &'static str {
        match self {
            ProviderKind::Issuerd => "issuerd",
            ProviderKind::Keycloak => "Keycloak",
        }
    }

    /// Tells the sync of each change through webhooks (webhook.rs); otherwise only the rounds see
    /// changes made elsewhere than through Amana.
    pub fn sends_webhooks(self) -> bool {
        self == ProviderKind::Issuerd
    }
}

#[derive(Clone)]
pub struct ProviderConfig {
    pub kind: ProviderKind,
    /// Base URL of the identity provider, as reachable from this service.
    pub url: String,
    pub realm: String,
    /// Client whose service account holds the admin roles the sync needs: in the master realm for
    /// issuerd, in the realm itself for Keycloak.
    pub client_id: String,
    pub client_secret: String,
}

#[derive(Clone)]
pub struct StalwartConfig {
    pub url: String,
    /// A mail server administrator: "user:password", or an API key.
    pub admin: String,
}

pub struct OidcConfig {
    /// Issuer as written in the tokens: the browser and the mail server must agree on it.
    pub issuer: String,
    /// Client the web app signs in with: the mail server only accepts tokens issued to it.
    pub audience: String,
    /// The provider's signing keys, as reachable from this service.
    pub jwks_url: String,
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

/// The identity provider: issuerd (`ISSUERD_*`) or Keycloak (`KEYCLOAK_*`), never both.
fn provider() -> Result<ProviderConfig> {
    let (kind, prefix) = match (optional("ISSUERD_URL").is_some(), optional("KEYCLOAK_URL").is_some()) {
        (true, false) => (ProviderKind::Issuerd, "ISSUERD"),
        (false, true) => (ProviderKind::Keycloak, "KEYCLOAK"),
        (true, true) => return Err("ISSUERD_URL and KEYCLOAK_URL are both set: name one identity provider".into()),
        (false, false) => return Err("ISSUERD_URL or KEYCLOAK_URL must be set".into()),
    };
    Ok(ProviderConfig {
        kind,
        url: required(&format!("{prefix}_URL"))?.trim_end_matches('/').to_owned(),
        realm: required(&format!("{prefix}_REALM"))?,
        client_id: required(&format!("{prefix}_SYNC_CLIENT_ID"))?,
        client_secret: required(&format!("{prefix}_SYNC_CLIENT_SECRET"))?,
    })
}

pub fn load() -> Result<Config> {
    let provider = provider()?;
    let webhook = webhook()?;
    if webhook.is_some() && !provider.kind.sends_webhooks() {
        let name = provider.kind.name();
        return Err(format!("WEBHOOK_LISTEN: {name} sends no webhooks; leave it unset").into());
    }
    let (url, realm) = (&provider.url, &provider.realm);
    let interval = match optional("SYNC_INTERVAL") {
        Some(v) => v.parse().map_err(|_| format!("SYNC_INTERVAL must be a number of seconds, got \"{v}\""))?,
        None => 30,
    };
    let send_limit = match optional("SEND_LIMIT") {
        Some(v) => v.parse().map_err(|_| format!("SEND_LIMIT must be a number of messages, got \"{v}\""))?,
        None => 100,
    };
    Ok(Config {
        oidc: OidcConfig {
            issuer: optional("OIDC_ISSUER").unwrap_or_else(|| format!("{url}/realms/{realm}")),
            audience: required("OIDC_AUDIENCE")?,
            jwks_url: optional("OIDC_JWKS_URL")
                .unwrap_or_else(|| format!("{url}/realms/{realm}/protocol/openid-connect/certs")),
        },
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
        api: match optional("API_LISTEN") {
            Some(listen) => Some(ApiConfig { listen, trusted_proxies: addresses("API_TRUSTED_PROXIES")? }),
            None => None,
        },
    })
}
