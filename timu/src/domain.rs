//! Timu's rules, apart from the database: who hears of a message, what a reply may quote, how far
//! the read marker moves, who opens a file. Handlers read what a rule needs, ask it, then write
//! what it decided.

use uuid::Uuid;

use crate::conversations::{Kind, Visibility};

/// The direct conversation already open between exactly these people, if any: the first of
/// them, should there be more. `people` is sorted; so is each candidate's members.
pub(crate) fn already_open(candidates: &[(Uuid, Vec<String>)], people: &[String]) -> Option<Uuid> {
    candidates.iter().filter(|(_, members)| members == people).map(|(id, _)| *id).min()
}

/// Anyone joins a public channel; a private conversation is joined only by being added.
pub(crate) fn may_join(visibility: Visibility) -> bool {
    visibility == Visibility::Public
}

/// A channel is managed by its owner; a direct conversation by nobody.
pub(crate) fn may_manage(person: &str, kind: Kind, owner: Option<&str>) -> bool {
    kind == Kind::Channel && owner == Some(person)
}

/// Why a member hears of a new message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Notice {
    /// The message names them with @.
    Mention,
    /// They wrote in the thread it answers, or the message it quotes.
    Reply,
    /// It came in one of their direct conversations.
    Direct,
}

impl Notice {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Notice::Mention => "mention",
            Notice::Reply => "reply",
            Notice::Direct => "direct",
        }
    }
}

/// Who hears of a new message, and why. A member named with @ is told of a mention; one who wrote
/// in the thread it answers or the message it quotes, of a reply; in a direct conversation, every
/// other member hears of it. Its author never does, and nobody outside the conversation.
pub(crate) fn who_hears(
    author: &str,
    conversation: Kind,
    members: &[String],
    mentions: &[String],
    involved: &[String],
) -> Vec<(String, Notice)> {
    members
        .iter()
        .filter(|member| *member != author)
        .filter_map(|member| {
            let notice = if mentions.contains(member) {
                Notice::Mention
            } else if involved.contains(member) {
                Notice::Reply
            } else if conversation == Kind::Direct {
                Notice::Direct
            } else {
                return None;
            };
            Some((member.clone(), notice))
        })
        .collect()
}

/// A reply quotes a message from where it is posted: in a thread, its first message or one of its
/// replies; outside threads, another message outside threads.
pub(crate) fn may_quote(posted_in: Option<Uuid>, quoted: Uuid, quoted_thread: Option<Uuid>) -> bool {
    quoted_thread == posted_in || Some(quoted) == posted_in
}

/// Where the read marker goes once a member has seen a message: forward to it, never back.
pub(crate) fn advance(marker: Option<Uuid>, seen: Uuid) -> Option<Uuid> {
    marker.is_none_or(|marker| marker < seen).then_some(seen)
}

/// A notification not read yet, and where its message is.
pub(crate) struct Waiting {
    pub(crate) id: Uuid,
    pub(crate) message: Uuid,
    /// The thread the message is a reply in, if it is one.
    pub(crate) thread: Option<Uuid>,
}

/// The notifications read once a member has seen the conversation up to a message: those of the
/// messages up to it. A thread's replies are read in the thread, not here.
pub(crate) fn read_up_to(waiting: &[Waiting], seen: Uuid) -> Vec<Uuid> {
    waiting.iter().filter(|w| w.thread.is_none() && w.message <= seen).map(|w| w.id).collect()
}

/// A file sent to a conversation, as far as who may use it goes.
pub(crate) struct File<'a> {
    pub(crate) uploader: &'a str,
    /// Whether a message carries it.
    pub(crate) sent: bool,
}

/// A member opens a file sent with a message, or one they sent and no message carries yet.
pub(crate) fn may_open(member: &str, file: &File) -> bool {
    file.sent || file.uploader == member
}

