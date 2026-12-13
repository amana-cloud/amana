//! Brings the identity provider and mail server settings in line with the configuration. Idempotent.
//! The identity provider's are set up on every instance, the mail server's only with mail.

use serde_json::{Value, json};

use crate::config::{Config, Milter};
use crate::directory::DirectoryProvider;
use crate::http::Result;
use crate::stalwart::Stalwart;

/// The identity provider: the claims of the apps' tokens, the mail server's scopes when there is
/// one, the client this service signs people in as, and the attributes people carry.
pub fn identity(directory: &mut dyn DirectoryProvider, config: &Config) -> Result<()> {
    let mail = config.stalwart.is_some();
    for name in directory.ensure_token_claims(&config.oidc.audience)? {
        println!("+ identity provider: {name} in {} tokens", config.oidc.audience);
    }
    if mail {
        for name in directory.ensure_mail_scopes(&config.oidc.audience)? {
            println!("+ identity provider: scope {name} for {}", config.oidc.audience);
        }
    }
    if let Some(sessions) = &config.sessions {
        // The client this service signs people in as: its tokens carry the same claims and scopes
        // as the apps', and name the apps' client, whose tokens the mail server and the API take.
        let client = &sessions.client_id;
        for name in directory.ensure_token_claims(client)? {
            println!("+ identity provider: {name} in {client} tokens");
        }
        if mail {
            for name in directory.ensure_mail_scopes(client)? {
                println!("+ identity provider: scope {name} for {client}");
            }
        }
        for name in directory.ensure_audience(client, &config.oidc.audience)? {
            println!("+ identity provider: {name} in {client} tokens");
        }
        // Read, not set: a client the administrator keeps from taking passwords stays so.
        let takes = directory.takes_passwords(client)?;
        if sessions.passwords.swap(takes, std::sync::atomic::Ordering::Relaxed) != takes {
            let state = if takes { "offered" } else { "not offered: the provider's page only" };
            println!("+ identity provider: signing in with a password {state}");
        }
    }
    for name in directory.ensure_user_attributes()? {
        println!("+ identity provider: user attribute {name}");
    }
    Ok(())
}

/// The mail server: the identity provider it trusts, the antivirus, and the limits on sending.
/// `reload_pending` outlives a failed attempt: a change made by a round whose reload (or a later
/// step) failed is not seen as a change by the next round, which must still reload it.
pub fn mail(stalwart: &mut Stalwart, config: &Config, domain_id: &str, reload_pending: &mut bool) -> Result<()> {
    *reload_pending |= trust_identity_provider(stalwart, config, domain_id)?;
    *reload_pending |= forget_unused_oidc_directories(stalwart, config)?;
    if let Some(milter) = &config.milter {
        *reload_pending |= scan_with_antivirus(stalwart, milter)?;
    }
    if config.api.is_some() {
        *reload_pending |= know_people_behind_the_relay(stalwart)?;
    }
    *reload_pending |= limit_sending(stalwart, config.send_limit)?;
    *reload_pending |= spare_colleagues_from_flood_limits(stalwart)?;
    reload_if_pending(reload_pending, || stalwart.reload_settings())
}

/// Reloads the mail server's settings when a change waits for it, and only clears the wait once
/// the reload went through.
fn reload_if_pending(pending: &mut bool, reload: impl FnOnce() -> Result<()>) -> Result<()> {
    if !*pending {
        return Ok(());
    }
    reload()?;
    *pending = false;
    println!("+ mail server: settings reloaded");
    Ok(())
}

/// What the mail server does with a token that carries none of its scopes (`MAIL_SCOPES`, which the
/// apps ask for): refuses it. Taken as it is, such a token would hold every right of the account,
/// whatever it was issued or exchanged for.
const UNSCOPED_TOKENS: &str = "reject";

/// The mail server's OIDC directory for the issuer, as `trust_identity_provider` finds it.
#[derive(Debug, PartialEq)]
enum OidcDirectory {
    /// One already names the issuer.
    Current(String),
    /// The one authentication uses names another issuer (the provider moved, a new port for
    /// one): it is pointed at the new one. A second directory beside it would keep the old
    /// issuer, which the mail server then tries to reach at every settings reload.
    Moved(String),
    /// None yet.
    Missing,
}

