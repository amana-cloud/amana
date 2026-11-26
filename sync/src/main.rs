//! Directory sync: the identity provider (issuerd) is the source of truth for
//! people and groups, the mail server (Stalwart) gets an account for each, so
//! mail is accepted before a user's first sign-in and each group is a shared
//! mailbox its members can open.
//!
//! Also sets up, at start, the claims of the web app's tokens (roles, groups)
//! and the mail server (mail domain, OIDC directory, antivirus milter).
//! Runs a full reconciliation every SYNC_INTERVAL seconds, and as soon as issuerd reports a change
//! to a user or group when its webhook deliveries are set up (WEBHOOK_LISTEN); `--once` runs one
//! and exits. With API_LISTEN, also serves Amana's backend API for the web app (api.rs).

mod api;
mod auth;
mod config;
mod delegation;
mod directory;
mod dns;
mod http;
mod issuerd;
mod plan;
mod setup;
mod stalwart;
mod webhook;

use std::collections::{BTreeSet, HashMap};
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use config::Config;
use directory::DirectoryProvider;
use http::Result;
use issuerd::Issuerd;
use stalwart::Stalwart;

struct Sync {
    config: Config,
    /// The identity provider: issuerd today, behind the directory trait.
    directory: Box<dyn DirectoryProvider>,
    stalwart: Stalwart,
    ready: bool,
    /// Notices already logged: each is logged once, until it goes away.
    reported: BTreeSet<String>,
}

impl Sync {
    fn run(&mut self) -> Result<()> {
        let (domain_id, created) = self.stalwart.ensure_domain(&self.config.domain)?;
        if created {
            println!("+ mail server: domain {}", self.config.domain);
        }
        if !self.ready {
            setup::set_up(self.directory.as_mut(), &mut self.stalwart, &self.config, &domain_id)?;
            self.ready = true;
        }
        let mut directory = self.directory.directory()?;
        self.purge_departed(&mut directory)?;

        // Groups first: user memberships point to their account ids.
        let groups = plan::plan_groups(&directory.groups, &self.stalwart.accounts()?, &domain_id);
        self.stalwart.set_accounts(&groups.create, &groups.update)?;
        let users = plan::plan_users(&directory.users, &directory.groups, &self.stalwart.accounts()?, &domain_id);
        self.stalwart.set_accounts(&users.create, &users.update)?;

        for plan in [&groups, &users] {
            for account in plan.create.values() {
                println!("+ {} {}@{}", account.kind.to_lowercase(), account.name, self.config.domain);
            }
            for (id, fields) in &plan.update {
                let changed = serde_json::to_value(fields)?.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>());
                println!("~ account {id}: {}", changed.unwrap_or_default().join(", "));
            }
        }
        // Then each person's folders shared with their delegates, now that every mailbox exists.
        let accounts: HashMap<String, String> = self
            .stalwart
            .accounts()?
            .into_iter()
            .filter(|a| a.kind == "User" && a.domain_id == domain_id && !a.admin)
            .filter_map(|a| Some((a.external_id?, a.id)))
            .collect();
        let ids: Vec<String> = accounts.values().cloned().collect();
        let folders = self.stalwart.folders(&ids)?;
        let shares = delegation::plan_shares(&directory.users, &accounts, &folders, &delegation::today());
        self.stalwart.set_shares(&shares)?;
        for change in &shares {
            let with: Vec<&str> = change.share_with.keys().map(String::as_str).collect();
            println!("~ folder {}/{}: shared with [{}]", change.account, change.folder, with.join(", "));
        }

        let notices: BTreeSet<String> = groups.notices.into_iter().chain(users.notices).collect();
        for notice in notices.difference(&self.reported) {
            eprintln!("! {notice}");
        }
        self.reported = notices;
        Ok(())
    }
}

impl Sync {
    /// The people whose retention is over after they left: their mailbox, then their account, for
    /// good. Only someone still disabled: a departure cancelled has no date any more.
    fn purge_departed(&mut self, directory: &mut directory::Directory) -> Result<()> {
        let today = delegation::today();
        let due: Vec<(String, String)> = directory
            .users
            .iter()
            .filter(|u| !u.enabled && u.departure.as_ref().is_some_and(|d| d.due(&today)))
            .map(|u| (u.id.clone(), u.username.clone()))
            .collect();
        if due.is_empty() {
            return Ok(());
        }
        let accounts = self.stalwart.accounts()?;
        for (id, username) in &due {
            if let Some(account) = accounts.iter().find(|a| a.external_id.as_deref() == Some(id.as_str()) && !a.admin) {
                self.stalwart.purge_account(&account.id)?;
            }
            self.directory.delete_user(id).map_err(|refusal| format!("purging {username}: {refusal:?}"))?;
            println!("- user {username}: retention over, mailbox and account deleted");
        }
        directory.users.retain(|u| !due.iter().any(|(id, _)| id == &u.id));
        Ok(())
    }
}

fn main() -> ExitCode {
    let config = match config::load() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("sync: {error}");
            return ExitCode::FAILURE;
        }
    };
    let once = std::env::args().any(|a| a == "--once");
    let interval = config.interval;
    let mut sync = Sync {
        directory: Box::new(Issuerd::new(config.issuerd.clone())),
        stalwart: Stalwart::new(config.stalwart.clone()),
        config,
        ready: false,
        reported: BTreeSet::new(),
    };

    if once {
        return match sync.run() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("sync failed: {error}");
                ExitCode::FAILURE
            }
        };
    }
    println!("sync: realm {} → {}, every {}s", sync.config.issuerd.realm, sync.config.domain, interval.as_secs());
    // Kept here as well, so waiting never ends early when no webhook listener holds a sender.
    let (wake, woken) = mpsc::channel();
    if let Some(webhook) = sync.config.webhook.clone()
        && let Err(error) = webhook::listen(webhook, sync.config.issuerd.realm.clone(), wake.clone())
    {
        eprintln!("sync: {error}");
        return ExitCode::FAILURE;
    }
    if let Some(api) = &sync.config.api {
        let oidc = &sync.config.oidc;
        let verifier = auth::Verifier::new(oidc.jwks_url.clone(), oidc.issuer.clone(), oidc.audience.clone());
        // Its own connection to the provider: the API answers while a sync runs.
        let directory = Box::new(Issuerd::new(sync.config.issuerd.clone()));
        let mail = Box::new(Stalwart::new(sync.config.stalwart.clone()));
        let domain = sync.config.domain.clone();
        let resolver = Box::new(dns::SystemResolver::new());
        let server = api::Api::new(api, verifier, directory, domain, Some(wake.clone()), mail, resolver);
        if let Err(error) = server.listen(&api.listen) {
            eprintln!("sync: {error}");
            return ExitCode::FAILURE;
        }
    }
    loop {
        if let Err(error) = sync.run() {
            // Either side may still be starting, or briefly down: try again next round.
            eprintln!("sync failed: {error}");
        }
        if woken.recv_timeout(interval).is_ok() {
            settle(&woken);
        }
    }
}

/// Lets a burst of changes (a user created, then added to groups) end before one run covers them
/// all, waiting at most a few seconds.
fn settle(woken: &mpsc::Receiver<()>) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while woken.recv_timeout(Duration::from_millis(500)).is_ok() && Instant::now() < deadline {}
}
