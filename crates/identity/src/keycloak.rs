//! Keycloak as the directory (directory.rs): its admin REST API reads the users and groups of a
//! realm, sets up the web app's client and the realm's user profile, and makes the changes an
//! admin asks for.
//!
//! The sync signs in as a client of the realm itself, through its service account, given the
//! `realm-management` roles it needs: no master realm access.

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
#[serde(rename_all = "camelCase")]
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
#[serde(rename_all = "camelCase")]
struct RawGroup {
    id: String,
    name: String,
    /// The children are counted here, and listed apart.
    #[serde(default)]
    sub_group_count: u64,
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

pub struct Keycloak {
    config: ProviderConfig,
    agent: Agent,
    token: Option<(String, Instant)>,
}

impl Keycloak {
    /// Adds the mappers a client's tokens lack: one set up by hand that fills the same claim (or
    /// adds the same audience) counts. Returns the names of those added.
    fn ensure_mappers(&mut self, client_id: &str, mappers: &[Value]) -> Result<Vec<String>> {
        let client = self.client(client_id)?;
        let path = format!("clients/{client}/protocol-mappers/models");
        let present: Vec<Value> = self.get(&path)?;
        let mut added = Vec::new();
        for wanted in mappers {
            if present.iter().any(|mapper| same_mapper(mapper, wanted)) {
                continue;
            }
            let name = wanted["name"].as_str().unwrap_or_default().to_owned();
            match self.change(Verb::Post, &path, Some(wanted)) {
                Ok(_) => added.push(name),
                // Changed by hand since the sync added it: kept as it is, and said once per start.
                Err(Refusal::Conflict) => {
                    eprintln!(
                        "! identity provider: mapper \"{name}\" of {client_id} was changed by hand: kept as it is"
                    );
                }
                Err(refusal) => failure::<()>(&path, Err(refusal))?,
            }
        }
        Ok(added)
    }
    pub fn new(config: ProviderConfig) -> Self {
        Self { config, agent: http::agent(), token: None }
    }
}

impl DirectoryProvider for Keycloak {
    fn directory(&mut self) -> Result<Directory> {
        let mut groups = Vec::new();
        let top = self.all::<RawGroup>("groups")?;
        self.flatten(top, &mut groups)?;
        let mut membership: HashMap<String, Vec<String>> = HashMap::new();
        for group in &groups {
            for member in self.all::<Member>(&format!("groups/{}/members?briefRepresentation=true", group.id))? {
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
        let added = self.ensure_mappers(client_id, &token_claims(client_id))?;
        let client = self.client(client_id)?;
        // A client scope of the realm may fill the same claim another way, which this client's
        // mapper would not override: said, for an admin to settle.
        #[derive(Deserialize)]
        struct Scope {
            id: String,
            name: String,
        }
        for scope in self.get::<Vec<Scope>>(&format!("clients/{client}/default-client-scopes"))? {
            let mappers: Vec<Value> = self.get(&format!("client-scopes/{}/protocol-mappers/models", scope.id))?;
            if mappers.iter().any(other_groups) {
                eprintln!(
                    "! identity provider: client scope \"{}\" also fills groups in {client_id} tokens: Amana needs the group names alone there",
                    scope.name
                );
            }
        }
        Ok(added)
    }

    fn ensure_audience(&mut self, client_id: &str, audience: &str) -> Result<Vec<String>> {
        // In access tokens only: an ID token is for the client itself.
        let config = json!({
            "included.client.audience": audience,
            "access.token.claim": "true",
            "id.token.claim": "false",
            "userinfo.token.claim": "false",
            "introspection.token.claim": "true",
        });
        let wanted = json!({
            "name": format!("{audience} audience"),
            "protocol": "openid-connect",
            "protocolMapper": "oidc-audience-mapper",
            "config": config,
        });
        // Every mapper of this audience is kept out of ID tokens, duplicates included.
        let client = self.client(client_id)?;
        let path = format!("clients/{client}/protocol-mappers/models");
        let present: Vec<Value> = self.get(&path)?;
        let mut changed = Vec::new();
        for mapper in present.iter().filter(|m| {
            m["protocolMapper"] == "oidc-audience-mapper" && m["config"]["included.client.audience"] == audience
        }) {
            if let Some(fixed) = for_access_tokens_only(mapper) {
                let id = mapper["id"].as_str().unwrap_or_default();
                let id = segment(id).map_err(|_| format!("keycloak: an odd mapper id: {id}"))?;
                let mapper = format!("{path}/{id}");
                failure(&mapper, self.change(Verb::Put, &mapper, Some(&fixed)).map(drop))?;
                changed.push(format!("{audience} audience kept out of ID tokens"));
            }
        }
        changed.extend(self.ensure_mappers(client_id, &[wanted])?);
        Ok(changed)
    }

    fn takes_passwords(&mut self, client_id: &str) -> Result<bool> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Grants {
            #[serde(default)]
            direct_access_grants_enabled: bool,
        }
        let client = self.client(client_id)?;
        Ok(self.get::<Grants>(&format!("clients/{client}"))?.direct_access_grants_enabled)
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
                failure("client-scopes", self.change(Verb::Post, "client-scopes", Some(&mail_scope(name))))?;
            }
        }
        realm = self.get("client-scopes")?;
        let mut added = Vec::new();
        for name in missing {
            let scope = realm
                .iter()
                .find(|s| s.name == name)
                .ok_or_else(|| format!("keycloak client-scopes: {name} created, but not listed"))?;
            let path = format!("clients/{client}/default-client-scopes/{}", scope.id);
            failure(&path, self.change(Verb::Put, &path, None))?;
            added.push(name.to_owned());
        }
        Ok(added)
    }

