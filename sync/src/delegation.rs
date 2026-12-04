//! Delegation: a person's folders shared with the colleagues they (or an admin) chose, until the
//! day set, their personal folders never (marked so by the app, in the folder's metadata). The mail server holds the shares (JMAP `shareWith`, set
//! on each folder); the directory says who and until when. The sync owns the sharing of people's
//! own mailboxes: a share it did not plan is taken away.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::directory::DirectoryUser;

/// A folder of a person's mailbox, with whom it is shared now (account id → rights).
#[derive(Debug, Clone, PartialEq)]
pub struct Folder {
    pub id: String,
    pub share_with: BTreeMap<String, Value>,
    /// Marked personal by its owner (the app's metadata on it): never shared, never handed over.
    pub personal: bool,
}

/// The app's metadata namespace on a folder, and the mark of a personal one in it.
pub const APP_NAMESPACE: &str = "app.amana";
pub const PERSONAL_KEY: &str = "personal";

/// A folder whose sharing must change: on the mailbox `account`, now shared as `share_with`.
#[derive(Debug, Clone, PartialEq)]
pub struct ShareChange {
    pub account: String,
    pub folder: String,
    pub share_with: BTreeMap<String, Value>,
}

/// What a delegate may do: read and handle the mail, not send as the person nor reorganize their
/// folders.
pub fn delegate_rights() -> Value {
    json!({
        "mayReadItems": true,
        "mayAddItems": true,
        "mayRemoveItems": true,
        "maySetSeen": true,
        "maySetKeywords": true,
    })
}

/// The sharing each person's folders should have, against what they have.
///
/// `accounts` maps a directory user id to their mailbox's account id; `folders`, an account id to
/// its folders. A delegation runs to its last day included, and only to a colleague who has a
/// mailbox and may sign in.
pub fn plan_shares(
    users: &[DirectoryUser],
    accounts: &HashMap<String, String>,
    folders: &HashMap<String, Vec<Folder>>,
    today: &str,
) -> Vec<ShareChange> {
    let enabled: HashMap<&str, bool> = users.iter().map(|u| (u.id.as_str(), u.enabled)).collect();
    let mut changes = Vec::new();
    for user in users {
        let Some(account) = accounts.get(&user.id) else { continue };
        let delegates: BTreeMap<String, Value> = user
            .delegates
            .iter()
            .filter(|d| d.active(today) && d.to != user.id && enabled.get(d.to.as_str()) == Some(&true))
            .filter_map(|d| accounts.get(&d.to))
            .map(|delegate| (delegate.clone(), delegate_rights()))
            .collect();
        for folder in folders.get(account).into_iter().flatten() {
            let wanted = if folder.personal { BTreeMap::new() } else { delegates.clone() };
            if granted(&wanted) != granted(&folder.share_with) {
                changes.push(ShareChange { account: account.clone(), folder: folder.id.clone(), share_with: wanted });
            }
        }
    }
    // A mailbox kept after its owner left the directory: nobody decides on its delegations any
    // more, so they end. A departure's handover is not one of these: the person stays in the
    // directory, disabled, until the purge deletes the mailbox with them.
    let present: HashSet<&str> = users.iter().map(|u| u.id.as_str()).collect();
    let mut orphans: Vec<&String> =
        accounts.iter().filter(|(owner, _)| !present.contains(owner.as_str())).map(|(_, account)| account).collect();
    orphans.sort();
    for account in orphans {
        for folder in folders.get(account).into_iter().flatten() {
            if !granted(&folder.share_with).is_empty() {
                let share_with = BTreeMap::new();
                changes.push(ShareChange { account: account.clone(), folder: folder.id.clone(), share_with });
            }
        }
    }
    changes
}

/// Who may do what, the rights granted only: the server lists the refused ones too.
fn granted(share_with: &BTreeMap<String, Value>) -> BTreeMap<&str, BTreeSet<&str>> {
    share_with
        .iter()
        .map(|(account, rights)| {
            let allowed =
                rights.as_object().into_iter().flatten().filter(|(_, v)| **v == true).map(|(k, _)| k.as_str());
            (account.as_str(), allowed.collect())
        })
        .filter(|(_, allowed): &(&str, BTreeSet<&str>)| !allowed.is_empty())
        .collect()
}

/// Today in UTC, as YYYY-MM-DD.
pub fn today() -> String {
    let days = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() / 86_400) as i64;
    civil_date(days)
}

