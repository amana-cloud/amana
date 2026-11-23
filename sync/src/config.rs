//! Settings, from the environment (see the sync service in docker-compose.yml).

use std::env;
use std::time::Duration;

use crate::http::Result;

pub struct Config {
    pub issuerd: IssuerdConfig,
    pub stalwart: StalwartConfig,
    /// Mail domain whose accounts follow the realm.
    pub domain: String,
    pub oidc: OidcConfig,
    /// Antivirus milter the mail server passes every message to, if any.
    pub milter: Option<Milter>,
    /// Time between two synchronizations.
    pub interval: Duration,
}

#[derive(Clone)]
pub struct IssuerdConfig {
    /// Base URL of the identity provider, as reachable from this service.
    pub url: String,
    pub realm: String,
    /// Master realm user with the view-users and view-realm roles.
    pub username: String,
    pub password: String,
}

#[derive(Clone)]
pub struct StalwartConfig {
    pub url: String,
    /// "user:password" of a mail server administrator.
    pub admin: String,
}

pub struct OidcConfig {
    /// Issuer as written in the tokens: the browser and the mail server must agree on it.
    pub issuer: String,
    /// Client the web app signs in with: the mail server only accepts tokens issued to it.
    pub audience: String,
}

#[derive(Clone)]
pub struct Milter {
    pub host: String,
    pub port: u16,
}

fn optional(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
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

pub fn load() -> Result<Config> {
    let issuerd_url = required("ISSUERD_URL")?.trim_end_matches('/').to_owned();
    let realm = required("ISSUERD_REALM")?;
    let interval = match optional("SYNC_INTERVAL") {
        Some(v) => v.parse().map_err(|_| format!("SYNC_INTERVAL must be a number of seconds, got \"{v}\""))?,
        None => 30,
    };
    Ok(Config {
        oidc: OidcConfig {
            issuer: optional("OIDC_ISSUER").unwrap_or_else(|| format!("{issuerd_url}/realms/{realm}")),
            audience: required("OIDC_AUDIENCE")?,
        },
        issuerd: IssuerdConfig {
            url: issuerd_url,
            realm,
            username: required("ISSUERD_SYNC_USERNAME")?,
            password: required("ISSUERD_SYNC_PASSWORD")?,
        },
        stalwart: StalwartConfig {
            url: required("STALWART_URL")?.trim_end_matches('/').to_owned(),
            admin: required("STALWART_ADMIN")?,
        },
        domain: required("MAIL_DOMAIN")?,
        milter: optional("MILTER").as_deref().map(parse_milter).transpose()?,
        interval: Duration::from_secs(interval),
    })
}
