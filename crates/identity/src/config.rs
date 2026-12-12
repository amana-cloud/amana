//! The identity provider and the tokens to accept, from the environment: the same variables for
//! every service that signs people in through it.

use std::env;

use crate::http::Result;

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
    /// Client whose service account holds the admin roles the service needs: in the master realm
    /// for issuerd, in the realm itself for Keycloak.
    pub client_id: String,
    pub client_secret: String,
}

impl ProviderConfig {
    /// issuerd (`ISSUERD_*`) or Keycloak (`KEYCLOAK_*`), never both.
    pub fn from_env() -> Result<Self> {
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
}

pub struct OidcConfig {
    /// Issuer as written in the tokens: the browser and the mail server must agree on it.
    pub issuer: String,
    /// Client the web app signs in with: the mail server only accepts tokens issued to it.
    pub audience: String,
    /// Client agents act through (the MCP server's), when agents are let in: its tokens are
    /// accepted as well, and kept out of the administration.
    pub agent_audience: Option<String>,
    /// The provider's signing keys, as reachable from this service.
    pub jwks_url: String,
}

impl OidcConfig {
    /// `OIDC_*`, the issuer and the keys defaulting to the provider's realm.
    pub fn from_env(provider: &ProviderConfig) -> Result<Self> {
        let (url, realm) = (&provider.url, &provider.realm);
        Ok(OidcConfig {
            issuer: optional("OIDC_ISSUER").unwrap_or_else(|| format!("{url}/realms/{realm}")),
            audience: required("OIDC_AUDIENCE")?,
            agent_audience: optional("OIDC_AGENT_AUDIENCE"),
            jwks_url: optional("OIDC_JWKS_URL")
                .unwrap_or_else(|| format!("{url}/realms/{realm}/protocol/openid-connect/certs")),
        })
    }
}

fn optional(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

fn required(name: &str) -> Result<String> {
    optional(name).ok_or_else(|| format!("{name} must be set").into())
}
