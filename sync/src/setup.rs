//! Brings the identity provider and mail server settings in line with the configuration. Idempotent.

use serde_json::{Value, json};

use crate::config::{Config, Milter};
use crate::http::Result;
use crate::issuerd::Issuerd;
use crate::stalwart::Stalwart;

pub fn set_up(issuerd: &mut Issuerd, stalwart: &mut Stalwart, config: &Config, domain_id: &str) -> Result<()> {
    for name in issuerd.ensure_client_mappers(&config.oidc.audience, &token_claims())? {
        println!("+ identity provider: {name} in {} tokens", config.oidc.audience);
    }
    let trusted = trust_identity_provider(stalwart, config, domain_id)?;
    let scanned = match &config.milter {
        Some(milter) => scan_with_antivirus(stalwart, milter)?,
        None => false,
    };
    if trusted || scanned {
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

/// Claims the web app's tokens carry on top of the standard ones.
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