    fn ensure_user_attributes(&mut self) -> Result<Vec<String>> {
        let mut profile: Value = self.get("users/profile")?;
        let missing = missing_attributes(&profile);
        if missing.is_empty() {
            return Ok(missing);
        }
        let attributes = profile["attributes"].as_array_mut().ok_or("keycloak users/profile: no attributes")?;
        for name in &missing {
            attributes.push(declared_attribute(name));
        }
        failure("users/profile", self.change(Verb::Put, "users/profile", Some(&profile)))?;
        Ok(missing)
    }
}

impl DirectoryAdmin for Keycloak {
    fn create_user(&mut self, user: &NewUser) -> Change<String> {
        let body = json!({
            "username": user.username,
            "email": user.email,
            // The address is the mail server's own: nothing to verify.
            "emailVerified": true,
            "firstName": user.first_name,
            "lastName": user.last_name,
            "enabled": true,
        });
        let id = self.create("users", &body)?;
        if let Err(refusal) = self.reset_password(&id, &user.password) {
            // No half-made account left behind: one without a password nobody can use.
            if let Err(error) = self.change(Verb::Delete, &format!("users/{id}"), None) {
                eprintln!("keycloak: user {id} left without a password: {error:?}");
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
            json!({ "firstName": user["firstName"].as_str().unwrap_or_default(), "lastName": user["lastName"].as_str().unwrap_or_default(), "photo": user["attributes"]["amana_photo"][0] }),
        )
    }

    fn set_profile(&mut self, user_id: &str, first: &str, last: &str, photo: Option<&str>) -> Change {
        let path = format!("users/{}", segment(user_id)?);
        let mut user = self.change(Verb::Get, &path, None)?;
        user["firstName"] = json!(first);
        user["lastName"] = json!(last);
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
        // Sent back whole, as read: a partial user could lose what the user profile holds.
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
        self.create("groups", &json!({ "name": name }))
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

/// Keycloak's explanation from an error body: `errorMessage` from most of the admin API,
/// `error_description` from a password policy; the body itself otherwise.
fn provider_message(text: &str) -> String {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| v["errorMessage"].as_str().or_else(|| v["error_description"].as_str()).map(str::to_owned))
        .unwrap_or_else(|| text.trim().to_owned())
}

/// The id Keycloak gives a created user or group: the last segment of the `Location` it answers
/// with, its body being empty.
fn created_id(location: Option<&str>) -> Option<String> {
    let id = location?.trim_end_matches('/').rsplit('/').next()?;
    segment(id).ok().map(str::to_owned)
}

impl Keycloak {
    /// Groups and their subgroups, as one list.
    fn flatten(&mut self, groups: Vec<RawGroup>, into: &mut Vec<DirectoryGroup>) -> Result<()> {
        for group in groups {
            let children = if group.sub_group_count > 0 {
                self.all(&format!("groups/{}/children", group.id))?
            } else {
                Vec::new()
            };
            into.push(DirectoryGroup { id: group.id, name: group.name });
            self.flatten(children, into)?;
        }
        Ok(())
    }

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

    /// The internal id of a client, from its client id.
    fn client(&mut self, client_id: &str) -> Result<String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Client {
            id: String,
            client_id: String,
        }
        let query: String = client_id.bytes().map(|b| format!("%{b:02X}")).collect();
        self.get::<Vec<Client>>(&format!("clients?clientId={query}"))?
            .into_iter()
            .find(|c| c.client_id == client_id)
            .map(|c| c.id)
            .ok_or_else(|| format!("keycloak: no client {client_id} in realm {}", self.config.realm).into())
    }

    /// Every item of a paginated collection.
    fn all<T: DeserializeOwned>(&mut self, path: &str) -> Result<Vec<T>> {
        let mut items = Vec::new();
        for first in (0..).step_by(PAGE) {
            let separator = if path.contains('?') { '&' } else { '?' };
            let page: Vec<T> = self.get(&format!("{path}{separator}first={first}&max={PAGE}"))?;
            let last = page.len() < PAGE;
            items.extend(page);
            if last {
                break;
            }
        }
        Ok(items)
    }

    fn get<T: DeserializeOwned>(&mut self, path: &str) -> Result<T> {
        let response = self.send(Verb::Get, path, None)?;
        http::json(&format!("keycloak {path}"), response)
    }

    /// Creates a user or a group; returns its id.
    fn create(&mut self, path: &str, body: &Value) -> Change<String> {
        let response = self.send(Verb::Post, path, Some(body))?;
        let location = response.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_owned);
        refusal(path, response)?;
        created_id(location.as_deref())
            .ok_or_else(|| Refusal::Failed(format!("keycloak {path}: created, but no id returned").into()))
    }

