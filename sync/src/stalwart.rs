//! The mail server's management API (JMAP, `urn:stalwart:jmap`).

use std::collections::{BTreeMap, HashMap};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ureq::Agent;

use crate::api::{DomainRemoval, MailDomain, Mailbox, MailboxChange};
use crate::config::StalwartConfig;
use crate::delegation::{APP_NAMESPACE, Folder, PERSONAL_KEY, ShareChange};
use crate::http::{self, Result};

/// A mail server account (user or group), as the sync needs it.
#[derive(Debug, Clone, PartialEq)]
pub struct MailAccount {
    pub id: String,
    /// "User", "Group", or another account type the sync does not manage.
    pub kind: String,
    pub name: String,
    pub domain_id: String,
    pub description: Option<String>,
    /// Directory id of the user or group this account follows; none when not managed by the sync.
    pub external_id: Option<String>,
    pub member_group_ids: BTreeMap<String, bool>,
    /// Mail server administrator: never touched by the sync.
    pub admin: bool,
    /// Its own permissions (`Inherit` when none); the sync only adds or lifts the sign-in block.
    pub permissions: Value,
}

impl MailAccount {
    /// Signing in is refused: a disabled person keeps their mailbox, and nothing else.
    pub fn sign_in_blocked(&self) -> bool {
        self.permissions["disabledPermissions"]["authenticate"] == true
    }
}

/// The account's permissions with signing in refused, or allowed again, the rest kept.
pub fn with_sign_in(permissions: &Value, allowed: bool) -> Value {
    let mut disabled = permissions["disabledPermissions"].as_object().cloned().unwrap_or_default();
    let enabled = permissions["enabledPermissions"].as_object().cloned().unwrap_or_default();
    if allowed {
        disabled.remove("authenticate");
    } else {
        disabled.insert("authenticate".into(), Value::Bool(true));
    }
    if disabled.is_empty() && enabled.is_empty() {
        json!({ "@type": "Inherit" })
    } else {
        json!({ "@type": "Merge", "enabledPermissions": enabled, "disabledPermissions": disabled })
    }
}

/// Writable fields of an account; unset fields are left as they are.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountFields {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_group_ids: Option<BTreeMap<String, bool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Value>,
}

impl AccountFields {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAccount {
    #[serde(rename = "@type")]
    pub kind: &'static str,
    pub name: String,
    pub domain_id: String,
    #[serde(flatten)]
    pub fields: AccountFields,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAccount {
    id: String,
    #[serde(rename = "@type")]
    kind: Option<String>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    domain_id: Option<String>,
    description: Option<String>,
    external_id: Option<String>,
    member_group_ids: Option<BTreeMap<String, bool>>,
    roles: Option<Roles>,
    permissions: Option<Value>,
}

#[derive(Deserialize)]
struct Roles {
    #[serde(rename = "@type")]
    kind: Option<String>,
}

// '@type' is only returned when asked for once properties are listed.
const ACCOUNT_PROPERTIES: &[&str] =
    &["@type", "name", "domainId", "description", "externalId", "memberGroupIds", "roles", "permissions"];

pub struct Stalwart {
    url: String,
    authorization: String,
    agent: Agent,
    management_account: Option<String>,
    /// Method calls the server takes in one request (`maxCallsInRequest`): more are sent in several.
    max_calls: usize,
}

/// The JMAP minimum (RFC 8620 §2), until the session says otherwise.
const DEFAULT_MAX_CALLS: usize = 16;

impl Stalwart {
    pub fn new(config: StalwartConfig) -> Self {
        Self {
            authorization: authorization(&config.admin),
            url: config.url,
            agent: http::agent(),
            management_account: None,
            max_calls: DEFAULT_MAX_CALLS,
        }
    }

    /// Id of the management account, under which every management object lives.
    pub fn account_id(&mut self) -> Result<String> {
        if let Some(id) = &self.management_account {
            return Ok(id.clone());
        }
        let url = format!("{}/jmap/session", self.url);
        let response = self
            .agent
            .get(&url)
            .header("authorization", &self.authorization)
            .call()
            .map_err(http::unreachable("Stalwart", &url))?;
        #[derive(Deserialize)]
        struct Session {
            #[serde(rename = "primaryAccounts")]
            primary_accounts: BTreeMap<String, String>,
            #[serde(default)]
            capabilities: BTreeMap<String, Value>,
        }
        let session: Session = http::json("Stalwart session", response)?;
        if let Some(max) =
            session.capabilities.get("urn:ietf:params:jmap:core").and_then(|c| c["maxCallsInRequest"].as_u64())
        {
            self.max_calls = (max as usize).max(1);
        }
        let id = session
            .primary_accounts
            .get("urn:stalwart:jmap")
            .cloned()
            .ok_or("Stalwart session: no management account")?;
        self.management_account = Some(id.clone());
        Ok(id)
    }

