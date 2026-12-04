//! What to change on the mail server so its accounts follow the directory.
//! Pure: the sync fetches both sides, plans, then applies.
//!
//! Rules:
//! - every directory group gets a group account: a shared mailbox (name@domain) its members can open;
//! - every enabled directory user gets a user account, so mail is accepted before their first sign-in;
//! - accounts are matched by externalId (the directory id), else adopted by name if nobody owns them;
//! - nothing is ever deleted or renamed: a mailbox outlives its user (departure, audit), and
//!   renaming would change an address people write to. Those cases are reported instead.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::directory::{DirectoryGroup, DirectoryUser};
use crate::stalwart::{AccountFields, MailAccount, NewAccount, with_sign_in};

#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    pub create: BTreeMap<String, NewAccount>,
    pub update: BTreeMap<String, AccountFields>,
    /// Situations that need a person: conflicts, renames, accounts left behind.
    pub notices: Vec<String>,
}

/// What a mail account name may be: the local part of its address, lowercased.
pub fn mailbox_name(name: &str) -> Option<String> {
    let lower = name.trim().to_lowercase();
    let allowed = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-');
    let edge = |c: Option<char>| c.is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    // Dots separate the words of an address (RFC 5322 dot-atom): never two in a row.
    let valid =
        lower.chars().all(allowed) && edge(lower.chars().next()) && edge(lower.chars().last()) && !lower.contains("..");
    valid.then_some(lower)
}

enum Match<'a> {
    None,
    Found { account: &'a MailAccount, adopt: bool },
    Conflict(String),
}

/// The account following this directory entry, if any.
fn find<'a>(accounts: &[&'a MailAccount], external_id: &str, name: &str, kind: &str) -> Match<'a> {
    if let Some(owned) = accounts.iter().find(|a| a.external_id.as_deref() == Some(external_id)) {
        return Match::Found { account: owned, adopt: false };
    }
    let Some(named) = accounts.iter().find(|a| a.name == name) else {
        return Match::None;
    };
    if named.admin {
        Match::Conflict(format!("\"{name}\" is a mail server administrator account"))
    } else if named.kind != kind {
        Match::Conflict(format!("\"{name}\" is already a {} account", named.kind.to_lowercase()))
    } else if let Some(other) = &named.external_id {
        Match::Conflict(format!("\"{name}\" already follows another directory entry ({other})"))
    } else {
        Match::Found { account: named, adopt: true }
    }
}

fn members(m: &BTreeMap<String, bool>) -> BTreeSet<&str> {
    m.iter().filter(|(_, v)| **v).map(|(k, _)| k.as_str()).collect()
}

fn in_domain<'a>(all: &'a [MailAccount], domain_id: &str) -> Vec<&'a MailAccount> {
    all.iter().filter(|a| a.domain_id == domain_id).collect()
}

/// Group accounts. Planned first: user memberships point to their ids.
pub fn plan_groups(groups: &[DirectoryGroup], all: &[MailAccount], domain_id: &str) -> Plan {
    let mut plan = Plan::default();
    let accounts = in_domain(all, domain_id);
    for group in groups {
        let Some(name) = mailbox_name(&group.name) else {
            plan.notices.push(format!("group \"{}\": not a valid address, skipped", group.name));
            continue;
        };
        let (account, adopt) = match find(&accounts, &group.id, &name, "Group") {
            Match::Conflict(conflict) => {
                plan.notices.push(format!("group \"{}\": {conflict}, skipped", group.name));
                continue;
            }
            Match::None => {
                let fields = AccountFields {
                    description: Some(group.name.clone()),
                    external_id: Some(group.id.clone()),
                    member_group_ids: None,
                    permissions: None,
                };
                let account = NewAccount { kind: "Group", name, domain_id: domain_id.to_owned(), fields };
                plan.create.insert(format!("group-{}", group.id), account);
                continue;
            }
            Match::Found { account, adopt } => (account, adopt),
        };
        if account.name != name {
            plan.notices.push(format!("group \"{}\": renamed, its address stays {}", group.name, account.name));
        }
        let fields = AccountFields {
            external_id: adopt.then(|| group.id.clone()),
            description: (account.description.as_deref() != Some(&group.name)).then(|| group.name.clone()),
            member_group_ids: None,
            permissions: None,
        };
        if !fields.is_empty() {
            plan.update.insert(account.id.clone(), fields);
        }
    }
    let present = groups.iter().map(|g| g.id.as_str()).collect();
    plan.notices.extend(left_behind(&accounts, "Group", &present));
    plan
}

