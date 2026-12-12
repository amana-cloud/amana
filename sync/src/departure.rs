//! Coordinates API changes to departures with the purge in the sync worker.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};

use crate::delegation::today;
use crate::directory::{Directory, DirectoryProvider};
use crate::http::Result;
use crate::stalwart::{MailAccount, Stalwart};

#[derive(Clone, Default)]
pub struct DepartureLock(Arc<Mutex<()>>);

impl DepartureLock {
    pub fn lock(&self) -> Result<MutexGuard<'_, ()>> {
        self.0.lock().map_err(|_| "departure lock poisoned".into())
    }
}

/// The mail server, as the purge needs it.
pub trait MailAccounts {
    fn accounts(&mut self) -> Result<Vec<MailAccount>>;
    /// Deletes a mailbox and all its mail, for good.
    fn purge_account(&mut self, account_id: &str) -> Result<()>;
}

impl MailAccounts for Stalwart {
    fn accounts(&mut self) -> Result<Vec<MailAccount>> {
        Stalwart::accounts(self)
    }
    fn purge_account(&mut self, account_id: &str) -> Result<()> {
        Stalwart::purge_account(self, account_id)
    }
}

/// Called with the departure lock held, including the read of the directory snapshot.
///
/// One person whose purge is refused does not hold up the others, nor the rest of the round: their
/// failure is returned, and they stay in the snapshot to be purged again next round.
pub fn purge_due(
    directory: &mut Directory,
    provider: &mut dyn DirectoryProvider,
    mail: &mut dyn MailAccounts,
    domain_id: &str,
) -> Result<Vec<String>> {
    let today = today();
    let due: Vec<_> = directory
        .users
        .iter()
        .filter(|user| !user.enabled && user.departure.as_ref().is_some_and(|departure| departure.due(&today)))
        .collect();
    if due.is_empty() {
        return Ok(Vec::new());
    }

    let accounts = mail.accounts()?;
    let mut purged = HashSet::new();
    let mut failures = Vec::new();
    for user in &due {
        let purge = |mail: &mut dyn MailAccounts, provider: &mut dyn DirectoryProvider| -> Result<()> {
            if let Some(account) = accounts.iter().find(|account| {
                account.kind == "User"
                    && account.domain_id == domain_id
                    && !account.admin
                    && account.external_id.as_deref() == Some(user.id.as_str())
            }) {
                mail.purge_account(&account.id)?;
            }
            provider.delete_user(&user.id).map_err(|refusal| format!("{refusal:?}"))?;
            Ok(())
        };
        match purge(mail, provider) {
            Ok(()) => {
                println!("- user {}: retention over, mailbox and account deleted", user.username);
                purged.insert(user.id.clone());
            }
            Err(error) => failures.push(format!("purging {}: {error}", user.username)),
        }
    }
    directory.users.retain(|user| !purged.contains(&user.id));
    Ok(failures)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::directory::{Change, Delegation, Departure, DirectoryAdmin, DirectoryUser, NewUser, Refusal};

    /// Mailboxes `m-{user id}`; refuses to purge `m-u1`. Records what it purged.
    struct Mail(Vec<String>);

    impl MailAccounts for Mail {
        fn accounts(&mut self) -> Result<Vec<MailAccount>> {
            Ok(["u1", "u2"]
                .iter()
                .map(|id| MailAccount {
                    id: format!("m-{id}"),
                    kind: "User".into(),
                    name: (*id).into(),
                    domain_id: "d".into(),
                    description: None,
                    external_id: Some((*id).into()),
                    member_group_ids: Default::default(),
                    admin: false,
                    permissions: serde_json::json!({ "@type": "Inherit" }),
                })
                .collect())
        }
        fn purge_account(&mut self, account_id: &str) -> Result<()> {
            if account_id == "m-u1" {
                return Err("Stalwart: change refused".into());
            }
            self.0.push(account_id.into());
            Ok(())
        }
    }

    /// Records the users it deletes.
    struct Provider(Vec<String>);

    impl DirectoryProvider for Provider {
        fn directory(&mut self) -> Result<Directory> {
            unimplemented!()
        }
        fn ensure_token_claims(&mut self, _: &str) -> Result<Vec<String>> {
            unimplemented!()
        }
        fn ensure_mail_scopes(&mut self, _: &str) -> Result<Vec<String>> {
            unimplemented!()
        }
        fn ensure_agent_client(&mut self, _: &str) -> Result<Vec<String>> {
            unimplemented!()
        }
        fn token_exchange_allowed(&mut self, _: &[&str]) -> Result<Vec<String>> {
            unimplemented!()
        }
    }

    impl DirectoryAdmin for Provider {
        fn create_user(&mut self, _: &NewUser) -> Change<String> {
            unimplemented!()
        }
        fn set_enabled(&mut self, _: &str, _: bool) -> Change {
            unimplemented!()
        }
        fn reset_password(&mut self, _: &str, _: &str) -> Change {
            unimplemented!()
        }
        fn set_member(&mut self, _: &str, _: &str, _: bool) -> Change {
            unimplemented!()
        }
        fn profile(&mut self, _: &str) -> Change<serde_json::Value> {
            unreachable!()
        }
        fn set_profile(&mut self, _: &str, _: &str, _: &str, _: Option<&str>) -> Change {
            unreachable!()
        }
        fn set_delegates(&mut self, _: &str, _: &[Delegation]) -> Change {
            unimplemented!()
        }
        fn set_departure(&mut self, _: &str, _: Option<&Departure>) -> Change {
            unimplemented!()
        }
        fn delete_user(&mut self, user_id: &str) -> Change {
            if user_id == "u3" {
                return Err(Refusal::NotFound);
            }
            self.0.push(user_id.into());
            Ok(())
        }
        fn create_group(&mut self, _: &str) -> Change<String> {
            unimplemented!()
        }
        fn delete_group(&mut self, _: &str) -> Change {
            unimplemented!()
        }
    }

    fn departed(id: &str) -> DirectoryUser {
        DirectoryUser {
            has_photo: false,
            id: id.into(),
            username: format!("user-{id}"),
            first_name: None,
            last_name: None,
            enabled: false,
            group_ids: vec![],
            delegates: vec![],
            departure: Some(Departure { purge_on: "2020-01-01".into(), successor: None }),
        }
    }

    #[test]
    fn a_purge_refused_for_one_person_does_not_hold_up_the_others() {
        let mut directory = Directory { users: vec![departed("u1"), departed("u2"), departed("u3")], groups: vec![] };
        let (mut mail, mut provider) = (Mail(vec![]), Provider(vec![]));

        let failures = purge_due(&mut directory, &mut provider, &mut mail, "d").unwrap();

        assert_eq!(mail.0, ["m-u2"]);
        assert_eq!(provider.0, ["u2"]);
        assert_eq!(failures.len(), 2);
        assert!(failures[0].starts_with("purging user-u1:"), "{failures:?}");
        assert!(failures[1].starts_with("purging user-u3:"), "{failures:?}");
        // Those not purged stay, to be tried again next round.
        let left: Vec<&str> = directory.users.iter().map(|u| u.id.as_str()).collect();
        assert_eq!(left, ["u1", "u3"]);
    }
}