/// The calendar date of a day counted from 1970-01-01 (Howard Hinnant's algorithm).
fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::directory::Delegation;

    fn user(id: &str, delegates: &[(&str, Option<&str>)]) -> DirectoryUser {
        DirectoryUser {
            has_photo: false,
            id: id.into(),
            username: id.into(),
            first_name: None,
            last_name: None,
            enabled: true,
            group_ids: vec![],
            delegates: delegates
                .iter()
                .map(|(to, until)| Delegation { to: (*to).into(), until: until.map(str::to_owned) })
                .collect(),
            departure: None,
        }
    }

    fn folder(id: &str, shared_with: &[&str]) -> Folder {
        Folder {
            id: id.into(),
            share_with: shared_with.iter().map(|a| ((*a).to_owned(), delegate_rights())).collect(),
            personal: false,
        }
    }

    fn accounts() -> HashMap<String, String> {
        HashMap::from([("hugo".into(), "d".into()), ("camille".into(), "f".into()), ("lea".into(), "g".into())])
    }

    fn shared(ids: &[&str]) -> BTreeMap<String, Value> {
        folder("", ids).share_with
    }

    #[test]
    fn a_delegation_shares_every_folder_but_the_personal_ones() {
        let hugo = user("hugo", &[("camille", Some("2026-12-31"))]);
        let personal = Folder { personal: true, ..folder("p", &["f"]) };
        let folders = HashMap::from([("d".to_owned(), vec![folder("a", &[]), folder("b", &["f"]), personal])]);
        let changes = plan_shares(&[hugo, user("camille", &[])], &accounts(), &folders, "2026-11-26");
        assert_eq!(
            changes,
            [
                ShareChange { account: "d".into(), folder: "a".into(), share_with: shared(&["f"]) },
                ShareChange { account: "d".into(), folder: "p".into(), share_with: shared(&[]) },
            ]
        );
    }

    #[test]
    fn a_delegation_ends_after_its_last_day_and_with_its_delegate() {
        let folders = HashMap::from([("d".to_owned(), vec![folder("a", &["f"])])]);
        let unshare = [ShareChange { account: "d".into(), folder: "a".into(), share_with: shared(&[]) }];
        let hugo = user("hugo", &[("camille", Some("2026-11-26"))]);
        let camille = user("camille", &[]);
        assert!(plan_shares(&[hugo.clone(), camille.clone()], &accounts(), &folders, "2026-11-26").is_empty());
        assert_eq!(plan_shares(&[hugo.clone(), camille.clone()], &accounts(), &folders, "2026-11-27"), unshare);
        let disabled = DirectoryUser { enabled: false, ..camille };
        assert_eq!(plan_shares(&[hugo, disabled], &accounts(), &folders, "2026-11-26"), unshare);
    }

    #[test]
    fn shares_nobody_planned_are_taken_away() {
        let folders = HashMap::from([("f".to_owned(), vec![folder("a", &["d"])])]);
        let changes = plan_shares(&[user("camille", &[])], &accounts(), &folders, "2026-11-26");
        assert_eq!(changes, [ShareChange { account: "f".into(), folder: "a".into(), share_with: shared(&[]) }]);
    }

    #[test]
    fn a_mailbox_kept_after_its_owner_left_the_directory_is_shared_with_nobody() {
        // hugo (mailbox d) was deleted from the directory; camille still had his folders.
        let folders = HashMap::from([("d".to_owned(), vec![folder("a", &["f"]), folder("b", &[])])]);
        let changes = plan_shares(&[user("camille", &[])], &accounts(), &folders, "2026-11-26");
        assert_eq!(changes, [ShareChange { account: "d".into(), folder: "a".into(), share_with: shared(&[]) }]);
    }

    #[test]
    fn a_departed_person_s_mailbox_stays_with_their_successor_until_the_purge() {
        let hugo = DirectoryUser { enabled: false, ..user("hugo", &[("camille", Some("2026-12-31"))]) };
        let folders = HashMap::from([("d".to_owned(), vec![folder("a", &["f"])])]);
        assert!(plan_shares(&[hugo, user("camille", &[])], &accounts(), &folders, "2026-11-26").is_empty());
    }

    #[test]
    fn the_rights_the_server_spells_out_match_the_ones_granted() {
        let mut rights = delegate_rights();
        rights["mayDelete"] = json!(false);
        rights["mayShare"] = json!(false);
        let stored = Folder { share_with: BTreeMap::from([("f".to_owned(), rights)]), ..folder("a", &[]) };
        let folders = HashMap::from([("d".to_owned(), vec![stored])]);
        let hugo = user("hugo", &[("camille", None)]);
        assert!(plan_shares(&[hugo, user("camille", &[])], &accounts(), &folders, "2026-11-26").is_empty());
    }

    #[test]
    fn dates_are_counted_from_1970() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(20_783), "2026-11-26");
        assert_eq!(civil_date(11_016), "2000-02-29");
    }
}