    /// A call to the admin API, its refusal told apart from a failure. Returns the response body.
    fn change(&mut self, verb: Verb, path: &str, body: Option<&Value>) -> Change<Value> {
        let response = self.send(verb, path, body)?;
        refusal(path, response)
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
        response.map_err(http::unreachable("keycloak", url))
    }

    /// The service account's token, from the realm's own token endpoint.
    fn access_token(&mut self) -> Result<String> {
        if let Some((token, expires_at)) = &self.token
            && Instant::now() < *expires_at
        {
            return Ok(token.clone());
        }
        let url = format!("{}/realms/{}/protocol/openid-connect/token", self.config.url, self.config.realm);
        let response = self
            .agent
            .post(&url)
            .send_form([
                ("grant_type", "client_credentials"),
                ("client_id", &self.config.client_id),
                ("client_secret", &self.config.client_secret),
            ])
            .map_err(http::unreachable("keycloak", &url))?;
        let token: TokenResponse = http::json("keycloak sign-in", response)?;
        // Renew a little before expiry.
        let lifetime = Duration::from_secs(token.expires_in.unwrap_or(60).saturating_sub(15));
        self.token = Some((token.access_token.clone(), Instant::now() + lifetime));
        Ok(token.access_token)
    }
}

/// The body of a successful response, or the refusal its status means.
fn refusal(path: &str, mut response: Response<ureq::Body>) -> Change<Value> {
    let status = response.status().as_u16();
    let text = response.body_mut().read_to_string().unwrap_or_default();
    match status {
        200..=299 => Ok(serde_json::from_str(&text).unwrap_or(Value::Null)),
        404 => Err(Refusal::NotFound),
        // A new person's address may be another's while their username is free: said apart, in
        // Keycloak's words, rather than as a taken username.
        409 if provider_message(&text).to_lowercase().contains("email") => {
            Err(Refusal::Invalid(provider_message(&text)))
        }
        409 => Err(Refusal::Conflict),
        400 | 422 => Err(Refusal::Invalid(provider_message(&text))),
        _ => Err(Refusal::Failed(format!("keycloak {path}: {status} {text}").into())),
    }
}

/// A refusal where none is expected, as an error.
fn failure<T>(path: &str, change: Change<T>) -> Result<T> {
    change.map_err(|refusal| match refusal {
        Refusal::Failed(error) => error,
        other => format!("keycloak {path}: {other:?}").into(),
    })
}