/// User accounts and their group memberships. Expects the group accounts to exist already.
pub fn plan_users(users: &[DirectoryUser], groups: &[DirectoryGroup], all: &[MailAccount], domain_id: &str) -> Plan {
    let mut plan = Plan::default();
    let accounts = in_domain(all, domain_id);
    let group_account: HashMap<&str, &str> = groups
        .iter()
        .filter_map(|g| {
            let account = accounts.iter().find(|a| a.kind == "Group" && a.external_id.as_deref() == Some(&g.id))?;
            Some((g.id.as_str(), account.id.as_str()))
        })
        .collect();
    // Every group account the sync made, its group still in the directory or not: a deleted
    // group's mailbox is kept, but nobody stays a member of it.
    let managed_groups: HashSet<&str> =
        accounts.iter().filter(|a| a.kind == "Group" && a.external_id.is_some()).map(|a| a.id.as_str()).collect();

    for user in users {
        let Some(name) = mailbox_name(&user.username) else {
            plan.notices.push(format!("user \"{}\": not a valid address, skipped", user.username));
            continue;
        };
        let full_name = [&user.first_name, &user.last_name]
            .into_iter()
            .flatten()
            .filter(|n| !n.is_empty())
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        let description = if full_name.is_empty() { user.username.clone() } else { full_name };
        let member_group_ids: BTreeMap<String, bool> = user
            .group_ids
            .iter()
            .filter_map(|id| group_account.get(id.as_str()).map(|a| ((*a).to_owned(), true)))
            .collect();

        let (account, adopt) = match find(&accounts, &user.id, &name, "User") {
            Match::Conflict(conflict) => {
                plan.notices.push(format!("user \"{}\": {conflict}, skipped", user.username));
                continue;
            }
            Match::None => {
                // A disabled user who never had a mailbox does not get one.
                if user.enabled {
                    let fields = AccountFields {
                        description: Some(description),
                        external_id: Some(user.id.clone()),
                        member_group_ids: Some(member_group_ids),
                        permissions: None,
                    };
                    let account = NewAccount { kind: "User", name, domain_id: domain_id.to_owned(), fields };
                    plan.create.insert(format!("user-{}", user.id), account);
                }
                continue;
            }
            Match::Found { account, adopt } => (account, adopt),
        };
        if account.name != name {
            plan.notices.push(format!("user \"{}\": renamed, its address stays {}", user.username, account.name));
        }
        // Memberships in groups the sync does not manage are kept as they are.
        let mut desired: BTreeMap<String, bool> = account
            .member_group_ids
            .iter()
            .filter(|(id, _)| !managed_groups.contains(id.as_str()))
            .map(|(id, v)| (id.clone(), *v))
            .collect();
        desired.extend(member_group_ids);
        let fields = AccountFields {
            external_id: adopt.then(|| user.id.clone()),
            description: (account.description.as_deref() != Some(&description)).then_some(description),
            member_group_ids: (members(&account.member_group_ids) != members(&desired)).then_some(desired),
            // A disabled person keeps their mailbox but can no longer sign in, even with a token
            // issued before: the mail server checks this on each request.
            permissions: (account.sign_in_blocked() == user.enabled)
                .then(|| with_sign_in(&account.permissions, user.enabled)),
        };
        if !fields.is_empty() {
            plan.update.insert(account.id.clone(), fields);
        }
    }
    let present = users.iter().map(|u| u.id.as_str()).collect();
    plan.notices.extend(left_behind(&accounts, "User", &present));
    plan
}

