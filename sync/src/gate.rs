//! Who may use the API, and what every signed-in person may read, answered without waiting for the
//! routes that change the organization: tokens checked here, whether the person is still enabled
//! asked of the identity provider for them alone, and the lists read from a copy of the directory.
//!
//! The copy is read again once it is `MAX_AGE` old, once a change made through the API is
//! answered, and when it does not have the person asking: no one waits on the whole directory being
//! read from the provider for each request, which Timu makes for every one of its own.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::http::Method;
use serde_json::json;

use crate::api::{Reply, delegates_json, not_allowed, provider_failed};
use crate::auth::{Claims, Rejection, Verifier};
use crate::directory::{Directory, DirectoryProvider, Refusal};
use crate::http::Result;
use crate::plan::mailbox_name;

/// How long the copy of the directory answers before it is read again.
const MAX_AGE: Duration = Duration::from_secs(10);
/// A copy younger than this is not read again for someone it does not have: a new person waits
/// that long at most, and a run of unknown people cannot read the directory for each.
const MIN_AGE: Duration = Duration::from_secs(1);

/// The connection to the identity provider, shared by the gate and the routes that change things.
pub type Provider = Arc<Mutex<Box<dyn DirectoryProvider>>>;

pub struct Gate {
    verifier: Verifier,
    provider: Provider,
    /// Mail domain: a group's shared mailbox is `name@domain`.
    domain: String,
    copy: Mutex<Option<Copy>>,
}

struct Copy {
    directory: Arc<Directory>,
    read: Instant,
}

impl Gate {
    pub fn new(verifier: Verifier, provider: Provider, domain: String) -> Self {
        Self { verifier, provider, domain, copy: Mutex::new(None) }
    }

    pub fn verifier(&self) -> &Verifier {
        &self.verifier
    }

    /// The routes every signed-in person reads, answered here; `None` for any other.
    pub fn answer(&self, method: &Method, path: &str, authorization: Option<&str>, now: u64) -> Option<Reply> {
        let route = path.trim_end_matches('/');
        if route != "/api/me" && route != "/api/directory" {
            return None;
        }
        if *method != Method::GET {
            return Some(not_allowed(&[Method::GET]));
        }
        let claims = match self.signed_in(authorization, now) {
            Ok(claims) => claims,
            Err(denied) => return Some(denied),
        };
        Some(if route == "/api/me" { self.me(&claims) } else { self.organization() })
    }

