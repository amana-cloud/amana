//! issuerd as the directory (directory.rs): its admin API reads the users and groups of a realm
//! and sets up the web app's client, and makes the changes an admin asks for.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use ureq::Agent;
use ureq::http::Response;

use crate::config::ProviderConfig;
use crate::directory::{
    Attributes, Change, DELEGATES_ATTRIBUTE, DEPARTURE_ATTRIBUTE, Delegation, Departure, Directory, DirectoryAdmin,
    DirectoryGroup, DirectoryProvider, DirectoryUser, MAIL_SCOPES, NewUser, Refusal, decode_attributes,
    for_access_tokens_only, mail_scope, segment,
};
use crate::http::{self, Result};

#[derive(Deserialize)]
struct RawUser {
    id: String,
    username: String,
    first_name: Option<String>,
    last_name: Option<String>,
    enabled: bool,
    #[serde(default)]
    attributes: Option<Attributes>,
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
    config: ProviderConfig,
    agent: Agent,
    token: Option<(String, Instant)>,
}

impl Issuerd {
    pub fn new(config: ProviderConfig) -> Self {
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
            .map(|u| {
                let (delegates, departure) = decode_attributes(u.attributes.as_ref());
                DirectoryUser {
                    group_ids: membership.remove(&u.id).unwrap_or_default(),
                    id: u.id,
                    username: u.username,
                    first_name: u.first_name,
                    last_name: u.last_name,
                    enabled: u.enabled,
                    has_photo: u
                        .attributes
                        .as_ref()
                        .is_some_and(|a| a.get("amana_photo").is_some_and(|v| !v.is_empty())),
                    delegates,
                    departure,
                }
            })
            .collect();
        Ok(Directory { users, groups })
    }

    fn ensure_token_claims(&mut self, client_id: &str) -> Result<Vec<String>> {
        self.ensure_client_mappers(client_id, &token_claims())
    }

    fn ensure_audience(&mut self, client_id: &str, audience: &str) -> Result<Vec<String>> {
        let client = self.client(client_id)?;
        let path = format!("clients/{client}/protocol-mappers/models");
        let present: Vec<Value> = self.get(&path)?;
        // Every mapper of this audience is kept out of ID tokens, duplicates included.
        let mut changed = Vec::new();
        for mapper in present.iter().filter(|m| m["config"]["included.client.audience"] == audience) {
            if mapper["protocol_mapper"] != "oidc-audience-mapper" {
                continue;
            }
            if let Some(fixed) = for_access_tokens_only(mapper) {
                let id = mapper["id"].as_str().unwrap_or_default();
                let id = segment(id).map_err(|_| format!("issuerd: an odd mapper id: {id}"))?;
                self.put(&format!("{path}/{id}"), &fixed)?;
                changed.push(format!("{audience} audience kept out of ID tokens"));
            }
        }
        // One that adds it to access tokens counts, whatever else is there.
        if present.iter().any(|mapper| adds_audience(mapper, audience)) {
            return Ok(changed);
        }
        let wanted = audience_mapper(audience);
        self.post(&path, &wanted)?;
        changed.push(wanted["name"].as_str().unwrap_or_default().to_owned());
        Ok(changed)
    }

    fn ensure_mail_scopes(&mut self, client_id: &str) -> Result<Vec<String>> {
        #[derive(Deserialize)]
        struct Scope {
            id: String,
            name: String,
        }
        let client = self.client(client_id)?;
        let mut given: Vec<Scope> = self.get(&format!("clients/{client}/default-client-scopes"))?;
        given.extend(self.get::<Vec<Scope>>(&format!("clients/{client}/optional-client-scopes"))?);
        let missing: Vec<&str> =
            MAIL_SCOPES.into_iter().filter(|name| !given.iter().any(|s| s.name == *name)).collect();
        if missing.is_empty() {
            return Ok(Vec::new());
        }
        let mut realm: Vec<Scope> = self.get("client-scopes")?;
        for name in &missing {
            if !realm.iter().any(|s| s.name == *name) {
                self.post("client-scopes", &mail_scope(name))?;
            }
        }
        realm = self.get("client-scopes")?;
        let mut added = Vec::new();
        for name in missing {
            let scope = realm
                .iter()
                .find(|s| s.name == name)
                .ok_or_else(|| format!("issuerd client-scopes: {name} created, but not listed"))?;
            let path = format!("clients/{client}/default-client-scopes/{}", scope.id);
            self.change(Verb::Put, &path, None).map_err(|refusal| format!("issuerd {path}: {refusal:?}"))?;
            added.push(name.to_owned());
        }
        Ok(added)
    }
}