/// Managed accounts whose directory entry is gone: kept, and reported.
fn left_behind(accounts: &[&MailAccount], kind: &str, present: &HashSet<&str>) -> Vec<String> {
    accounts
        .iter()
        .filter(|a| a.kind == kind && a.external_id.as_deref().is_some_and(|id| !present.contains(id)))
        .map(|a| format!("{} account \"{}\": no longer in the directory, kept", kind.to_lowercase(), a.name))
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const DOMAIN: &str = "d1";

    fn user() -> DirectoryUser {
        DirectoryUser {
            has_photo: false,
            id: "u1".into(),
            username: "lea".into(),
            first_name: Some("Léa".into()),
            last_name: Some("Martin".into()),
            enabled: true,
            group_ids: vec![],
            delegates: vec![],
            departure: None,
        }
    }

    fn account() -> MailAccount {
        MailAccount {
            id: "a1".into(),
            kind: "User".into(),
            name: "lea".into(),
            domain_id: DOMAIN.into(),
            description: Some("Léa Martin".into()),
            external_id: Some("u1".into()),
            member_group_ids: BTreeMap::new(),
            admin: false,
            permissions: json!({ "@type": "Inherit" }),
        }
    }

    fn support() -> DirectoryGroup {
        DirectoryGroup { id: "g1".into(), name: "support".into() }
    }

    fn support_account() -> MailAccount {
        MailAccount {
            id: "ga".into(),
            kind: "Group".into(),
            name: "support".into(),
            description: Some("support".into()),
            external_id: Some("g1".into()),
            ..account()
        }
    }

    fn groups(ids: &[&str]) -> BTreeMap<String, bool> {
        ids.iter().map(|id| ((*id).to_owned(), true)).collect()
    }

    fn update(fields: AccountFields) -> BTreeMap<String, AccountFields> {
        BTreeMap::from([("a1".to_owned(), fields)])
    }

    #[test]
    fn mailbox_name_lowercases_valid_names() {
        assert_eq!(mailbox_name("Lea.Martin").as_deref(), Some("lea.martin"));
    }

    #[test]
    fn mailbox_name_rejects_what_cannot_be_an_address() {
        for name in ["léa", "a b", "-lea", "lea.", ".lea", "lea..martin", ""] {
            assert_eq!(mailbox_name(name), None, "{name}");
        }
    }

    #[test]
    fn creates_a_mailbox_for_a_user_who_never_signed_in() {
        let plan = plan_users(&[user()], &[], &[], DOMAIN);
        let expected = NewAccount {
            kind: "User",
            name: "lea".into(),
            domain_id: DOMAIN.into(),
            fields: AccountFields {
                description: Some("Léa Martin".into()),
                external_id: Some("u1".into()),
                member_group_ids: Some(BTreeMap::new()),
                permissions: None,
            },
        };
        assert_eq!(plan.create, BTreeMap::from([("user-u1".to_owned(), expected)]));
        assert!(plan.update.is_empty());
    }

    #[test]
    fn creation_request_matches_the_api() {
        let plan = plan_users(&[user()], &[], &[], DOMAIN);
        assert_eq!(
            serde_json::to_value(&plan.create["user-u1"]).unwrap(),
            serde_json::json!({
                "@type": "User",
                "name": "lea",
                "domainId": DOMAIN,
                "description": "Léa Martin",
                "externalId": "u1",
                "memberGroupIds": {},
            })
        );
    }

    #[test]
    fn changes_nothing_when_the_account_is_up_to_date() {
        assert_eq!(plan_users(&[user()], &[], &[account()], DOMAIN), Plan::default());
    }

    #[test]
    fn adopts_an_account_created_at_first_sign_in() {
        let plan = plan_users(&[user()], &[], &[MailAccount { external_id: None, ..account() }], DOMAIN);
        assert!(plan.create.is_empty());
        assert_eq!(plan.update, update(AccountFields { external_id: Some("u1".into()), ..Default::default() }));
    }

    #[test]
    fn follows_a_name_change() {
        let renamed = DirectoryUser { last_name: Some("Durand".into()), ..user() };
        let plan = plan_users(&[renamed], &[], &[account()], DOMAIN);
        assert_eq!(plan.update, update(AccountFields { description: Some("Léa Durand".into()), ..Default::default() }));
    }

    #[test]
    fn falls_back_to_the_username_without_a_name() {
        let anonymous = DirectoryUser { first_name: None, last_name: None, ..user() };
        let plan = plan_users(&[anonymous], &[], &[], DOMAIN);
        assert_eq!(plan.create["user-u1"].fields.description.as_deref(), Some("lea"));
    }

    #[test]
    fn does_not_create_a_mailbox_for_a_disabled_user() {
        let disabled = DirectoryUser { enabled: false, ..user() };
        assert!(plan_users(&[disabled], &[], &[], DOMAIN).create.is_empty());
    }

    #[test]
    fn keeps_the_mailbox_of_a_disabled_user_but_blocks_signing_in() {
        let disabled = DirectoryUser { enabled: false, ..user() };
        let blocked =
            json!({ "@type": "Merge", "enabledPermissions": {}, "disabledPermissions": { "authenticate": true } });
        let plan = plan_users(std::slice::from_ref(&disabled), &[], &[account()], DOMAIN);
        assert!(plan.create.is_empty());
        assert_eq!(plan.update, update(AccountFields { permissions: Some(blocked.clone()), ..Default::default() }));
        // Once blocked, nothing more to do.
        let account = MailAccount { permissions: blocked, ..account() };
        assert_eq!(plan_users(&[disabled], &[], std::slice::from_ref(&account), DOMAIN), Plan::default());
        // Enabled again: signing in is allowed again.
        let plan = plan_users(&[user()], &[], &[account], DOMAIN);
        assert_eq!(
            plan.update,
            update(AccountFields { permissions: Some(json!({ "@type": "Inherit" })), ..Default::default() })
        );
    }

    #[test]
    fn lifting_the_block_keeps_permissions_set_by_hand() {
        let custom = json!({
            "@type": "Merge", "enabledPermissions": { "sieve": true }, "disabledPermissions": { "authenticate": true }
        });
        let account = MailAccount { permissions: custom, ..account() };
        let plan = plan_users(&[user()], &[], &[account], DOMAIN);
        let expected = json!({ "@type": "Merge", "enabledPermissions": { "sieve": true }, "disabledPermissions": {} });
        assert_eq!(plan.update, update(AccountFields { permissions: Some(expected), ..Default::default() }));
    }

    #[test]
    fn never_renames_but_reports_it() {
        let renamed = DirectoryUser { username: "lea.martin".into(), ..user() };
        let plan = plan_users(&[renamed], &[], &[account()], DOMAIN);
        assert!(plan.update.is_empty());
        assert_eq!(plan.notices, ["user \"lea.martin\": renamed, its address stays lea"]);
    }

    #[test]
    fn never_deletes_but_reports_accounts_whose_user_is_gone() {
        let plan = plan_users(&[], &[], &[account()], DOMAIN);
        assert!(plan.update.is_empty());
        assert_eq!(plan.notices, ["user account \"lea\": no longer in the directory, kept"]);
    }

    #[test]
    fn leaves_accounts_the_sync_does_not_manage_alone() {
        let postmaster = MailAccount { external_id: None, name: "postmaster".into(), ..account() };
        assert_eq!(plan_users(&[], &[], &[postmaster], DOMAIN), Plan::default());
    }

    #[test]
    fn ignores_other_domains() {
        let elsewhere = MailAccount { domain_id: "other".into(), ..account() };
        let plan = plan_users(&[user()], &[], &[elsewhere], DOMAIN);
        assert_eq!(plan.create.keys().collect::<Vec<_>>(), ["user-u1"]);
    }

    #[test]
    fn never_takes_over_an_administrator_account() {
        let admin = MailAccount { name: "admin".into(), external_id: None, admin: true, ..account() };
        let plan = plan_users(&[DirectoryUser { username: "admin".into(), ..user() }], &[], &[admin], DOMAIN);
        assert!(plan.create.is_empty() && plan.update.is_empty());
        assert_eq!(plan.notices, ["user \"admin\": \"admin\" is a mail server administrator account, skipped"]);
    }

    #[test]
    fn never_takes_over_an_account_owned_by_another_directory_entry() {
        let plan = plan_users(&[DirectoryUser { id: "u2".into(), ..user() }], &[], &[account()], DOMAIN);
        assert!(plan.create.is_empty());
        assert_eq!(plan.notices[0], "user \"lea\": \"lea\" already follows another directory entry (u1), skipped");
    }

    #[test]
    fn skips_usernames_that_cannot_be_an_address() {
        let plan = plan_users(&[DirectoryUser { username: "léa".into(), ..user() }], &[], &[], DOMAIN);
        assert!(plan.create.is_empty());
        assert_eq!(plan.notices, ["user \"léa\": not a valid address, skipped"]);
    }

    #[test]
    fn sets_group_memberships() {
        let member = DirectoryUser { group_ids: vec!["g1".into()], ..user() };
        let plan = plan_users(&[member], &[support()], &[account(), support_account()], DOMAIN);
        assert_eq!(
            plan.update,
            update(AccountFields { member_group_ids: Some(groups(&["ga"])), ..Default::default() })
        );
    }

    #[test]
    fn removes_memberships_of_groups_the_user_left() {
        let member = MailAccount { member_group_ids: groups(&["ga"]), ..account() };
        let plan = plan_users(&[user()], &[support()], &[member, support_account()], DOMAIN);
        assert_eq!(plan.update, update(AccountFields { member_group_ids: Some(groups(&[])), ..Default::default() }));
    }

    #[test]
    fn keeps_memberships_in_groups_the_sync_does_not_manage() {
        let manual = MailAccount {
            id: "gm".into(),
            kind: "Group".into(),
            name: "manual".into(),
            external_id: None,
            ..account()
        };
        let member = DirectoryUser { group_ids: vec!["g1".into()], ..user() };
        let current = MailAccount { member_group_ids: groups(&["gm"]), ..account() };
        let plan = plan_users(&[member], &[support()], &[current, support_account(), manual], DOMAIN);
        let expected = AccountFields { member_group_ids: Some(groups(&["ga", "gm"])), ..Default::default() };
        assert_eq!(plan.update, update(expected));
    }

    #[test]
    fn removes_memberships_of_a_group_deleted_from_the_directory() {
        let member = MailAccount { member_group_ids: groups(&["ga"]), ..account() };
        let user = DirectoryUser { group_ids: vec!["g1".into()], ..user() };
        // The group is gone from the directory; its mailbox stays, kept by plan_groups.
        let plan = plan_users(&[user], &[], &[member, support_account()], DOMAIN);
        assert_eq!(plan.update, update(AccountFields { member_group_ids: Some(groups(&[])), ..Default::default() }));
    }

    #[test]
    fn skips_memberships_of_groups_without_an_account_yet() {
        let member = DirectoryUser { group_ids: vec!["g1".into()], ..user() };
        let plan = plan_users(&[member], &[support()], &[], DOMAIN);
        assert_eq!(plan.create["user-u1"].fields.member_group_ids, Some(BTreeMap::new()));
    }

    #[test]
    fn creates_a_group_account() {
        let plan = plan_groups(&[support()], &[], DOMAIN);
        assert_eq!(
            serde_json::to_value(&plan.create).unwrap(),
            serde_json::json!({ "group-g1": {
                "@type": "Group",
                "name": "support",
                "domainId": DOMAIN,
                "description": "support",
                "externalId": "g1",
            }})
        );
    }

    #[test]
    fn changes_nothing_when_the_group_is_up_to_date() {
        assert_eq!(plan_groups(&[support()], &[support_account()], DOMAIN), Plan::default());
    }

    #[test]
    fn group_does_not_take_a_name_used_by_a_user() {
        let user_account = MailAccount { name: "support".into(), external_id: None, ..account() };
        let plan = plan_groups(&[support()], &[user_account], DOMAIN);
        assert!(plan.create.is_empty());
        assert_eq!(plan.notices, ["group \"support\": \"support\" is already a user account, skipped"]);
    }

    #[test]
    fn reports_groups_removed_from_the_directory() {
        let plan = plan_groups(&[], &[support_account()], DOMAIN);
        assert_eq!(plan.notices, ["group account \"support\": no longer in the directory, kept"]);
    }
}