    /// Runs method calls; fails on any error or rejected change.
    pub fn call(&self, calls: Value) -> Result<Vec<Value>> {
        let rejected = |args: &Value, key: &str| args.get(key).is_some_and(|v| !v.is_null() && v != &json!({}));
        let results = self.call_raw(calls)?;
        if let Some(args) =
            results.iter().find(|args| ["notCreated", "notUpdated", "notDestroyed"].iter().any(|k| rejected(args, k)))
        {
            return Err(format!("Stalwart: change refused: {args}").into());
        }
        Ok(results)
    }

    /// Runs method calls; fails on a method error only, leaving rejected changes to the caller.
    fn call_raw(&self, calls: Value) -> Result<Vec<Value>> {
        self.call_using(&["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], calls)
    }

    /// Mail calls on people's mailboxes, which the server's administrator may make.
    fn mail_call(&self, calls: Value) -> Result<Vec<Value>> {
        self.call_using(&["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], calls)
    }

    /// Runs independent method calls, in as many requests as the server's limit on calls needs.
    /// Makes the account's Sieve script of that name the one that runs, when it has one.
    fn reactivate_script(&self, account_id: &str, name: &str) -> Result<()> {
        const SIEVE: [&str; 2] = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:sieve"];
        let calls = json!([["SieveScript/get", { "accountId": account_id, "properties": ["name", "isActive"] }, "g"]]);
        let results = self.call_using(&SIEVE, calls)?;
        let scripts = results.first().and_then(|r| r["list"].as_array()).cloned().unwrap_or_default();
        let Some(script) = scripts.iter().find(|s| s["name"] == name && s["isActive"] != true) else {
            return Ok(());
        };
        let calls =
            json!([["SieveScript/set", { "accountId": account_id, "onSuccessActivateScript": script["id"] }, "a"]]);
        self.call_using(&SIEVE, calls)?;
        Ok(())
    }

    fn call_using(&self, using: &[&str], calls: Value) -> Result<Vec<Value>> {
        let Value::Array(calls) = calls else {
            return Err("Stalwart: method calls must be a list".into());
        };
        let mut results = Vec::with_capacity(calls.len());
        for chunk in calls.chunks(self.max_calls) {
            results.extend(self.request(using, chunk)?);
        }
        Ok(results)
    }

    fn request(&self, using: &[&str], calls: &[Value]) -> Result<Vec<Value>> {
        let url = format!("{}/jmap/", self.url);
        let body = json!({ "using": using, "methodCalls": calls });
        let response = self
            .agent
            .post(&url)
            .header("authorization", &self.authorization)
            .send_json(&body)
            .map_err(http::unreachable("Stalwart", &url))?;
        #[derive(Deserialize)]
        struct Reply {
            #[serde(rename = "methodResponses")]
            method_responses: Vec<(String, Value, String)>,
        }
        let reply: Reply = http::json("Stalwart", response)?;
        let mut results = Vec::new();
        for (method, args, _) in reply.method_responses {
            if method == "error" {
                return Err(format!("Stalwart {method}: {args}").into());
            }
            results.push(args);
        }
        Ok(results)
    }

    /// Objects of a management type; all of them when `ids` is none.
    pub fn get(&mut self, kind: &str, ids: Option<&[&str]>, properties: Option<&[&str]>) -> Result<Vec<Value>> {
        let mut args = json!({ "accountId": self.account_id()?, "ids": ids });
        if let Some(properties) = properties {
            args["properties"] = json!(properties);
        }
        let mut results = self.call(json!([[format!("x:{kind}/get"), args, "g"]]))?;
        match results.pop().and_then(|mut r| r.get_mut("list").map(Value::take)) {
            Some(Value::Array(list)) => Ok(list),
            _ => Err(format!("Stalwart x:{kind}/get: no list in the response").into()),
        }
    }

    /// Id of the mail domain, created when the server has none of that name. Returns whether it was.
    pub fn ensure_domain(&mut self, name: &str) -> Result<(String, bool)> {
        let existing = self.get("Domain", None, Some(&["name"]))?;
        if let Some(id) = existing.iter().find(|d| d["name"] == name).and_then(|d| d["id"].as_str()) {
            return Ok((id.to_owned(), false));
        }
        let account_id = self.account_id()?;
        let results = self
            .call(json!([["x:Domain/set", { "accountId": account_id, "create": { "d": { "name": name } } }, "c"]]))?;
        let id =
            results[0]["created"]["d"]["id"].as_str().ok_or("Stalwart x:Domain/set: no id for the created domain")?;
        Ok((id.to_owned(), true))
    }

    pub fn accounts(&mut self) -> Result<Vec<MailAccount>> {
        let list = self.get("Account", None, Some(ACCOUNT_PROPERTIES))?;
        list.into_iter()
            .map(|value| {
                let a: RawAccount = serde_json::from_value(value)?;
                // Matching relies on the type: never guess it.
                let kind = a.kind.ok_or_else(|| format!("Stalwart account {}: no @type in the response", a.id))?;
                Ok(MailAccount {
                    id: a.id,
                    kind,
                    name: a.name,
                    domain_id: a.domain_id.unwrap_or_default(),
                    description: a.description,
                    external_id: a.external_id,
                    member_group_ids: a.member_group_ids.unwrap_or_default(),
                    admin: a.roles.and_then(|r| r.kind).as_deref() == Some("Admin"),
                    permissions: a.permissions.unwrap_or_else(|| json!({ "@type": "Inherit" })),
                })
            })
            .collect()
    }

    /// Creates and updates accounts in one request. The server applies each change on its own:
    /// those it refused are returned, by creation key or account id, with its reason, so one
    /// account it turns down does not stop the others.
    pub fn set_accounts(
        &mut self,
        create: &BTreeMap<String, NewAccount>,
        update: &BTreeMap<String, AccountFields>,
    ) -> Result<BTreeMap<String, Value>> {
        if create.is_empty() && update.is_empty() {
            return Ok(BTreeMap::new());
        }
        let account_id = self.account_id()?;
        let results = self.call_raw(
            json!([["x:Account/set", { "accountId": account_id, "create": create, "update": update }, "s"]]),
        )?;
        Ok(refusals(&results))
    }

    /// The folders of these mailboxes, by account id, with whom each is shared.
    pub fn folders(&mut self, account_ids: &[String]) -> Result<HashMap<String, Vec<Folder>>> {
        if account_ids.is_empty() {
            return Ok(HashMap::new());
        }
        // Reads the session first: its limit on calls splits the requests.
        self.account_id()?;
        let calls: Vec<Value> = account_ids
            .iter()
            .map(|id| json!(["Mailbox/get", { "accountId": id, "properties": ["shareWith", "metadata"] }, id]))
            .collect();
        let results = self.call_using(
            &["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:metadata"],
            Value::Array(calls),
        )?;
        Ok(account_ids
            .iter()
            .zip(results)
            .map(|(account, result)| {
                let folders = result["list"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|m| {
                        let share_with = m["shareWith"]
                            .as_object()
                            .map(|o| o.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                            .unwrap_or_default();
                        let personal = m["metadata"][APP_NAMESPACE][PERSONAL_KEY] == "true";
                        Some(Folder { id: m["id"].as_str()?.to_owned(), share_with, personal })
                    })
                    .collect();
                (account.clone(), folders)
            })
            .collect())
    }

    /// Shares folders as planned, with one call per mailbox.
    pub fn set_shares(&mut self, changes: &[ShareChange]) -> Result<()> {
        let mut by_account: BTreeMap<&str, serde_json::Map<String, Value>> = BTreeMap::new();
        for change in changes {
            by_account
                .entry(&change.account)
                .or_default()
                .insert(change.folder.clone(), json!({ "shareWith": change.share_with }));
        }
        let calls: Vec<Value> = by_account
            .into_iter()
            .map(|(account, update)| json!(["Mailbox/set", { "accountId": account, "update": update }, account]))
            .collect();
        if calls.is_empty() {
            return Ok(());
        }
        self.account_id()?;
        let rejected = |args: &Value| args.get("notUpdated").is_some_and(|v| !v.is_null() && v != &json!({}));
        if let Some(args) = self.mail_call(Value::Array(calls))?.iter().find(|args| rejected(args)) {
            return Err(format!("Stalwart Mailbox/set: sharing refused: {args}").into());
        }
        Ok(())
    }

    /// Deletes a mailbox and all its mail, for good: once a departed person's retention is over.
    pub fn purge_account(&mut self, account_id: &str) -> Result<()> {
        let id = self.account_id()?;
        self.call(json!([["x:Account/set", { "accountId": id, "destroy": [account_id] }, "d"]]))?;
        Ok(())
    }

    /// Applies settings changed in the data store (directories, milters) without a restart.
    pub fn reload_settings(&mut self) -> Result<()> {
        let account_id = self.account_id()?;
        let create = json!({ "reload": { "@type": "ReloadSettings" } });
        self.call(json!([["x:Action/set", { "accountId": account_id, "create": create }, "r"]]))?;
        Ok(())
    }
}

/// The mail server as Amana's backend sees it.
impl crate::api::MailServer for Stalwart {
    fn in_use(&mut self, local_part: &str) -> Result<bool> {
        Ok(self.accounts()?.iter().any(|account| account.name == local_part))
    }

    fn mailboxes(&mut self) -> Result<HashMap<String, Mailbox>> {
        let domains: HashMap<String, String> = self
            .get("Domain", None, Some(&["name"]))?
            .into_iter()
            .filter_map(|d| Some((d["id"].as_str()?.to_owned(), d["name"].as_str()?.to_owned())))
            .collect();
        let list = self.get("Account", None, Some(&["externalId", "usedDiskQuota", "quotas", "aliases"]))?;
        Ok(list
            .into_iter()
            .filter_map(|account| {
                let id = account["externalId"].as_str()?.to_owned();
                let mut aliases: Vec<String> = account["aliases"]
                    .as_object()
                    .map(|map| {
                        map.values()
                            .filter_map(|a| {
                                let domain = domains.get(a["domainId"].as_str()?)?;
                                Some(format!("{}@{domain}", a["name"].as_str()?))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                aliases.sort();
                let used = account["usedDiskQuota"].as_u64().unwrap_or(0);
                let limit = account["quotas"]["maxDiskQuota"].as_u64();
                Some((id, Mailbox { used, limit, aliases }))
            })
            .collect())
    }

    fn set_limit(&mut self, directory_id: &str, limit: Option<u64>) -> Result<bool> {
        let Some(account) = self.accounts()?.into_iter().find(|a| a.external_id.as_deref() == Some(directory_id))
        else {
            return Ok(false);
        };
        // `quotas` is written whole: the account's other quotas, set on the mail server, are read
        // first and kept.
        let current = self.get("Account", Some(&[account.id.as_str()]), Some(&["quotas"]))?;
        let quotas = with_disk_limit(current.first().map_or(&Value::Null, |a| &a["quotas"]), limit);
        let account_id = self.account_id()?;
        let update = json!({ account.id.clone(): { "quotas": quotas } });
        let responses =
            self.call_raw(json!([["x:Account/set", { "accountId": account_id, "update": update }, "s"]]))?;
        if let Some(refused) = responses.first().and_then(|r| r["notUpdated"].as_object())
            && !refused.is_empty()
        {
            return Err(
                format!("Stalwart account {}: limit refused: {}", account.id, Value::from(refused.clone())).into()
            );
        }
        Ok(true)
    }

    fn set_aliases(&mut self, directory_id: &str, aliases: &[String]) -> Result<MailboxChange> {
        let Some(account) = self.accounts()?.into_iter().find(|a| a.external_id.as_deref() == Some(directory_id))
        else {
            return Ok(MailboxChange::NoMailbox);
        };
        let domains = self.domains()?;
        let mut map = serde_json::Map::new();
        for (i, address) in aliases.iter().enumerate() {
            let (local, domain) = address.split_once('@').ok_or_else(|| format!("alias {address}: no domain"))?;
            let domain =
                domains.iter().find(|d| d.name == domain).ok_or_else(|| format!("alias {address}: unknown domain"))?;
            map.insert(i.to_string(), json!({ "name": local, "domainId": domain.id, "enable": true }));
        }
        let account_id = self.account_id()?;
        let update = json!({ account.id.clone(): { "aliases": map } });
        let responses =
            self.call_raw(json!([["x:Account/set", { "accountId": account_id, "update": update }, "s"]]))?;
        match responses.first().and_then(|r| r["notUpdated"][&account.id].as_object()) {
            None => Ok(MailboxChange::Done),
            Some(refusal) if refusal.get("type").and_then(Value::as_str) == Some("primaryKeyViolation") => {
                Ok(MailboxChange::Taken)
            }
            Some(refusal) => {
                Err(format!("Stalwart account {}: aliases refused: {}", account.id, Value::from(refusal.clone()))
                    .into())
            }
        }
    }

    fn domains(&mut self) -> Result<Vec<MailDomain>> {
        Ok(self
            .get("Domain", None, Some(&["name", "dnsZoneFile"]))?
            .into_iter()
            .filter_map(|d| {
                Some(MailDomain {
                    id: d["id"].as_str()?.to_owned(),
                    name: d["name"].as_str()?.to_owned(),
                    zone: d["dnsZoneFile"].as_str().unwrap_or_default().to_owned(),
                })
            })
            .collect())
    }

    fn create_domain(&mut self, name: &str) -> Result<Option<String>> {
        let (id, created) = self.ensure_domain(name)?;
        Ok(created.then_some(id))
    }

    fn set_auto_reply(&mut self, directory_id: &str, text: Option<&str>) -> Result<bool> {
        let Some(account) = self.accounts()?.into_iter().find(|a| a.external_id.as_deref() == Some(directory_id))
        else {
            return Ok(false);
        };
        let singleton = match text {
            Some(text) => {
                json!({ "isEnabled": true, "subject": null, "textBody": text, "fromDate": null, "toDate": null })
            }
            None => json!({ "isEnabled": false }),
        };
        let calls =
            json!([["VacationResponse/set", { "accountId": account.id, "update": { "singleton": singleton } }, "v"]]);
        let results =
            self.call_using(&["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:vacationresponse"], calls)?;
        if let Some(refused) = results.first().and_then(|r| r["notUpdated"].as_object()).filter(|o| !o.is_empty()) {
            return Err(format!(
                "Stalwart account {}: automatic reply refused: {}",
                account.id,
                Value::from(refused.clone())
            )
            .into());
        }
        // The mail server runs one Sieve script at a time, and its automatic reply was the one: the
        // person's own, where the web app keeps their filters and reply, runs again.
        if text.is_none() {
            self.reactivate_script(&account.id, "amana")?;
        }
        Ok(true)
    }

    fn delete_domain(&mut self, id: &str) -> Result<DomainRemoval> {
        if !self.domains()?.iter().any(|d| d.id == id) {
            return Ok(DomainRemoval::NotFound);
        }
        let accounts = self.get("Account", None, Some(&["domainId", "aliases"]))?;
        let uses = |account: &Value| {
            account["domainId"] == id
                || account["aliases"].as_object().is_some_and(|map| map.values().any(|a| a["domainId"] == id))
        };
        if accounts.iter().any(uses) {
            return Ok(DomainRemoval::InUse);
        }
        // The DKIM keys the server made for it go first: a domain with keys cannot be removed.
        let keys: Vec<String> = self
            .get("DkimSignature", None, Some(&["domainId"]))?
            .into_iter()
            .filter(|key| key["domainId"] == id)
            .filter_map(|key| key["id"].as_str().map(str::to_owned))
            .collect();
        let account_id = self.account_id()?;
        self.call(json!([
            ["x:DkimSignature/set", { "accountId": account_id, "destroy": keys }, "k"],
            ["x:Domain/set", { "accountId": account_id, "destroy": [id] }, "d"]
        ]))?;
        Ok(DomainRemoval::Done)
    }
}

/// An account's quotas with the storage limit set, or lifted, the others kept.
fn with_disk_limit(quotas: &Value, limit: Option<u64>) -> Value {
    let mut quotas = quotas.as_object().cloned().unwrap_or_default();
    match limit {
        Some(bytes) => quotas.insert("maxDiskQuota".into(), json!(bytes)),
        None => quotas.remove("maxDiskQuota"),
    };
    Value::Object(quotas)
}

/// The changes a `/set` call refused, by creation key or object id, with the server's reason.
fn refusals(results: &[Value]) -> BTreeMap<String, Value> {
    let mut refused = BTreeMap::new();
    for args in results {
        for key in ["notCreated", "notUpdated", "notDestroyed"] {
            for (id, reason) in args[key].as_object().into_iter().flatten() {
                refused.insert(id.clone(), reason.clone());
            }
        }
    }
    refused
}

/// How the sync signs in to the management API: `user:password` as Basic, or else an API key as a bearer token.
fn authorization(admin: &str) -> String {
    if admin.contains(':') { format!("Basic {}", STANDARD.encode(admin)) } else { format!("Bearer {admin}") }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    use super::*;

    /// A mail server taking at most `max` calls in a request, as Stalwart does, refusing the whole
    /// request beyond. Records the number of calls of each request.
    fn server(max: usize) -> (String, Arc<Mutex<Vec<usize>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let path = line.split(' ').nth(1).unwrap().to_owned();
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':')
                        && name.eq_ignore_ascii_case("content-length")
                    {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let (status, reply) = if path == "/jmap/session" {
                    let core = json!({ "maxCallsInRequest": max });
                    (
                        200,
                        json!({ "primaryAccounts": { "urn:stalwart:jmap": "m" }, "capabilities": { "urn:ietf:params:jmap:core": core } }),
                    )
                } else {
                    let request: Value = serde_json::from_slice(&body).unwrap();
                    let calls = request["methodCalls"].as_array().unwrap().clone();
                    log.lock().unwrap().push(calls.len());
                    if calls.len() > max {
                        (400, json!({ "type": "urn:ietf:params:jmap:error:limit", "limit": "maxCallsInRequest" }))
                    } else {
                        let responses: Vec<Value> = calls
                            .iter()
                            .map(|c| {
                                let account = c[1]["accountId"].as_str().unwrap();
                                let list = json!([{ "id": format!("inbox-{account}") }]);
                                json!(["Mailbox/get", { "accountId": account, "list": list }, c[2]])
                            })
                            .collect();
                        (200, json!({ "methodResponses": responses }))
                    }
                };
                let text = reply.to_string();
                let head =
                    format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}", text.len());
                write!(stream, "{head}\r\nconnection: close\r\n\r\n{text}").unwrap();
            }
        });
        (url, seen)
    }

    #[test]
    fn reads_the_folders_of_more_mailboxes_than_one_request_takes() {
        let (url, seen) = server(16);
        let mut stalwart = Stalwart::new(StalwartConfig { url, admin: "admin:secret".into() });
        let accounts: Vec<String> = (0..40).map(|i| format!("a{i}")).collect();

        let folders = stalwart.folders(&accounts).unwrap();

        assert_eq!(*seen.lock().unwrap(), [16, 16, 8]);
        assert_eq!(folders.len(), 40);
        // Each mailbox gets its own answer, across the requests.
        assert_eq!(folders["a39"][0].id, "inbox-a39");
        assert_eq!(folders["a0"][0].id, "inbox-a0");
    }

    #[test]
    fn reads_which_changes_the_server_refused() {
        let results = [json!({
            "created": { "user-u1": { "id": "a" } },
            "notCreated": { "user-u2": { "type": "primaryKeyViolation" } },
            "updated": { "b": null },
            "notUpdated": { "c": { "type": "invalidProperties" } },
            "notDestroyed": null,
        })];
        let refused = refusals(&results);
        assert_eq!(refused.keys().collect::<Vec<_>>(), ["c", "user-u2"]);
        assert_eq!(refused["user-u2"]["type"], "primaryKeyViolation");
        assert!(refusals(&[json!({ "created": {}, "notCreated": {} })]).is_empty());
    }

    #[test]
    fn a_storage_limit_leaves_the_account_s_other_quotas_alone() {
        let quotas = json!({ "maxDiskQuota": 5_000, "otherQuota": 3 });
        assert_eq!(with_disk_limit(&quotas, Some(9_000)), json!({ "maxDiskQuota": 9_000, "otherQuota": 3 }));
        assert_eq!(with_disk_limit(&quotas, None), json!({ "otherQuota": 3 }));
        assert_eq!(with_disk_limit(&Value::Null, Some(1)), json!({ "maxDiskQuota": 1 }));
    }

    #[test]
    fn signs_in_with_a_password_or_an_api_key() {
        assert_eq!(authorization("admin:secret"), format!("Basic {}", STANDARD.encode("admin:secret")));
        assert_eq!(authorization("API_abc"), "Bearer API_abc");
    }
}
