//! Amana's backend API, for the web app. Admin routes check the person's access token and the admin
//! role, then act with this service's own rights on the identity provider: a person's token never
//! reaches the provider's admin API. The mail server's JMAP, under /jmap, is relayed as it came,
//! with the person's own token (relay.rs): this service reads no message.
//!
//!   GET    /api/health                               no token needed
//!   GET    /api/instance                             where to sign in { issuer, clientId, signIn?, publicUrl?, modules, timuUrl?, name?, logoUrl? }, no token needed
//!   …      /api/auth/…                               signing in through this service, when offered (crates/sessions):
//!                                                    every route below then also takes a session
//!   PUT    /api/admin/settings                       the instance's settings { name, logoUrl }, empty or null for none
//!   GET    /api/admin/directory                      the organization's people and groups
//!   POST   /api/admin/users                          adds a person { username, firstName?, lastName?, password }
//!   PATCH  /api/admin/users/{id}                     { enabled }
//!   POST   /api/admin/users/{id}/password            sets a temporary password { password }
//!   POST   /api/admin/groups                         adds a group, and so a shared mailbox { name }
//!   DELETE /api/admin/groups/{id}                    removes it; the mail server keeps its mailbox
//!   PUT    /api/admin/storage/{id}                   a user's or group's mailbox storage limit { limit }
//!   PUT    /api/admin/aliases/{id}                   the other addresses of their mailbox { aliases }
//!   GET    /api/admin/domains                        the mail domains, with the DNS records each needs
//!   GET    /api/admin/domains/{id}/check             whether those records are published
//!   POST   /api/admin/domains                        adds a domain, for aliases { name }
//!   DELETE /api/admin/domains/{id}                   removes one nothing uses
//!   PUT    /api/admin/users/{id}/delegates           who may open their mailbox { delegates: [{ id, until? }] }
//!   PUT    /api/admin/users/{id}/departure           they leave { purgeOn, successor?, autoReply? }
//!   DELETE /api/admin/users/{id}/departure           they stay after all, before the purge
//!   PUT    /api/admin/groups/{id}/members/{user}     adds a member
//!   DELETE /api/admin/groups/{id}/members/{user}     removes one
//!
//!   GET    /api/me/profile                           read the signed-in person’s profile
//!   PUT    /api/me/profile                           replace their names and thumbnail
//!   GET    /api/profiles/{id}                        read an enabled colleague’s profile
//!   GET    /api/me                                   the person (username, email, names), colleagues and delegates
//!   GET    /api/directory                            the organization's people and shared mailboxes, with their address
//!   PUT    /api/me/delegates                         who may open their own mailbox
//!   GET    /api/image?url=…                          a remote image of a message, fetched here (outbound.rs)
//!   POST   /api/unsubscribe                          one-click unsubscribing (RFC 8058), made here { url }
//!   GET    /api/calendar/occurrences?from&to&zone    the calendar's occurrences of a period, computed here (calendar.rs)
//!   GET    /api/calendar/search?text&zone            the events matching, each at its first occurrence
//!   POST   /api/calendar/events                      a new event; PATCH, DELETE /api/calendar/events/{account}/{id}
//!   POST   /api/calendar/events/{account}/{id}/answer   the person's answer to an invitation (calendar.rs)
//!
//! Without a mail server, the routes about mailboxes (delegates, departures, storage, aliases,
//! domains), the calendar, remote images, unsubscribing and /jmap are not served: 404.
//!
//! The /api/me and /api/directory routes need a valid token only. Every admin route needs the admin role. A change wakes the sync, so the mail server follows at
//! once: a new person has a mailbox, a new member opens the group's.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::mpsc::Sender;
use std::thread;

use axum::Router;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::auth::{Claims, Verifier};
use crate::departure::DepartureLock;
use crate::directory::{Delegation, Departure, Directory, DirectoryProvider, NewUser, Refusal, is_date};
use crate::dns::{DnsRecord, Published, Resolver, compare, parse_zone};
use crate::gate::{Gate, Provider};
use crate::http::{Result, now};
use crate::outbound::{Outbound, Refused};
use crate::plan::mailbox_name;
use crate::relay::{Relay, relayed};

/// Realm role that administers the organization. Fixed: the web app checks the same name to show
/// the administration, so the two cannot be configured apart.
pub(crate) const ADMIN_ROLE: &str = "amana-admin";

/// Request bodies are small JSON objects.
const MAX_BODY: usize = 64 * 1024;

pub(crate) type Reply = (u16, Value);

/// A mailbox, as the mail server has it: storage in bytes (no limit when none is set), and the
/// local parts of its other addresses.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Mailbox {
    pub used: u64,
    pub limit: Option<u64>,
    pub aliases: Vec<String>,
}

/// How a change to a mailbox went.
#[derive(Debug, PartialEq)]
pub enum MailboxChange {
    Done,
    /// No mailbox follows that directory entry yet.
    NoMailbox,
    /// One of the addresses is already another mailbox's.
    Taken,
}

/// A mail domain and the zone file the mail server writes for it.
#[derive(Debug, Clone)]
pub struct MailDomain {
    pub id: String,
    pub name: String,
    pub zone: String,
}

/// How removing a domain went.
#[derive(Debug, PartialEq)]
pub enum DomainRemoval {
    Done,
    NotFound,
    /// A mailbox or an alias is on it.
    InUse,
}

/// What the backend asks of the mail server.
pub trait MailServer: Send {
    /// Whether an address is given out, kept mailboxes of deleted groups included.
    fn in_use(&mut self, local_part: &str) -> Result<bool>;
    /// The mailboxes that follow a directory entry, by its id.
    fn mailboxes(&mut self) -> Result<HashMap<String, Mailbox>>;
    /// Sets or lifts the limit of the mailbox following a directory entry; false when none does.
    fn set_limit(&mut self, directory_id: &str, limit: Option<u64>) -> Result<bool>;
    /// Replaces the other addresses of the mailbox following a directory entry, as local@domain.
    fn set_aliases(&mut self, directory_id: &str, aliases: &[String]) -> Result<MailboxChange>;
    fn domains(&mut self) -> Result<Vec<MailDomain>>;
    /// Adds a domain; returns its id, none when it is there already.
    fn create_domain(&mut self, name: &str) -> Result<Option<String>>;
    fn delete_domain(&mut self, id: &str) -> Result<DomainRemoval>;
    /// Turns the automatic reply of the mailbox following a directory entry on (with this text),
    /// or off; false when no mailbox follows it.
    fn set_auto_reply(&mut self, directory_id: &str, text: Option<&str>) -> Result<bool>;
}