/// The mappers behind the claims Amana's tokens carry on top of the standard ones.
fn token_claims(client_id: &str) -> [Value; 3] {
    [
        // aud: Keycloak leaves the client out of its own access tokens' audience, which the mail
        // server and the backend check.
        mapper("amana audience", "oidc-audience-mapper", json!({ "included.client.audience": client_id })),
        // realm_access.roles: amana-admin administers the organization. The realm's "roles" scope
        // puts them in the access token, not in userinfo, where the web app reads them.
        mapper(
            "amana realm roles",
            "oidc-usermodel-realm-role-mapper",
            json!({ "claim.name": "realm_access.roles", "multivalued": "true", "jsonType.label": "String" }),
        ),
        // groups: the user's groups by name, which are also their shared mailboxes.
        mapper("amana groups", "oidc-group-membership-mapper", json!({ "claim.name": "groups", "full.path": "false" })),
    ]
}

/// In every token the web app and the mail server read.
fn mapper(name: &str, kind: &str, mut config: Value) -> Value {
    for token in ["access.token.claim", "id.token.claim", "userinfo.token.claim", "introspection.token.claim"] {
        config[token] = json!("true");
    }
    json!({ "name": name, "protocol": "openid-connect", "protocolMapper": kind, "config": config })
}

/// A mapper set up by hand counts when it is of the same type and fills the same claim (or adds
/// the same audience): its other settings are kept as they are.
fn same_mapper(present: &Value, wanted: &Value) -> bool {
    present["protocolMapper"] == wanted["protocolMapper"]
        && ["claim.name", "included.client.audience"]
            .iter()
            .all(|key| wanted["config"][key].is_null() || present["config"][key] == wanted["config"][key])
        // An audience only counts where tokens carry it.
        && (wanted["protocolMapper"] != "oidc-audience-mapper"
            || present["config"]["access.token.claim"] == "true")
}

/// A mapper that fills the `groups` claim with something else than the group names alone, which
/// shared mailboxes are matched on.
fn other_groups(mapper: &Value) -> bool {
    let config = &mapper["config"];
    config["claim.name"] == "groups"
        && !(mapper["protocolMapper"] == "oidc-group-membership-mapper" && config["full.path"] == "false")
}

/// Amana's attributes the realm's user profile would drop: Keycloak 24 and later keep only the
/// attributes it declares, unless it keeps the others too.
fn missing_attributes(profile: &Value) -> Vec<String> {
    let keeps_others = matches!(profile["unmanagedAttributePolicy"].as_str(), Some("ENABLED" | "ADMIN_EDIT"));
    if keeps_others {
        return Vec::new();
    }
    let declared = |name: &str| {
        profile["attributes"].as_array().is_some_and(|list| list.iter().any(|a| a["name"].as_str() == Some(name)))
    };
    [DELEGATES_ATTRIBUTE, DEPARTURE_ATTRIBUTE, "amana_photo"]
        .into_iter()
        .filter(|name| !declared(name))
        .map(str::to_owned)
        .collect()
}

