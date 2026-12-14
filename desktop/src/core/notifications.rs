//! What Timu tells the person of: the messages that name them, answer them,
//! or come where they hear every message; and which of them the app shows
//! as the system's notifications.

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;

use serde::Deserialize;

/// Why the person is told of a message. Timu has left out the author, and
/// whoever hears nothing of the conversation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Told {
    /// The message names them.
    Mention,
    /// It answers them: in a thread where they wrote, or quoting them.
    Reply,
    /// A message of a direct conversation where they hear every message.
    Direct,
    /// A message of a channel where they hear every message.
    Message,
    /// The conversation was encrypted end to end.
    Encrypted,
    /// A reason this app does not know yet.
    #[serde(other)]
    Other,
}

/// A message Timu tells the person of.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Notification {
    pub id: String,
    pub kind: Told,
    pub conversation_id: String,
    /// The channel's name; none for a direct conversation.
    #[serde(default)]
    pub name: Option<String>,
    /// None for one of the conversation itself.
    #[serde(default)]
    pub message_id: Option<String>,
    /// The first message of the thread the message answers in.
    #[serde(default)]
    pub thread_id: Option<String>,
    pub author_subject: String,
    /// The message's beginning, as written; none of an encrypted one.
    pub body: String,
    /// Its message is encrypted: only the person's app reads it.
    #[serde(default)]
    pub encrypted: bool,
    pub created_at_ms: i64,
    pub read: bool,
}

impl Notification {
    /// The message to open: the thread's first one for an answer in a
    /// thread, as the conversation shows it.
    pub fn shown_message(&self) -> Option<&str> {
        self.thread_id.as_deref().or(self.message_id.as_deref())
    }
}

/// The most notifications shown at once, should many come together.
pub const MOST_SHOWN: usize = 3;

/// Which notifications the app has not shown yet: none of those there when
/// it first reads them, as the person was told of those elsewhere; then the
/// unread ones it never saw, the newest first, at most `MOST_SHOWN`.
#[derive(Debug, Default)]
pub struct Herald {
    /// Those seen, once read a first time.
    known: Option<HashSet<String>>,
}

impl Herald {
    /// The notifications of `listed`, newest first as Timu lists them, to
    /// show now.
    pub fn fresh(&mut self, listed: &[Notification]) -> Vec<Notification> {
        let first = self.known.is_none();
        let known = self.known.get_or_insert_with(HashSet::new);
        let fresh = listed
            .iter()
            .filter(|notification| known.insert(notification.id.clone()) && !notification.read && !first)
            .take(MOST_SHOWN)
            .cloned()
            .collect();
        // Past the first three, the others are seen too: never shown later.
        known.extend(listed.iter().map(|notification| notification.id.clone()));
        fresh
    }
}

/// The unread notifications that came after the person last looked at them.
pub fn unseen(listed: &[Notification], seen_at_ms: i64) -> usize {
    listed.iter().filter(|notification| !notification.read && notification.created_at_ms > seen_at_ms).count()
}

/// How long ago something was, as the web client rounds it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ago {
    Now,
    Minutes(i64),
    Hours(i64),
    Days(i64),
}

impl Ago {
    pub fn between(at_ms: i64, now_ms: i64) -> Self {
        let round = |n: i64, by: i64| (n + by / 2).div_euclid(by);
        let minutes = round(now_ms - at_ms, 60_000);
        if minutes < 1 {
            return Self::Now;
        }
        if minutes < 60 {
            return Self::Minutes(minutes);
        }
        let hours = round(minutes, 60);
        if hours < 24 { Self::Hours(hours) } else { Self::Days(round(hours, 24)) }
    }
}

/// When the person last looked at each instance's notifications, kept
/// between launches.
#[derive(Clone, Debug)]
pub struct Seen {
    path: Option<PathBuf>,
}

impl Seen {
    pub fn in_config_dir() -> Self {
        Self { path: super::server::config_dir().map(|dir| dir.join("notifications-seen")) }
    }

    pub fn at(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    /// Kept nowhere, as in tests.
    pub fn nowhere() -> Self {
        Self { path: None }
    }

    /// When the person last looked at `origin`'s notifications; never, 0.
    pub fn get(&self, origin: &str) -> i64 {
        self.all().into_iter().find(|(kept, _)| kept == origin).map_or(0, |(_, at)| at)
    }

    /// The person looks at `origin`'s notifications at `at_ms`.
    pub fn set(&self, origin: &str, at_ms: i64) {
        let Some(path) = &self.path else { return };
        let mut all = self.all();
        all.retain(|(kept, _)| kept != origin);
        all.push((origin.to_owned(), at_ms));
        let text: String = all.iter().map(|(origin, at)| format!("{origin}\t{at}\n")).collect();
        let written = path.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::write(path, text));
        if let Err(error) = written {
            log::warn!("keeping when notifications were seen: {error}");
        }
    }