pub struct Api {
    departures: DepartureLock,
    /// Tokens, whether their holder is enabled, and what every signed-in person reads.
    gate: Arc<Gate>,
    /// The identity provider, for the changes the admin routes make; shared with the gate.
    provider: Provider,
    /// Mail domain: a group's shared mailbox is `name@domain`.
    domain: String,
    /// Wakes the sync after a change.
    wake: Option<Sender<()>>,
    /// The mail server: addresses, storage, domains. None on an instance without mail.
    mail: Option<Box<dyn MailServer>>,
    /// The apps this instance offers, told in /api/instance.
    modules: Vec<&'static str>,
    /// Looks up a domain's published records.
    resolver: Arc<dyn Resolver>,
    /// Makes the requests to other servers a person asks for (outbound.rs).
    outbound: Outbound,
    /// Signing in through this service, when offered (crates/sessions).
    sessions: Option<crate::config::SessionsConfig>,
    /// Timu's address, when the apps reach it elsewhere than under this service's.
    timu_url: Option<String>,
    /// The web app's origin, when it is served elsewhere and calls this service from there.
    web: Option<HeaderValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateUser {
    username: String,
    first_name: Option<String>,
    last_name: Option<String>,
    password: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    #[serde(rename = "firstName")]
    first: String,
    #[serde(rename = "lastName")]
    last: String,
    photo: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateUser {
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateGroup {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateDomain {
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Limit {
    /// Bytes; null lifts the limit.
    limit: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Aliases {
    /// Local parts or whole addresses on the mail domain.
    aliases: Vec<String>,
}

/// More than enough for a person or a team.
const MAX_ALIASES: usize = 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delegates {
    delegates: Vec<DelegateBody>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DelegateBody {
    /// The colleague's user id.
    id: String,
    /// Last day included, YYYY-MM-DD; none for no end.
    until: Option<String>,
}

/// More than enough for an absence; a departure hands over to one or two.
const MAX_DELEGATES: usize = 10;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DepartureBody {
    /// Last day the mail is kept, YYYY-MM-DD.
    purge_on: String,
    /// The colleague who opens the mailbox until then.
    successor: Option<String>,
    /// Sent back to whoever writes to the old address.
    auto_reply: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Password {
    password: String,
}

impl Api {
    pub fn new(
        verifier: Verifier,
        directory: Box<dyn DirectoryProvider>,
        domain: String,
        wake: Option<Sender<()>>,
        mail: Option<Box<dyn MailServer>>,
        resolver: Box<dyn Resolver>,
    ) -> Self {
        let resolver = Arc::from(resolver);
        let outbound = Outbound::new();
        let provider: Provider = Arc::new(std::sync::Mutex::new(directory));
        let gate = Arc::new(Gate::new(verifier, provider.clone(), domain.clone()));
        Self {
            departures: DepartureLock::default(),
            gate,
            provider,
            domain,
            wake,
            mail,
            modules: Vec::new(),
            resolver,
            outbound,
            sessions: None,
            timu_url: None,
            web: None,
        }
    }

    /// Tells the apps which modules this instance offers.
    pub fn offering(mut self, modules: Vec<&'static str>) -> Self {
        self.modules = modules;
        self
    }

    /// Tells the apps where Timu answers, when not under this service's address.
    pub fn timu_at(mut self, url: Option<String>) -> Self {
        self.timu_url = url.map(|url| url.trim_end_matches('/').to_owned());
        self
    }

    /// Lets the web app call the API from its own origin, when it is served elsewhere.
    pub fn called_from(mut self, web: Option<HeaderValue>) -> Self {
        self.web = web;
        self
    }

    /// The mail server, for a route about mailboxes; such routes are not served without one.
    fn mail(&mut self) -> std::result::Result<&mut Box<dyn MailServer>, Reply> {
        self.mail.as_mut().ok_or_else(no_route)
    }

    /// Offers signing in through this service: the apps get sessions, not the provider's tokens.
    pub fn sign_people_in(mut self, sessions: crate::config::SessionsConfig) -> Self {
        self.sessions = Some(sessions);
        self
    }

    /// The identity provider, for one call.
    fn provider(&self) -> std::sync::MutexGuard<'_, Box<dyn DirectoryProvider>> {
        self.provider.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Serves in the background. Connections are handled concurrently; the routes, which call the
    /// identity provider and the mail server with blocking clients, still answer one at a time.
    pub fn listen(mut self, listen: &str, departures: DepartureLock, relay: Option<Relay>) -> Result<()> {
        self.departures = departures;
        // Bound here, so a taken address stops the service at start like before.
        let listener = std::net::TcpListener::bind(listen).map_err(|e| format!("API on {listen}: {e}"))?;
        self.start(listener, relay)?;
        println!("sync: API on http://{listen}");
        Ok(())
    }

    /// Serves on a bound listener, in the background, once ready: a database it cannot bring up to
    /// date fails the start. Should serving fail later, the service stops, to be started again: the
    /// rest of it is of no use without its API.
    fn start(self, listener: std::net::TcpListener, relay: Option<Relay>) -> Result<()> {
        listener.set_nonblocking(true)?;
        // The routes run on blocking threads: the workers only move bytes.
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        let database = std::env::var("AMANA_DATABASE_URL").ok();
        let (listener, app) = runtime.block_on(ready(listener, self, relay, database))?;
        thread::spawn(move || {
            runtime.block_on(async move {
                let served = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await;
                eprintln!("api: stopped serving{}", served.err().map(|e| format!(": {e}")).unwrap_or_default());
                std::process::exit(1);
            });
        });
        Ok(())
    }

    /// Like `respond`, but leaves a domain check's DNS lookups to be made once the API is free for
    /// other requests: they take seconds, and need nothing of it.
    fn handle(&mut self, method: &Method, path: &str, authorization: Option<&str>, body: &[u8], now: u64) -> Answer {
        let segments: Vec<&str> = path.trim_end_matches('/').split('/').skip(1).collect();
        if let (&Method::GET, ["api", "admin", "domains", id, "check"]) = (method, segments.as_slice())
            && self.mail.is_some()
        {
            return match self.admin(authorization, now) {
                Ok(_) => self.check_domain(id),
                Err(denied) => Answer::Done(denied),
            };
        }
        Answer::Done(self.respond(method, path, authorization, body, now))
    }

    fn respond(&mut self, method: &Method, path: &str, authorization: Option<&str>, body: &[u8], now: u64) -> Reply {
        if let Some(reply) = health(method, path) {
            return reply;
        }
        if let Some(reply) = self.gate.answer(method, path, authorization, now) {
            return reply;
        }
        if path.trim_end_matches('/') == "/api/instance" {
            // What an app given only this server's address needs to sign in: the provider, as
            // before, and signing in here (`/api/auth`, version 1), when offered.
            return if *method == Method::GET {
                let mut instance = json!({
                    "issuer": self.gate.verifier().issuer(),
                    "clientId": self.gate.verifier().audience(),
                    "modules": self.modules,
                });
                if let Some(timu) = &self.timu_url {
                    // The apps call Timu there rather than under this service's address.
                    instance["timuUrl"] = json!(timu);
                }
                if let Some(sessions) = &self.sessions {
                    // `password`: the installed apps may sign in on their own screen, at `{path}/password`.
                    let password = sessions.passwords.load(std::sync::atomic::Ordering::Relaxed);
                    instance["signIn"] = json!({ "version": 1, "path": "/api/auth", "password": password });
                    // Where Amana is opened: an app given another address of this service (its
                    // own port, behind the proxy) goes there, where every route and TLS are.
                    instance["publicUrl"] = json!(sessions.public_url);
                }
                (200, instance)
            } else {
                not_allowed(&[Method::GET])
            };
        }
        let segments: Vec<&str> = path.trim_end_matches('/').split('/').skip(1).collect();
        if self.mail.is_none() && about_mailboxes(&segments) {
            return no_route();
        }
        let allowed: &[Method] = match segments.as_slice() {
            ["api", "admin", "directory"] => &[Method::GET],
            ["api", "admin", "users"] => &[Method::POST],
            ["api", "admin", "users", _] => &[Method::PATCH],
            ["api", "admin", "users", _, "password"] => &[Method::POST],
            ["api", "admin", "users", _, "delegates"] => &[Method::PUT],
            ["api", "admin", "users", _, "departure"] => &[Method::PUT, Method::DELETE],
            ["api", "me", "profile"] | ["api", "profiles", _] => {
                let own = segments[1] == "me";
                let allowed: &[Method] = if own { &[Method::GET, Method::PUT] } else { &[Method::GET] };
                if !allowed.contains(method) {
                    return not_allowed(allowed);
                }
                let claims = match self.signed_in(authorization, now) {
                    Ok(c) => c,
                    Err(denied) => return denied,
                };
                if *method == Method::GET {
                    let id = if own { &claims.subject } else { segments[2] };
                    return self.provider().profile(id).map(|p| (200, p)).unwrap_or_else(refused("user"));
                }
                let result = parse(body).and_then(|p: Profile| {
                    use base64::{Engine, engine::general_purpose::STANDARD};
                    let valid_name = |s: &str| s.chars().count() <= 100 && !s.chars().any(char::is_control);
                    if !valid_name(&p.first) || !valid_name(&p.last) {
                        return Err(invalid("invalid name"));
                    }
                    if let Some(photo) = &p.photo {
                        let jpeg = photo.strip_prefix("data:image/jpeg;base64,").and_then(|s| STANDARD.decode(s).ok());
                        if !jpeg.is_some_and(|b| {
                            b.len() <= 32_768 && b.starts_with(&[255, 216, 255]) && b.ends_with(&[255, 217])
                        }) {
                            return Err(invalid("expected a JPEG thumbnail"));
                        }
                    }
                    self.provider()
                        .set_profile(&claims.subject, p.first.trim(), p.last.trim(), p.photo.as_deref())
                        .map(|()| (204, Value::Null))
                        .map_err(refused("user"))
                });
                return self.woken(result.unwrap_or_else(|e| e));
            }
            ["api", "me", "delegates"] => {
                if *method != Method::PUT {
                    return not_allowed(&[Method::PUT]);
                }
                let claims = match self.signed_in(authorization, now) {
                    Ok(claims) => claims,
                    Err(denied) => return denied,
                };
                let reply = parse(body).and_then(|d: Delegates| self.set_delegates(&claims.subject, d.delegates));
                return self.woken(reply.unwrap_or_else(|refusal| refusal));
            }
            ["api", "admin", "storage", _] => &[Method::PUT],
            ["api", "admin", "aliases", _] => &[Method::PUT],
            ["api", "admin", "domains"] => &[Method::GET, Method::POST],
            ["api", "admin", "domains", _] => &[Method::DELETE],
            ["api", "admin", "domains", _, "check"] => &[Method::GET],
            ["api", "admin", "groups"] => &[Method::POST],
            ["api", "admin", "groups", _] => &[Method::DELETE],
            ["api", "admin", "groups", _, "members", _] => &[Method::PUT, Method::DELETE],
            _ => return no_route(),
        };
        if !allowed.contains(method) {
            return not_allowed(allowed);
        }
        let claims = match self.admin(authorization, now) {
            Ok(claims) => claims,
            Err(denied) => return denied,
        };
        let reply = match (method.clone(), segments.as_slice()) {
            (Method::GET, [.., "directory"]) => return self.listing(&claims),
            (Method::POST, [.., "users"]) => parse(body).and_then(|new| self.create_user(new)),
            (Method::PATCH, [.., "users", id]) => parse(body).and_then(|update: UpdateUser| {
                if !update.enabled && *id == claims.subject {
                    return Err((409, json!({ "error": "you cannot disable your own account" })));
                }
                let _guard = self.departures.lock().map_err(mail_failed)?;
                self.provider().set_enabled(id, update.enabled).map_err(refused("user")).map(|()| (204, Value::Null))
            }),
            (Method::PUT, [.., id, "departure"]) => parse(body).and_then(|d: DepartureBody| {
                if *id == claims.subject {
                    return Err((409, json!({ "error": "you cannot plan your own departure", "reason": "self" })));
                }
                self.plan_departure(id, d)
            }),
            (Method::DELETE, [.., id, "departure"]) => self.cancel_departure(id),
            (Method::PUT, [.., id, "delegates"]) => {
                parse(body).and_then(|d: Delegates| self.set_delegates(id, d.delegates))
            }
            (Method::POST, [.., id, "password"]) => parse(body).and_then(|Password { password }| {
                if password.is_empty() {
                    return Err(invalid("a password is required"));
                }
                self.provider().reset_password(id, &password).map_err(refused("user")).map(|()| (204, Value::Null))
            }),
            (Method::GET, [.., "domains"]) => return self.domains(),
            (Method::GET, [.., id, "check"]) => return self.check_domain(id).resolve(),
            (Method::POST, [.., "domains"]) => parse(body).and_then(|CreateDomain { name }| self.create_domain(&name)),
            (Method::DELETE, [.., "domains", id]) => self.delete_domain(id),
            (Method::PUT, [.., "aliases", id]) => {
                parse(body).and_then(|Aliases { aliases }| self.set_aliases(id, aliases))
            }
            (Method::PUT, [.., "storage", id]) => parse(body).and_then(|Limit { limit }| self.set_limit(id, limit)),
            (Method::POST, [.., "groups"]) => parse(body).and_then(|new| self.create_group(new)),
            (Method::DELETE, [.., "groups", id]) => {
                self.provider().delete_group(id).map_err(refused("group")).map(|()| (204, Value::Null))
            }
            (_, [.., "groups", group, "members", user]) => self
                .provider()
                .set_member(group, user, *method == Method::PUT)
                .map_err(refused("user or group"))
                .map(|()| (204, Value::Null)),
            _ => unreachable!("every allowed route is handled"),
        };
        self.woken(reply.unwrap_or_else(|refusal| refusal))
    }

    /// After a change that went through, wakes the sync so the mail server follows.
    fn woken(&self, reply: Reply) -> Reply {
        if (200..300).contains(&reply.0) {
            // What it changed is read again by the next person who asks.
            self.gate.forget();
            if let Some(wake) = &self.wake {
                let _ = wake.send(());
            }
        }
        reply
    }

    /// The person's own page: their colleagues (to delegate to) and delegates.
    /// A person leaves: access cut at once, their mail handed to a successor until the purge, an
    /// automatic reply on their address. The sync purges the mailbox and the account after the date.
    fn plan_departure(&mut self, id: &str, body: DepartureBody) -> std::result::Result<Reply, Reply> {
        let _guard = self.departures.lock().map_err(mail_failed)?;
        let directory = self.provider().directory().map_err(provider_failed)?;
        if !directory.users.iter().any(|u| u.id == id) {
            return Err((404, json!({ "error": "no such user" })));
        }
        let today = crate::delegation::today();
        if !is_date(&body.purge_on) || body.purge_on.as_str() < today.as_str() {
            return Err((
                422,
                json!({ "error": "the purge date must be a day from today, as YYYY-MM-DD", "reason": "invalid" }),
            ));
        }
        if let Some(successor) = &body.successor
            && (successor == id || !directory.users.iter().any(|u| &u.id == successor && u.enabled))
        {
            return Err((422, json!({ "error": "the successor must be another active person", "reason": "invalid" })));
        }
        let reply = body.auto_reply.as_deref().map(str::trim).filter(|text| !text.is_empty());
        if reply.is_some_and(|text| text.chars().count() > 5_000) {
            return Err(invalid("the automatic reply is at most 5000 characters"));
        }
        let departure = Departure { purge_on: body.purge_on.clone(), successor: body.successor.clone() };
        let has_mailbox = self.mail.as_mut().ok_or_else(no_route)?.set_auto_reply(id, reply).map_err(mail_failed)?;
        if reply.is_some() && !has_mailbox {
            return Err((409, json!({ "error": "the mailbox does not exist yet" })));
        }
        self.provider().set_enabled(id, false).map_err(refused("user"))?;
        let delegates: Vec<Delegation> =
            body.successor.into_iter().map(|to| Delegation { to, until: Some(body.purge_on.clone()) }).collect();
        self.provider().set_delegates(id, &delegates).map_err(refused("user"))?;
        // Only schedule irreversible cleanup once the handover has been configured.
        self.provider().set_departure(id, Some(&departure)).map_err(refused("user"))?;
        Ok((204, Value::Null))
    }

    /// They stay after all: access back, no successor, no automatic reply.
    fn cancel_departure(&mut self, id: &str) -> std::result::Result<Reply, Reply> {
        let _guard = self.departures.lock().map_err(mail_failed)?;
        let directory = self.provider().directory().map_err(provider_failed)?;
        let Some(user) = directory.users.iter().find(|u| u.id == id) else {
            return Err((404, json!({ "error": "no such user" })));
        };
        // Nothing to undo: re-enabling someone an admin disabled for another reason, and dropping
        // their delegates, is not what cancelling a departure means.
        if user.departure.is_none() {
            return Err((404, json!({ "error": "no departure is planned for this person", "reason": "none" })));
        }
        // Stop the purge first, even if restoring access later fails.
        self.provider().set_departure(id, None).map_err(refused("user"))?;
        self.provider().set_delegates(id, &[]).map_err(refused("user"))?;
        self.mail.as_mut().ok_or_else(no_route)?.set_auto_reply(id, None).map_err(mail_failed)?;
        self.provider().set_enabled(id, true).map_err(refused("user"))?;
        Ok((204, Value::Null))
    }

    /// Delegations must name other people of the directory, and end today at the earliest.
    fn set_delegates(&mut self, user_id: &str, wanted: Vec<DelegateBody>) -> std::result::Result<Reply, Reply> {
        let directory = self.provider().directory().map_err(provider_failed)?;
        if !directory.users.iter().any(|u| u.id == user_id) {
            return Err((404, json!({ "error": "no such user" })));
        }
        if wanted.len() > MAX_DELEGATES {
            return Err(invalid(&format!("at most {MAX_DELEGATES} delegates")));
        }
        let today = crate::delegation::today();
        let mut delegates: Vec<Delegation> = Vec::new();
        for DelegateBody { id, until } in wanted {
            if id == user_id || !directory.users.iter().any(|u| u.id == id) {
                return Err((
                    422,
                    json!({ "error": "a delegate must be another person of the directory", "reason": "invalid" }),
                ));
            }
            if let Some(until) = &until
                && (!is_date(until) || until.as_str() < today.as_str())
            {
                return Err((
                    422,
                    json!({ "error": "the end must be a day from today, as YYYY-MM-DD", "reason": "invalid" }),
                ));
            }
            delegates.retain(|d| d.to != id);
            delegates.push(Delegation { to: id, until });
        }
        self.provider().set_delegates(user_id, &delegates).map_err(refused("user")).map(|()| (204, Value::Null))
    }

    fn listing(&mut self, claims: &Claims) -> Reply {
        let read = self.provider().directory();
        match read {
            Ok(directory) => {
                // Without the mail server, the directory still shows: storage reads as unknown.
                let mailboxes = self.mail.as_mut().map_or_else(|| Ok(HashMap::new()), |mail| mail.mailboxes());
                let mailboxes = mailboxes.unwrap_or_else(|error| {
                    eprintln!("api: mail server: {error}");
                    HashMap::new()
                });
                let mut listing = listing(&directory, &self.domain, &mailboxes);
                // Where aliases may go: the main domain first.
                let mut domains: Vec<String> = self
                    .mail
                    .as_mut()
                    .and_then(|mail| mail.domains().ok())
                    .map(|list| list.into_iter().map(|d| d.name.to_lowercase()).collect())
                    .unwrap_or_default();
                domains.retain(|d| d != &self.domain.to_lowercase());
                domains.insert(0, self.domain.to_lowercase());
                listing["domains"] = json!(domains);
                // Lets the console tell the admin's own row: they cannot disable themselves.
                listing["you"] = json!(claims.subject);
                (200, listing)
            }
            Err(error) => provider_failed(error),
        }
    }

    fn create_user(&mut self, new: CreateUser) -> std::result::Result<Reply, Reply> {
        let username = mailbox_name(&new.username).ok_or_else(|| {
            invalid("the username becomes the mail address: lowercase letters, digits, dots, dashes or underscores")
        })?;
        if new.password.is_empty() {
            return Err(invalid("a password is required"));
        }
        self.free_address(&username)?;
        let name = |part: Option<String>| part.map(|p| p.trim().to_owned()).filter(|p| !p.is_empty());
        let email = format!("{username}@{}", self.domain);
        let user = NewUser {
            username,
            email: email.clone(),
            first_name: name(new.first_name),
            last_name: name(new.last_name),
            password: new.password,
        };
        match self.provider().create_user(&user) {
            Ok(id) => Ok((201, json!({ "id": id, "address": email }))),
            Err(Refusal::Conflict) => Err((409, json!({ "error": "this username is already taken" }))),
            Err(refusal) => Err(refused("user")(refusal)),
        }
    }

    fn set_limit(&mut self, id: &str, limit: Option<u64>) -> std::result::Result<Reply, Reply> {
        if limit == Some(0) {
            return Err(invalid("a limit must be above zero; null lifts it"));
        }
        match self.mail()?.set_limit(id, limit) {
            Ok(true) => Ok((204, Value::Null)),
            Ok(false) => Err((404, json!({ "error": "no mailbox follows this user or group yet" }))),
            Err(error) => {
                eprintln!("api: mail server: {error}");
                Err((502, json!({ "error": "the mail server did not answer" })))
            }
        }
    }

    /// Each alias must be an address on one of the mail domains that no one else has; on the
    /// main domain, a person or group still without a mailbox included.
    fn set_aliases(&mut self, id: &str, wanted: Vec<String>) -> std::result::Result<Reply, Reply> {
        let domains: Vec<String> = self.mail_domains()?.into_iter().map(|d| d.name.to_lowercase()).collect();
        let primary = self.domain.to_lowercase();
        let mut aliases: Vec<String> = Vec::new();
        for alias in &wanted {
            let lower = alias.trim().to_lowercase();
            let (local, domain) = lower.split_once('@').unwrap_or((&lower, &primary));
            let refused = || {
                let error = format!("\"{alias}\" cannot be an address on the organization's domains");
                (422, json!({ "error": error, "reason": "invalid" }))
            };
            let name = mailbox_name(local).ok_or_else(refused)?;
            if !domains.iter().any(|d| d == domain) {
                return Err(refused());
            }
            let address = format!("{name}@{domain}");
            if !aliases.contains(&address) {
                aliases.push(address);
            }
        }
        if aliases.len() > MAX_ALIASES {
            return Err(invalid(&format!("at most {MAX_ALIASES} aliases")));
        }
        let directory = self.provider().directory().map_err(provider_failed)?;
        let named = |name: &str, other: &str| mailbox_name(other).as_deref() == Some(name);
        let taken = aliases.iter().filter_map(|a| a.strip_suffix(&format!("@{primary}"))).find(|alias| {
            directory.users.iter().any(|u| named(alias, &u.username))
                || directory.groups.iter().any(|g| named(alias, &g.name))
        });
        if let Some(alias) = taken {
            let error = format!("{alias}@{primary} is a person's or a group's own address");
            return Err((409, json!({ "error": error, "reason": "taken" })));
        }
        match self.mail()?.set_aliases(id, &aliases) {
            Ok(MailboxChange::Done) => Ok((204, Value::Null)),
            Ok(MailboxChange::NoMailbox) => Err((404, json!({ "error": "no mailbox follows this user or group yet" }))),
            Ok(MailboxChange::Taken) => {
                Err((409, json!({ "error": "one of these addresses is already another mailbox's", "reason": "taken" })))
            }
            Err(error) => Err(mail_failed(error)),
        }
    }

    fn mail_domains(&mut self) -> std::result::Result<Vec<MailDomain>, Reply> {
        self.mail()?.domains().map_err(mail_failed)
    }

    /// The domains, the main one first, each with the records to publish.
    fn domains(&mut self) -> Reply {
        let mut domains = match self.mail_domains() {
            Ok(domains) => domains,
            Err(reply) => return reply,
        };
        let primary = self.domain.to_lowercase();
        domains.sort_by_key(|d| (d.name.to_lowercase() != primary, d.name.to_lowercase()));
        let list: Vec<Value> = domains
            .iter()
            .map(|d| {
                let records: Vec<Value> = parse_zone(&d.zone)
                    .iter()
                    .map(|r| json!({ "name": r.name, "type": r.kind, "value": r.value, "essential": r.essential() }))
                    .collect();
                json!({ "id": d.id, "name": d.name, "primary": d.name.to_lowercase() == primary, "records": records })
            })
            .collect();
        (200, json!({ "domains": list }))
    }

    /// The records of a domain, to look up.
    fn check_domain(&mut self, id: &str) -> Answer {
        let domains = match self.mail_domains() {
            Ok(domains) => domains,
            Err(reply) => return Answer::Done(reply),
        };
        let Some(domain) = domains.iter().find(|d| d.id == id) else {
            return Answer::Done((404, json!({ "error": "no such domain" })));
        };
        Answer::Lookup(self.resolver.clone(), parse_zone(&domain.zone))
    }

    fn create_domain(&mut self, name: &str) -> std::result::Result<Reply, Reply> {
        let name = name.trim().trim_end_matches('.').to_lowercase();
        if !is_domain_name(&name) {
            return Err((422, json!({ "error": format!("\"{name}\" is not a domain name"), "reason": "invalid" })));
        }
        match self.mail()?.create_domain(&name) {
            Ok(Some(id)) => Ok((201, json!({ "id": id, "name": name }))),
            Ok(None) => Err((409, json!({ "error": "this domain is there already", "reason": "taken" }))),
            Err(error) => Err(mail_failed(error)),
        }
    }

    fn delete_domain(&mut self, id: &str) -> std::result::Result<Reply, Reply> {
        let domains = self.mail_domains()?;
        let Some(domain) = domains.iter().find(|d| d.id == id) else {
            return Err((404, json!({ "error": "no such domain" })));
        };
        if domain.name.eq_ignore_ascii_case(&self.domain) {
            return Err((409, json!({ "error": "the main domain holds every mailbox", "reason": "primary" })));
        }
        match self.mail()?.delete_domain(id) {
            Ok(DomainRemoval::Done) => Ok((204, Value::Null)),
            Ok(DomainRemoval::NotFound) => Err((404, json!({ "error": "no such domain" }))),
            Ok(DomainRemoval::InUse) => {
                Err((409, json!({ "error": "addresses still use this domain", "reason": "in-use" })))
            }
            Err(error) => Err(mail_failed(error)),
        }
    }

    /// A new person's or group's name becomes an address on the main domain: refused when a person,
    /// a group, a mailbox kept from before or another mailbox's alias already answers there.
    fn free_address(&mut self, name: &str) -> std::result::Result<(), Reply> {
        let directory = self.provider().directory().map_err(provider_failed)?;
        let named = |other: &str| mailbox_name(other).as_deref() == Some(name);
        if directory.groups.iter().any(|g| named(&g.name)) || directory.users.iter().any(|u| named(&u.username)) {
            return Err((409, json!({ "error": "this name is already taken", "reason": "taken" })));
        }
        // Without a mail server, no mailbox answers at any address.
        let Some(mail) = self.mail.as_mut() else { return Ok(()) };
        if mail.in_use(name).map_err(mail_failed)? {
            let error = "the mail server still has a mailbox at this address, kept from before";
            return Err((409, json!({ "error": error, "reason": "kept" })));
        }
        let address = format!("{name}@{}", self.domain);
        if mail.mailboxes().map_err(mail_failed)?.values().any(|m| m.aliases.contains(&address)) {
            let error = "another mailbox already receives mail at this address";
            return Err((409, json!({ "error": error, "reason": "taken" })));
        }
        Ok(())
    }

    /// A group's name is its shared mailbox's address: it must make one, and a free one.
    fn create_group(&mut self, new: CreateGroup) -> std::result::Result<Reply, Reply> {
        let name = mailbox_name(&new.name).ok_or_else(|| {
            invalid("the name becomes the mail address: lowercase letters, digits, dots, dashes or underscores")
        })?;
        self.free_address(&name)?;
        let address = format!("{name}@{}", self.domain);
        match self.provider().create_group(&name) {
            Ok(id) => Ok((201, json!({ "id": id, "address": address }))),
            Err(Refusal::Conflict) => Err((409, json!({ "error": "this name is already taken", "reason": "taken" }))),
            Err(refusal) => Err(refused("group")(refusal)),
        }
    }

    /// Lets through a valid token carrying the admin role, from someone still enabled.
    fn admin(&mut self, authorization: Option<&str>, now: u64) -> std::result::Result<Claims, Reply> {
        let claims = self.signed_in(authorization, now)?;
        if !claims.roles.iter().any(|role| role == ADMIN_ROLE) {
            return Err((403, json!({ "error": format!("the {ADMIN_ROLE} role is required") })));
        }
        Ok(claims)
    }

    /// Lets through a valid token, from someone the identity provider has and has not disabled: a
    /// token outlives a departure by its lifetime, and must not carry on acting for its holder.
    fn signed_in(&mut self, authorization: Option<&str>, now: u64) -> std::result::Result<Claims, Reply> {
        self.gate.signed_in(authorization, now)
    }
}

/// What a route answers: at once, or once the records of a domain are looked up.
enum Answer {
    Done(Reply),
    Lookup(Arc<dyn Resolver>, Vec<DnsRecord>),
}

impl Answer {
    /// The reply, looking the records up if need be: each as the DNS has it now, in the order of
    /// the listing.
    fn resolve(self) -> Reply {
        let (resolver, records) = match self {
            Answer::Done(reply) => return reply,
            Answer::Lookup(resolver, records) => (resolver, records),
        };
        let records: Vec<Value> = records
            .iter()
            .map(|record| match resolver.lookup(&record.name, &record.kind) {
                Ok(found) => match compare(record, &found) {
                    Published::Yes => json!({ "status": "published" }),
                    Published::Different(found) => json!({ "status": "different", "found": found }),
                    Published::No => json!({ "status": "missing" }),
                },
                Err(error) => {
                    eprintln!("api: DNS {} {}: {error}", record.kind, record.name);
                    json!({ "status": "unknown" })
                }
            })
            .collect();
        (200, json!({ "records": records }))
    }
}

pub(crate) fn delegates_json(delegates: &[Delegation]) -> Value {
    json!(delegates.iter().map(|d| json!({ "id": d.to, "until": d.until })).collect::<Vec<_>>())
}

pub(crate) fn provider_failed(error: crate::http::Error) -> Reply {
    eprintln!("api: identity provider: {error}");
    (502, json!({ "error": "the identity provider did not answer" }))
}

fn mail_failed(error: crate::http::Error) -> Reply {
    eprintln!("api: mail server: {error}");
    (502, json!({ "error": "the mail server did not answer" }))
}

/// A name the DNS could hold for mail: dot-separated labels of letters, digits and inner dashes.
fn is_domain_name(name: &str) -> bool {
    let label = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && l.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    name.len() <= 253 && name.contains('.') && name.split('.').all(label)
}

/// The API's routes on a bound listener, Amana's own database, when there is one, brought up to
/// date first.
async fn ready(
    listener: std::net::TcpListener,
    api: Api,
    relay: Option<Relay>,
    database: Option<String>,
) -> Result<(tokio::net::TcpListener, Router)> {
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let outbound = api.outbound.clone();
    let server_name = api.domain.clone();
    let calendar = relay.clone().map(crate::calendar::Calendar::new);
    let mail = api.mail.is_some();
    let gate = api.gate.clone();
    let sessions = api.sessions.clone();
    let session_gate = api.gate.clone();
    let web = api.web.clone();
    let shared = Shared { api: Arc::new(Mutex::new(api)), gate, relay, outbound, calendar, mail };
    let mut app = Router::new().fallback(answer).with_state(shared.clone());
    // Amana's own database: the account devices and the sessions, its tables brought up to date
    // before serving.
    if let Some(url) = database {
        let db = amana_database::pool(&url)?;
        amana_database::migrate(&db).await?;
        // Who is enabled, from the copy of the directory the sign-in gate keeps.
        let directory = shared.gate.clone();
        let enabled: amana_devices::Enabled = Arc::new(move |subjects: Vec<String>| {
            let directory = directory.clone();
            Box::pin(async move {
                let read = tokio::task::spawn_blocking(move || directory.directory()).await;
                let directory = read.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
                let enabled = |subject: &String| directory.users.iter().any(|u| &u.id == subject && u.enabled);
                Ok(subjects.into_iter().filter(enabled).collect())
            })
        });
        let auth = sessions.map(|config| sign_in(db.clone(), &config, session_gate)).transpose()?;
        // A person proves they are there with their password, checked by the provider, while it
        // takes passwords from the sign-in client: their username from the directory.
        let check_password = auth.clone().map(|auth| {
            let directory = shared.gate.clone();
            let check: amana_devices::CheckPassword = Arc::new(move |subject: String, password: String| {
                let (auth, directory) = (auth.clone(), directory.clone());
                Box::pin(async move {
                    use amana_devices::PasswordCheck;
                    use amana_sessions::service::PasswordRefused;
                    let read = tokio::task::spawn_blocking(move || directory.directory()).await;
                    let Ok(Ok(directory)) = read else { return PasswordCheck::Unavailable };
                    let Some(user) = directory.users.iter().find(|u| u.id == subject && u.enabled) else {
                        return PasswordCheck::Wrong;
                    };
                    match auth.check_password(&user.username, &password).await {
                        Ok(whose) if whose == subject => PasswordCheck::Right,
                        Ok(_) | Err(PasswordRefused::Person(_)) => PasswordCheck::Wrong,
                        Err(PasswordRefused::NotOffered) => PasswordCheck::NotOffered,
                        Err(PasswordRefused::Unavailable) => PasswordCheck::Unavailable,
                    }
                })
            });
            check
        });
        // The instance's settings, given in the administration and told to every app.
        let named = Router::new()
            .route("/api/instance", axum::routing::get(instance_named))
            .route("/api/admin/settings", axum::routing::put(change_settings))
            .with_state(Named { shared: shared.clone(), db: db.clone() });
        app = app.merge(named);
        let crypto = amana_devices::Crypto { server_name, enabled, check_password };
        let devices = amana_devices::router(db, Some(crypto))
            .route_layer(axum::middleware::from_fn_with_state(shared, device_owner));
        app = app.nest("/api/me", devices);
        if let Some(auth) = auth {
            // Every route so far takes a session as it takes the provider's token; the sign-in's
            // own routes come after, outside it.
            app = app
                .layer(axum::middleware::from_fn_with_state(auth.clone(), amana_sessions::routes::authenticate))
                .nest("/api/auth", auth.router());
        }
    }
    // The web app, served at its own address, calls every route from there, signing in included.
    if let Some(web) = web {
        app = app.layer(cors(web));
    }
    Ok((listener, app))
}

/// Lets the web app, served at its own address `web`, call the API (CORS). It sends a bearer
/// token, never cookies: no credentials are allowed.
fn cors(web: HeaderValue) -> tower_http::cors::CorsLayer {
    use axum::http::HeaderName;
    tower_http::cors::CorsLayer::new()
        .allow_origin(web)
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::PATCH, Method::DELETE])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            HeaderName::from_static("x-amana-device"),
        ])
        .expose_headers([header::RETRY_AFTER])
        .max_age(std::time::Duration::from_secs(600))
}

/// Signing in through this service: the sessions, and their routes.
fn sign_in(
    db: amana_database::PgPool,
    config: &crate::config::SessionsConfig,
    gate: Arc<Gate>,
) -> Result<amana_sessions::routes::Auth> {
    use amana_sessions::{provider::Provider, seal::Sealer, service::Sessions};
    let sealer = Sealer::from_base64(&config.session_key).map_err(|error| error.to_string())?;
    let provider = Provider::new(
        &config.issuer,
        &config.realm_url,
        &config.client_id,
        &config.client_secret,
        &config.public_url,
        config.mail,
    );
    // ID tokens are issued to the client this service signs in as.
    let id_tokens = Verifier::new(config.jwks_url.clone(), config.issuer.clone(), config.client_id.clone());
    let sessions = Arc::new(Sessions::new(db, sealer, provider, id_tokens));
    sessions.expire_regularly(|| now() as i64);
    // Who a session is, the gate says, as for any token: a disabled person is refused.
    let who: amana_sessions::routes::Who = Arc::new(move |token| {
        gate.signed_in(Some(&format!("Bearer {token}")), now())
            .map(|claims| json!({ "subject": claims.subject, "username": claims.username, "roles": claims.roles }))
    });
    let auth = amana_sessions::routes::Auth::new(sessions, who, &config.web_url, config.trusted_proxies.clone())?
        .taking_passwords(config.passwords.clone());
    println!("sync: signing people in as {}, back at {}/api/auth/callback", config.client_id, config.public_url);
    Ok(auth)
}

/// What the server answers with: the API's routes, and the mail server's JMAP when relayed.
#[derive(Clone)]
struct Shared {
    api: Arc<Mutex<Api>>,
    /// Answers without the API: tokens, whether their holder is enabled, what everyone reads.
    gate: Arc<Gate>,
    relay: Option<Relay>,
    outbound: Outbound,
    /// Reads the calendars through the relay, with the person's own token.
    calendar: Option<crate::calendar::Calendar>,
    /// Whether the instance has mail: the calendar, remote images and unsubscribing go with it.
    mail: bool,
}

/// The routes of the instance's settings: the API, and the database they are kept in.
#[derive(Clone)]
struct Named {
    shared: Shared,
    db: amana_database::PgPool,
}

/// `/api/instance`, as the API describes it, with the settings given in the administration.
/// Settings that cannot be read are left out: the apps fall back on the address.
async fn instance_named(State(named): State<Named>) -> Response {
    let mut api = named.shared.api.clone().lock_owned().await;
    let described =
        tokio::task::spawn_blocking(move || api.handle(&Method::GET, "/api/instance", None, b"", now()).resolve())
            .await;
    let Ok((200, instance)) = described else {
        return response(described.unwrap_or_else(|_| (500, json!({ "error": "the request could not be answered" }))));
    };
    let settings = crate::instance::read(&named.db).await.unwrap_or_else(|error| {
        eprintln!("api: the instance's settings: {error}");
        crate::instance::Settings::default()
    });
    response((200, crate::instance::described(instance, settings)))
}

/// Changes the instance's settings, for its administrators: all of them, `{ name, logoUrl }`, one
/// empty or null taking it away; the settings as kept in return.
async fn change_settings(State(named): State<Named>, request: Request) -> Response {
    let authorization = request.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let gate = named.shared.gate.clone();
    let claims = tokio::task::spawn_blocking(move || gate.signed_in(authorization.as_deref(), now())).await;
    match claims {
        Ok(Ok(claims)) if claims.roles.iter().any(|role| role == ADMIN_ROLE) => {}
        Ok(Ok(_)) => return response((403, json!({ "error": format!("the {ADMIN_ROLE} role is required") }))),
        Ok(Err(denied)) => return response(denied),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
    let body = match Limited::new(request.into_body(), MAX_BODY).collect().await {
        Ok(body) => body.to_bytes(),
        Err(_) => return response((413, json!({ "error": "the request body is too large" }))),
    };
    let given: crate::instance::Settings = match parse(&body) {
        Ok(given) => given,
        Err(refused) => return response(refused),
    };
    let settings = match crate::instance::checked(given) {
        Ok(settings) => settings,
        Err(error) => return response(invalid(error)),
    };
    match crate::instance::write(&named.db, &settings).await {
        Ok(()) => response((200, json!(settings))),
        Err(error) => {
            eprintln!("api: the instance's settings: {error}");
            response((503, json!({ "error": "the settings could not be kept for now" })))
        }
    }
}

async fn device_owner(State(shared): State<Shared>, mut request: Request, next: axum::middleware::Next) -> Response {
    let authorization = request.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let gate = shared.gate.clone();
    let claims = tokio::task::spawn_blocking(move || gate.signed_in(authorization.as_deref(), now())).await;
    match claims {
        Ok(Ok(claims)) => {
            request.extensions_mut().insert(amana_devices::Subject(claims.subject));
            let mut result = next.run(request).await;
            result.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            result
        }
        Ok(Err(denied)) => response(denied),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn answer(
    State(shared): State<Shared>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    if let Some(relay) = shared.relay.as_ref().filter(|_| relayed(request.uri().path())) {
        return relay.forward(request, peer).await;
    }
    let path = request.uri().path();
    if !shared.mail && (crate::calendar::route(path).is_some() || crate::outbound::route(path).is_some()) {
        return response(no_route());
    }
    if let Some(route) = crate::calendar::route(request.uri().path()) {
        return match &shared.calendar {
            Some(calendar) => calendar.answer(route, request, peer).await,
            None => response((503, json!({ "error": "no mail server to read calendars from" }))),
        };
    }
    if let Some(allowed) = crate::outbound::route(request.uri().path()) {
        return outbound(shared, allowed, request).await;
    }
    let api = shared.api;
    let (parts, body) = request.into_parts();
    // Never queued behind a route waiting on the identity provider or the mail server.
    if let Some(reply) = health(&parts.method, parts.uri.path()) {
        return response(reply);
    }
    let reply = match Limited::new(body, MAX_BODY).collect().await {
        Err(error) if error.downcast_ref::<LengthLimitError>().is_some() => {
            (413, json!({ "error": "the request body is too large" }))
        }
        Err(_) => (400, json!({ "error": "the request body could not be read" })),
        Ok(body) => {
            let body = body.to_bytes();
            let authorization =
                parts.headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).map(str::to_owned);
            let path = parts.uri.path().to_owned();
            let method = parts.method;
            // Waits for its turn here, not on a blocking thread; a route that panics releases it.
            let mut api = api.lock_owned().await;
            let answered = tokio::task::spawn_blocking(move || {
                let answer = api.handle(&method, &path, authorization.as_deref(), &body, now());
                // Free for the next request before any DNS lookup.
                drop(api);
                answer.resolve()
            });
            answered.await.unwrap_or_else(|error| {
                eprintln!("api: {error}");
                (500, json!({ "error": "the request could not be answered" }))
            })
        }
    };
    response(reply)
}

/// A request to another server, made for a signed-in person: answered without holding the API,
/// which only checks the token.
async fn outbound(shared: Shared, allowed: Method, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    if parts.method != allowed {
        return response(not_allowed(&[allowed]));
    }
    let authorization = parts.headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let gate = shared.gate.clone();
    // Signing keys may have to be fetched: on a blocking thread.
    let checked = tokio::task::spawn_blocking(move || gate.token(authorization.as_deref(), now()).map(|_| ())).await;
    match checked {
        Ok(Ok(())) => {}
        Ok(Err(denied)) => return response(denied),
        Err(error) => {
            eprintln!("api: {error}");
            return response((500, json!({ "error": "the request could not be answered" })));
        }
    }
    if parts.method == Method::POST {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Unsubscribe {
            url: String,
        }
        let body = match Limited::new(body, MAX_BODY).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => return response((400, json!({ "error": "the request body could not be read" }))),
        };
        let Unsubscribe { url } = match parse(&body) {
            Ok(request) => request,
            Err(denied) => return response(denied),
        };
        return response(match shared.outbound.unsubscribe(&url).await {
            Ok(status) => (200, json!({ "status": status })),
            Err(refused) => refusal(&refused),
        });
    }
    let Some(url) = crate::outbound::query_param(parts.uri.query(), "url") else {
        return response(invalid("a url parameter is required"));
    };
    match shared.outbound.image(&url).await {
        Ok((kind, content)) => crate::outbound::image_response(kind, content),
        Err(refused) => response(refusal(&refused)),
    }
}

fn no_route() -> Reply {
    (404, json!({ "error": "no such route" }))
}

/// The routes about mailboxes, served only with a mail server: delegates, departures, storage,
/// aliases and domains.
fn about_mailboxes(segments: &[&str]) -> bool {
    matches!(
        segments,
        ["api", "me", "delegates"]
            | ["api", "admin", "users", _, "delegates" | "departure"]
            | ["api", "admin", "storage" | "aliases", _]
            | ["api", "admin", "domains", ..]
    )
}

fn refusal(refused: &Refused) -> Reply {
    let (status, message) = refused.reply();
    (status, json!({ "error": message }))
}

/// The health check: no token, no state.
fn health(method: &Method, path: &str) -> Option<Reply> {
    if path.trim_end_matches('/') != "/api/health" {
        return None;
    }
    Some(if *method == Method::GET { (200, json!({ "status": "ok" })) } else { not_allowed(&[Method::GET]) })
}

/// A reply as JSON, never cached.
pub(crate) fn response((status, reply): Reply) -> Response {
    let text = if reply.is_null() { String::new() } else { reply.to_string() };
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut response =
        (status, [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], text)
            .into_response();
    if status == StatusCode::UNAUTHORIZED {
        response.headers_mut().insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    response
}

pub(crate) fn not_allowed(allowed: &[Method]) -> Reply {
    let names: Vec<_> = allowed.iter().map(|m| m.as_str()).collect();
    (405, json!({ "error": format!("only {} is allowed", names.join(" or ")) }))
}

fn invalid(message: &str) -> Reply {
    (422, json!({ "error": message }))
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> std::result::Result<T, Reply> {
    serde_json::from_slice(body).map_err(|error| (400, json!({ "error": format!("invalid request body: {error}") })))
}

/// The answer to a change the provider turned down.
fn refused(what: &'static str) -> impl Fn(Refusal) -> Reply {
    move |refusal| match refusal {
        Refusal::NotFound => (404, json!({ "error": format!("no such {what}") })),
        Refusal::Conflict => (409, json!({ "error": "this conflicts with the directory as it is" })),
        Refusal::Invalid(message) => invalid(&message),
        Refusal::Failed(error) => provider_failed(error),
    }
}

/// People and groups as the admin console shows them: sorted, groups with their address, a user's
/// groups by id.
fn listing(directory: &Directory, domain: &str, mailboxes: &HashMap<String, Mailbox>) -> Value {
    let storage = |id: &str| mailboxes.get(id).map(|m| json!({ "used": m.used, "limit": m.limit }));
    let aliases = |id: &str| -> Vec<String> { mailboxes.get(id).map_or_else(Vec::new, |m| m.aliases.clone()) };
    let mut users: Vec<_> = directory.users.iter().collect();
    users.sort_by(|a, b| a.username.cmp(&b.username));
    let mut groups: Vec<_> = directory.groups.iter().collect();
    groups.sort_by(|a, b| a.name.cmp(&b.name));
    let order = |id: &String| groups.iter().position(|g| &g.id == id);
    json!({
        // New people's addresses: username@domain.
        "domain": domain,
        "users": users.iter().map(|u| {
            let mut ids: Vec<_> = u.group_ids.iter().filter(|id| order(id).is_some()).collect();
            ids.sort_by_key(|id| order(id));
            json!({
                "id": u.id,
                "username": u.username,
                "firstName": u.first_name,
                "lastName": u.last_name,
                "enabled": u.enabled,
                "groups": ids,
                "storage": storage(&u.id),
                "aliases": aliases(&u.id),
                "delegates": delegates_json(&u.delegates),
                "departure": u.departure.as_ref().map(|d| json!({ "purgeOn": d.purge_on, "successor": d.successor })),
            })
        }).collect::<Vec<_>>(),
        "groups": groups.iter().map(|g| json!({
            "id": g.id,
            "name": g.name,
            "address": mailbox_name(&g.name).map(|local| format!("{local}@{domain}")),
            "members": directory.users.iter().filter(|u| u.group_ids.contains(&g.id)).count(),
            "storage": storage(&g.id),
            "aliases": aliases(&g.id),
        })).collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::auth::testing::Signer;
    use crate::directory::{Change, DirectoryAdmin, DirectoryGroup, DirectoryUser};

    const ISSUER: &str = "http://issuerd.localhost:8080/realms/amana";
    const NOW: u64 = 1_795_612_489;

    /// The directory, or none when the provider is down, and every change asked of it.
    struct Fake {
        /// Shared with the test, which may change it while the API runs.
        directory: Arc<Mutex<Option<Directory>>>,
        changes: Arc<Mutex<Vec<String>>>,
        /// How many times the whole directory was read.
        reads: Arc<AtomicUsize>,
    }

    impl DirectoryProvider for Fake {
        fn directory(&mut self) -> Result<Directory> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            match &*self.directory.lock().unwrap() {
                Some(d) => Ok(Directory { users: d.users.clone(), groups: d.groups.clone() }),
                None => Err("down".into()),
            }
        }
        fn ensure_token_claims(&mut self, _: &str) -> Result<Vec<String>> {
            Ok(vec![])
        }
        fn ensure_mail_scopes(&mut self, _: &str) -> Result<Vec<String>> {
            Ok(vec![])
        }
        fn ensure_audience(&mut self, _: &str, _: &str) -> Result<Vec<String>> {
            Ok(vec![])
        }
    }

    impl Fake {
        fn record(&mut self, change: String) -> Change {
            let held = self.directory.lock().unwrap();
            let Some(directory) = &*held else { return Err(Refusal::Failed("down".into())) };
            let known =
                |id: &str| directory.users.iter().any(|u| u.id == id) || directory.groups.iter().any(|g| g.id == id);
            if change.split(' ').skip(1).take_while(|w| !w.starts_with('=')).any(|id| !known(id)) {
                return Err(Refusal::NotFound);
            }
            self.changes.lock().unwrap().push(change);
            Ok(())
        }
    }

    impl DirectoryAdmin for Fake {
        fn create_user(&mut self, user: &NewUser) -> Change<String> {
            if self
                .directory
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|d| d.users.iter().any(|u| u.username == user.username))
            {
                return Err(Refusal::Conflict);
            }
            if user.password.len() < 8 {
                return Err(Refusal::Invalid("password must be at least 8 characters long".into()));
            }
            let names = format!("{:?} {:?}", user.first_name, user.last_name);
            self.changes.lock().unwrap().push(format!("create {} {} {names}", user.username, user.email));
            Ok("u9".into())
        }
        fn set_enabled(&mut self, user_id: &str, enabled: bool) -> Change {
            self.record(format!("enable {user_id} ={enabled}"))
        }
        fn reset_password(&mut self, user_id: &str, password: &str) -> Change {
            self.record(format!("password {user_id} ={password}"))
        }
        fn set_member(&mut self, group_id: &str, user_id: &str, member: bool) -> Change {
            self.record(format!("member {group_id} {user_id} ={member}"))
        }
        fn profile(&mut self, id: &str) -> Change<Value> {
            Ok(json!({ "firstName": id, "lastName": "", "photo": null }))
        }
        fn enabled(&mut self, id: &str) -> Change<bool> {
            let held = self.directory.lock().unwrap();
            let directory = held.as_ref().ok_or_else(|| Refusal::Failed("down".into()))?;
            directory.users.iter().find(|u| u.id == id).map(|u| u.enabled).ok_or(Refusal::NotFound)
        }
        fn set_profile(&mut self, id: &str, first: &str, last: &str, photo: Option<&str>) -> Change {
            self.record(format!("profile {id} ={first} {last} photo={}", photo.is_some()))
        }
        fn set_delegates(&mut self, user_id: &str, delegates: &[Delegation]) -> Change {
            let list: Vec<String> = delegates.iter().map(Delegation::encode).collect();
            self.record(format!("delegates {user_id} ={}", list.join(",")))
        }
        fn set_departure(&mut self, user_id: &str, departure: Option<&Departure>) -> Change {
            let value = departure.map(Departure::encode).unwrap_or_default();
            self.record(format!("departure {user_id} ={value}"))
        }
        fn delete_user(&mut self, user_id: &str) -> Change {
            self.record(format!("delete {user_id}"))
        }
        fn create_group(&mut self, name: &str) -> Change<String> {
            self.changes.lock().unwrap().push(format!("group {name}"));
            Ok("g9".into())
        }
        fn delete_group(&mut self, group_id: &str) -> Change {
            self.record(format!("ungroup {group_id}"))
        }
    }

    /// The mail server, or none when it is down: a kept mailbox at "archives", mailboxes for u1 and
    /// g1, and the limits set.
    struct Mail(Option<Arc<Mutex<Vec<String>>>>);

    impl MailServer for Mail {
        fn in_use(&mut self, local_part: &str) -> Result<bool> {
            self.0.as_ref().ok_or("down")?;
            Ok(local_part == "archives" || local_part == "moi")
        }
        fn mailboxes(&mut self) -> Result<HashMap<String, Mailbox>> {
            self.0.as_ref().ok_or("down")?;
            Ok(HashMap::from([
                (
                    "u1".into(),
                    Mailbox { used: 1_500, limit: Some(5_000), aliases: vec!["c.laurent@amana.test".into()] },
                ),
                ("g1".into(), Mailbox { used: 20, limit: None, aliases: vec![] }),
            ]))
        }
        fn set_aliases(&mut self, id: &str, aliases: &[String]) -> Result<MailboxChange> {
            let changes = self.0.as_ref().ok_or("down")?;
            if !["u1", "g1"].contains(&id) {
                return Ok(MailboxChange::NoMailbox);
            }
            if aliases.iter().any(|a| a == "c.laurent@amana.test") && id != "u1" {
                return Ok(MailboxChange::Taken);
            }
            changes.lock().unwrap().push(format!("aliases {id} ={}", aliases.join(",")));
            Ok(MailboxChange::Done)
        }
        fn domains(&mut self) -> Result<Vec<MailDomain>> {
            self.0.as_ref().ok_or("down")?;
            let zone = |name: &str| {
                format!("{name}. IN MX 10 mail.amana.test.\n_jmap._tcp.{name}. IN SRV 0 1 443 mail.amana.test.\n")
            };
            Ok(vec![
                MailDomain { id: "d2".into(), name: "amana.example".into(), zone: zone("amana.example") },
                MailDomain { id: "d1".into(), name: "amana.test".into(), zone: zone("amana.test") },
            ])
        }
        fn create_domain(&mut self, name: &str) -> Result<Option<String>> {
            let changes = self.0.as_ref().ok_or("down")?;
            if name == "amana.example" {
                return Ok(None);
            }
            changes.lock().unwrap().push(format!("domain {name}"));
            Ok(Some("d9".into()))
        }
        fn set_limit(&mut self, id: &str, limit: Option<u64>) -> Result<bool> {
            let changes = self.0.as_ref().ok_or("down")?;
            if !["u1", "g1"].contains(&id) {
                return Ok(false);
            }
            changes.lock().unwrap().push(format!("limit {id} ={limit:?}"));
            Ok(true)
        }
        fn set_auto_reply(&mut self, id: &str, text: Option<&str>) -> Result<bool> {
            let changes = self.0.as_ref().ok_or("down")?;
            changes.lock().unwrap().push(format!("reply {id} ={}", text.unwrap_or("off")));
            Ok(true)
        }
        fn delete_domain(&mut self, id: &str) -> Result<DomainRemoval> {
            let changes = self.0.as_ref().ok_or("down")?;
            changes.lock().unwrap().push(format!("undomain {id}"));
            Ok(if id == "d2" { DomainRemoval::InUse } else { DomainRemoval::Done })
        }
    }

    /// The DNS: amana.test's MX is published, its SRV record points elsewhere; nothing else is.
    struct Dns;

    impl Resolver for Dns {
        fn lookup(&self, name: &str, kind: &str) -> Result<Vec<String>> {
            if (name, kind) == ("amana.example", "MX") {
                // As slow as a resolver that does not answer.
                thread::sleep(std::time::Duration::from_secs(1));
            }
            Ok(match (name, kind) {
                ("amana.test", "MX") => vec!["10 mail.amana.test.".into()],
                ("_jmap._tcp.amana.test", "SRV") => vec!["0 1 443 elsewhere.example.".into()],
                ("amana.example", "MX") => return Err("timed out".into()),
                _ => vec![],
            })
        }
    }

    fn user(id: &str, username: &str, groups: &[&str]) -> DirectoryUser {
        DirectoryUser {
            has_photo: false,
            id: id.into(),
            username: username.into(),
            first_name: None,
            last_name: None,
            enabled: true,
            group_ids: groups.iter().map(|g| (*g).into()).collect(),
            delegates: vec![],
            departure: None,
        }
    }

    fn directory() -> Directory {
        Directory {
            users: vec![user("u2", "moi", &["g1"]), user("u1", "camille", &["g2", "g1"])],
            groups: vec![
                DirectoryGroup { id: "g2".into(), name: "support".into() },
                DirectoryGroup { id: "g1".into(), name: "direction".into() },
            ],
        }
    }

    struct Setup {
        api: Api,
        signer: Signer,
        changes: Arc<Mutex<Vec<String>>>,
        woken: mpsc::Receiver<()>,
        /// The provider's directory, to change while the API runs.
        directory: Arc<Mutex<Option<Directory>>>,
        reads: Arc<AtomicUsize>,
    }

    impl Setup {
        fn new(directory: Option<Directory>) -> Self {
            let directory_up = directory.is_some();
            let signer = Signer::new();
            let changes = Arc::new(Mutex::new(Vec::new()));
            let (wake, woken) = mpsc::channel();
            let directory = Arc::new(Mutex::new(directory));
            let reads = Arc::new(AtomicUsize::new(0));
            let fake = Fake { directory: directory.clone(), changes: changes.clone(), reads: reads.clone() };
            let api = Api::new(
                signer.verifier(ISSUER, "amana-web"),
                Box::new(fake),
                "amana.test".into(),
                Some(wake),
                Some(Box::new(Mail(directory_up.then(|| changes.clone())))),
                Box::new(Dns),
            );
            Self { api, signer, changes, woken, directory, reads }
        }

        /// As the admin u2.
        fn admin(&mut self, method: Method, path: &str, body: Value) -> Reply {
            let token = bearer(&self.signer, &["amana-admin"]);
            let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
            self.api.respond(&method, path, Some(&token), &body, NOW)
        }

        fn changes(&self) -> Vec<String> {
            self.changes.lock().unwrap().clone()
        }

        fn wakes(&self) -> usize {
            self.woken.try_iter().count()
        }
    }

    fn bearer(signer: &Signer, roles: &[&str]) -> String {
        bearer_at(signer, roles, NOW)
    }

    /// A token of u2 with these roles, valid for five minutes from `now`.
    fn bearer_at(signer: &Signer, roles: &[&str], now: u64) -> String {
        let payload = json!({
            "iss": ISSUER, "aud": "amana-web", "exp": now + 300, "sub": "u2", "realm_access": { "roles": roles }
        });
        format!("Bearer {}", signer.token(&payload))
    }

    #[test]
    fn an_admin_reads_the_directory() {
        let (status, body) = Setup::new(Some(directory())).admin(Method::GET, "/api/admin/directory", Value::Null);
        assert_eq!(status, 200);
        assert_eq!(body["you"], "u2");
        assert_eq!(body["domain"], "amana.test");
        assert_eq!(body["users"][0]["storage"], json!({ "used": 1_500, "limit": 5_000 }));
        assert_eq!(body["users"][0]["aliases"], json!(["c.laurent@amana.test"]));
        assert_eq!(body["domains"], json!(["amana.test", "amana.example"]));
        // No mailbox yet, or none read: unknown.
        assert_eq!(body["users"][1]["storage"], Value::Null);
        assert_eq!(body["users"][0]["username"], "camille");
        // By id, in the order of the groups: direction, then support.
        assert_eq!(body["users"][0]["groups"], json!(["g1", "g2"]));
        assert_eq!(
            body["groups"][0],
            json!({
                "id": "g1", "name": "direction", "address": "direction@amana.test", "members": 2,
                "storage": { "used": 20, "limit": null }, "aliases": [],
            })
        );
    }

    #[test]
    fn others_are_turned_away() {
        let mut setup = Setup::new(Some(directory()));
        let forged = bearer(&Signer::new(), &["amana-admin"]);
        let member = bearer(&setup.signer, &[]);
        let routes = [
            (Method::GET, "/api/admin/directory"),
            (Method::POST, "/api/admin/users"),
            (Method::PATCH, "/api/admin/users/u1"),
            (Method::POST, "/api/admin/users/u1/password"),
            (Method::PUT, "/api/admin/users/u1/delegates"),
            (Method::PUT, "/api/admin/users/u1/departure"),
            (Method::DELETE, "/api/admin/users/u1/departure"),
            (Method::PUT, "/api/admin/storage/u1"),
            (Method::PUT, "/api/admin/aliases/u1"),
            (Method::GET, "/api/admin/domains"),
            (Method::GET, "/api/admin/domains/d1/check"),
            (Method::POST, "/api/admin/domains"),
            (Method::DELETE, "/api/admin/domains/d2"),
            (Method::POST, "/api/admin/groups"),
            (Method::DELETE, "/api/admin/groups/g1"),
            (Method::PUT, "/api/admin/groups/g1/members/u1"),
            (Method::DELETE, "/api/admin/groups/g1/members/u1"),
        ];
        for (method, path) in routes {
            let api = &mut setup.api;
            assert_eq!(api.respond(&method, path, None, b"", NOW).0, 401, "{path}");
            assert_eq!(api.respond(&method, path, Some("Basic YWRtaW46eA=="), b"", NOW).0, 401, "{path}");
            assert_eq!(api.respond(&method, path, Some(&forged), b"", NOW).0, 401, "{path}");
            assert_eq!(api.respond(&method, path, Some(&member), b"", NOW).0, 403, "{path}");
        }
        assert_eq!(setup.admin(Method::POST, "/api/admin/directory", Value::Null).0, 405);
        assert_eq!(setup.admin(Method::GET, "/api/admin/users", Value::Null).0, 405);
        assert_eq!(setup.admin(Method::POST, "/api/admin/groups/g1/members/u1", Value::Null).0, 405);
        assert!(setup.changes().is_empty());
        assert_eq!(setup.wakes(), 0);
    }

    #[test]
    fn an_admin_adds_a_person_whose_address_is_their_username() {
        let mut setup = Setup::new(Some(directory()));
        let body =
            json!({ "username": "Nina.Roy", "firstName": " Nina ", "lastName": "", "password": "Bienvenue-2026" });
        let (status, created) = setup.admin(Method::POST, "/api/admin/users", body);
        assert_eq!(status, 201);
        assert_eq!(created, json!({ "id": "u9", "address": "nina.roy@amana.test" }));
        assert_eq!(setup.changes(), ["create nina.roy nina.roy@amana.test Some(\"Nina\") None"]);
        assert_eq!(setup.wakes(), 1);
    }

    #[test]
    fn a_person_that_cannot_be_added_says_why() {
        let mut setup = Setup::new(Some(directory()));
        let mut create = |username: &str, password: &str| {
            let reply =
                setup.admin(Method::POST, "/api/admin/users", json!({ "username": username, "password": password }));
            (reply.0, reply.1["error"].as_str().unwrap_or_default().to_owned())
        };
        assert_eq!(create("camille", "Bienvenue-2026"), (409, "this name is already taken".into()));
        // A group, a kept mailbox and another mailbox's alias answer at these addresses already.
        assert_eq!(create("support", "Bienvenue-2026"), (409, "this name is already taken".into()));
        assert_eq!(create("archives", "Bienvenue-2026").0, 409);
        assert_eq!(
            create("c.laurent", "Bienvenue-2026"),
            (409, "another mailbox already receives mail at this address".into())
        );
        assert_eq!(create("léa", "Bienvenue-2026").0, 422);
        assert_eq!(create("nina", ""), (422, "a password is required".into()));
        assert_eq!(create("nina", "court"), (422, "password must be at least 8 characters long".into()));
        assert_eq!(setup.admin(Method::POST, "/api/admin/users", json!({ "username": "nina" })).0, 400);
        assert_eq!(
            setup
                .admin(
                    Method::POST,
                    "/api/admin/users",
                    json!({ "username": "nina", "password": "x", "role": "admin" })
                )
                .0,
            400
        );
        assert!(setup.changes().is_empty());
        assert_eq!(setup.wakes(), 0);
    }

    #[test]
    fn an_admin_disables_and_enables_others_but_not_themselves() {
        let mut setup = Setup::new(Some(directory()));
        assert_eq!(setup.admin(Method::PATCH, "/api/admin/users/u1", json!({ "enabled": false })).0, 204);
        assert_eq!(setup.admin(Method::PATCH, "/api/admin/users/u1", json!({ "enabled": true })).0, 204);
        assert_eq!(setup.admin(Method::PATCH, "/api/admin/users/u2", json!({ "enabled": false })).0, 409);
        assert_eq!(setup.admin(Method::PATCH, "/api/admin/users/u7", json!({ "enabled": false })).0, 404);
        assert_eq!(setup.changes(), ["enable u1 =false", "enable u1 =true"]);
        assert_eq!(setup.wakes(), 2);
    }

    #[test]
    fn an_admin_sets_a_temporary_password() {
        let mut setup = Setup::new(Some(directory()));
        let path = "/api/admin/users/u1/password";
        assert_eq!(setup.admin(Method::POST, path, json!({ "password": "Nouveau-2026" })).0, 204);
        assert_eq!(setup.admin(Method::POST, path, json!({ "password": "" })).0, 422);
        assert_eq!(setup.changes(), ["password u1 =Nouveau-2026"]);
    }

    #[test]
    fn an_admin_adds_and_removes_group_members() {
        let mut setup = Setup::new(Some(directory()));
        assert_eq!(setup.admin(Method::PUT, "/api/admin/groups/g2/members/u2", Value::Null).0, 204);
        assert_eq!(setup.admin(Method::DELETE, "/api/admin/groups/g1/members/u1/", Value::Null).0, 204);
        assert_eq!(setup.admin(Method::PUT, "/api/admin/groups/g7/members/u2", Value::Null).0, 404);
        assert_eq!(setup.changes(), ["member g2 u2 =true", "member g1 u1 =false"]);
        assert_eq!(setup.wakes(), 2);
    }

    #[test]
    fn an_admin_adds_a_group_whose_name_makes_a_free_address() {
        let mut setup = Setup::new(Some(directory()));
        let (status, created) = setup.admin(Method::POST, "/api/admin/groups", json!({ "name": " Compta " }));
        assert_eq!(status, 201);
        assert_eq!(created, json!({ "id": "g9", "address": "compta@amana.test" }));

        let mut refusal = |name: &str| {
            let (status, body) = setup.admin(Method::POST, "/api/admin/groups", json!({ "name": name }));
            (status, body["reason"].as_str().unwrap_or_default().to_owned())
        };
        assert_eq!(refusal("Support"), (409, "taken".into()));
        assert_eq!(refusal("camille"), (409, "taken".into()));
        assert_eq!(refusal("archives"), (409, "kept".into()));
        assert_eq!(refusal("c.laurent"), (409, "taken".into()));
        assert_eq!(refusal("ma compta").0, 422);
        assert_eq!(setup.changes(), ["group compta"]);
        assert_eq!(setup.wakes(), 1);
    }

    #[test]
    fn an_admin_sets_and_lifts_storage_limits() {
        let mut setup = Setup::new(Some(directory()));
        let limit = |bytes: Value| json!({ "limit": bytes });
        assert_eq!(setup.admin(Method::PUT, "/api/admin/storage/u1", limit(json!(2_000_000_000))).0, 204);
        assert_eq!(setup.admin(Method::PUT, "/api/admin/storage/g1", limit(Value::Null)).0, 204);
        assert_eq!(setup.admin(Method::PUT, "/api/admin/storage/u2", limit(json!(10))).0, 404);
        assert_eq!(setup.admin(Method::PUT, "/api/admin/storage/u1", limit(json!(0))).0, 422);
        assert_eq!(setup.admin(Method::PUT, "/api/admin/storage/u1", limit(json!(-1))).0, 400);
        assert_eq!(setup.changes(), ["limit u1 =Some(2000000000)", "limit g1 =None"]);
    }

    #[test]
    fn an_admin_sets_aliases_that_make_free_addresses() {
        let mut setup = Setup::new(Some(directory()));
        let mut put = |id: &str, aliases: Value| {
            let (status, body) =
                setup.admin(Method::PUT, &format!("/api/admin/aliases/{id}"), json!({ "aliases": aliases }));
            (status, body["reason"].as_str().unwrap_or_default().to_owned())
        };
        // Local parts go on the main domain; whole addresses on any of the organization's.
        assert_eq!(put("g1", json!(["Contact", "contact@amana.test", "bureau@AMANA.example"])).0, 204);
        assert_eq!(put("g1", json!([])).0, 204);
        assert_eq!(put("g1", json!(["camille"])), (409, "taken".into()));
        assert_eq!(put("g1", json!(["support"])), (409, "taken".into()));
        // A person's name is free on another domain.
        assert_eq!(put("g1", json!(["camille@amana.example"])).0, 204);
        assert_eq!(put("g1", json!(["c.laurent"])), (409, "taken".into()));
        assert_eq!(put("g1", json!(["contact@ailleurs.example"])), (422, "invalid".into()));
        assert_eq!(put("g1", json!(["é"])), (422, "invalid".into()));
        assert_eq!(put("u2", json!(["moi.bis"])).0, 404);
        assert_eq!(
            setup.changes(),
            [
                "aliases g1 =contact@amana.test,bureau@amana.example",
                "aliases g1 =",
                "aliases g1 =camille@amana.example"
            ]
        );
    }

    #[test]
    fn domains_list_their_records_and_whether_the_dns_has_them() {
        let mut setup = Setup::new(Some(directory()));
        let (status, body) = setup.admin(Method::GET, "/api/admin/domains", Value::Null);
        assert_eq!(status, 200);
        // The main domain first.
        assert_eq!(body["domains"][0]["name"], "amana.test");
        assert_eq!(body["domains"][0]["primary"], true);
        assert_eq!(
            body["domains"][0]["records"][0],
            json!({ "name": "amana.test", "type": "MX", "value": "10 mail.amana.test.", "essential": true })
        );
        assert_eq!(body["domains"][1]["primary"], false);

        let (status, body) = setup.admin(Method::GET, "/api/admin/domains/d1/check", Value::Null);
        assert_eq!(status, 200);
        assert_eq!(
            body["records"],
            json!([{ "status": "published" }, { "status": "different", "found": ["0 1 443 elsewhere.example."] }])
        );
        let (_, body) = setup.admin(Method::GET, "/api/admin/domains/d2/check", Value::Null);
        assert_eq!(body["records"], json!([{ "status": "unknown" }, { "status": "missing" }]));
        assert_eq!(setup.admin(Method::GET, "/api/admin/domains/d7/check", Value::Null).0, 404);
    }

    #[test]
    fn an_admin_adds_domains_and_removes_unused_ones_but_never_the_main_one() {
        let mut setup = Setup::new(Some(directory()));
        let mut post = |name: &str| setup.admin(Method::POST, "/api/admin/domains", json!({ "name": name }));
        assert_eq!(post("Amana.org."), (201, json!({ "id": "d9", "name": "amana.org" })));
        assert_eq!(post("amana.example").0, 409);
        for bad in ["amana", "-amana.example", "ama na.example", "amana..example", "amaña.example"] {
            assert_eq!(post(bad).0, 422, "{bad}");
        }
        let mut delete = |id: &str| {
            let (status, body) = setup.admin(Method::DELETE, &format!("/api/admin/domains/{id}"), Value::Null);
            (status, body["reason"].as_str().unwrap_or_default().to_owned())
        };
        assert_eq!(delete("d1"), (409, "primary".into()));
        assert_eq!(delete("d2"), (409, "in-use".into()));
        assert_eq!(delete("d7").0, 404);
        assert_eq!(setup.changes(), ["domain amana.org", "undomain d2"]);
    }

    #[test]
    fn an_admin_hands_a_mailbox_to_colleagues_for_a_while() {
        let mut setup = Setup::new(Some(directory()));
        let mut put = |delegates: Value| {
            setup.admin(Method::PUT, "/api/admin/users/u1/delegates", json!({ "delegates": delegates })).0
        };
        assert_eq!(put(json!([{ "id": "u2", "until": "2099-12-31" }])), 204);
        assert_eq!(put(json!([{ "id": "u2" }, { "id": "u2", "until": "2099-01-01" }])), 204);
        assert_eq!(put(json!([])), 204);
        assert_eq!(put(json!([{ "id": "u1" }])), 422);
        assert_eq!(put(json!([{ "id": "u9" }])), 422);
        assert_eq!(put(json!([{ "id": "u2", "until": "2020-01-01" }])), 422);
        assert_eq!(put(json!([{ "id": "u2", "until": "31/12/2099" }])), 422);
        assert_eq!(setup.changes(), ["delegates u1 =u2|2099-12-31", "delegates u1 =u2|2099-01-01", "delegates u1 ="]);
        assert_eq!(setup.wakes(), 3);
    }

    #[test]
    fn a_person_sees_their_colleagues_and_manages_their_own_delegates() {
        let mut setup = Setup::new(Some(directory()));
        // A member: no admin role needed.
        let token = bearer(&setup.signer, &[]);
        let mut call = |method: Method, path: &str, body: Value| {
            let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
            setup.api.respond(&method, path, Some(&token), &body, NOW)
        };
        let (status, me) = call(Method::GET, "/api/me", Value::Null);
        assert_eq!(status, 200);
        assert_eq!(me["id"], "u2");
        assert_eq!((&me["username"], &me["email"]), (&json!("moi"), &json!("moi@amana.test")));
        assert_eq!(me["admin"], false);
        // The groups, each with its enabled members: u2 is in direction (g1) with u1.
        let direction = me["groups"].as_array().unwrap().iter().find(|g| g["id"] == "g1").unwrap().clone();
        assert_eq!((&direction["name"], &direction["members"]), (&json!("direction"), &json!(["u2", "u1"])));
        assert_eq!(
            me["colleagues"],
            json!([{ "id": "u1", "username": "camille", "firstName": null, "lastName": null, "hasPhoto": false }])
        );
        assert_eq!(call(Method::PUT, "/api/me/delegates", json!({ "delegates": [{ "id": "u1" }] })).0, 204);
        assert_eq!(call(Method::POST, "/api/me", Value::Null).0, 405);
        assert_eq!(setup.api.respond(&Method::GET, "/api/me", None, b"", NOW).0, 401);
        let admin = bearer(&setup.signer, &["amana-admin"]);
        assert_eq!(setup.api.respond(&Method::GET, "/api/me", Some(&admin), b"", NOW).1["admin"], true);
        assert_eq!(setup.changes(), ["delegates u2 =u1"]);
    }

    #[test]
    fn only_the_owner_can_edit_a_profile() {
        let mut setup = Setup::new(Some(directory()));
        let token = bearer(&setup.signer, &[]);
        let path = "/api/me/profile";
        let valid = json!({"firstName":"Camille","lastName":"Laurent","photo":null}).to_string();
        assert_eq!(setup.api.respond(&Method::PUT, path, None, valid.as_bytes(), NOW).0, 401);
        assert_eq!(setup.api.respond(&Method::PUT, "/api/profiles/u1", Some(&token), valid.as_bytes(), NOW).0, 405);
        let invalid = json!({"firstName":"A","lastName":"B","photo":"https://example.test/x"}).to_string();
        assert_eq!(setup.api.respond(&Method::PUT, path, Some(&token), invalid.as_bytes(), NOW).0, 422);
        assert_eq!(setup.api.respond(&Method::PUT, path, Some(&token), valid.as_bytes(), NOW).0, 204);
        assert_eq!(setup.changes(), ["profile u2 =Camille Laurent photo=false"]);
    }

    #[test]
    fn everyone_sees_who_they_may_write_to_in_the_organization() {
        let mut directory = directory();
        directory.users[1].first_name = Some("Camille".into());
        directory.users[1].last_name = Some("Laurent".into());
        let mut gone = user("u3", "hugo", &["g1"]);
        gone.enabled = false;
        directory.users.push(gone);
        let mut setup = Setup::new(Some(directory));
        let token = bearer(&setup.signer, &[]);
        let (status, body) = setup.api.respond(&Method::GET, "/api/directory", Some(&token), b"", NOW);
        assert_eq!(status, 200);
        assert_eq!(
            body,
            json!({
                "people": [
                    { "id": "u1", "name": "Camille Laurent", "email": "camille@amana.test" },
                    { "id": "u2", "name": "moi", "email": "moi@amana.test" },
                ],
                "groups": [
                    { "id": "g1", "name": "direction", "email": "direction@amana.test" },
                    { "id": "g2", "name": "support", "email": "support@amana.test" },
                ],
            })
        );
        assert_eq!(setup.api.respond(&Method::GET, "/api/directory", None, b"", NOW).0, 401);
        assert_eq!(setup.api.respond(&Method::POST, "/api/directory", Some(&token), b"", NOW).0, 405);
        assert!(setup.changes().is_empty());
    }

    /// A token of `subject`, with no role.
    fn bearer_of(signer: &Signer, subject: &str) -> String {
        let payload = json!({ "iss": ISSUER, "aud": "amana-web", "exp": NOW + 300, "sub": subject });
        format!("Bearer {}", signer.token(&payload))
    }

    #[test]
    fn a_person_disabled_is_refused_at_once_though_the_directory_was_read_before() {
        let mut setup = Setup::new(Some(directory()));
        let token = bearer_of(&setup.signer, "u2");
        assert_eq!(setup.api.respond(&Method::GET, "/api/me", Some(&token), b"", NOW).0, 200);
        let disable = |setup: &Setup| {
            let mut held = setup.directory.lock().unwrap();
            held.as_mut().unwrap().users.iter_mut().find(|u| u.id == "u2").unwrap().enabled = false;
        };
        disable(&setup);
        // The copy of the directory still has them enabled: the provider is asked for them alone.
        let (status, body) = setup.api.respond(&Method::GET, "/api/me", Some(&token), b"", NOW);
        assert_eq!((status, &body["reason"]), (403, &json!("disabled")));
        assert_eq!(setup.api.respond(&Method::GET, "/api/directory", Some(&token), b"", NOW).0, 403);
    }

    #[test]
    fn the_directory_is_read_once_for_many_requests_and_again_after_a_change() {
        let mut setup = Setup::new(Some(directory()));
        let token = bearer_of(&setup.signer, "u2");
        for path in ["/api/me", "/api/directory", "/api/me", "/api/directory", "/api/me"] {
            assert_eq!(setup.api.respond(&Method::GET, path, Some(&token), b"", NOW).0, 200, "{path}");
        }
        assert_eq!(setup.reads.load(Ordering::SeqCst), 1);
        // A change made through the API: read again by the next one asking.
        assert_eq!(setup.admin(Method::PUT, "/api/me/delegates", json!({ "delegates": [] })).0, 204);
        let before = setup.reads.load(Ordering::SeqCst);
        assert_eq!(setup.api.respond(&Method::GET, "/api/me", Some(&token), b"", NOW).0, 200);
        assert_eq!(setup.reads.load(Ordering::SeqCst), before + 1);
    }

    #[test]
    fn someone_the_copy_does_not_have_yet_is_looked_for_again() {
        let mut setup = Setup::new(Some(directory()));
        let mine = bearer_of(&setup.signer, "u2");
        assert_eq!(setup.api.respond(&Method::GET, "/api/me", Some(&mine), b"", NOW).0, 200);
        setup.directory.lock().unwrap().as_mut().unwrap().users.push(user("u3", "nina", &[]));
        let theirs = bearer_of(&setup.signer, "u3");
        // Signed in at once: the provider has them. Listed once the copy is a moment old.
        std::thread::sleep(std::time::Duration::from_millis(1_100));
        let (status, me) = setup.api.respond(&Method::GET, "/api/me", Some(&theirs), b"", NOW);
        assert_eq!((status, &me["id"]), (200, &json!("u3")));
    }

    #[test]
    fn a_disabled_person_s_token_no_longer_acts_while_it_lasts() {
        // u2, an admin, has left: disabled, their token still within its lifetime.
        let mut directory = directory();
        directory.users.iter_mut().find(|u| u.id == "u2").unwrap().enabled = false;
        let mut setup = Setup::new(Some(directory));
        let (status, body) = setup.admin(Method::PUT, "/api/me/delegates", json!({ "delegates": [] }));
        assert_eq!((status, &body["reason"]), (403, &json!("disabled")));
        assert_eq!(setup.admin(Method::GET, "/api/me", Value::Null).0, 403);
        assert_eq!(setup.admin(Method::PATCH, "/api/admin/users/u1", json!({ "enabled": false })).0, 403);
        assert_eq!(setup.admin(Method::GET, "/api/admin/directory", Value::Null).0, 403);
        assert!(setup.changes().is_empty());
    }

    #[test]
    fn someone_the_directory_no_longer_has_is_refused() {
        let mut directory = directory();
        directory.users.retain(|u| u.id != "u2");
        let mut setup = Setup::new(Some(directory));
        assert_eq!(setup.admin(Method::GET, "/api/admin/directory", Value::Null).0, 403);
    }

    #[test]
    fn a_departure_cuts_access_hands_the_mail_over_and_answers_for_the_person() {
        let mut setup = Setup::new(Some(directory()));
        let body = json!({ "purgeOn": "2099-03-01", "successor": "u2", "autoReply": " Camille est partie. " });
        assert_eq!(setup.admin(Method::PUT, "/api/admin/users/u1/departure", body).0, 204);
        assert_eq!(
            setup.changes(),
            [
                "reply u1 =Camille est partie.",
                "enable u1 =false",
                "delegates u1 =u2|2099-03-01",
                "departure u1 =2099-03-01|u2",
            ]
        );
        assert_eq!(setup.wakes(), 1);

        // The fake directory does not keep changes: the departure is there as the provider would have it.
        let mut left = directory();
        left.users[1].departure = Some(Departure { purge_on: "2099-03-01".into(), successor: Some("u2".into()) });
        let mut setup = Setup::new(Some(left));
        assert_eq!(setup.admin(Method::DELETE, "/api/admin/users/u1/departure", Value::Null).0, 204);
        assert_eq!(setup.changes(), ["departure u1 =", "delegates u1 =", "reply u1 =off", "enable u1 =true"]);
    }

    #[test]
    fn cancelling_a_departure_nobody_planned_changes_nothing() {
        let mut setup = Setup::new(Some(directory()));
        assert_eq!(setup.admin(Method::DELETE, "/api/admin/users/u1/departure", Value::Null).0, 404);
        assert_eq!(setup.admin(Method::DELETE, "/api/admin/users/u7/departure", Value::Null).0, 404);
        assert!(setup.changes().is_empty());
        assert_eq!(setup.wakes(), 0);
    }

    #[test]
    fn a_failed_automatic_reply_does_not_disable_the_user_or_schedule_a_purge() {
        let mut setup = Setup::new(Some(directory()));
        setup.api.mail = Some(Box::new(Mail(None)));
        let body = json!({ "purgeOn": "2099-03-01", "autoReply": "Camille est partie." });

        assert_eq!(setup.admin(Method::PUT, "/api/admin/users/u1/departure", body).0, 502);
        assert!(setup.changes().is_empty());
        assert_eq!(setup.wakes(), 0);
    }

    #[test]
    fn a_departure_needs_a_date_to_come_and_another_person_to_succeed() {
        let mut setup = Setup::new(Some(directory()));
        let mut plan =
            |id: &str, body: Value| setup.admin(Method::PUT, &format!("/api/admin/users/{id}/departure"), body).0;
        assert_eq!(plan("u2", json!({ "purgeOn": "2099-03-01" })), 409);
        assert_eq!(plan("u1", json!({ "purgeOn": "2020-03-01" })), 422);
        assert_eq!(plan("u1", json!({ "purgeOn": "2099-02-31" })), 422);
        assert_eq!(plan("u1", json!({ "purgeOn": "2099-03-01", "successor": "u1" })), 422);
        assert_eq!(plan("u1", json!({ "purgeOn": "2099-03-01", "successor": "u9" })), 422);
        assert_eq!(plan("u7", json!({ "purgeOn": "2099-03-01" })), 404);
        assert!(setup.changes().is_empty());
    }

    #[test]
    fn an_admin_deletes_a_group() {
        let mut setup = Setup::new(Some(directory()));
        assert_eq!(setup.admin(Method::DELETE, "/api/admin/groups/g2", Value::Null).0, 204);
        assert_eq!(setup.admin(Method::DELETE, "/api/admin/groups/g7", Value::Null).0, 404);
        assert_eq!(setup.changes(), ["ungroup g2"]);
        assert_eq!(setup.wakes(), 1);
    }

    #[test]
    fn a_provider_failure_is_a_bad_gateway() {
        let mut setup = Setup::new(None);
        assert_eq!(setup.admin(Method::GET, "/api/admin/directory", Value::Null).0, 502);
        assert_eq!(setup.admin(Method::PATCH, "/api/admin/users/u1", json!({ "enabled": false })).0, 502);
        assert_eq!(setup.admin(Method::POST, "/api/admin/groups", json!({ "name": "compta" })).0, 502);
    }

    #[test]
    fn health_needs_no_token_and_unknown_routes_are_not_found() {
        let mut setup = Setup::new(None);
        let api = &mut setup.api;
        assert_eq!(api.respond(&Method::GET, "/api/health", None, b"", NOW), (200, json!({ "status": "ok" })));
        assert_eq!(api.respond(&Method::GET, "/api/elsewhere", None, b"", NOW).0, 404);
        assert_eq!(api.respond(&Method::GET, "/api/admin/users/u1/groups", None, b"", NOW).0, 404);
    }

    #[test]
    fn instance_tells_where_to_sign_in_without_a_token() {
        let mut setup = Setup::new(None);
        let api = &mut setup.api;
        assert_eq!(
            api.respond(&Method::GET, "/api/instance", None, b"", NOW),
            (200, json!({ "issuer": ISSUER, "clientId": "amana-web", "modules": [] }))
        );
        assert_eq!(api.respond(&Method::POST, "/api/instance", None, b"", NOW).0, 405);
    }

    #[test]
    fn instance_names_the_modules_it_offers() {
        let mut setup = Setup::new(None);
        setup.api.modules = vec!["timu"];
        let (status, instance) = setup.api.respond(&Method::GET, "/api/instance", None, b"", NOW);
        assert_eq!((status, &instance["modules"]), (200, &json!(["timu"])));
    }

    #[test]
    fn instance_tells_where_timu_answers_when_it_is_elsewhere() {
        let mut setup = Setup::new(None);
        setup.api.modules = vec!["timu"];
        let (_, under_this_service) = setup.api.respond(&Method::GET, "/api/instance", None, b"", NOW);
        assert!(under_this_service.get("timuUrl").is_none());
        setup.api = setup.api.timu_at(Some("https://timu.example.com/".into()));
        let (_, elsewhere) = setup.api.respond(&Method::GET, "/api/instance", None, b"", NOW);
        assert_eq!(elsewhere["timuUrl"], "https://timu.example.com");
    }

    #[test]
    fn without_mail_the_identity_is_served_and_nothing_about_mailboxes() {
        let mut setup = Setup::new(Some(directory()));
        setup.api.mail = None;
        let mailboxes = [
            (Method::PUT, "/api/admin/users/u1/delegates", json!({ "delegates": [] })),
            (Method::PUT, "/api/admin/users/u1/departure", json!({ "purgeOn": "2099-01-01" })),
            (Method::DELETE, "/api/admin/users/u1/departure", Value::Null),
            (Method::PUT, "/api/admin/storage/u1", json!({ "limit": 10 })),
            (Method::PUT, "/api/admin/aliases/u1", json!({ "aliases": [] })),
            (Method::GET, "/api/admin/domains", Value::Null),
            (Method::GET, "/api/admin/domains/d1/check", Value::Null),
            (Method::POST, "/api/admin/domains", json!({ "name": "amana.example" })),
            (Method::DELETE, "/api/admin/domains/d2", Value::Null),
            (Method::PUT, "/api/me/delegates", json!({ "delegates": [] })),
        ];
        for (method, path, body) in mailboxes {
            let token = bearer(&setup.signer, &["amana-admin"]);
            let body = if body.is_null() { Vec::new() } else { body.to_string().into_bytes() };
            let reply = setup.api.handle(&method, path, Some(&token), &body, NOW).resolve();
            assert_eq!(reply.0, 404, "{method} {path}");
        }
        assert!(setup.changes().is_empty());
        // People and groups are still managed, and the directory read, storage unknown.
        let (status, listing) = setup.admin(Method::GET, "/api/admin/directory", Value::Null);
        assert_eq!((status, &listing["domains"]), (200, &json!(["amana.test"])));
        assert_eq!(listing["users"][0]["storage"], Value::Null);
        let new = json!({ "username": "nina", "password": "Temporaire-1" });
        assert_eq!(setup.admin(Method::POST, "/api/admin/users", new).0, 201);
        assert_eq!(setup.admin(Method::POST, "/api/admin/groups", json!({ "name": "projets" })).0, 201);
        let member = bearer(&setup.signer, &[]);
        assert_eq!(setup.api.respond(&Method::GET, "/api/me", Some(&member), b"", NOW).0, 200);
    }

    #[test]
    fn instance_offers_signing_in_here_and_still_names_the_provider() {
        let mut setup = Setup::new(None);
        let sessions = crate::config::SessionsConfig {
            public_url: "https://amana.example.org".into(),
            web_url: "https://amana.example.org".into(),
            client_id: "amana".into(),
            client_secret: "secret".into(),
            session_key: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=".into(),
            realm_url: "http://issuerd:8592/realms/amana".into(),
            issuer: ISSUER.into(),
            jwks_url: String::new(),
            trusted_proxies: vec![],
            mail: true,
            passwords: Arc::default(),
        };
        let passwords = sessions.passwords.clone();
        let api = &mut setup.api;
        api.sessions = Some(sessions);
        let instance = |password: bool| {
            json!({
                "issuer": ISSUER, "clientId": "amana-web", "modules": [],
                "signIn": { "version": 1, "path": "/api/auth", "password": password },
                "publicUrl": "https://amana.example.org",
            })
        };
        // Passwords offered only once the provider is known to take them.
        assert_eq!(api.respond(&Method::GET, "/api/instance", None, b"", NOW), (200, instance(false)));
        passwords.store(true, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(api.respond(&Method::GET, "/api/instance", None, b"", NOW), (200, instance(true)));
    }

    // Over HTTP: the real server on a local port, as the web app reaches it.

    /// The API served on a free local port, with what its fakes record.
    struct Served {
        address: std::net::SocketAddr,
        agent: ureq::Agent,
        signer: Signer,
        changes: Arc<Mutex<Vec<String>>>,
        woken: mpsc::Receiver<()>,
    }

    impl Served {
        fn start() -> Self {
            Self::relaying(None)
        }

        /// Relaying /jmap to the mail server at this base URL, if any.
        fn relaying(mail_server: Option<&str>) -> Self {
            Self::serving(mail_server, None)
        }

        /// Signing people in too, with an identity provider nobody reaches.
        fn signing_in() -> Self {
            let sessions = crate::config::SessionsConfig {
                public_url: "http://127.0.0.1:5317".into(),
                web_url: "http://127.0.0.1:5317".into(),
                client_id: "amana-sessions".into(),
                client_secret: "secret".into(),
                session_key: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=".into(),
                realm_url: "http://127.0.0.1:9/realms/amana".into(),
                issuer: ISSUER.into(),
                jwks_url: String::new(),
                trusted_proxies: vec![],
                mail: true,
                passwords: Arc::default(),
            };
            Self::serving(None, Some(sessions))
        }

        /// On an instance without mail.
        fn without_mail() -> Self {
            Self::with(None, None, |api| api.mail = None)
        }

        fn serving(mail_server: Option<&str>, sessions: Option<crate::config::SessionsConfig>) -> Self {
            Self::with(mail_server, sessions, |_| {})
        }

        fn with(
            mail_server: Option<&str>,
            sessions: Option<crate::config::SessionsConfig>,
            adjust: impl FnOnce(&mut Api),
        ) -> Self {
            let Setup { mut api, signer, changes, woken, .. } = Setup::new(Some(directory()));
            api.sessions = sessions;
            adjust(&mut api);
            // Remote servers are stand-ins on the loopback.
            api.outbound = Outbound::unguarded();
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            api.start(listener, mail_server.map(|url| Relay::new(url, vec![]).unwrap())).unwrap();
            Self { address, agent: crate::http::agent(), signer, changes, woken }
        }

        /// A token of u2 with these roles, valid now: the server checks it against the clock.
        fn token(&self, roles: &[&str]) -> String {
            bearer_at(&self.signer, roles, now())
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{path}", self.address)
        }
    }

    fn read(mut response: ureq::http::Response<ureq::Body>) -> (u16, String, Value) {
        let status = response.status().as_u16();
        let header = |name| response.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
        let meta = format!("{}|{}|{}", header("content-type"), header("cache-control"), header("www-authenticate"));
        let text = response.body_mut().read_to_string().unwrap();
        let body = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap() };
        (status, meta, body)
    }

    #[test]
    #[ignore = "requires AMANA_DATABASE_URL, a disposable database"]
    fn sessions_guard_the_real_routes_once_offered() {
        let served = Served::signing_in();
        // A session token the database does not know: the layer in front of every route says so.
        let unknown = format!("Bearer {}", "A".repeat(43));
        for path in ["/api/me", "/api/me/devices", "/jmap"] {
            let refused = served.agent.get(served.url(path)).header("Authorization", &unknown).call().unwrap();
            let (status, _, body) = read(refused);
            assert_eq!((status, body["error"].as_str()), (401, Some("the session is over: sign in again")), "{path}");
        }
        // The provider's token works as before.
        let token = served.token(&[]);
        assert_eq!(
            served.agent.get(served.url("/api/me")).header("Authorization", &token).call().unwrap().status(),
            200
        );
        // The sign-in's own routes are served, outside the layer.
        let start = served.url(
            "/api/auth/authorize?redirect_uri=https%3A%2F%2Fevil.example%2F&state=s&code_challenge=c&code_challenge_method=S256",
        );
        assert_eq!(served.agent.get(start).call().unwrap().status(), 400);
        let (status, _, instance) = read(served.agent.get(served.url("/api/instance")).call().unwrap());
        assert_eq!((status, &instance["signIn"]["path"]), (200, &json!("/api/auth")));
    }

    #[test]
    #[ignore = "requires AMANA_DATABASE_URL, a disposable database"]
    fn administrators_name_the_instance_and_every_app_reads_it() {
        let served = Served::start();
        let instance = || read(served.agent.get(served.url("/api/instance")).call().unwrap());
        let change = |token: &str, body: Value| {
            let request = served.agent.put(served.url("/api/admin/settings")).header("Authorization", token);
            read(request.send_json(body).unwrap())
        };
        let admin = served.token(&["amana-admin"]);
        let logo = "https://alpacode.io/logo.svg";
        // Each run starts without them.
        assert_eq!(change(&admin, json!({ "name": null, "logoUrl": null })).0, 200);
        let (status, _, unnamed) = instance();
        assert_eq!((status, unnamed.get("name"), unnamed.get("logoUrl")), (200, None, None));
        assert!(unnamed["issuer"].is_string(), "the rest as before");

        let (status, _, kept) = change(&admin, json!({ "name": "  Alpacode  ", "logoUrl": logo }));
        assert_eq!((status, kept), (200, json!({ "name": "Alpacode", "logoUrl": logo })));
        let named = instance().2;
        assert_eq!((&named["name"], &named["logoUrl"]), (&json!("Alpacode"), &json!(logo)), "read by every app");
        assert_eq!(change(&admin, json!({ "name": "Mairie", "logoUrl": logo })).0, 200);
        assert_eq!(instance().2["name"], "Mairie", "changed in place");

        // Administrators alone, a name that shows, and a logo over HTTPS.
        assert_eq!(change(&served.token(&[]), json!({ "name": "Pirate" })).0, 403);
        let anonymous = served.agent.put(served.url("/api/admin/settings")).send_json(json!({ "name": "Pirate" }));
        assert_eq!(read(anonymous.unwrap()).0, 401);
        assert_eq!(change(&admin, json!({ "name": "a".repeat(65) })).0, 422);
        assert_eq!(change(&admin, json!({ "name": "Alpa\ncode" })).0, 422);
        assert_eq!(change(&admin, json!({ "name": "Mairie", "logoUrl": "http://alpacode.io/logo.svg" })).0, 422);
        assert_eq!(instance().2["name"], "Mairie", "nothing refused was kept");

        // Empty, they go: the apps fall back on the address.
        assert_eq!(
            change(&admin, json!({ "name": "", "logoUrl": "" })),
            (200, "application/json|no-store|".into(), json!({ "name": null, "logoUrl": null }))
        );
        let none = instance().2;
        assert_eq!((none.get("name"), none.get("logoUrl")), (None, None));
    }

    #[test]
    #[ignore = "requires AMANA_DATABASE_URL, a disposable database"]
    fn account_devices_work_without_the_chat_service() {
        let served = Served::start();
        let devices = served.url("/api/me/devices");
        let device = format!("{devices}/550e8400-e29b-41d4-a716-446655440000");
        let token = served.token(&[]);
        assert_eq!(served.agent.get(&devices).call().unwrap().status(), 401);
        let write = served.agent.put(&device).header("Authorization", &token).send_json(json!({"name":"Desktop"}));
        let (status, _, registered) = read(write.unwrap());
        assert_eq!(status, 201);
        assert_eq!(registered["secret"].as_str().map(str::len), Some(43), "the new device's secret");
        let rename = served.agent.put(&device).header("Authorization", &token).send_json(json!({"name":"Desktop"}));
        assert_eq!(read(rename.unwrap()).0, 204);
        let (_, _, rows) = read(served.agent.get(&devices).header("Authorization", &token).call().unwrap());
        assert!(
            rows.as_array().unwrap().contains(&json!({"id":"550e8400-e29b-41d4-a716-446655440000", "name":"Desktop"}))
        );
        assert_eq!(served.agent.delete(&device).header("Authorization", &token).call().unwrap().status(), 204);
        assert_eq!(
            served.agent.get(served.url("/api/me")).header("Authorization", &token).call().unwrap().status(),
            200
        );
    }

    #[test]
    #[ignore = "requires AMANA_DATABASE_URL, a disposable database"]
    fn an_account_s_cross_signing_keys_are_made_freely_and_never_replaced_without_its_password() {
        let served = Served::start();
        let token = served.token(&[]);
        let post = |path: &str, body: Value| {
            read(served.agent.post(served.url(path)).header("Authorization", &token).send_json(body).unwrap())
        };
        let (_, _, identity) =
            read(served.agent.get(served.url("/api/me/crypto")).header("Authorization", &token).call().unwrap());
        let user_id = identity["user_id"].as_str().unwrap().to_owned();
        // The account's three keys, made of `byte` and the two bytes after.
        let keys = |byte: u8| {
            let key = |usage: &str, byte: u8| {
                let public = base64::Engine::encode(&base64::engine::general_purpose::STANDARD_NO_PAD, [byte; 32]);
                json!({ "user_id": &user_id, "usage": [usage], "keys": { format!("ed25519:{public}"): public } })
            };
            json!({
                "master_key": key("master", byte),
                "self_signing_key": key("self_signing", byte + 1),
                "user_signing_key": key("user_signing", byte + 2),
            })
        };
        let (_, _, found) = post("/api/me/crypto/keys/query", json!({ "device_keys": { &user_id: [] } }));
        // Made by an earlier run against the same database, or now.
        if found["master_keys"].get(&user_id).is_none() {
            assert_eq!(post("/api/me/crypto/keys/device_signing/upload", keys(1)).0, 200);
        }
        // Without the person's password, never replaced; and this service, which signs no one in,
        // cannot check it.
        let (status, _, refusal) = post("/api/me/crypto/keys/device_signing/upload", keys(10));
        assert_eq!((status, &refusal["reason"]), (409, &json!("password-needed")));
        let mut with_password = keys(10);
        with_password["auth"] = json!({ "type": "m.login.password", "password": "amana-dev" });
        let (status, _, refusal) = post("/api/me/crypto/keys/device_signing/upload", with_password);
        assert_eq!((status, &refusal["reason"]), (409, &json!("password-unavailable")));
    }

    #[test]
    #[ignore = "requires AMANA_DATABASE_URL, a disposable database"]
    fn a_device_publishes_its_keys_under_the_account_s_crypto_identity_until_forgotten() {
        let served = Served::start();
        let token = served.token(&[]);
        let (status, _, identity) =
            read(served.agent.get(served.url("/api/me/crypto")).header("Authorization", &token).call().unwrap());
        assert_eq!(status, 200);
        let digest = ring::digest::digest(&ring::digest::SHA256, b"u2");
        let localpart: String = digest.as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        let user_id = identity["user_id"].as_str().unwrap();
        // Kept from the first use of the database: the mail domain, unless another one came first.
        assert!(user_id.starts_with(&format!("@{localpart}:")), "{user_id}");

        // A device of its own each run: a forgotten one never comes back.
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let id = format!("{:08x}-0000-4000-8000-{:012x}", nanos >> 48 & 0xffff_ffff, nanos & 0xffff_ffff_ffff);
        let device = served.url(&format!("/api/me/devices/{id}"));
        let keys = served.url(&format!("/api/me/devices/{id}/keys"));
        let put = |url: &str, body: Value| {
            read(served.agent.put(url).header("Authorization", &token).send_json(body).unwrap())
        };
        // As the device, its secret given.
        let secret = std::cell::RefCell::new(String::new());
        let put_as = |url: &str, body: Value| {
            let header = format!("{id} {}", secret.borrow());
            let request = served.agent.put(url).header("Authorization", &token).header("x-amana-device", &header);
            read(request.send_json(body).unwrap())
        };
        let upload = |user: &str, device_id: &str, ed25519: &str| {
            json!({
                "device_keys": {
                    "user_id": user,
                    "device_id": device_id,
                    "algorithms": ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
                    "keys": { format!("ed25519:{device_id}"): ed25519, format!("curve25519:{device_id}"): "B".repeat(42) + "A" },
                    "signatures": { user: { format!("ed25519:{device_id}"): "signature" } },
                },
                "one_time_keys": { "signed_curve25519:AAAAAQ": { "key": "C".repeat(42) + "A", "signatures": {} } },
                "fallback_keys": {
                    "signed_curve25519:AAAAAg": { "key": "D".repeat(42) + "A", "fallback": true, "signatures": {} },
                },
            })
        };
        let ed25519 = "A".repeat(43);
        // Keys of a device the account has not registered: another account's, or none.
        assert_eq!(put_as(&keys, upload(user_id, &id, &ed25519)).0, 410);
        let (status, _, registered) = put(&device, json!({"name":"Laptop"}));
        assert_eq!(status, 201);
        *secret.borrow_mut() = registered["secret"].as_str().unwrap().to_owned();
        // Another session of the account, without the device's secret, publishes nothing in its name.
        assert_eq!(put(&keys, upload(user_id, &id, &ed25519)).0, 410);
        assert_eq!(put_as(&keys, upload("@someone:amana.test", &id, &ed25519)).0, 400);
        assert_eq!(put_as(&keys, upload(user_id, "550e8400-e29b-41d4-a716-446655440000", &ed25519)).0, 400);
        assert_eq!(put_as(&keys, json!({ "one_time_keys": upload(user_id, &id, &ed25519)["one_time_keys"] })).0, 409);
        for _ in 0..2 {
            let (status, _, counts) = put_as(&keys, upload(user_id, &id, &ed25519));
            assert_eq!((status, counts), (200, json!({ "one_time_key_counts": { "signed_curve25519": 1 } })));
        }
        let more = json!({ "one_time_keys": { "signed_curve25519:AAAAAw": { "key": "E".repeat(42) + "A", "signatures": {} } } });
        assert_eq!(put_as(&keys, more).2, json!({ "one_time_key_counts": { "signed_curve25519": 2 } }));
        assert_eq!(put_as(&keys, upload(user_id, &id, &("F".repeat(42) + "A"))).0, 409);
        let (_, _, rows) =
            read(served.agent.get(served.url("/api/me/devices")).header("Authorization", &token).call().unwrap());
        let row = rows.as_array().unwrap().iter().find(|row| row["id"] == json!(id)).unwrap().clone();
        assert_eq!(row, json!({ "id": id, "name": "Laptop", "ed25519": ed25519, "curve25519": "B".repeat(42) + "A" }));

        assert_eq!(served.agent.delete(&device).header("Authorization", &token).call().unwrap().status(), 204);
        assert_eq!(put(&device, json!({"name":"Laptop"})).0, 410);
        assert_eq!(put_as(&keys, upload(user_id, &id, &ed25519)).0, 410);
    }

    #[test]
    fn a_database_it_cannot_bring_up_to_date_fails_the_start() {
        let Setup { api, .. } = Setup::new(Some(directory()));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        // Nothing listens on port 1.
        let database = Some("postgres://amana:amana@127.0.0.1:1/amana".to_owned());
        let started = runtime.block_on(ready(listener, api, None, database));
        assert!(started.is_err());
    }

    #[test]
    fn the_health_check_answers_over_http_whatever_the_query() {
        let served = Served::start();
        let (status, meta, body) = read(served.agent.get(served.url("/api/health?probe=1")).call().unwrap());
        assert_eq!(status, 200);
        assert_eq!(meta, "application/json|no-store|");
        assert_eq!(body, json!({ "status": "ok" }));
    }

    #[test]
    fn without_a_token_the_server_asks_for_a_bearer_one() {
        let served = Served::start();
        let (status, meta, body) = read(served.agent.get(served.url("/api/admin/directory")).call().unwrap());
        assert_eq!(status, 401);
        assert_eq!(meta, "application/json|no-store|Bearer");
        assert!(body["error"].is_string());
        let member = served.token(&[]);
        let response = served.agent.get(served.url("/api/admin/directory")).header("authorization", &member).call();
        assert_eq!(read(response.unwrap()).0, 403);
    }

    #[test]
    fn an_admin_change_goes_through_over_http_and_wakes_the_sync() {
        let served = Served::start();
        let admin = served.token(&["amana-admin"]);
        let response = served
            .agent
            .patch(served.url("/api/admin/users/u1"))
            .header("authorization", &admin)
            .header("content-type", "application/json")
            .send(r#"{"enabled":false}"#)
            .unwrap();
        let (status, meta, body) = read(response);
        assert_eq!(status, 204);
        assert_eq!(meta, "application/json|no-store|");
        assert_eq!(body, Value::Null);
        assert_eq!(*served.changes.lock().unwrap(), ["enable u1 =false"]);
        assert_eq!(served.woken.try_iter().count(), 1);
    }

    #[test]
    fn a_person_reads_their_own_page_over_http() {
        let served = Served::start();
        let response = served.agent.get(served.url("/api/me")).header("authorization", &served.token(&[])).call();
        let (status, _, body) = read(response.unwrap());
        assert_eq!(status, 200);
        assert_eq!(body["id"], "u2");
        assert_eq!(body["colleagues"][0]["username"], "camille");
    }

    #[test]
    fn routes_and_methods_are_checked_over_http() {
        let served = Served::start();
        assert_eq!(read(served.agent.get(served.url("/jmap/session")).call().unwrap()).0, 404);
        let (status, _, body) = read(served.agent.delete(served.url("/api/health")).call().unwrap());
        assert_eq!(status, 405);
        assert_eq!(body["error"], "only GET is allowed");
    }

    #[test]
    fn a_body_too_large_is_refused_before_any_route_runs() {
        let served = Served::start();
        let admin = served.token(&["amana-admin"]);
        let name = "a".repeat(MAX_BODY + 1);
        let response = served
            .agent
            .post(served.url("/api/admin/groups"))
            .header("authorization", &admin)
            .send(format!(r#"{{"name":"{name}"}}"#))
            .unwrap();
        let (status, meta, body) = read(response);
        assert_eq!(status, 413);
        assert_eq!(meta, "application/json|no-store|");
        assert_eq!(body["error"], "the request body is too large");
        assert!(served.changes.lock().unwrap().is_empty());
    }

    #[test]
    fn a_slow_client_does_not_hold_up_the_others() {
        use std::io::Write;
        let served = Served::start();
        // Announces a body it never finishes sending, and keeps the connection open.
        let mut slow = std::net::TcpStream::connect(served.address).unwrap();
        write!(slow, "PUT /api/me/delegates HTTP/1.1\r\nhost: {}\r\ncontent-length: 1000\r\n\r\n{{", served.address)
            .unwrap();
        slow.flush().unwrap();
        thread::sleep(std::time::Duration::from_millis(100));
        // Accepted before the slow client gives up.
        let (status, _, _) = read(served.agent.get(served.url("/api/health")).call().unwrap());
        assert_eq!(status, 200);
        drop(slow);
    }

    #[test]
    fn a_domain_check_waiting_on_the_dns_does_not_hold_up_the_others() {
        let served = Served::start();
        let admin = served.token(&["amana-admin"]);
        let checking = {
            let (url, admin) = (served.url("/api/admin/domains/d2/check"), admin.clone());
            thread::spawn(move || read(crate::http::agent().get(url).header("authorization", &admin).call().unwrap()))
        };
        thread::sleep(std::time::Duration::from_millis(200));
        let (status, _, _) =
            read(served.agent.get(served.url("/api/me")).header("authorization", &admin).call().unwrap());
        assert_eq!(status, 200);
        assert!(!checking.is_finished(), "answered only once the DNS had");
        let (status, _, body) = checking.join().unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["records"][0]["status"], "unknown");
    }

    // Requests to other servers, made for the person.

    #[test]
    fn without_mail_no_calendar_remote_image_or_unsubscribing_is_served() {
        let remote = crate::outbound::FakeRemote::start();
        let served = Served::without_mail();
        let member = served.token(&[]);
        let image = format!("/api/image?url={}", remote.url("/logo.png").replace(':', "%3A").replace('/', "%2F"));
        for path in
            [image.as_str(), "/api/calendar/occurrences?from=2026-12-01&to=2026-12-31&zone=UTC", "/jmap/session"]
        {
            let answer = served.agent.get(served.url(path)).header("authorization", &member).call().unwrap();
            assert_eq!(answer.status().as_u16(), 404, "{path}");
        }
        let body = json!({ "url": remote.url("/unsubscribe") }).to_string();
        let post = served.agent.post(served.url("/api/unsubscribe")).header("authorization", &member);
        assert_eq!(post.header("content-type", "application/json").send(&body).unwrap().status().as_u16(), 404);
        assert!(remote.seen.lock().unwrap().is_empty());
    }

    #[test]
    fn a_remote_image_is_fetched_for_a_signed_in_person_only_and_served_as_an_inert_image() {
        let remote = crate::outbound::FakeRemote::start();
        let served = Served::start();
        let path = format!("/api/image?url={}", remote.url("/logo.png").replace(':', "%3A").replace('/', "%2F"));

        let (status, _, _) = read(served.agent.get(served.url(&path)).call().unwrap());
        assert_eq!(status, 401);
        assert!(remote.seen.lock().unwrap().is_empty());

        let member = served.token(&[]);
        let mut answer = served.agent.get(served.url(&path)).header("authorization", &member).call().unwrap();
        assert_eq!(answer.status().as_u16(), 200);
        let header = |name: &str| answer.headers().get(name).unwrap().to_str().unwrap().to_owned();
        assert_eq!(header("content-type"), "image/png");
        assert_eq!(header("x-content-type-options"), "nosniff");
        assert_eq!(header("content-security-policy"), "default-src 'none'; sandbox");
        assert_eq!(answer.body_mut().read_to_vec().unwrap(), crate::outbound::FakeRemote::PNG);
        // The person's token stays here.
        assert!(!remote.seen.lock().unwrap()[0].contains("authorization"));

        let page = format!("/api/image?url={}", remote.url("/page"));
        let (status, _, _) = read(served.agent.get(served.url(&page)).header("authorization", &member).call().unwrap());
        assert_eq!(status, 415);
        let (status, _, _) =
            read(served.agent.post(served.url(&path)).header("authorization", &member).send("").unwrap());
        assert_eq!(status, 405);
    }

    #[test]
    fn one_click_unsubscribing_is_made_here_for_a_signed_in_person() {
        let remote = crate::outbound::FakeRemote::start();
        let served = Served::start();
        let body = json!({ "url": remote.url("/unsubscribe") }).to_string();
        let post = || served.agent.post(served.url("/api/unsubscribe")).header("content-type", "application/json");

        assert_eq!(read(post().send(&body).unwrap()).0, 401);
        assert!(remote.seen.lock().unwrap().is_empty());

        let member = served.token(&[]);
        let (status, _, answer) = read(post().header("authorization", &member).send(&body).unwrap());
        assert_eq!((status, answer), (200, json!({ "status": 200 })));
        assert!(remote.seen.lock().unwrap()[0].ends_with("List-Unsubscribe=One-Click"));
        let (status, _, _) = read(post().header("authorization", &member).send("{}").unwrap());
        assert_eq!(status, 400);
    }

    // The relay, over HTTP, to a stand-in for the mail server.

    /// Answers like the mail server would, by path, and keeps the head (lowercased) and the body
    /// size of every request it gets.
    struct FakeMail {
        address: std::net::SocketAddr,
        seen: Arc<Mutex<Vec<(String, usize)>>>,
    }

    impl FakeMail {
        fn start() -> Self {
            use std::io::{BufRead, BufReader, Read, Write};
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let record = seen.clone();
            thread::spawn(move || {
                for stream in listener.incoming() {
                    let record = record.clone();
                    thread::spawn(move || {
                        let mut stream = stream.unwrap();
                        let mut reader = BufReader::new(stream.try_clone().unwrap());
                        loop {
                            let mut head = String::new();
                            while !head.ends_with("\r\n\r\n") {
                                if reader.read_line(&mut head).unwrap_or(0) == 0 {
                                    return;
                                }
                            }
                            let head = head.to_lowercase();
                            let length = head
                                .lines()
                                .find_map(|l| l.strip_prefix("content-length: "))
                                .map_or(0, |n| n.trim().parse().unwrap());
                            let mut body = vec![0; length];
                            reader.read_exact(&mut body).unwrap();
                            let path = head.split(' ').nth(1).unwrap().to_owned();
                            record.lock().unwrap().push((head, length));
                            if path.starts_with("/jmap/eventsource") {
                                let event = "event: state\ndata: {}\n\n";
                                let open = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n";
                                write!(
                                    stream,
                                    "{open}transfer-encoding: chunked\r\n\r\n{:x}\r\n{event}\r\n",
                                    event.len()
                                )
                                .unwrap();
                                stream.flush().unwrap();
                                // Never ends, as a push channel opened with closeafter=no.
                                thread::sleep(std::time::Duration::from_secs(3600));
                            }
                            let answer = if path == "/jmap/challenge" {
                                "HTTP/1.1 401 Unauthorized\r\nwww-authenticate: Basic realm=\"mail\"\r\n\
                                 www-authenticate: Bearer realm=\"mail\"\r\ncontent-length: 0\r\n\r\n"
                                    .to_owned()
                            } else {
                                let text = format!(r#"{{"received":{length}}}"#);
                                format!(
                                    "HTTP/1.1 200 OK\r\nx-mail-server: 1\r\ncontent-type: application/json\r\n\
                                     content-length: {}\r\n\r\n{text}",
                                    text.len()
                                )
                            };
                            stream.write_all(answer.as_bytes()).unwrap();
                        }
                    });
                }
            });
            Self { address, seen }
        }

        fn url(&self) -> String {
            format!("http://{}", self.address)
        }

        fn seen(&self) -> Vec<(String, usize)> {
            self.seen.lock().unwrap().clone()
        }
    }

    #[test]
    fn a_jmap_request_reaches_the_mail_server_as_it_came() {
        let mail = FakeMail::start();
        let served = Served::relaying(Some(&mail.url()));
        let response = served
            .agent
            .post(served.url("/jmap/?probe=1"))
            .header("authorization", "Bearer the-token")
            .header("x-forwarded-for", "203.0.113.9")
            .header("content-type", "application/json")
            .header("cookie", "proxy-session=s1")
            .send(r#"{"using":[]}"#)
            .unwrap();
        assert_eq!(response.headers()["x-mail-server"], "1");
        let (status, _, body) = read(response);
        assert_eq!(status, 200);
        assert_eq!(body, json!({ "received": 12 }));
        let seen = mail.seen();
        let [(head, 12)] = seen.as_slice() else { panic!("one request expected: {seen:?}") };
        assert!(head.starts_with("post /jmap/?probe=1 http/1.1\r\n"), "{head}");
        assert!(head.contains("\r\nauthorization: bearer the-token\r\n"), "{head}");
        assert!(head.contains(&format!("\r\nhost: {}\r\n", mail.address)), "{head}");
        // What the caller wrote is replaced by the address the relay saw.
        assert!(head.contains("\r\nx-forwarded-for: 127.0.0.1\r\n"), "{head}");
        assert!(!head.contains("cookie"), "{head}");
    }

    #[test]
    fn a_password_never_reaches_the_mail_server() {
        let mail = FakeMail::start();
        let served = Served::relaying(Some(&mail.url()));
        let basic = served.agent.get(served.url("/jmap/session")).header("authorization", "Basic YWRtaW46eA==");
        let (status, meta, body) = read(basic.call().unwrap());
        assert_eq!(status, 401);
        assert_eq!(meta, "application/json|no-store|Bearer");
        assert_eq!(body["error"], "a bearer token is required");
        assert_eq!(read(served.agent.get(served.url("/jmap/session")).call().unwrap()).0, 401);
        assert!(mail.seen().is_empty());
    }

    #[test]
    fn the_browser_is_not_asked_for_a_password_by_the_mail_server() {
        let mail = FakeMail::start();
        let served = Served::relaying(Some(&mail.url()));
        let response =
            served.agent.get(served.url("/jmap/challenge")).header("authorization", "Bearer expired").call().unwrap();
        assert_eq!(response.status(), 401);
        let challenges: Vec<_> = response.headers().get_all("www-authenticate").iter().collect();
        assert_eq!(challenges, ["Bearer"]);
    }

    #[test]
    fn an_upload_larger_than_the_api_limit_streams_through() {
        let mail = FakeMail::start();
        let served = Served::relaying(Some(&mail.url()));
        let blob = vec![b'x'; 1 << 20];
        let response = served
            .agent
            .post(served.url("/jmap/upload/a1/"))
            .header("authorization", "Bearer the-token")
            .header("content-type", "application/octet-stream")
            .send(&blob[..])
            .unwrap();
        assert_eq!(read(response).2, json!({ "received": 1 << 20 }));
    }

    #[test]
    fn push_events_arrive_while_the_channel_stays_open() {
        use std::io::Read;
        let mail = FakeMail::start();
        let served = Served::relaying(Some(&mail.url()));
        let started = std::time::Instant::now();
        let mut response = served
            .agent
            .get(served.url("/jmap/eventsource/?types=*&closeafter=no&ping=30"))
            .header("authorization", "Bearer the-token")
            .call()
            .unwrap();
        assert_eq!(response.headers()["content-type"], "text/event-stream");
        let mut event = [0; 12];
        response.body_mut().as_reader().read_exact(&mut event).unwrap();
        assert_eq!(&event, b"event: state");
        // As it was sent, not once the channel closes.
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn a_mail_server_down_is_reported_as_such() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        let served = Served::relaying(Some(&url));
        let response = served.agent.get(served.url("/jmap/session")).header("authorization", "Bearer t").call();
        let (status, meta, body) = read(response.unwrap());
        assert_eq!(status, 502);
        assert_eq!(meta, "application/json|no-store|");
        assert_eq!(body["error"], "the mail server did not answer");
    }

    #[test]
    fn the_api_routes_stay_the_api_s_when_relaying() {
        let served = Served::relaying(Some("http://127.0.0.1:9"));
        assert_eq!(read(served.agent.get(served.url("/api/health")).call().unwrap()).0, 200);
        assert_eq!(read(served.agent.get(served.url("/api/admin/directory")).call().unwrap()).0, 401);
    }
}
