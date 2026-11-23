//! Directory sync: the identity provider (issuerd) is the source of truth for
//! people and groups, the mail server (Stalwart) gets an account for each, so
//! mail is accepted before a user's first sign-in and each group is a shared
//! mailbox its members can open.
//!
//! Also sets up, at start, the claims of the web app's tokens (roles, groups)
//! and the mail server (OIDC directory, antivirus milter).
//! Runs a full reconciliation every SYNC_INTERVAL seconds; `--once` runs one and exits.

mod config;
mod http;
mod issuerd;
mod plan;
mod setup;
mod stalwart;

use std::collections::BTreeSet;
use std::process::ExitCode;
use std::thread;

use config::Config;
use http::Result;
use issuerd::Issuerd;
use stalwart::Stalwart;

struct Sync {
    config: Config,
    issuerd: Issuerd,
    stalwart: Stalwart,
    ready: bool,
    /// Notices already logged: each is logged once, until it goes away.
    reported: BTreeSet<String>,
}

impl Sync {
    fn run(&mut self) -> Result<()> {
        let domain_id = self.stalwart.domain_id(&self.config.domain)?;
        if !self.ready {
            setup::set_up(&mut self.issuerd, &mut self.stalwart, &self.config, &domain_id)?;
            self.ready = true;
        }
        let directory = self.issuerd.directory()?;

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
        let notices: BTreeSet<String> = groups.notices.into_iter().chain(users.notices).collect();
        for notice in notices.difference(&self.reported) {
            eprintln!("! {notice}");
        }
        self.reported = notices;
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
        issuerd: Issuerd::new(config.issuerd.clone()),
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
    loop {
        if let Err(error) = sync.run() {
            // Either side may still be starting, or briefly down: try again next round.
            eprintln!("sync failed: {error}");
        }
        thread::sleep(interval);
    }
}