fn oidc_directory(directories: &[Value], authentication: &[Value], issuer: &str) -> OidcDirectory {
    let oidc = |d: &&Value| d["@type"] == "Oidc";
    let id = |d: &Value| d["id"].as_str().map(str::to_owned);
    if let Some(found) = directories.iter().filter(oidc).find(|d| d["issuerUrl"] == issuer).and_then(id) {
        return OidcDirectory::Current(found);
    }
    let used = authentication.first().and_then(|a| a["directoryId"].as_str());
    match directories.iter().filter(oidc).find(|d| used.is_some_and(|used| d["id"] == used)).and_then(id) {
        Some(found) => OidcDirectory::Moved(found),
        None => OidcDirectory::Missing,
    }
}

/// Makes the mail server accept the identity provider's access tokens: an OIDC
/// directory for the issuer, used for authentication and by the mail domain.
/// Returns true when something changed.
fn trust_identity_provider(stalwart: &mut Stalwart, config: &Config, domain_id: &str) -> Result<bool> {
    let account_id = stalwart.account_id()?;
    let directories = stalwart.get("Directory", None, None)?;
    let domain = stalwart.get("Domain", Some(&[domain_id]), Some(&["directoryId"]))?;
    let authentication = stalwart.get("Authentication", Some(&["singleton"]), Some(&["directoryId"]))?;

    let mut changed = false;
    let directory_id = match oidc_directory(&directories, &authentication, &config.oidc.issuer) {
        OidcDirectory::Current(id) => id,
        OidcDirectory::Moved(id) => {
            stalwart.call(json!([["x:Directory/set", {
                "accountId": account_id,
                "update": { id.as_str(): { "issuerUrl": config.oidc.issuer } },
            }, "u"]]))?;
            changed = true;
            println!("+ mail server: OIDC directory moved to {}", config.oidc.issuer);
            id
        }
        OidcDirectory::Missing => {
            let oidc = json!({
                "@type": "Oidc",
                "description": format!("{} (realm {})", config.provider.kind.name(), config.provider.realm),
                "issuerUrl": config.oidc.issuer,
                "claimUsername": "preferred_username",
                "usernameDomain": config.domain,
                "acceptedAudiences": { config.oidc.audience.as_str(): true },
                "unscopedTokens": UNSCOPED_TOKENS,
            });
            let results = stalwart
                .call(json!([["x:Directory/set", { "accountId": account_id, "create": { "oidc": oidc } }, "c"]]))?;
            let id = results[0]["created"]["oidc"]["id"]
                .as_str()
                .ok_or("Stalwart x:Directory/set: no id for the created directory")?
                .to_owned();
            changed = true;
            println!("+ mail server: OIDC directory for {}", config.oidc.issuer);
            id
        }
    };
    // A directory set up before the apps asked for the mail server's scopes took unscoped tokens.
    let current = directories.iter().find(|d| d["id"] == directory_id.as_str());
    if current.is_some_and(|d| d["unscopedTokens"] != UNSCOPED_TOKENS) {
        stalwart.call(json!([["x:Directory/set", {
            "accountId": account_id,
            "update": { directory_id.as_str(): { "unscopedTokens": UNSCOPED_TOKENS } },
        }, "s"]]))?;
        changed = true;
        println!("+ mail server: refuses tokens without one of its scopes");
    }
    let points_to =
        |list: &[serde_json::Value]| list.first().is_some_and(|o| o["directoryId"] == directory_id.as_str());
    if !points_to(&authentication) || !points_to(&domain) {
        stalwart.call(json!([
            ["x:Authentication/set", { "accountId": account_id, "update": { "singleton": { "directoryId": directory_id } } }, "a"],
            ["x:Domain/set", { "accountId": account_id, "update": { domain_id: { "directoryId": directory_id } } }, "m"],
        ]))?;
        changed = true;
        println!("+ mail server: authenticates with the identity provider");
    }
    Ok(changed)
}

/// Removes the OIDC directories for the mail domain that neither authentication nor any domain
/// uses: ones an earlier issuer address left behind, from before `OidcDirectory::Moved`. The mail
/// server fetches every directory's issuer metadata before it opens its ports, waiting 30 seconds
/// on each issuer it cannot reach.
fn forget_unused_oidc_directories(stalwart: &mut Stalwart, config: &Config) -> Result<bool> {
    let directories = stalwart.get("Directory", None, None)?;
    let authentication = stalwart.get("Authentication", Some(&["singleton"]), Some(&["directoryId"]))?;
    let domains = stalwart.get("Domain", None, Some(&["directoryId"]))?;
    let unused = unused_oidc_directories(&directories, &authentication, &domains, &config.domain);
    if unused.is_empty() {
        return Ok(false);
    }
    let account_id = stalwart.account_id()?;
    stalwart.call(json!([["x:Directory/set", { "accountId": account_id, "destroy": unused }, "x"]]))?;
    for directory in directories.iter().filter(|d| d["id"].as_str().is_some_and(|id| unused.iter().any(|u| u == id))) {
        println!("- mail server: unused OIDC directory for {}", directory["issuerUrl"].as_str().unwrap_or("?"));
    }
    Ok(true)
}