/// A message carries only its author's own files, not sent with another message.
pub(crate) fn may_carry(author: &str, file: &File) -> bool {
    !file.sent && file.uploader == author
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_same_people_find_their_direct_conversation_again() {
        let (first, second, other) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let people = names(&["alice", "lea"]);
        let candidates = [(second, people.clone()), (other, names(&["alice", "lea", "paul"])), (first, people.clone())];
        assert_eq!(already_open(&candidates, &people), Some(first));
        assert_eq!(already_open(&candidates, &names(&["alice", "paul"])), None);
    }

    #[test]
    fn only_a_public_channel_is_joined_and_only_its_owner_manages_a_channel() {
        assert!(may_join(Visibility::Public) && !may_join(Visibility::Private));
        assert!(may_manage("alice", Kind::Channel, Some("alice")));
        assert!(!may_manage("lea", Kind::Channel, Some("alice")));
        assert!(!may_manage("alice", Kind::Direct, None));
    }

    #[test]
    fn a_mention_comes_first_then_a_reply_then_a_direct_message() {
        let members = names(&["alice", "lea", "paul", "zoe"]);
        let heard = who_hears("alice", Kind::Direct, &members, &names(&["lea", "alice"]), &names(&["lea", "paul"]));
        assert_eq!(
            heard,
            [("lea".into(), Notice::Mention), ("paul".into(), Notice::Reply), ("zoe".into(), Notice::Direct)]
        );
    }

    #[test]
    fn in_a_channel_only_those_named_or_involved_hear() {
        let members = names(&["alice", "lea", "paul"]);
        assert_eq!(
            who_hears("alice", Kind::Channel, &members, &names(&["zoe"]), &names(&["paul", "alice"])),
            [("paul".into(), Notice::Reply)]
        );
        assert!(who_hears("alice", Kind::Channel, &members, &[], &[]).is_empty());
    }

    #[test]
    fn a_reply_quotes_from_where_it_is_posted() {
        let (root, reply, other) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        // In the thread of `root`: its first message, or a reply in it.
        assert!(may_quote(Some(root), root, None));
        assert!(may_quote(Some(root), reply, Some(root)));
        assert!(!may_quote(Some(root), other, None));
        assert!(!may_quote(Some(root), reply, Some(other)));
        // Outside threads: another message outside threads.
        assert!(may_quote(None, other, None));
        assert!(!may_quote(None, reply, Some(root)));
    }

    #[test]
    fn the_read_marker_only_moves_forward() {
        let (earlier, later) = (Uuid::from_u128(1), Uuid::from_u128(2));
        assert_eq!(advance(None, earlier), Some(earlier));
        assert_eq!(advance(Some(earlier), later), Some(later));
        assert_eq!(advance(Some(later), earlier), None);
        assert_eq!(advance(Some(later), later), None);
    }

    #[test]
    fn reading_a_conversation_leaves_thread_replies_unread() {
        let waiting = [
            Waiting { id: Uuid::from_u128(10), message: Uuid::from_u128(1), thread: None },
            Waiting { id: Uuid::from_u128(11), message: Uuid::from_u128(2), thread: Some(Uuid::from_u128(1)) },
            Waiting { id: Uuid::from_u128(12), message: Uuid::from_u128(3), thread: None },
            Waiting { id: Uuid::from_u128(13), message: Uuid::from_u128(4), thread: None },
        ];
        assert_eq!(read_up_to(&waiting, Uuid::from_u128(3)), [Uuid::from_u128(10), Uuid::from_u128(12)]);
    }

    #[test]
    fn a_file_not_sent_yet_is_its_uploaders_alone() {
        let unsent = File { uploader: "lea", sent: false };
        let sent = File { uploader: "lea", sent: true };
        assert!(may_open("lea", &unsent) && !may_open("paul", &unsent));
        assert!(may_open("paul", &sent));
        assert!(may_carry("lea", &unsent));
        assert!(!may_carry("paul", &unsent) && !may_carry("lea", &sent));
    }
}
