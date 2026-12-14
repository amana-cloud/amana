//! Timu's rules, apart from the database: who hears of a message, what a reply may quote, how far
//! the read marker moves, who opens a file, what an encrypted conversation takes. Handlers read
//! what a rule needs, ask it, then write what it decided.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::Value;
use uuid::Uuid;

use crate::conversations::{Kind, Posting, Visibility};

/// The direct conversation already open between exactly these people, if any: the first of
/// them, should there be more. `people` is sorted; so is each candidate's members.
pub(crate) fn already_open(candidates: &[(Uuid, Vec<String>)], people: &[String]) -> Option<Uuid> {
    candidates.iter().filter(|(_, members)| members == people).map(|(id, _)| *id).min()
}

/// Anyone joins a public channel that is not archived; a private conversation is joined only by
/// being added.
pub(crate) fn may_join(visibility: Visibility, archived: bool) -> bool {
    visibility == Visibility::Public && !archived
}

/// Who someone is to a conversation, as far as managing it goes.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Standing {
    /// One of its managers: its creator, or someone a manager named.
    pub(crate) manager: bool,
    /// An administrator of the organization, member or not.
    pub(crate) admin: bool,
}

/// A channel is managed by its managers and by the organization's administrators; a direct
/// conversation by nobody. An encrypted channel is its managers' alone: an administrator who added
/// themselves would be given its keys.
pub(crate) fn may_manage(kind: Kind, standing: Standing, encrypted: bool) -> bool {
    kind == Kind::Channel && (standing.manager || (standing.admin && !encrypted))
}

/// A private conversation is encrypted end to end, at its creation or by one of its members since,
/// for good: what was said before stays as it was, what is said after is encrypted. A public channel
/// never is, joined by anyone, nor an archived one, written to no more.
pub(crate) fn may_encrypt(visibility: Visibility, archived: bool) -> bool {
    visibility == Visibility::Private && !archived
}

/// Who encrypts a conversation: any member of a direct one; a channel's managers, whose it is to
/// say how its members talk.
pub(crate) fn encrypts(kind: Kind, manager: bool) -> bool {
    kind == Kind::Direct || manager
}

/// An encrypted channel stays private: made public, anyone joining it would be given its keys.
pub(crate) fn may_become(visibility: Visibility, encrypted: bool) -> bool {
    !(encrypted && visibility == Visibility::Public)
}

/// The encryption of the messages of an encrypted conversation (Matrix's Megolm).
pub(crate) const MEGOLM: &str = "m.megolm.v1.aes-sha2";
/// The longest text of a message, in bytes.
pub(crate) const MAX_TEXT: usize = 16 * 1024;
/// The largest encrypted event: its text, and what the encryption adds.
pub(crate) const MAX_ENCRYPTED: usize = 64 * 1024;

/// What a message says: text Timu reads, or an encrypted event it keeps as it came, with its
/// franking tag.
#[derive(Debug, PartialEq)]
pub(crate) enum Content {
    Text(String),
    Encrypted { event: Value, franking_tag: Vec<u8> },
}

/// A message as its author's app sends it: text, or an encrypted event and its franking tag.
pub(crate) struct Sent {
    pub(crate) body: String,
    pub(crate) encrypted: Option<Value>,
    /// HMAC-SHA256 of the message's content, in base64: see [`franked`].
    pub(crate) franking_tag: Option<String>,
}

/// A message's content as its conversation takes it: text in one not encrypted, an encrypted event
/// and its franking tag alone in an encrypted one. `None` for any other: text in an encrypted
/// conversation would be read by the server, and an encrypted message without its tag could not be
/// reported.
pub(crate) fn content(encrypted_conversation: bool, sent: Sent) -> Option<Content> {
    match (encrypted_conversation, sent.encrypted, sent.franking_tag) {
        (false, None, None) => {
            let body = sent.body;
            (body.len() <= MAX_TEXT && !body.contains('\0')).then_some(Content::Text(body))
        }
        (true, Some(event), Some(tag)) if sent.body.is_empty() && megolm(&event) => {
            let franking_tag = BASE64.decode(tag).ok().filter(|tag| tag.len() == TAG_LENGTH)?;
            Some(Content::Encrypted { event, franking_tag })
        }
        _ => None,
    }
}

