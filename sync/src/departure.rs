//! Coordinates API changes to departures with the purge in the sync worker.

use std::sync::{Arc, Mutex, MutexGuard};

use crate::delegation::today;
use crate::directory::{Directory, DirectoryProvider};
use crate::http::Result;
use crate::stalwart::Stalwart;

#[derive(Clone, Default)]
pub struct DepartureLock(Arc<Mutex<()>>);

impl DepartureLock {
    pub fn lock(&self) -> Result<MutexGuard<'_, ()>> {
        self.0.lock().map_err(|_| "departure lock poisoned".into())
    }
}

/// Called with the departure lock held, including the read of the directory snapshot.
pub fn purge_due(
    directory: &mut Directory,
    provider: &mut dyn DirectoryProvider,
    mail: &mut Stalwart,
    domain_id: &str,
) -> Result<()> {
    let today = today();
    let due: Vec<_> = directory
        .users
        .iter()
        .filter(|user| !user.enabled && user.departure.as_ref().is_some_and(|departure| departure.due(&today)))
        .collect();
    if due.is_empty() {
        return Ok(());
    }

    let accounts = mail.accounts()?;
    for user in &due {
        if let Some(account) = accounts.iter().find(|account| {
            account.kind == "User"
                && account.domain_id == domain_id
                && !account.admin
                && account.external_id.as_deref() == Some(user.id.as_str())
        }) {
            mail.purge_account(&account.id)?;
        }
        provider.delete_user(&user.id).map_err(|refusal| format!("purging {}: {refusal:?}", user.username))?;
        println!("- user {}: retention over, mailbox and account deleted", user.username);
    }
    let purged: std::collections::HashSet<_> = due.into_iter().map(|user| user.id.clone()).collect();
    directory.users.retain(|user| !purged.contains(&user.id));
    Ok(())
}