/// Seen and changed by admins only: people do not set who opens their mailbox, nor when they leave.
fn declared_attribute(name: &str) -> Value {
    json!({
        "name": name,
        "displayName": name,
        "multivalued": name == DELEGATES_ATTRIBUTE,
        "permissions": { "view": ["admin"], "edit": ["admin"] },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_providers_message_is_kept() {
        assert_eq!(
            provider_message(r#"{"errorMessage":"User exists with same username"}"#),
            "User exists with same username"
        );
        assert_eq!(
            provider_message(
                r#"{"error":"invalidPasswordMinLengthMessage","error_description":"Invalid password: minimum length 8."}"#
            ),
            "Invalid password: minimum length 8."
        );
        assert_eq!(provider_message(" plain "), "plain");
    }

    #[test]
    fn a_created_id_is_read_from_the_location() {
        let location = "http://keycloak:8080/admin/realms/amana/users/4a364c53-9eb3-4c83-b7a3-ed2c689ef1a9";
        assert_eq!(created_id(Some(location)).as_deref(), Some("4a364c53-9eb3-4c83-b7a3-ed2c689ef1a9"));
        assert_eq!(created_id(Some("http://keycloak:8080/x/..")), None);
        assert_eq!(created_id(None), None);
    }

    #[test]
    fn users_and_groups_are_read_as_keycloak_writes_them() {
        let user: RawUser = serde_json::from_value(json!({
            "id": "u1", "username": "camille", "firstName": "Camille", "lastName": "Laurent", "enabled": true,
            "attributes": { "amana_delegates": ["u2|2026-12-31"] }, "createdTimestamp": 1
        }))
        .unwrap();
        assert_eq!((user.first_name.as_deref(), user.last_name.as_deref()), (Some("Camille"), Some("Laurent")));
        assert_eq!(decode_attributes(user.attributes.as_ref()).0[0].to, "u2");
        let group: RawGroup =
            serde_json::from_value(json!({ "id": "g1", "name": "support", "path": "/support", "subGroupCount": 2 }))
                .unwrap();
        assert_eq!(group.sub_group_count, 2);
    }

    #[test]
    fn a_mapper_set_up_by_hand_counts_when_it_fills_the_same_claim() {
        let [audience, roles, _] = token_claims("amana-web");
        let by_hand = |kind: &str, config: Value| json!({ "protocolMapper": kind, "config": config });
        let audience_by_hand = |audience: &str, access: &str| {
            by_hand(
                "oidc-audience-mapper",
                json!({ "included.client.audience": audience, "access.token.claim": access }),
            )
        };
        assert!(same_mapper(&audience_by_hand("amana-web", "true"), &audience));
        assert!(!same_mapper(&audience_by_hand("other", "true"), &audience));
        // Left out of access tokens, it adds nothing the mail server and the API would see.
        assert!(!same_mapper(&audience_by_hand("amana-web", "false"), &audience));
        assert!(same_mapper(
            &by_hand("oidc-usermodel-realm-role-mapper", json!({ "claim.name": "realm_access.roles" })),
            &roles
        ));
        assert!(!same_mapper(&by_hand("oidc-usermodel-realm-role-mapper", json!({ "claim.name": "roles" })), &roles));
        assert!(!same_mapper(
            &by_hand("oidc-group-membership-mapper", json!({ "claim.name": "realm_access.roles" })),
            &roles
        ));
    }

    #[test]
    fn a_groups_claim_from_elsewhere_counts_unless_it_gives_the_names_alone() {
        let groups = |kind: &str, full_path: &str| json!({ "protocolMapper": kind, "config": { "claim.name": "groups", "full.path": full_path } });
        assert!(!other_groups(&groups("oidc-group-membership-mapper", "false")));
        assert!(other_groups(&groups("oidc-group-membership-mapper", "true")));
        assert!(other_groups(&groups("oidc-usermodel-realm-role-mapper", "false")));
        assert!(!other_groups(
            &json!({ "protocolMapper": "oidc-group-membership-mapper", "config": { "claim.name": "teams" } })
        ));
    }

    #[test]
    fn a_clash_on_the_address_is_told_apart_from_a_taken_username() {
        let response = |status: u16, body: &str| {
            ureq::http::Response::builder().status(status).body(ureq::Body::builder().data(body.to_owned())).unwrap()
        };
        let email = r#"{"errorMessage":"User exists with same email"}"#;
        assert!(
            matches!(refusal("users", response(409, email)), Err(Refusal::Invalid(m)) if m == "User exists with same email")
        );
        let username = r#"{"errorMessage":"User exists with same username"}"#;
        assert!(matches!(refusal("users", response(409, username)), Err(Refusal::Conflict)));
    }

    #[test]
    fn the_user_profile_must_keep_amanas_attributes() {
        let declared = json!({ "attributes": [{ "name": "username" }, { "name": "amana_departure" }] });
        assert_eq!(missing_attributes(&declared), ["amana_delegates", "amana_photo"]);
        for policy in ["ENABLED", "ADMIN_EDIT"] {
            let kept = json!({ "attributes": [{ "name": "username" }], "unmanagedAttributePolicy": policy });
            assert!(missing_attributes(&kept).is_empty(), "{policy}");
        }
        let view_only = json!({ "attributes": [], "unmanagedAttributePolicy": "ADMIN_VIEW" });
        assert_eq!(missing_attributes(&view_only), ["amana_delegates", "amana_departure", "amana_photo"]);
    }
}