/// Ids of the OIDC directories for the mail domain that no authentication or domain points to.
fn unused_oidc_directories(
    directories: &[Value],
    authentication: &[Value],
    domains: &[Value],
    mail_domain: &str,
) -> Vec<String> {
    let used = |id: &str| authentication.iter().chain(domains).any(|o| o["directoryId"] == id);
    directories
        .iter()
        .filter(|d| d["@type"] == "Oidc" && d["usernameDomain"] == mail_domain)
        .filter_map(|d| d["id"].as_str())
        .filter(|id| !used(id))
        .map(str::to_owned)
        .collect()
}

/// The web app reaches the mail server through this service's relay (relay.rs), which names the
/// person in X-Forwarded-For: the mail server bans and rate-limits that address, not the relay's,
/// so one person tripping a ban does not cut everyone's mail. Its HTTP must then be reachable from
/// the relay only, as nobody else's header is to be believed.
fn know_people_behind_the_relay(stalwart: &mut Stalwart) -> Result<bool> {
    let http = stalwart.get("Http", Some(&["singleton"]), Some(&["clientIpSource", "forwardedHops"]))?;
    let Some(patch) = relay_patch(http.first()) else { return Ok(false) };
    let account_id = stalwart.account_id()?;
    stalwart.call(json!([["x:Http/set", { "accountId": account_id, "update": { "singleton": patch } }, "h"]]))?;
    println!("+ mail server: reads people's addresses from the relay");
    Ok(true)
}

/// What to change for the mail server to read the address the relay adds, nothing when it does.
fn relay_patch(http: Option<&serde_json::Value>) -> Option<serde_json::Value> {
    let wanted = json!({ "clientIpSource": "xForwardedFor", "forwardedHops": 1 });
    let current = http?;
    let set = wanted.as_object()?.iter().all(|(key, value)| &current[key] == value);
    (!set).then_some(wanted)
}

/// Makes the mail server pass every message to the antivirus before accepting it.
fn scan_with_antivirus(stalwart: &mut Stalwart, milter: &Milter) -> Result<bool> {
    let milters = stalwart.get("MtaMilter", None, None)?;
    if milters.iter().any(|m| m["host"] == milter.host.as_str() && m["port"] == milter.port) {
        return Ok(false);
    }
    let account_id = stalwart.account_id()?;
    let create = json!({ "milter": { "host": milter.host, "port": milter.port, "stages": { "data": true } } });
    stalwart.call(json!([["x:MtaMilter/set", { "accountId": account_id, "create": create }, "c"]]))?;
    println!("+ mail server: antivirus milter {}:{}", milter.host, milter.port);
    Ok(true)
}

/// Names the sync's own limit among the mail server's, which it leaves alone.
const SEND_LIMIT: &str = "Amana: messages each account sends in an hour";

/// Limits the messages each account sends: from the web app or a mail client alike, as the mail
/// server counts them by who signed in. A compromised account cannot then send without bound and
/// get the domain's mail refused elsewhere. Mail received from other servers is not counted.
fn limit_sending(stalwart: &mut Stalwart, limit: Option<u64>) -> Result<bool> {
    let throttles = stalwart.get("MtaInboundThrottle", None, None)?;
    let ours = throttles.iter().find(|t| t["description"] == SEND_LIMIT);
    let Some(mut change) = send_limit_change(ours, limit) else { return Ok(false) };
    change["accountId"] = json!(stalwart.account_id()?);
    stalwart.call(json!([["x:MtaInboundThrottle/set", change, "t"]]))?;
    match limit {
        Some(count) => println!("+ mail server: each account sends at most {count} messages an hour"),
        None => println!("+ mail server: no limit on the messages accounts send"),
    }
    Ok(true)
}

