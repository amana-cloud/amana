//! issuerd as the directory (directory.rs): its admin API reads the users and groups of a realm
//! and sets up the web app's client.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use ureq::Agent;
use ureq::http::Response;

use crate::config::IssuerdConfig;
use crate::directory::{Directory, DirectoryGroup, DirectoryProvider, DirectoryUser};
use crate::http::{self, Result};

#[derive(Deserialize)]
struct RawUser {
    id: String,
    username: String,
    first_name: Option<String>,
    last_name: Option<String>,
    enabled: bool,
}

#[derive(Deserialize)]
struct RawGroup {
    id: String,
    name: String,
    #[serde(default)]
    sub_groups: Vec<RawGroup>,
}

#[derive(Deserialize)]
struct Member {
    id: String,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<u64>,
}

const PAGE: usize = 100;

/// Signs in as a master realm client's service account: admin roles only take effect in the master realm.
pub struct Issuerd {
    config: IssuerdConfig,
    agent: Agent,
    token: Option<(String, Instant)>,
}

impl Issuerd {
    pub fn new(config: IssuerdConfig) -> Self {
        Self { config, agent: http::agent(), token: None }
    }
}

impl DirectoryProvider for Issuerd {
    fn directory(&mut self) -> Result<Directory> {
        let mut groups = Vec::new();
        flatten(self.get::<Vec<RawGroup>>("groups")?, &mut groups);
        let mut membership: HashMap<String, Vec<String>> = HashMap::new();
        for group in &groups {
            for member in self.all::<Member>(&format!("groups/{}/members", group.id))? {
                membership.entry(member.id).or_default().push(group.id.clone());
            }
        }
        let users = self
            .all::<RawUser>("users")?
            .into_iter()
            .map(|u| DirectoryUser {
                group_ids: membership.remove(&u.id).unwrap_or_default(),
                id: u.id,
                username: u.username,
                first_name: u.first_name,
                last_name: u.last_name,
                enabled: u.enabled,
            })
            .collect();
        Ok(Directory { users, groups })
    }

    fn ensure_token_claims(&mut self, client_id: &str) -> Result<Vec<String>> {
        self.ensure_client_mappers(client_id, &token_claims())
    }
}

impl Issuerd {
    /// Every item of a paginated collection.
    fn all<T: DeserializeOwned>(&mut self, path: &str) -> Result<Vec<T>> {
        let mut items = Vec::new();
        for first in (0..).step_by(PAGE) {
            let page: Vec<T> = self.get(&format!("{path}?first={first}&max={PAGE}"))?;
            let last = page.len() < PAGE;
            items.extend(page);
            if last {
                break;
            }
        }
        Ok(items)
    }

    /// Adds the mappers a client's tokens lack, by mapper type: a mapper of the same type set up by
    /// hand is kept as it is. Returns the names of the mappers added.
    fn ensure_client_mappers(&mut self, client_id: &str, mappers: &[Value]) -> Result<Vec<String>> {
        #[derive(Deserialize)]
        struct Client {
            id: String,
            client_id: String,
        }
        #[derive(Deserialize)]
        struct Mapper {
            protocol_mapper: String,
        }
        let client = self
            .get::<Vec<Client>>(&format!("clients?clientId={client_id}"))?
            .into_iter()
            .find(|c| c.client_id == client_id)
            .ok_or_else(|| format!("issuerd: no client {client_id} in realm {}", self.config.realm))?;
        let path = format!("clients/{}/protocol-mappers/models", client.id);
        let present: Vec<Mapper> = self.get(&path)?;
        let mut added = Vec::new();
        for mapper in mappers {
            let kind = mapper["protocol_mapper"].as_str().unwrap_or_default();
            if present.iter().any(|m| m.protocol_mapper == kind) {
                continue;
            }
            self.post(&path, mapper)?;
            added.push(mapper["name"].as_str().unwrap_or(kind).to_owned());
        }
        Ok(added)
    }

    fn get<T: DeserializeOwned>(&mut self, path: &str) -> Result<T> {
        let response = self.send(path, None)?;
        http::json(&format!("issuerd {path}"), response)
    }

    fn post(&mut self, path: &str, body: &Value) -> Result<()> {
        let mut response = self.send(path, Some(body))?;
        if !response.status().is_success() {
            let text = response.body_mut().read_to_string().unwrap_or_default();
            return Err(format!("issuerd {path}: {} {text}", response.status().as_u16()).into());
        }
        Ok(())
    }

    /// A request to the realm's admin API; GET without a body, POST with one.
    fn send(&mut self, path: &str, body: Option<&Value>) -> Result<Response<ureq::Body>> {
        let url = format!("{}/admin/realms/{}/{path}", self.config.url, self.config.realm);
        let mut response = self.fetch(&url, body)?;
        if response.status() == 401 {
            // Token revoked or expired early: sign in again once.
            self.token = None;
            response = self.fetch(&url, body)?;
        }
        Ok(response)
    }

    fn fetch(&mut self, url: &str, body: Option<&Value>) -> Result<Response<ureq::Body>> {
        let authorization = format!("Bearer {}", self.access_token()?);
        let response = match body {
            None => self.agent.get(url).header("authorization", authorization).call(),
            Some(body) => self.agent.post(url).header("authorization", authorization).send_json(body),
        };
        response.map_err(http::unreachable("issuerd", url))
    }

    fn access_token(&mut self) -> Result<String> {
        if let Some((token, expires_at)) = &self.token
            && Instant::now() < *expires_at
        {
            return Ok(token.clone());
        }
        let url = format!("{}/realms/master/protocol/openid-connect/token", self.config.url);
        let response = self
            .agent
            .post(&url)
            .send_form([
                ("grant_type", "client_credentials"),
                ("client_id", &self.config.client_id),
                ("client_secret", &self.config.client_secret),
            ])
            .map_err(http::unreachable("issuerd", &url))?;
        let token: TokenResponse = http::json("issuerd sign-in", response)?;
        // Renew a little before expiry.
        let lifetime = Duration::from_secs(token.expires_in.unwrap_or(60).saturating_sub(15));
        self.token = Some((token.access_token.clone(), Instant::now() + lifetime));
        Ok(token.access_token)
    }
}

/// The mappers behind the claims Amana's tokens carry on top of the standard ones.
fn token_claims() -> [Value; 2] {
    [
        // realm_access.roles: amana-admin administers the organization.
        mapper("realm roles", "oidc-usermodel-realm-role-mapper", json!({ "multivalued": "true" })),
        // groups: the user's groups by name, which are also their shared mailboxes.
        mapper("groups", "oidc-group-membership-mapper", json!({ "claim.name": "groups", "full.path": "false" })),
    ]
}

fn mapper(name: &str, kind: &str, mut config: Value) -> Value {
    for token in ["access.token.claim", "id.token.claim", "userinfo.token.claim"] {
        config[token] = json!("true");
    }
    json!({ "name": name, "protocol": "openid-connect", "protocol_mapper": kind, "config": config })
}

/// Groups and their subgroups, as one list.
fn flatten(groups: Vec<RawGroup>, into: &mut Vec<DirectoryGroup>) {
    for group in groups {
        into.push(DirectoryGroup { id: group.id, name: group.name });
        flatten(group.sub_groups, into);
    }
}
