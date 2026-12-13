//! Whether an account is enabled changes which devices are served: a disabled person's devices are
//! given to no one. The other devices only ask for someone's devices again when told they changed,
//! so the accounts with published devices are watched, every `ROUND`, and a device list change is
//! recorded for each one disabled or enabled again since the last round, wherever that was decided
//! (Amana's administration or the identity provider itself).

use std::collections::BTreeSet;
use std::time::Duration;

use crate::{Devices, crypto_user_id, server_name, to_device};

/// How often who is enabled is asked: about as old as the host's copy of the directory may be.
const ROUND: Duration = Duration::from_secs(10);
/// Serializes the rounds of every instance.
const ROUND_LOCK: i64 = 18267504;

/// What changed since the last round: the accounts disabled since, and those enabled again.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Flips {
    pub(crate) disabled: Vec<String>,
    pub(crate) enabled: Vec<String>,
}

/// The accounts that changed, from those last seen disabled, those with published devices now, and
/// which of these are enabled. An account last seen disabled that has no published device left is
/// let go without a change: forgetting its devices recorded one already.
pub(crate) fn flips(
    seen_disabled: &BTreeSet<String>,
    published: &BTreeSet<String>,
    enabled: &BTreeSet<String>,
) -> Flips {
    Flips {
        disabled: published.iter().filter(|s| !enabled.contains(*s) && !seen_disabled.contains(*s)).cloned().collect(),
        enabled: seen_disabled.iter().filter(|s| enabled.contains(*s)).cloned().collect(),
    }
}

/// Watches who is enabled for as long as the service runs.
pub(crate) fn watch(devices: Devices) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(ROUND);
        loop {
            every.tick().await;
            if let Err(error) = watch_once(&devices).await {
                eprintln!("devices: watching who is enabled: {error}");
            }
        }
    });
}

/// One round: records a device list change for every account disabled or enabled again since the
/// last one.
pub(crate) async fn watch_once(devices: &Devices) -> Result<(), String> {
    let Some(enabled) = &devices.enabled else { return Ok(()) };
    let name = server_name(devices).await.map_err(|status| format!("server name: {status}"))?;
    let mut tx = devices.db.begin().await.map_err(|e| e.to_string())?;
    // Who is published and enabled, read once the round holds the lock: a round that read them
    // before another took it would undo what that one recorded.
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(ROUND_LOCK)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    let published: BTreeSet<String> = sqlx::query_scalar(
        "SELECT subject FROM device WHERE keys IS NOT NULL
         UNION SELECT subject FROM cross_signing_key WHERE replaced_at IS NULL",
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| e.to_string())?
    .into_iter()
    .collect();
    let now_enabled = enabled(published.iter().cloned().collect()).await?;
    let seen_disabled: BTreeSet<String> = sqlx::query_scalar("SELECT subject FROM disabled_account")
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect();
    let flips = flips(&seen_disabled, &published, &now_enabled);
    for subject in &flips.disabled {
        sqlx::query("INSERT INTO disabled_account (subject) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(subject)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        to_device::changed(&mut tx, &crypto_user_id(&name, subject)).await.map_err(|e| e.to_string())?;
    }
    for subject in &flips.enabled {
        sqlx::query("DELETE FROM disabled_account WHERE subject = $1")
            .bind(subject)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        to_device::changed(&mut tx, &crypto_user_id(&name, subject)).await.map_err(|e| e.to_string())?;
    }
    // Last seen disabled, no device published any more: nothing to tell anyone.
    let gone: Vec<&String> =
        seen_disabled.iter().filter(|s| !published.contains(*s) && !now_enabled.contains(*s)).collect();
    if !gone.is_empty() {
        sqlx::query("DELETE FROM disabled_account WHERE subject = ANY($1)")
            .bind(&gone)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    tx.commit().await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(names: &[&str]) -> BTreeSet<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn an_account_changes_when_disabled_and_when_enabled_again_and_only_then() {
        let published = set(&["ann", "bob", "cy"]);
        // Bob is disabled; Cy was already.
        let changed = flips(&set(&["cy"]), &published, &set(&["ann"]));
        assert_eq!(changed, Flips { disabled: vec!["bob".into()], enabled: vec![] });
        // Cy is enabled again; Dan, last seen disabled, has no device left: no change for him.
        let changed = flips(&set(&["bob", "cy", "dan"]), &published, &set(&["ann", "cy"]));
        assert_eq!(changed, Flips { disabled: vec![], enabled: vec!["cy".into()] });
        assert_eq!(flips(&set(&[]), &published, &published), Flips::default());
    }
}
