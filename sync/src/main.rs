//! Directory sync: the identity provider (issuerd or Keycloak) is the source of truth for
//! people and groups, the mail server (Stalwart) gets an account for each, so
//! mail is accepted before a user's first sign-in and each group is a shared
//! mailbox its members can open.
//!
//! The mail server is optional (STALWART_URL): without it, the instance offers no mail, calendar
//! or contacts, and this service keeps the identity alone (signing in, the directory, people and
//! groups) for the apps it does offer, such as Timu.
//!
//! Also sets up, at start, the claims of the web app's tokens (roles, groups, the mail server's scopes)
//! and the mail server (mail domain, OIDC directory, antivirus milter).
//! Runs a full reconciliation every SYNC_INTERVAL seconds, and as soon as issuerd reports a change
//! to a user or group when its webhook deliveries are set up (WEBHOOK_LISTEN); `--once` runs one
//! and exits. With API_LISTEN, also serves Amana's backend API for the web app (api.rs).

mod api;
mod calendar;
mod config;
mod delegation;
mod departure;
mod dns;
mod event;
mod gate;
mod instance;
mod outbound;
mod plan;
mod recurrence;
mod relay;
mod setup;
mod stalwart;
mod webhook;

// The identity provider, shared with Amana's other services (crates/identity): reached as if they
// were modules of this crate.
use amana_identity::{auth, directory, http, issuerd, keycloak};

use std::collections::{BTreeSet, HashMap};
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use config::{Config, ProviderConfig, ProviderKind};
use directory::DirectoryProvider;
use http::Result;
use issuerd::Issuerd;
use keycloak::Keycloak;
use stalwart::Stalwart;

struct Sync {
    config: Config,
    /// The identity provider, behind the directory trait.
    directory: Box<dyn DirectoryProvider>,
    /// The mail server, when the instance has one.
    stalwart: Option<Stalwart>,
    ready: bool,
    /// Settings changed on the mail server that it has not reloaded yet.
    reload_pending: bool,
    departures: departure::DepartureLock,
    /// Notices already logged: each is logged once, until it goes away.
    reported: BTreeSet<String>,
}

impl Sync {
    fn run(&mut self) -> Result<()> {
        let Some(stalwart) = self.stalwart.as_mut() else {
            // Without mail, only the identity provider is set up: nothing follows the directory.
            if !self.ready {
                setup::identity(self.directory.as_mut(), &self.config)?;
                self.ready = true;
            }
            return Ok(());
        };
        let (domain_id, created) = stalwart.ensure_domain(&self.config.domain)?;
        if created {
            println!("+ mail server: domain {}", self.config.domain);
        }
        if !self.ready {
            setup::identity(self.directory.as_mut(), &self.config)?;
            setup::mail(stalwart, &self.config, &domain_id, &mut self.reload_pending)?;
            self.ready = true;
        }
        // What one person or account needs that was refused: the round goes on with the others,
        // and fails at its end so the refusal shows.
        let mut failures: Vec<String> = Vec::new();
        let directory = {
            let _guard = self.departures.lock()?;
            let mut directory = self.directory.directory()?;
            let mail: &mut dyn departure::MailAccounts = stalwart;
            failures.extend(departure::purge_due(&mut directory, self.directory.as_mut(), mail, &domain_id)?);
            directory
        };

        // Groups first: user memberships point to their account ids.
        let groups = plan::plan_groups(&directory.groups, &stalwart.accounts()?, &domain_id);
        let mut refused = stalwart.set_accounts(&groups.create, &groups.update)?;
        let users = plan::plan_users(&directory.users, &directory.groups, &stalwart.accounts()?, &domain_id);
        refused.extend(stalwart.set_accounts(&users.create, &users.update)?);
        failures.extend(refused.iter().map(|(key, reason)| format!("account {key}: refused: {reason}")));

        for plan in [&groups, &users] {
            for account in plan.create.iter().filter(|(key, _)| !refused.contains_key(*key)).map(|(_, a)| a) {
                println!("+ {} {}@{}", account.kind.to_lowercase(), account.name, self.config.domain);
            }
            for (id, fields) in plan.update.iter().filter(|(id, _)| !refused.contains_key(*id)) {
                let changed = serde_json::to_value(fields)?.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>());
                println!("~ account {id}: {}", changed.unwrap_or_default().join(", "));
            }
        }
        // Then each person's folders shared with their delegates, now that every mailbox exists.
        let accounts: HashMap<String, String> = stalwart
            .accounts()?
            .into_iter()
            .filter(|a| a.kind == "User" && a.domain_id == domain_id && !a.admin)
            .filter_map(|a| Some((a.external_id?, a.id)))
            .collect();
        let ids: Vec<String> = accounts.values().cloned().collect();
        let folders = stalwart.folders(&ids)?;
        let shares = delegation::plan_shares(&directory.users, &accounts, &folders, &delegation::today());
        stalwart.set_shares(&shares)?;
        for change in &shares {
            let with: Vec<&str> = change.share_with.keys().map(String::as_str).collect();
            println!("~ folder {}/{}: shared with [{}]", change.account, change.folder, with.join(", "));
        }