/// The mail server's limits on mail from one domain to one person (25 an hour out of the box) are
/// meant for other servers flooding someone. Applied to the organization's own domain, they would
/// cap what all colleagues together send one person, a shared mailbox above all, and mail past the
/// cap is lost without a word. They are kept for mail from elsewhere only: each account's own
/// sending is limited by `limit_sending`.
fn spare_colleagues_from_flood_limits(stalwart: &mut Stalwart) -> Result<bool> {
    let throttles = stalwart.get("MtaInboundThrottle", None, None)?;
    let updates: serde_json::Map<String, serde_json::Value> =
        throttles.iter().filter_map(|t| Some((t["id"].as_str()?.to_owned(), flood_limit_patch(t)?))).collect();
    if updates.is_empty() {
        return Ok(false);
    }
    let account_id = stalwart.account_id()?;
    stalwart.call(json!([["x:MtaInboundThrottle/set", { "accountId": account_id, "update": updates }, "t"]]))?;
    println!("+ mail server: limits on mail from one domain to one person apply to other servers only");
    Ok(true)
}

/// What to change for a limit keyed by sender domain and recipient to spare signed-in senders:
/// nothing for other limits, or one already limited to some condition of its own.
fn flood_limit_patch(throttle: &serde_json::Value) -> Option<serde_json::Value> {
    let keys = throttle["key"].as_object()?;
    let by_domain_and_recipient =
        keys.get("senderDomain") == Some(&json!(true)) && keys.get("rcpt") == Some(&json!(true));
    let unconditional = throttle["match"]["else"] == "true"
        && throttle["match"]["match"].as_object().is_none_or(serde_json::Map::is_empty);
    (by_domain_and_recipient && unconditional)
        .then(|| json!({ "match": { "match": {}, "else": "is_empty(authenticated_as)" } }))
}