    /// A valid token, without asking whether its holder is still enabled: for the routes that read
    /// nothing of the person's, called many times a page (a message's images).
    pub fn token(&self, authorization: Option<&str>, now: u64) -> std::result::Result<Claims, Reply> {
        let token = authorization
            .and_then(|value| value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer ")))
            .ok_or((401, json!({ "error": "a bearer token is required" })))?;
        self.verifier.verify(token.trim(), now).map_err(|rejection| match rejection {
            Rejection::Invalid(reason) => (401, json!({ "error": format!("token refused: {reason}") })),
            Rejection::Unavailable(error) => {
                eprintln!("api: signing keys: {error}");
                (503, json!({ "error": "the identity provider's keys could not be read" }))
            }
        })
    }

    /// A valid token whose holder the identity provider has enabled, asked now: a person disabled
    /// is refused at once, whatever the copy of the directory says.
    pub fn signed_in(&self, authorization: Option<&str>, now: u64) -> std::result::Result<Claims, Reply> {
        let claims = self.token(authorization, now)?;
        match self.provider().enabled(&claims.subject) {
            Ok(true) => Ok(claims),
            Ok(false) | Err(Refusal::NotFound) => {
                Err((403, json!({ "error": "this account is disabled", "reason": "disabled" })))
            }
            Err(Refusal::Failed(error)) => Err(provider_failed(error)),
            Err(other) => Err(provider_failed(format!("{other:?}").into())),
        }
    }

    /// The copy of the directory, read again if it is too old.
    pub fn directory(&self) -> Result<Arc<Directory>> {
        self.directory_having(None)
    }

    /// Forgets the copy: the next reader reads the directory again.
    pub fn forget(&self) {
        *self.copy() = None;
    }

    /// The copy, read again if it is too old, or if it does not have `person` and is not new.
    fn directory_having(&self, person: Option<&str>) -> Result<Arc<Directory>> {
        if let Some(copy) = &*self.copy() {
            let age = copy.read.elapsed();
            let missing = person.is_some_and(|id| !copy.directory.users.iter().any(|u| u.id == id));
            if age < MAX_AGE && !(missing && age >= MIN_AGE) {
                return Ok(copy.directory.clone());
            }
        }
        let directory = Arc::new(self.provider().directory()?);
        *self.copy() = Some(Copy { directory: directory.clone(), read: Instant::now() });
        Ok(directory)
    }

    fn me(&self, claims: &Claims) -> Reply {
        let directory = match self.directory_having(Some(&claims.subject)) {
            Ok(directory) => directory,
            Err(error) => return provider_failed(error),
        };
        let Some(me) = directory.users.iter().find(|u| u.id == claims.subject) else {
            return (404, json!({ "error": "you are not in the directory" }));
        };
        let mut colleagues: Vec<_> = directory.users.iter().filter(|u| u.enabled && u.id != me.id).collect();
        colleagues.sort_by(|a, b| a.username.cmp(&b.username));
        (
            200,
            json!({
                "id": me.id,
                // Who is signed in, for the apps that read no mailbox (Timu alone): their address
                // is the one the directory gives them, mail or not.
                "username": me.username,
                "email": mailbox_name(&me.username).map(|local| format!("{local}@{}", self.domain)),
                "firstName": me.first_name,
                "lastName": me.last_name,
                // Administers the organization: Timu lets them manage every channel.
                "admin": claims.roles.iter().any(|role| role == crate::api::ADMIN_ROLE),
                "colleagues": colleagues.iter().map(|u| json!({
                    "id": u.id,
                    "username": u.username,
                    "firstName": u.first_name,
                    "lastName": u.last_name,
                    "hasPhoto": u.has_photo,
                })).collect::<Vec<_>>(),
                "delegates": delegates_json(&me.delegates),
                // The organization's groups and who of the enabled people is in each: Timu names them with @.
                "groups": directory.groups.iter().map(|g| json!({
                    "id": g.id,
                    "name": g.name,
                    "members": directory
                        .users
                        .iter()
                        .filter(|u| u.enabled && u.group_ids.contains(&g.id))
                        .map(|u| u.id.as_str())
                        .collect::<Vec<_>>(),
                })).collect::<Vec<_>>(),
            }),
        )
    }

    /// Who everyone may write to: the people still here and the groups' shared mailboxes, each with its
    /// address, sorted by name. Nothing else of the directory (no roles, delegates or departures).
    fn organization(&self) -> Reply {
        let directory = match self.directory() {
            Ok(directory) => directory,
            Err(error) => return provider_failed(error),
        };
        let domain = &self.domain;
        let address = |name: &str| mailbox_name(name).map(|local| format!("{local}@{domain}"));
        let entry = |id: &str, name: String, email: String| json!({ "id": id, "name": name, "email": email });
        let mut people: Vec<serde_json::Value> = directory
            .users
            .iter()
            .filter(|u| u.enabled)
            .filter_map(|u| {
                let name = [u.first_name.as_deref(), u.last_name.as_deref()].into_iter().flatten().collect::<Vec<_>>();
                let name = if name.is_empty() { u.username.clone() } else { name.join(" ") };
                Some(entry(&u.id, name, address(&u.username)?))
            })
            .collect();
        let mut groups: Vec<serde_json::Value> =
            directory.groups.iter().filter_map(|g| Some(entry(&g.id, g.name.clone(), address(&g.name)?))).collect();
        let by_name = |a: &serde_json::Value, b: &serde_json::Value| a["name"].as_str().cmp(&b["name"].as_str());
        people.sort_by(by_name);
        groups.sort_by(by_name);
        (200, json!({ "people": people, "groups": groups }))
    }

    fn provider(&self) -> MutexGuard<'_, Box<dyn DirectoryProvider>> {
        self.provider.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn copy(&self) -> MutexGuard<'_, Option<Copy>> {
        self.copy.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
