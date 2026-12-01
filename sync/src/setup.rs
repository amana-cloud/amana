//! Brings the identity provider and mail server settings in line with the configuration. Idempotent.

use serde_json::json;

use crate::config::{Config, Milter};
use crate::directory::DirectoryProvider;
use crate::http::Result;
use crate::stalwart::Stalwart;

pub fn set_up(
    directory: &mut dyn DirectoryProvider,
    stalwart: &mut Stalwart,
    config: &Config,
    domain_id: &str,
) -> Result<()> {
    for name in directory.ensure_token_claims(&config.oidc.audience)? {
        println!("+ identity provider: {name} in {} tokens", config.oidc.audience);
    }
    let trusted = trust_identity_provider(stalwart, config, domain_id)?;
    let scanned = match &config.milter {
        Some(milter) => scan_with_antivirus(stalwart, milter)?,
        None => false,
    };
    let relayed = config.api.is_some() && know_people_behind_the_relay(stalwart)?;
    let limited = limit_sending(stalwart, config.send_limit)?;
    if trusted || scanned || relayed || limited {
        stalwart.reload_settings()?;
        println!("+ mail server: settings reloaded");
    }
    Ok(())
}

/// Makes the mail server accept the identity provider's access tokens: an OIDC
/// directory for the issuer, used for authentication and by the mail domain.
/// Returns true when something changed.
fn trust_identity_provider(stalwart: &mut Stalwart, config: &Config, domain_id: &str) -> Result<bool> {
    let account_id = stalwart.account_id()?;
    let directories = stalwart.get("Directory", None, None)?;
    let domain = stalwart.get("Domain", Some(&[domain_id]), Some(&["directoryId"]))?;
    let authentication = stalwart.get("Authentication", Some(&["singleton"]), Some(&["directoryId"]))?;

    let existing = directories
        .iter()
        .find(|d| d["@type"] == "Oidc" && d["issuerUrl"] == config.oidc.issuer.as_str())
        .and_then(|d| d["id"].as_str().map(str::to_owned));
    let mut changed = false;
    let directory_id = match existing {
        Some(id) => id,
        None => {
            let oidc = json!({
                "@type": "Oidc",
                "description": format!("issuerd (realm {})", config.issuerd.realm),
                "issuerUrl": config.oidc.issuer,
                "claimUsername": "preferred_username",
                "usernameDomain": config.domain,
                "acceptedAudiences": { config.oidc.audience.as_str(): true },
                // Tokens carry no mail-server-specific scope: the audience is what restricts them.
                "unscopedTokens": "full",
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