    fn all(&self) -> Vec<(String, i64)> {
        let Some(path) = &self.path else { return vec![] };
        fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| {
                let (origin, at) = line.split_once('\t')?;
                Some((origin.to_owned(), at.parse().ok()?))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::{Ago, Herald, Notification, Seen, Told, unseen};

    #[test]
    fn counts_the_unread_ones_since_last_looked_at() {
        let mut listed = vec![told("n1", false), told("n2", true), told("n3", false)];
        listed[2].created_at_ms = 10;
        assert_eq!(unseen(&listed, 0), 2);
        assert_eq!(unseen(&listed, 1), 1);
    }

    #[test]
    fn rounds_how_long_ago_as_the_web_client() {
        let minute = 60_000;
        let ago = |by: i64| Ago::between(0, by);
        assert_eq!(ago(29_000), Ago::Now);
        assert_eq!(ago(31_000), Ago::Minutes(1));
        assert_eq!(ago(59 * minute), Ago::Minutes(59));
        assert_eq!(ago(90 * minute), Ago::Hours(2));
        assert_eq!(ago(23 * 60 * minute), Ago::Hours(23));
        assert_eq!(ago(36 * 60 * minute), Ago::Days(2));
        assert_eq!(Ago::between(5 * minute, 0), Ago::Now, "a clock behind");
    }

    #[test]
    fn keeps_when_each_instance_was_looked_at() {
        let path = std::env::temp_dir().join(format!("amana-seen-{}", std::process::id()));
        let seen = Seen::at(path.clone());
        assert_eq!(seen.get("https://a.example.org"), 0);
        seen.set("https://a.example.org", 5);
        seen.set("https://b.example.org", 7);
        seen.set("https://a.example.org", 9);
        let again = Seen::at(path.clone());
        assert_eq!((again.get("https://a.example.org"), again.get("https://b.example.org")), (9, 7));
        let _ = std::fs::remove_file(path);
        Seen::nowhere().set("https://a.example.org", 1);
        assert_eq!(Seen::nowhere().get("https://a.example.org"), 0);
    }

    fn told(id: &str, read: bool) -> Notification {
        Notification {
            id: id.into(),
            kind: Told::Mention,
            conversation_id: "c1".into(),
            name: Some("produit".into()),
            message_id: Some(format!("m-{id}")),
            thread_id: None,
            author_subject: "u2".into(),
            body: "Bonjour".into(),
            encrypted: false,
            created_at_ms: 1,
            read,
        }
    }

    fn ids(shown: &[Notification]) -> Vec<&str> {
        shown.iter().map(|notification| notification.id.as_str()).collect()
    }

    #[test]
    fn shows_none_of_those_there_first_then_the_new_unread_ones() {
        let mut herald = Herald::default();
        assert!(herald.fresh(&[told("n1", false)]).is_empty(), "told elsewhere before");
        assert_eq!(ids(&herald.fresh(&[told("n3", true), told("n2", false), told("n1", false)])), ["n2"]);
        assert!(herald.fresh(&[told("n2", false), told("n1", false)]).is_empty(), "once");
    }

    #[test]
    fn shows_new_ones_after_a_first_empty_reading() {
        let mut herald = Herald::default();
        assert!(herald.fresh(&[]).is_empty());
        assert_eq!(ids(&herald.fresh(&[told("n1", false)])), ["n1"]);
    }

    #[test]
    fn shows_three_at_most_and_never_the_others_later() {
        let mut herald = Herald::default();
        herald.fresh(&[]);
        let many: Vec<_> = (1..=5).rev().map(|n| told(&format!("n{n}"), false)).collect();
        assert_eq!(ids(&herald.fresh(&many)), ["n5", "n4", "n3"]);
        assert!(herald.fresh(&many).is_empty());
    }

    #[test]
    fn reads_notifications_as_timu_lists_them() {
        let json = r#"[{"id": "n1", "kind": "reply", "conversation_id": "c1", "conversation_kind": "channel",
                        "name": "produit", "message_id": "m2", "thread_id": "m1", "author_subject": "u2",
                        "body": "C'est signé", "created_at_ms": 5, "read": false},
                       {"id": "n2", "kind": "reminder", "conversation_id": "c2", "conversation_kind": "direct",
                        "name": null, "message_id": "m3", "thread_id": null, "author_subject": "u3",
                        "body": "", "created_at_ms": 4, "read": true},
                       {"id": "n3", "kind": "encrypted", "conversation_id": "c3", "conversation_kind": "direct",
                        "name": null, "message_id": null, "thread_id": null, "author_subject": "u3",
                        "body": "", "encrypted": false, "created_at_ms": 3, "read": false},
                       {"id": "n4", "kind": "direct", "conversation_id": "c3", "conversation_kind": "direct",
                        "name": null, "message_id": "m4", "thread_id": null, "author_subject": "u3",
                        "body": "", "encrypted": true, "created_at_ms": 2, "read": false}]"#;
        let listed: Vec<Notification> = serde_json::from_str(json).unwrap();
        assert_eq!((listed[0].kind, listed[0].shown_message()), (Told::Reply, Some("m1")));
        assert_eq!(
            (listed[1].kind, listed[1].shown_message(), listed[1].name.as_deref()),
            (Told::Other, Some("m3"), None)
        );
        // The conversation encrypted: nothing of a message to open.
        assert_eq!((listed[2].kind, listed[2].shown_message()), (Told::Encrypted, None));
        assert!(listed[3].encrypted && !listed[2].encrypted);
    }
}