/// The length of a franking tag and of its key: HMAC-SHA256.
const TAG_LENGTH: usize = 32;
/// The member of an encrypted message's content its franking key is given in.
const FRANKING_KEY: &str = "franking_key";

/// Whether a message's content, decrypted and given by one who read it, is the one its author sent:
/// the HMAC-SHA256, under the franking key it carries, of the rest of it as canonical JSON (keys
/// sorted, no spaces), is the franking tag the server kept with it. Its author cannot deny it, nor
/// its reader make one up; the rest of the conversation stays encrypted.
#[cfg_attr(not(test), allow(dead_code, reason = "for the reports of encrypted messages, not offered yet"))]
pub(crate) fn franked(content: &Value, franking_tag: &[u8]) -> bool {
    let Some(mut rest) = content.as_object().cloned() else { return false };
    let key = rest.remove(FRANKING_KEY).and_then(|key| BASE64.decode(key.as_str()?).ok());
    let Some(key) = key.filter(|key| key.len() == TAG_LENGTH) else { return false };
    let Ok(canonical) = serde_json::to_vec(&sorted(Value::Object(rest))) else { return false };
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &key);
    ring::hmac::verify(&key, &canonical, franking_tag).is_ok()
}

/// A JSON value with the members of each object in the order of their names, whatever order the
/// JSON library keeps: canonical once written without spaces.
fn sorted(value: Value) -> Value {
    match value {
        Value::Object(members) => {
            let mut members: Vec<(String, Value)> = members.into_iter().collect();
            members.sort_by(|(a, _), (b, _)| a.cmp(b));
            Value::Object(members.into_iter().map(|(name, value)| (name, sorted(value))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(sorted).collect()),
        other => other,
    }
}

/// An event encrypted with Megolm, as Matrix's `m.room.encrypted` content has it, within its size.
fn megolm(event: &Value) -> bool {
    let named = |key: &str| event.get(key).and_then(Value::as_str).is_some_and(|text| !text.is_empty());
    event.get("algorithm").and_then(Value::as_str) == Some(MEGOLM)
        && named("ciphertext")
        && named("session_id")
        && serde_json::to_vec(event).is_ok_and(|bytes| bytes.len() <= MAX_ENCRYPTED)
}

/// Only the organization's administrators delete a channel, and what was said in it with it.
pub(crate) fn may_delete(kind: Kind, standing: Standing) -> bool {
    kind == Kind::Channel && standing.admin
}

/// A member leaves a channel; a direct conversation is left only by everyone in it, never.
pub(crate) fn may_leave(kind: Kind) -> bool {
    kind == Kind::Channel
}

/// Who posts in a channel: anyone where everyone may, its managers and the organization's
/// administrators where only managers may; any member answers in a thread.
pub(crate) fn may_post(posting: Posting, in_thread: bool, standing: Standing) -> bool {
    posting == Posting::Everyone || in_thread || standing.manager || standing.admin
}

/// A message is changed by its author alone, until it is deleted.
pub(crate) fn may_edit(person: &str, author: &str, deleted: bool) -> bool {
    person == author && !deleted
}

/// A message is deleted by its author, and in a channel by the organization's administrators (a
/// direct conversation stays out of their reach).
pub(crate) fn may_delete_message(person: &str, author: &str, kind: Kind, admin: bool) -> bool {
    person == author || (admin && kind == Kind::Channel)
}

/// An archived channel is read, not written to: no message, reaction or file, until it is brought
/// back. Its settings change only by bringing it back.
pub(crate) fn may_write(archived: bool) -> bool {
    !archived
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
    /// It came in a channel where they hear every message.
    Message,
}

impl Notice {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Notice::Mention => "mention",
            Notice::Reply => "reply",
            Notice::Direct => "direct",
            Notice::Message => "message",
        }
    }
}

