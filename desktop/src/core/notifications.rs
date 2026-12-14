//! What Timu tells the person of: the messages that name them, answer them,
//! or come where they hear every message; and which of them the app shows
//! as the system's notifications.

use std::collections::HashSet;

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
    pub message_id: String,
    /// The first message of the thread the message answers in.
    #[serde(default)]
    pub thread_id: Option<String>,
    pub author_subject: String,
    /// The message's beginning, as written.
    pub body: String,
    pub created_at_ms: i64,
    pub read: bool,
}

impl Notification {
    /// The message to open: the thread's first one for an answer in a
    /// thread, as the conversation shows it.
    pub fn shown_message(&self) -> &str {
        self.thread_id.as_deref().unwrap_or(&self.message_id)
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

#[cfg(test)]
mod tests {
    use super::{Herald, Notification, Told};

    fn told(id: &str, read: bool) -> Notification {
        Notification {
            id: id.into(),
            kind: Told::Mention,
            conversation_id: "c1".into(),
            name: Some("produit".into()),
            message_id: format!("m-{id}"),
            thread_id: None,
            author_subject: "u2".into(),
            body: "Bonjour".into(),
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
                        "body": "", "created_at_ms": 4, "read": true}]"#;
        let listed: Vec<Notification> = serde_json::from_str(json).unwrap();
        assert_eq!((listed[0].kind, listed[0].shown_message()), (Told::Reply, "m1"));
        assert_eq!((listed[1].kind, listed[1].shown_message(), listed[1].name.as_deref()), (Told::Other, "m3", None));
    }
}