/// The `x:MtaInboundThrottle/set` arguments that bring the sync's limit in line, none when it is.
fn send_limit_change(current: Option<&serde_json::Value>, limit: Option<u64>) -> Option<serde_json::Value> {
    let id = current.and_then(|t| t["id"].as_str());
    let Some(count) = limit else { return id.map(|id| json!({ "destroy": [id] })) };
    let wanted = json!({
        "description": SEND_LIMIT,
        "enable": true,
        "key": { "authenticatedAs": true },
        // Only who signed in: other servers' mail has nobody to count against.
        "match": { "match": {}, "else": "!is_empty(authenticated_as)" },
        "rate": { "count": count, "period": 3_600_000 },
    });
    match (id, current) {
        (Some(id), Some(current)) => {
            let same = wanted.as_object()?.iter().all(|(key, value)| &current[key] == value);
            (!same).then(|| json!({ "update": { id: wanted } }))
        }
        _ => Some(json!({ "create": { "limit": wanted } })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn oidc(id: &str, issuer: &str) -> Value {
        json!({ "@type": "Oidc", "id": id, "issuerUrl": issuer })
    }

    #[test]
    fn the_directory_naming_the_issuer_is_kept() {
        let directories = [json!({ "@type": "Internal", "id": "i" }), oidc("a", "http://idp:8592/realms/amana")];
        let authentication = [json!({ "directoryId": "a" })];
        let found = oidc_directory(&directories, &authentication, "http://idp:8592/realms/amana");
        assert_eq!(found, OidcDirectory::Current("a".into()));
    }

    #[test]
    fn the_directory_in_use_follows_an_issuer_that_moved() {
        let directories = [oidc("a", "http://idp:8080/realms/amana")];
        let authentication = [json!({ "directoryId": "a" })];
        let found = oidc_directory(&directories, &authentication, "http://idp:8592/realms/amana");
        assert_eq!(found, OidcDirectory::Moved("a".into()));
    }

    #[test]
    fn a_directory_authentication_does_not_use_is_left_alone() {
        let directories = [json!({ "@type": "Internal", "id": "i" }), oidc("a", "http://other/realms/x")];
        let authentication = [json!({ "directoryId": "i" })];
        assert_eq!(
            oidc_directory(&directories, &authentication, "http://idp:8592/realms/amana"),
            OidcDirectory::Missing
        );
        assert_eq!(oidc_directory(&[], &[], "http://idp:8592/realms/amana"), OidcDirectory::Missing);
    }

    #[test]
    fn oidc_directories_for_the_mail_domain_that_nothing_uses_are_forgotten() {
        let ours = |id: &str, port: u16| json!({ "@type": "Oidc", "id": id, "issuerUrl": format!("http://idp:{port}/realms/amana"), "usernameDomain": "amana.test" });
        let directories = [
            json!({ "@type": "Internal", "id": "i" }),
            ours("old", 18080),
            ours("older", 8080),
            ours("current", 8592),
            ours("other-domain", 9000),
            json!({ "@type": "Oidc", "id": "elsewhere", "usernameDomain": "other.test" }),
        ];
        let authentication = [json!({ "directoryId": "current" })];
        let domains = [json!({ "directoryId": "current" }), json!({ "directoryId": "other-domain" })];
        assert_eq!(unused_oidc_directories(&directories, &authentication, &domains, "amana.test"), ["old", "older"]);
        // Nothing left over: nothing removed.
        assert!(unused_oidc_directories(&directories[3..4], &authentication, &domains, "amana.test").is_empty());
    }

    #[test]
    fn a_reload_that_failed_is_tried_again_until_it_goes_through() {
        let mut pending = true;
        assert!(reload_if_pending(&mut pending, || Err("mail server down".into())).is_err());
        assert!(pending);
        let mut reloads = 0;
        reload_if_pending(&mut pending, || {
            reloads += 1;
            Ok(())
        })
        .unwrap();
        assert!(!pending);
        // Nothing waits any more: no reload.
        reload_if_pending(&mut pending, || panic!("reloaded without a change")).unwrap();
        assert_eq!(reloads, 1);
    }

    #[test]
    fn colleagues_writing_to_one_person_are_spared_the_flood_limit() {
        // As the mail server has it out of the box.
        let flood = json!({
            "id": "f", "description": "Sender address to recipient throttle",
            "key": { "senderDomain": true, "rcpt": true },
            "match": { "match": {}, "else": "true" },
            "rate": { "count": 25, "period": 3_600_000 },
        });
        assert_eq!(
            flood_limit_patch(&flood),
            Some(json!({ "match": { "match": {}, "else": "is_empty(authenticated_as)" } }))
        );
        // Once changed, or limited to a condition of the operator's: left alone.
        let mut spared = flood.clone();
        spared["match"]["else"] = json!("is_empty(authenticated_as)");
        assert_eq!(flood_limit_patch(&spared), None);
        // Other limits: left alone.
        let by_address = json!({ "id": "i", "key": { "remoteIp": true }, "match": { "match": {}, "else": "true" } });
        assert_eq!(flood_limit_patch(&by_address), None);
    }

    #[test]
    fn each_account_s_sending_is_limited_as_configured() {
        let created = send_limit_change(None, Some(100)).unwrap();
        assert_eq!(created["create"]["limit"]["rate"], json!({ "count": 100, "period": 3_600_000 }));
        assert_eq!(created["create"]["limit"]["key"], json!({ "authenticatedAs": true }));

        // As the mail server returns it: in line, nothing to do.
        let mut current = created["create"]["limit"].clone();
        current["id"] = json!("t1");
        assert_eq!(send_limit_change(Some(&current), Some(100)), None);

        // Changed, or turned off on the server: set again.
        let raised = send_limit_change(Some(&current), Some(500)).unwrap();
        assert_eq!(raised["update"]["t1"]["rate"]["count"], 500);
        current["enable"] = json!(false);
        assert!(send_limit_change(Some(&current), Some(100)).unwrap()["update"]["t1"].is_object());

        // No limit wanted: removed, and nothing when there was none.
        assert_eq!(send_limit_change(Some(&current), None), Some(json!({ "destroy": ["t1"] })));
        assert_eq!(send_limit_change(None, None), None);
    }

    #[test]
    fn the_mail_server_is_told_once_to_read_the_relay_s_header() {
        let peer = json!({ "clientIpSource": "peer", "forwardedHops": 1, "id": "singleton" });
        assert_eq!(relay_patch(Some(&peer)), Some(json!({ "clientIpSource": "xForwardedFor", "forwardedHops": 1 })));
        let hops = json!({ "clientIpSource": "xForwardedFor", "forwardedHops": 2 });
        assert!(relay_patch(Some(&hops)).is_some());
        let set = json!({ "clientIpSource": "xForwardedFor", "forwardedHops": 1, "id": "singleton" });
        assert_eq!(relay_patch(Some(&set)), None);
        // Not read: nothing to compare with, nothing written.
        assert_eq!(relay_patch(None), None);
    }
}