impl DirectoryAdmin for Issuerd {
    fn create_user(&mut self, user: &NewUser) -> Change<String> {
        let body = json!({
            "username": user.username,
            "email": user.email,
            // The address is the mail server's own: nothing to verify.
            "email_verified": true,
            "first_name": user.first_name,
            "last_name": user.last_name,
            "enabled": true,
        });
        let created = self.change(Verb::Post, "users", Some(&body))?;
        let id = created["id"]
            .as_str()
            .ok_or_else(|| Refusal::Failed("issuerd users: created, but no id returned".into()))?
            .to_owned();
        if let Err(refusal) = self.reset_password(&id, &user.password) {
            // No half-made account left behind: one without a password nobody can use.
            if let Err(error) = self.change(Verb::Delete, &format!("users/{id}"), None) {
                eprintln!("issuerd: user {id} left without a password: {error:?}");
            }
            return Err(refusal);
        }
        Ok(id)
    }

    fn enabled(&mut self, user_id: &str) -> Change<bool> {
        let user = self.change(Verb::Get, &format!("users/{}", segment(user_id)?), None)?;
        Ok(user["enabled"] == true)
    }

    fn profile(&mut self, user_id: &str) -> Change<Value> {
        let user = self.change(Verb::Get, &format!("users/{}", segment(user_id)?), None)?;
        if user["enabled"] == false {
            return Err(Refusal::NotFound);
        }
        Ok(
            json!({ "firstName": user["first_name"].as_str().unwrap_or_default(), "lastName": user["last_name"].as_str().unwrap_or_default(), "photo": user["attributes"]["amana_photo"][0] }),
        )
    }

    fn set_profile(&mut self, user_id: &str, first: &str, last: &str, photo: Option<&str>) -> Change {
        let path = format!("users/{}", segment(user_id)?);
        let mut user = self.change(Verb::Get, &path, None)?;
        user["first_name"] = json!((!first.is_empty()).then_some(first));
        user["last_name"] = json!((!last.is_empty()).then_some(last));
        if !user["attributes"].is_object() {
            user["attributes"] = json!({});
        }
        if let Some(photo) = photo {
            user["attributes"]["amana_photo"] = json!([photo]);
        } else if let Some(attrs) = user["attributes"].as_object_mut() {
            attrs.remove("amana_photo");
        }
        self.change(Verb::Put, &path, Some(&user)).map(drop)
    }

    fn set_enabled(&mut self, user_id: &str, enabled: bool) -> Change {
        // The update replaces the whole user: send back what was read, with only this changed.
        let path = format!("users/{}", segment(user_id)?);
        let mut user = self.change(Verb::Get, &path, None)?;
        user["enabled"] = json!(enabled);
        self.change(Verb::Put, &path, Some(&user)).map(drop)
    }

    fn set_delegates(&mut self, user_id: &str, delegates: &[Delegation]) -> Change {
        let values: Vec<String> = delegates.iter().map(Delegation::encode).collect();
        self.set_attribute(user_id, DELEGATES_ATTRIBUTE, &values)
    }

    fn set_departure(&mut self, user_id: &str, departure: Option<&Departure>) -> Change {
        let values: Vec<String> = departure.map(Departure::encode).into_iter().collect();
        self.set_attribute(user_id, DEPARTURE_ATTRIBUTE, &values)
    }

    fn delete_user(&mut self, user_id: &str) -> Change {
        self.change(Verb::Delete, &format!("users/{}", segment(user_id)?), None).map(drop)
    }

    fn reset_password(&mut self, user_id: &str, password: &str) -> Change {
        let body = json!({ "type": "password", "value": password, "temporary": true });
        self.change(Verb::Put, &format!("users/{}/reset-password", segment(user_id)?), Some(&body)).map(drop)
    }

    fn set_member(&mut self, group_id: &str, user_id: &str, member: bool) -> Change {
        let path = format!("users/{}/groups/{}", segment(user_id)?, segment(group_id)?);
        self.change(if member { Verb::Put } else { Verb::Delete }, &path, None).map(drop)
    }

    fn create_group(&mut self, name: &str) -> Change<String> {
        let created = self.change(Verb::Post, "groups", Some(&json!({ "name": name })))?;
        created["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Refusal::Failed("issuerd groups: created, but no id returned".into()))
    }

    fn delete_group(&mut self, group_id: &str) -> Change {
        self.change(Verb::Delete, &format!("groups/{}", segment(group_id)?), None).map(drop)
    }
}

#[derive(Clone, Copy)]
enum Verb {
    Get,
    Post,
    Put,
    Delete,
}

/// The provider's explanation from an error body (`errorMessage`), or the body itself.
fn provider_message(text: &str) -> String {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| v["errorMessage"].as_str().map(str::to_owned))
        .unwrap_or_else(|| text.trim().to_owned())
}

impl Issuerd {
    /// Sets one attribute of a user, removed when empty. The update replaces the whole user, its
    /// other attributes included: read, change, send back.
    fn set_attribute(&mut self, user_id: &str, name: &str, values: &[String]) -> Change {
        let path = format!("users/{}", segment(user_id)?);
        let mut user = self.change(Verb::Get, &path, None)?;
        if !user["attributes"].is_object() {
            user["attributes"] = json!({});
        }
        if values.is_empty() {
            user["attributes"].as_object_mut().map(|a| a.remove(name));
        } else {
            user["attributes"][name] = json!(values);
        }
        self.change(Verb::Put, &path, Some(&user)).map(drop)
    }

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
        struct Mapper {
            protocol_mapper: String,
        }
        let client = self.client(client_id)?;
        let path = format!("clients/{client}/protocol-mappers/models");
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