/// How a member hears a conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub(crate) enum Notify {
    /// Every message.
    All,
    /// Mentions of them, and replies where they wrote.
    Mentions,
    /// Nothing.
    None,
}

/// The level a member hears a conversation at: the one they chose, else every message of a direct
/// conversation and the mentions of a channel; nothing while they muted it.
pub(crate) fn level(kind: Kind, chosen: Option<Notify>, muted: bool) -> Notify {
    if muted {
        return Notify::None;
    }
    chosen.unwrap_or(if kind == Kind::Direct { Notify::All } else { Notify::Mentions })
}

/// Who hears of a new message, and why, each member at their level. A member named with @ is told
/// of a mention; one who wrote in the thread it answers or the message it quotes, of a reply; one who
/// hears every message, of a direct message or a channel's. Its author never hears of it, nobody
/// outside the conversation does, and nobody who chose to hear nothing.
pub(crate) fn who_hears(
    author: &str,
    conversation: Kind,
    members: &[(String, Notify)],
    mentions: &[String],
    involved: &[String],
) -> Vec<(String, Notice)> {
    members
        .iter()
        .filter(|(member, level)| member != author && *level != Notify::None)
        .filter_map(|(member, level)| {
            let notice = if mentions.contains(member) {
                Notice::Mention
            } else if involved.contains(member) {
                Notice::Reply
            } else if *level == Notify::All {
                if conversation == Kind::Direct { Notice::Direct } else { Notice::Message }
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
    /// Sent encrypted, to an encrypted conversation.
    pub(crate) encrypted: bool,
}

/// A member opens a file sent with a message, or one they sent and no message carries yet.
pub(crate) fn may_open(member: &str, file: &File) -> bool {
    file.sent || file.uploader == member
}

/// A message carries only its author's own files, not sent with another message, and encrypted
/// as it is: an encrypted message carries no file the server can read.
pub(crate) fn may_carry(author: &str, file: &File, encrypted: bool) -> bool {
    !file.sent && file.uploader == author && file.encrypted == encrypted
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Members who chose nothing, at the conversation's own level.
    fn at(kind: Kind, list: &[&str]) -> Vec<(String, Notify)> {
        list.iter().map(|name| ((*name).to_owned(), level(kind, None, false))).collect()
    }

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
    fn a_channel_is_managed_by_its_managers_and_the_administrators_a_direct_conversation_by_nobody() {
        let (member, manager) = (Standing::default(), Standing { manager: true, admin: false });
        let admin = Standing { manager: false, admin: true };
        assert!(may_manage(Kind::Channel, manager, false) && may_manage(Kind::Channel, admin, false));
        assert!(!may_manage(Kind::Channel, member, false));
        assert!(!may_manage(Kind::Direct, admin, false) && !may_manage(Kind::Direct, manager, false));
        // Encrypted, its managers' alone.
        assert!(may_manage(Kind::Channel, manager, true) && !may_manage(Kind::Channel, admin, true));
        // Deleting is the administrators' alone.
        assert!(may_delete(Kind::Channel, admin) && !may_delete(Kind::Channel, manager));
        assert!(!may_delete(Kind::Direct, admin));
    }

    #[test]
    fn in_an_announcement_channel_managers_post_and_members_answer_in_threads() {
        let (member, manager) = (Standing::default(), Standing { manager: true, admin: false });
        let admin = Standing { manager: false, admin: true };
        assert!(may_post(Posting::Everyone, false, member));
        assert!(!may_post(Posting::Managers, false, member));
        assert!(may_post(Posting::Managers, true, member));
        assert!(may_post(Posting::Managers, false, manager) && may_post(Posting::Managers, false, admin));
    }

    #[test]
    fn a_message_is_changed_by_its_author_and_deleted_by_them_or_an_administrator_of_a_channel() {
        assert!(may_edit("alice", "alice", false));
        assert!(!may_edit("lea", "alice", false) && !may_edit("alice", "alice", true));
        assert!(may_delete_message("alice", "alice", Kind::Direct, false));
        assert!(!may_delete_message("lea", "alice", Kind::Channel, false));
        assert!(may_delete_message("root", "alice", Kind::Channel, true));
        assert!(!may_delete_message("root", "alice", Kind::Direct, true));
    }

    #[test]
    fn a_channel_is_left_and_an_archived_one_is_read_only() {
        assert!(may_leave(Kind::Channel) && !may_leave(Kind::Direct));
        assert!(may_write(false) && !may_write(true));
    }

    #[test]
    fn a_mention_comes_first_then_a_reply_then_a_direct_message() {
        let members = at(Kind::Direct, &["alice", "lea", "paul", "zoe"]);
        let heard = who_hears("alice", Kind::Direct, &members, &names(&["lea", "alice"]), &names(&["lea", "paul"]));
        assert_eq!(
            heard,
            [("lea".into(), Notice::Mention), ("paul".into(), Notice::Reply), ("zoe".into(), Notice::Direct)]
        );
    }

    #[test]
    fn in_a_channel_only_those_named_or_involved_hear() {
        let members = at(Kind::Channel, &["alice", "lea", "paul"]);
        assert_eq!(
            who_hears("alice", Kind::Channel, &members, &names(&["zoe"]), &names(&["paul", "alice"])),
            [("paul".into(), Notice::Reply)]
        );
        assert!(who_hears("alice", Kind::Channel, &members, &[], &[]).is_empty());
    }

    #[test]
    fn each_member_hears_at_their_level_and_nothing_while_muted() {
        assert_eq!(level(Kind::Direct, None, false), Notify::All);
        assert_eq!(level(Kind::Channel, None, false), Notify::Mentions);
        assert_eq!(level(Kind::Channel, Some(Notify::All), true), Notify::None);
        let members = vec![
            ("lea".to_owned(), Notify::All),
            ("paul".to_owned(), Notify::None),
            ("zoe".to_owned(), Notify::Mentions),
        ];
        // Léa hears every message of the channel; Paul, nothing, not even a mention.
        assert_eq!(
            who_hears("alice", Kind::Channel, &members, &names(&["paul"]), &[]),
            [("lea".into(), Notice::Message)]
        );
        // Zoé, at mentions only, hears none of a direct conversation's other messages.
        let direct = vec![("zoe".to_owned(), Notify::Mentions)];
        assert!(who_hears("alice", Kind::Direct, &direct, &[], &[]).is_empty());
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
        let unsent = File { uploader: "lea", sent: false, encrypted: false };
        let sent = File { uploader: "lea", sent: true, encrypted: false };
        assert!(may_open("lea", &unsent) && !may_open("paul", &unsent));
        assert!(may_open("paul", &sent));
        assert!(may_carry("lea", &unsent, false));
        assert!(!may_carry("paul", &unsent, false) && !may_carry("lea", &sent, false));
    }

    #[test]
    fn an_encrypted_message_carries_encrypted_files_alone_and_a_clear_one_clear_files() {
        let clear = File { uploader: "lea", sent: false, encrypted: false };
        let encrypted = File { uploader: "lea", sent: false, encrypted: true };
        assert!(may_carry("lea", &encrypted, true) && !may_carry("lea", &clear, true));
        assert!(may_carry("lea", &clear, false) && !may_carry("lea", &encrypted, false));
    }

    #[test]
    fn a_private_conversation_is_encrypted_and_stays_private() {
        assert!(may_encrypt(Visibility::Private, false));
        assert!(!may_encrypt(Visibility::Public, false), "never a public channel");
        assert!(!may_encrypt(Visibility::Private, true), "nor an archived one");
        assert!(encrypts(Kind::Direct, false) && encrypts(Kind::Channel, true));
        assert!(!encrypts(Kind::Channel, false), "a channel's managers alone");
        assert!(!may_become(Visibility::Public, true) && may_become(Visibility::Private, true));
        assert!(may_become(Visibility::Public, false));
    }

    fn megolm_event() -> Value {
        serde_json::json!({
            "algorithm": MEGOLM, "ciphertext": "AwgAEi", "session_id": "s1",
            "sender_key": "k", "device_id": "d",
        })
    }

    const TAG: &str = "8J+Ruu+4j+KAjfCfkagg8J+RqeKAjfCfkajimaDvuI8=";

    fn sent(body: &str, encrypted: Option<Value>, tag: Option<&str>) -> Sent {
        Sent { body: body.into(), encrypted, franking_tag: tag.map(str::to_owned) }
    }

    #[test]
    fn an_encrypted_conversation_takes_encrypted_events_alone_and_another_text_alone() {
        assert_eq!(content(false, sent("Salut", None, None)), Some(Content::Text("Salut".into())));
        let tag = BASE64.decode(TAG).unwrap();
        let sealed = Content::Encrypted { event: megolm_event(), franking_tag: tag };
        assert_eq!(content(true, sent("", Some(megolm_event()), Some(TAG))), Some(sealed));
        // Text where the server must not read any, and an encrypted event where nobody could.
        assert_eq!(content(true, sent("Salut", None, None)), None);
        assert_eq!(content(true, sent("Salut", Some(megolm_event()), Some(TAG))), None);
        assert_eq!(content(false, sent("", Some(megolm_event()), Some(TAG))), None);
        assert_eq!(content(false, sent("a\0b", None, None)), None);
        assert_eq!(content(false, sent(&"a".repeat(MAX_TEXT + 1), None, None)), None);
        // Without its franking tag, or with another, it could not be reported.
        assert_eq!(content(true, sent("", Some(megolm_event()), None)), None);
        assert_eq!(content(true, sent("", Some(megolm_event()), Some("c2hvcnQ="))), None);
        assert_eq!(content(true, sent("", Some(megolm_event()), Some("not base64!"))), None);
    }

    #[test]
    fn a_reported_message_is_the_one_its_author_sent_and_nothing_else() {
        let key = BASE64.encode([7u8; 32]);
        // As the web app makes it: HMAC-SHA256 of the content's canonical JSON, without the key.
        let canonical = br#"{"body":"Tu es nul","msgtype":"m.text"}"#;
        let tag = ring::hmac::sign(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &[7u8; 32]), canonical);
        let given = serde_json::json!({"msgtype": "m.text", "franking_key": key, "body": "Tu es nul"});
        assert!(franked(&given, tag.as_ref()));
        // Changed, or with another key: not what was sent.
        let changed = serde_json::json!({"msgtype": "m.text", "franking_key": key, "body": "Tu es génial"});
        assert!(!franked(&changed, tag.as_ref()));
        let other_key =
            serde_json::json!({"msgtype": "m.text", "franking_key": BASE64.encode([8u8; 32]), "body": "Tu es nul"});
        assert!(!franked(&other_key, tag.as_ref()));
        let keyless = serde_json::json!({"msgtype": "m.text", "body": "Tu es nul"});
        assert!(!franked(&keyless, tag.as_ref()));
    }

    #[test]
    fn an_encrypted_event_is_megolm_with_its_ciphertext_and_session_within_its_size() {
        let with = |key: &str, value: Value| {
            let mut event = megolm_event();
            event[key] = value;
            content(true, sent("", Some(event), Some(TAG)))
        };
        assert_eq!(with("algorithm", "m.olm.v1.curve25519-aes-sha2".into()), None);
        assert_eq!(with("ciphertext", "".into()), None);
        assert_eq!(with("session_id", 1.into()), None);
        assert_eq!(with("ciphertext", "A".repeat(MAX_ENCRYPTED).into()), None);
        assert!(with("ciphertext", "A".repeat(MAX_ENCRYPTED - 200).into()).is_some());
        assert_eq!(content(true, sent("", Some(Value::String("x".into())), Some(TAG))), None);
    }
}