        let notices: BTreeSet<String> = groups.notices.into_iter().chain(users.notices).collect();
        for notice in notices.difference(&self.reported) {
            eprintln!("! {notice}");
        }
        self.reported = notices;
        if !failures.is_empty() {
            return Err(failures.join("; ").into());
        }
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
        directory: provider(&config.provider),
        stalwart: config.stalwart.clone().map(Stalwart::new),
        config,
        ready: false,
        reload_pending: false,
        departures: departure::DepartureLock::default(),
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
    let idp = &sync.config.provider;
    let modules = sync.config.modules().join(", ");
    let (realm, domain, every) = (&idp.realm, &sync.config.domain, interval.as_secs());
    println!("sync: {} realm {realm} → {domain}, every {every}s, offering [{modules}]", idp.kind.name());
    // Kept here as well, so waiting never ends early when no webhook listener holds a sender.
    let (wake, woken) = mpsc::channel();
    if let Some(webhook) = sync.config.webhook.clone()
        && let Err(error) = webhook::listen(webhook, sync.config.provider.realm.clone(), wake.clone())
    {
        eprintln!("sync: {error}");
        return ExitCode::FAILURE;
    }
    if let Some(api) = &sync.config.api {
        let oidc = &sync.config.oidc;
        let verifier = auth::Verifier::new(oidc.jwks_url.clone(), oidc.issuer.clone(), oidc.audience.clone());
        // Its own connection to the provider: the API answers while a sync runs.
        let directory = provider(&sync.config.provider);
        let stalwart = sync.config.stalwart.clone();
        let mail = stalwart.clone().map(|config| Box::new(Stalwart::new(config)) as Box<dyn api::MailServer>);
        let domain = sync.config.domain.clone();
        let resolver = Box::new(dns::SystemResolver::new());
        let mut server = api::Api::new(verifier, directory, domain, Some(wake.clone()), mail, resolver)
            .offering(sync.config.modules())
            .timu_at(sync.config.timu_url.clone())
            .called_from(sync.config.web.clone());
        if let Some(sessions) = sync.config.sessions.clone() {
            server = server.sign_people_in(sessions);
        }
        // The mail server's JMAP, relayed when there is one.
        let relay = stalwart.map(|mail| relay::Relay::new(&mail.url, api.trusted_proxies.clone())).transpose();
        let started = relay.and_then(|relay| server.listen(&api.listen, sync.departures.clone(), relay));
        if let Err(error) = started {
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

fn provider(config: &ProviderConfig) -> Box<dyn DirectoryProvider> {
    match config.kind {
        ProviderKind::Issuerd => Box::new(Issuerd::new(config.clone())),
        ProviderKind::Keycloak => Box::new(Keycloak::new(config.clone())),
    }
}

/// Lets a burst of changes (a user created, then added to groups) end before one run covers them
/// all, waiting at most a few seconds.
fn settle(woken: &mpsc::Receiver<()>) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while woken.recv_timeout(Duration::from_millis(500)).is_ok() && Instant::now() < deadline {}
}