    /// The internal id of a client, from its client id.
    fn client(&mut self, client_id: &str) -> Result<String> {
        #[derive(Deserialize)]
        struct Client {
            id: String,
            client_id: String,
        }
        self.get::<Vec<Client>>(&format!("clients?clientId={client_id}"))?
            .into_iter()
            .find(|c| c.client_id == client_id)
            .map(|c| c.id)
            .ok_or_else(|| format!("issuerd: no client {client_id} in realm {}", self.config.realm).into())
    }

    fn get<T: DeserializeOwned>(&mut self, path: &str) -> Result<T> {
        let response = self.send(Verb::Get, path, None)?;
        http::json(&format!("issuerd {path}"), response)
    }

    fn put(&mut self, path: &str, body: &Value) -> Result<()> {
        self.change(Verb::Put, path, Some(body)).map(drop).map_err(|refusal| match refusal {
            Refusal::Failed(error) => error,
            other => format!("issuerd {path}: {other:?}").into(),
        })
    }

    fn post(&mut self, path: &str, body: &Value) -> Result<()> {
        self.change(Verb::Post, path, Some(body)).map(drop).map_err(|refusal| match refusal {
            Refusal::Failed(error) => error,
            other => format!("issuerd {path}: {other:?}").into(),
        })
    }

    /// A write to the admin API, its refusal told apart from a failure. Returns the response body.
    fn change(&mut self, verb: Verb, path: &str, body: Option<&Value>) -> Change<Value> {
        let mut response = self.send(verb, path, body)?;
        let status = response.status().as_u16();
        let text = response.body_mut().read_to_string().unwrap_or_default();
        match status {
            200..=299 => Ok(serde_json::from_str(&text).unwrap_or(Value::Null)),
            404 => Err(Refusal::NotFound),
            409 => Err(Refusal::Conflict),
            400 | 422 => Err(Refusal::Invalid(provider_message(&text))),
            _ => Err(Refusal::Failed(format!("issuerd {path}: {status} {text}").into())),
        }
    }

    /// A request to the realm's admin API.
    fn send(&mut self, verb: Verb, path: &str, body: Option<&Value>) -> Result<Response<ureq::Body>> {
        let url = format!("{}/admin/realms/{}/{path}", self.config.url, self.config.realm);
        let mut response = self.fetch(verb, &url, body)?;
        if response.status() == 401 {
            // Token revoked or expired early: sign in again once.
            self.token = None;
            response = self.fetch(verb, &url, body)?;
        }
        Ok(response)
    }

    fn fetch(&mut self, verb: Verb, url: &str, body: Option<&Value>) -> Result<Response<ureq::Body>> {
        let authorization = format!("Bearer {}", self.access_token()?);
        let response = match verb {
            Verb::Get => self.agent.get(url).header("authorization", authorization).call(),
            Verb::Delete => self.agent.delete(url).header("authorization", authorization).call(),
            Verb::Post | Verb::Put => {
                let request = match verb {
                    Verb::Post => self.agent.post(url),
                    _ => self.agent.put(url),
                }
                .header("authorization", authorization);
                match body {
                    Some(body) => request.send_json(body),
                    None => request.send_empty(),
                }
            }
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

/// Names `audience` in the client's access tokens, and only there: an ID token is for the client.
fn audience_mapper(audience: &str) -> Value {
    let config = json!({
        "included.client.audience": audience,
        "access.token.claim": "true",
        "id.token.claim": "false",
        "userinfo.token.claim": "false",
    });
    json!({ "name": format!("{audience} audience"), "protocol": "openid-connect", "protocol_mapper": "oidc-audience-mapper", "config": config })
}

/// Whether a mapper adds `audience` to access tokens.
fn adds_audience(mapper: &Value, audience: &str) -> bool {
    mapper["protocol_mapper"] == "oidc-audience-mapper"
        && mapper["config"]["included.client.audience"] == audience
        && mapper["config"]["access.token.claim"] == "true"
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_audience_counts_only_where_access_tokens_carry_it() {
        let wanted = audience_mapper("amana-web");
        assert!(adds_audience(&wanted, "amana-web"));
        assert_eq!(wanted["config"]["id.token.claim"], "false");
        assert!(!adds_audience(&wanted, "other"));
        let mut id_only = wanted.clone();
        id_only["config"]["access.token.claim"] = json!("false");
        assert!(!adds_audience(&id_only, "amana-web"));
        let roles = json!({ "protocol_mapper": "oidc-usermodel-realm-role-mapper", "config": {} });
        assert!(!adds_audience(&roles, "amana-web"));
    }

    #[test]
    fn the_providers_message_is_kept() {
        assert_eq!(provider_message(r#"{"errorMessage":"password policy violation"}"#), "password policy violation");
        assert_eq!(provider_message(" plain "), "plain");
    }
}
