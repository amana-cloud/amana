//! Timu, the chat: its conversations and messages, through its HTTP API
//! (`timu/README.md`), and the organization's people, through sync's
//! directory, to name them.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::http::{Error, Result, Server};
use super::notifications::Notification;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Direct,
    Channel,
}

/// Who may find a channel and join it: anyone in the organization, or the
/// people added alone. A direct conversation is private.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Public,
    #[default]
    Private,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub kind: Kind,
    /// A channel's name; none for a direct conversation.
    pub name: Option<String>,
    #[serde(default)]
    pub visibility: Visibility,
    /// The members' subjects, the person included.
    pub members: Vec<String>,
    /// The person hears nothing of it: only what names them counts as unread.
    #[serde(default)]
    pub muted: bool,
    /// What a channel is for.
    #[serde(default)]
    pub description: String,
    /// Read only: an archived channel takes no message.
    #[serde(default)]
    pub archived: bool,
    /// Those who manage a channel, among its members.
    #[serde(default)]
    pub managers: Vec<String>,
    #[serde(default)]
    pub posting: Posting,
    /// What the person hears of it, when they chose; its own level otherwise.
    #[serde(default)]
    pub notify: Option<Notify>,
    /// Encrypted end to end: what was said since, its members' devices alone read.
    #[serde(default)]
    pub encrypted: bool,
    /// Who encrypted it, and when: the apps say so where it happened.
    #[serde(default)]
    pub encrypted_by: Option<String>,
    #[serde(default)]
    pub encrypted_at_ms: Option<i64>,
}

/// What the person hears of a conversation.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Notify {
    /// Every message.
    All,
    /// Mentions, and replies where they wrote.
    Mentions,
    None,
}

/// Who writes in a channel: every member, or its managers alone, the others
/// answering in threads.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Posting {
    #[default]
    Everyone,
    Managers,
}

/// Why the person cannot write in a conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Closed {
    Archived,
    /// Its managers alone post in it.
    Announcements,
}

impl Conversation {
    /// What to call it: a channel by its name, a direct conversation by the
    /// others in it, as the directory names them.
    pub fn title(&self, me: &str, people: &People) -> String {
        match (&self.kind, &self.name) {
            (Kind::Channel, Some(name)) => name.clone(),
            _ => {
                let others: Vec<&str> =
                    self.members.iter().filter(|member| *member != me).map(|member| people.name(member)).collect();
                if others.is_empty() { people.name(me).to_owned() } else { others.join(", ") }
            }
        }
    }

    /// Why `me` cannot write in it, if they cannot; `admin` administers the
    /// organization, and manages every channel.
    pub fn closed(&self, me: &str, admin: bool) -> Option<Closed> {
        if self.archived {
            return Some(Closed::Archived);
        }
        let manages = admin || self.managers.iter().any(|manager| manager == me);
        (self.posting == Posting::Managers && !manages).then_some(Closed::Announcements)
    }

    /// Whether `me` may encrypt it: a private one, not archived nor encrypted yet; any member of
    /// a direct one, a channel's managers, as Timu has it.
    pub fn may_encrypt(&self, me: &str) -> bool {
        !self.encrypted
            && !self.archived
            && self.visibility == Visibility::Private
            && (self.kind == Kind::Direct || self.managers.iter().any(|manager| manager == me))
    }

    /// What the person hears of it unless they choose: every message of a
    /// direct conversation, the mentions of a channel.
    pub fn own_level(&self) -> Notify {
        if self.kind == Kind::Channel { Notify::Mentions } else { Notify::All }
    }

    /// What the person hears of it.
    pub fn level(&self) -> Notify {
        self.notify.unwrap_or_else(|| self.own_level())
    }

    /// A direct conversation of more than two.
    pub fn is_group(&self) -> bool {
        self.kind == Kind::Direct && self.members.len() > 2
    }

    /// Of a direct conversation of two, the other person; the person
    /// themselves when alone in it.
    pub fn peer<'a>(&'a self, me: &'a str) -> &'a str {
        self.members.iter().find(|member| *member != me).map_or(me, String::as_str)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Reaction {
    pub emoji: String,
    pub subjects: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub content_type: String,
    pub size: u64,
}

/// The message another one answers, as it was when quoted.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Quote {
    pub id: String,
    pub author_subject: String,
    /// The start of its text; empty when it carried files alone.
    pub excerpt: String,
    /// It was deleted since.
    #[serde(default)]
    pub deleted: bool,
    /// Encrypted: its excerpt is read from it, as it was sent then.
    #[serde(default)]
    pub encrypted: Option<serde_json::Value>,
    #[serde(default)]
    pub created_at_ms: Option<i64>,
}

/// A message of an encrypted conversation, as this computer reads it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sealing {
    /// Read, sent from a device its author's identity signed.
    Trusted,
    /// Read, from a device this computer could not verify as its author's: not signed by their
    /// identity, their identity changed, or not the device the key came from.
    Untrusted,
    /// Its key not given to this computer, yet or ever.
    Unreadable,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub author_subject: String,
    pub body: String,
    /// When it was sent, in Unix milliseconds.
    pub created_at_ms: i64,
    /// Of a message with a thread: how many replies it has.
    #[serde(default)]
    pub reply_count: u32,
    /// And when the last reply came, in Unix milliseconds.
    #[serde(default)]
    pub last_reply_at_ms: Option<i64>,
    /// The message it answers, quoted.
    #[serde(default)]
    pub quote: Option<Quote>,
    #[serde(default)]
    pub reactions: Vec<Reaction>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    /// When its author last changed its text, if they did, in Unix milliseconds.
    #[serde(default)]
    pub edited_at_ms: Option<i64>,
    /// Deleted: shown as such, emptied, while its thread has replies.
    #[serde(default)]
    pub deleted: bool,
    /// Of an encrypted conversation: the message as its sender's device encrypted it (Megolm).
    #[serde(default)]
    pub encrypted: Option<serde_json::Value>,
    /// Of an encrypted conversation, once read here: whether its text could be read, and from whom.
    #[serde(skip)]
    pub sealing: Option<Sealing>,
    /// Of an encrypted message once read here, the files Timu said it carries: what it is
    /// decrypted from again, `attachments` being what could be read of them.
    #[serde(skip)]
    pub sealed_files: Option<Vec<Attachment>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Unread {
    pub conversation_id: String,
    pub unread: u32,
    pub mentions: u32,
}

/// What someone says they are up to: an emoji, words, until a time or not.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Status {
    pub emoji: String,
    pub text: String,
    /// When it is cleared, in Unix milliseconds; never when none.
    pub until_ms: Option<i64>,
}

/// The most characters a status's words hold.
pub const MAX_STATUS: usize = 100;

/// Whether someone is around, and their status.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Presence {
    pub subject: String,
    /// Using an app of Amana lately, and not choosing to appear away.
    pub active: bool,
    #[serde(default)]
    pub status: Option<Status>,
    /// They chose to appear away: told to them alone.
    #[serde(default)]
    pub away: bool,
}

/// A message whose text holds what the person searched.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct SearchHit {
    pub id: String,
    /// Of a reply: the message its thread answers.
    pub parent_id: Option<String>,
    pub author_subject: String,
    pub created_at_ms: i64,
    /// Its text around what was found.
    pub snippet: String,
    pub conversation: Option<FoundIn>,
}

/// The conversation of a search hit, as the search tells it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct FoundIn {
    pub id: String,
    pub name: Option<String>,
    #[serde(default)]
    pub members: Vec<String>,
}

/// The most characters a search takes.
pub const MAX_SEARCH: usize = 200;

/// A public channel the person can join.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct PublicChannel {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
}

/// A channel to create, its creator its manager.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NewChannel {
    pub name: String,
    pub description: String,
    pub visibility: Visibility,
    /// The colleagues added with the person.
    pub members: Vec<String>,
    /// Encrypted end to end from the start; a private one only.
    pub encrypted: bool,
}

/// The most bytes a channel's name holds, as Timu takes it.
pub const MAX_CHANNEL_NAME: usize = 255;
/// The most characters a channel's description holds.
pub const MAX_DESCRIPTION: usize = 1000;

impl NewChannel {
    /// Whether Timu takes it: a name, neither too long, and a description
    /// not too long.
    pub fn valid(&self) -> bool {
        let name = self.name.trim();
        !name.is_empty() && name.len() <= MAX_CHANNEL_NAME && self.description.trim().chars().count() <= MAX_DESCRIPTION
    }
}

/// One of the organization's own emojis, written `:name:`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct CustomEmoji {
    pub name: String,
    /// Who added it.
    pub uploader_subject: String,
}

/// The largest image Timu takes for an emoji, in bytes.
pub const MAX_EMOJI_SIZE: u64 = 128 * 1024;

/// The image types Timu takes for an emoji.
pub const EMOJI_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/// Someone of the organization, as the directory lists them.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Person {
    pub name: String,
    /// Their address on the organization's domain, mail or not.
    pub email: String,
}

#[derive(Deserialize)]
struct Listed {
    id: String,
    #[serde(flatten)]
    person: Person,
}

#[derive(Deserialize)]
struct Directory {
    people: Vec<Listed>,
}

/// One of the directory's groups, with its enabled members.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Group {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub members: Vec<String>,
}

/// What the directory says of the person, as Timu's screens need it.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct Settings {
    /// They administer the organization: in a channel, they delete anyone's message.
    #[serde(default)]
    pub admin: bool,
    /// The directory's groups, each with its enabled members; none from an
    /// older sync service.
    #[serde(default)]
    pub groups: Vec<Group>,
}

/// What a message names with `@channel`: everyone in the channel.
pub const EVERYONE: &str = "broadcast:channel";
/// What a message names with `@here`: those of the channel around.
pub const AROUND: &str = "broadcast:here";
/// How a message names a group of the directory: `group:` and its id.
const GROUP: &str = "group:";

/// The organization's people, by subject, and its groups.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct People {
    people: HashMap<String, Person>,
    groups: Vec<Group>,
}

impl FromIterator<(String, Person)> for People {
    /// People from their subjects.
    fn from_iter<T: IntoIterator<Item = (String, Person)>>(people: T) -> Self {
        Self { people: people.into_iter().collect(), groups: vec![] }
    }
}

/// What a message names beyond people, as Timu takes it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Beyond {
    /// The directory's groups it names, by id.
    pub groups: Vec<String>,
    /// `channel` for everyone, `here` for those around.
    pub broadcast: Option<String>,
}

impl People {
    pub fn with_groups(self, groups: Vec<Group>) -> Self {
        Self { groups, ..self }
    }

    /// The person's name; someone the directory does not know is "?".
    pub fn name<'a>(&'a self, subject: &str) -> &'a str {
        self.people.get(subject).map_or("?", |person| person.name.as_str())
    }

    /// The name a message mentions them by after an @, unique in the
    /// directory: their address before the domain. Their subject for someone
    /// the directory does not know.
    pub fn username<'a>(&'a self, subject: &'a str) -> &'a str {
        self.people.get(subject).map_or(subject, |person| person.email.split('@').next().unwrap_or_default())
    }

    /// Everyone in the directory but `me`, by name: those a conversation can
    /// bring together.
    pub fn colleagues(&self, me: &str) -> Vec<(String, Person)> {
        let mut all: Vec<(String, Person)> = self
            .people
            .iter()
            .filter(|(subject, _)| *subject != me)
            .map(|(subject, person)| (subject.clone(), person.clone()))
            .collect();
        all.sort_by_key(|(_, person)| fold(&person.name));
        all
    }

    /// A group's name, by its id.
    pub fn group_name(&self, id: &str) -> Option<&str> {
        self.groups.iter().find(|group| group.id == id).map(|group| group.name.as_str())
    }

    /// The groups a channel's messages can name: those with a member in it.
    /// A direct conversation names none.
    pub fn groups_in<'a>(&'a self, conversation: &'a Conversation) -> impl Iterator<Item = &'a Group> {
        self.groups.iter().filter(move |group| {
            conversation.kind == Kind::Channel
                && group.members.iter().any(|member| conversation.members.contains(member))
        })
    }

    /// Whom or what `username` names in `conversation`, case ignored: a
    /// person by their subject; in a channel, everyone, those around, or a
    /// group of the directory with a member in it.
    fn named(&self, username: &str, conversation: &Conversation) -> Option<String> {
        let username = username.to_lowercase();
        if let Some((subject, _)) =
            self.people.iter().find(|(subject, _)| self.username(subject).to_lowercase() == username)
        {
            return Some(subject.clone());
        }
        if conversation.kind != Kind::Channel {
            return None;
        }
        match username.as_str() {
            "channel" => Some(EVERYONE.to_owned()),
            "here" => Some(AROUND.to_owned()),
            _ => self
                .groups_in(conversation)
                .find(|group| group.name.to_lowercase() == username)
                .map(|group| format!("{GROUP}{}", group.id)),
        }
    }

    /// The members of `conversation` that `body` mentions, each once, in order.
    pub fn mentioned(&self, body: &str, conversation: &Conversation) -> Vec<String> {
        let mut found: Vec<String> = Vec::new();
        for part in self.split_mentions(body, conversation) {
            if let Part::Mention { subject, .. } = part
                && conversation.members.contains(&subject)
                && !found.contains(&subject)
            {
                found.push(subject);
            }
        }
        found
    }

    /// What `body` names in `conversation` beyond people: groups, and
    /// everyone or those around, everyone first.
    pub fn named_beyond(&self, body: &str, conversation: &Conversation) -> Beyond {
        let mut beyond = Beyond::default();
        for part in self.split_mentions(body, conversation) {
            let Part::Mention { subject, .. } = part else { continue };
            if let Some(group) = subject.strip_prefix(GROUP) {
                if !beyond.groups.iter().any(|id| id == group) {
                    beyond.groups.push(group.to_owned());
                }
            } else if subject == EVERYONE {
                beyond.broadcast = Some("channel".into());
            } else if subject == AROUND && beyond.broadcast.is_none() {
                beyond.broadcast = Some("here".into());
            }
        }
        beyond
    }

    /// A message's text in `conversation`, cut at whom and what it mentions
    /// as `@username`: people by their subject, and `EVERYONE`, `AROUND` or
    /// `group:` and an id.
    pub fn split_mentions<'a>(&self, body: &'a str, conversation: &Conversation) -> Vec<Part<'a>> {
        let mut parts = Vec::new();
        let mut last = 0;
        for (start, username) in mentions(body) {
            let Some(subject) = self.named(username, conversation) else { continue };
            if start > last {
                parts.push(Part::Text(&body[last..start]));
            }
            let end = start + 1 + username.len();
            parts.push(Part::Mention { subject, text: &body[start..end] });
            last = end;
        }
        if last < body.len() {
            parts.push(Part::Text(&body[last..]));
        }
        parts
    }
}

/// The mention being typed at the end of `text`: where its @ is, and the
/// letters after it, as the web client finds one before the caret.
pub fn mention_at_end(text: &str) -> Option<(usize, &str)> {
    let at = text.rfind('@')?;
    let query = &text[at + 1..];
    let opens = text[..at].chars().next_back().is_none_or(|p| p.is_whitespace() || "([{\"'«".contains(p));
    let name = query.chars().all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'));
    (opens && name).then_some((at, query))
}

/// Text to compare, case and accents ignored: "ines" finds "Inès".
pub fn fold(text: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    use unicode_normalization::char::is_combining_mark;
    text.nfd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase()
}

/// A piece of a message's text: words, or someone mentioned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Part<'a> {
    Text(&'a str),
    Mention { subject: String, text: &'a str },
}

/// The @ of each mention in `body`, and the username after it, as the web
/// client finds them: an @ at the start or after a space or an opening
/// bracket or quote, then letters, digits, dots, underscores and hyphens,
/// those that end it left out ("@camille." ends a sentence).
fn mentions(body: &str) -> Vec<(usize, &str)> {
    let mut found = Vec::new();
    let mut previous: Option<char> = None;
    for (at, c) in body.char_indices() {
        let opens = previous.is_none_or(|p| p.is_whitespace() || "([{\"'«".contains(p));
        previous = Some(c);
        if c != '@' || !opens {
            continue;
        }
        let rest = &body[at + 1..];
        let length = rest
            .char_indices()
            .find(|(_, c)| !(c.is_alphanumeric() || matches!(c, '.' | '_' | '-')))
            .map_or(rest.len(), |(i, _)| i);
        let username = rest[..length].trim_end_matches(['.', '_', '-']);
        if !username.is_empty() {
            found.push((at, username));
        }
    }
    found
}

#[derive(Deserialize)]
struct Me {
    id: String,
}

/// A message to send to a conversation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct NewMessage {
    pub body: String,
    /// The members the text names, who are notified.
    pub mentions: Vec<String>,
    /// The message it quotes, answering it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    /// The files it carries, sent to the conversation beforehand.
    pub attachments: Vec<String>,
    /// The directory's groups it names, by id.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<String>,
    /// `channel` when it names everyone in the channel, `here` those around.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broadcast: Option<String>,
    /// In an encrypted conversation, the message encrypted, in place of `body`, and its franking
    /// tag: what a report proves.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encrypted: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub franking_tag: Option<String>,
}

/// The most bytes a message's text holds, as Timu takes it.
pub const MAX_BODY: usize = 16 * 1024;
/// The largest file Timu takes, in bytes.
pub const MAX_FILE_SIZE: u64 = 25_000_000;
/// The most files a message carries.
pub const MAX_FILES: usize = 10;

#[derive(Serialize)]
struct ReadUpTo<'a> {
    message_id: &'a str,
}

/// How many entries Timu's lists hold at most: a full one may have more after it.
const PAGE: usize = 50;
/// The most pages read in a row.
const MAX_PAGES: usize = 100;

/// Some of a conversation's messages, oldest first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Page {
    pub messages: Vec<Message>,
    /// Whether older messages may come before them.
    pub older: bool,
}

/// Timu's API on the server, called with the session's access token.
#[derive(Clone)]
pub struct Timu {
    server: Server,
}

impl Timu {
    pub fn new(server: Server) -> Self {
        Self { server }
    }

    /// The signed-in person's subject.
    pub fn me(&self, token: &str) -> Result<String> {
        self.server.get::<Me>("/timu/me", Some(token)).map(|me| me.id)
    }

    pub fn people(&self, token: &str) -> Result<People> {
        let directory: Directory = self.server.get("/api/directory", Some(token))?;
        Ok(directory.people.into_iter().map(|listed| (listed.id, listed.person)).collect())
    }

    /// What the directory says of the person: whether they administer the
    /// organization, and its groups.
    pub fn settings(&self, token: &str) -> Result<Settings> {
        self.server.get("/api/me", Some(token))
    }

    /// All the person's conversations, page after page.
    pub fn conversations(&self, token: &str) -> Result<Vec<Conversation>> {
        let mut all: Vec<Conversation> = Vec::new();
        let mut before: Option<String> = None;
        // A bound, should the server keep answering full pages.
        for page_number in 0..MAX_PAGES {
            if page_number + 1 == MAX_PAGES {
                log::warn!("Timu: more than {} conversations; the oldest are left out", MAX_PAGES * PAGE);
            }
            let path = match &before {
                Some(id) => format!("/timu/conversations?before={}", segment(id)?),
                None => "/timu/conversations".to_owned(),
            };
            let page: Vec<Conversation> = self.server.get(&path, Some(token))?;
            let full = page.len() >= PAGE;
            let last = page.last().map(|conversation| conversation.id.clone());
            all.extend(page);
            if !full || last.is_none() || last == before {
                break;
            }
            before = last;
        }
        Ok(all)
    }

    /// A page of the conversation's top-level messages, oldest first: the
    /// newest ones, or those before the message `before`.
    pub fn messages(&self, token: &str, conversation: &str, before: Option<&str>) -> Result<Page> {
        let mut path = format!("/timu/conversations/{}/messages", segment(conversation)?);
        if let Some(before) = before {
            path = format!("{path}?before={}", segment(before)?);
        }
        // The server lists them newest first.
        let mut messages: Vec<Message> = self.server.get(&path, Some(token))?;
        let older = messages.len() >= PAGE;
        messages.reverse();
        Ok(Page { messages, older })
    }

    /// Sends a message to the conversation; the message as Timu kept it.
    pub fn send(&self, token: &str, conversation: &str, message: &NewMessage) -> Result<Message> {
        let path = format!("/timu/conversations/{}/messages", segment(conversation)?);
        self.server.post(&path, token, message)
    }

    /// The public channels the person can join, page after page.
    pub fn public_channels(&self, token: &str) -> Result<Vec<PublicChannel>> {
        let mut all: Vec<PublicChannel> = Vec::new();
        let mut before: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let path = match &before {
                Some(id) => format!("/timu/conversations/public?before={}", segment(id)?),
                None => "/timu/conversations/public".to_owned(),
            };
            let page: Vec<PublicChannel> = self.server.get(&path, Some(token))?;
            let full = page.len() >= PAGE;
            let last = page.last().map(|channel| channel.id.clone());
            all.extend(page);
            if !full || last.is_none() || last == before {
                break;
            }
            before = last;
        }
        Ok(all)
    }

    /// Joins a public channel; the channel, the person in it.
    pub fn join(&self, token: &str, channel: &str) -> Result<Conversation> {
        self.server.post(&format!("/timu/conversations/{}/join", segment(channel)?), token, &serde_json::json!({}))
    }

    /// Creates a channel, the person its manager.
    pub fn create_channel(&self, token: &str, channel: &NewChannel) -> Result<Conversation> {
        #[derive(Serialize)]
        struct Creating<'a> {
            kind: &'static str,
            name: &'a str,
            description: &'a str,
            visibility: Visibility,
            members: &'a [String],
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            encrypted: bool,
        }
        let body = Creating {
            kind: "channel",
            name: channel.name.trim(),
            description: channel.description.trim(),
            visibility: channel.visibility,
            members: &channel.members,
            encrypted: channel.encrypted && channel.visibility == Visibility::Private,
        };
        self.server.post("/timu/conversations", token, &body)
    }

    /// Opens a private conversation with `members`, or the one they already share; `encrypted`,
    /// encrypted end to end from now on.
    pub fn open_direct(&self, token: &str, members: &[String], encrypted: bool) -> Result<Conversation> {
        #[derive(Serialize)]
        struct Opening<'a> {
            kind: &'static str,
            members: &'a [String],
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            encrypted: bool,
        }
        self.server.post("/timu/conversations", token, &Opening { kind: "direct", members, encrypted })
    }

    /// One of the person's conversations, as it is now: its members, whether it is encrypted.
    pub fn conversation(&self, token: &str, conversation: &str) -> Result<Conversation> {
        self.server.get(&format!("/timu/conversations/{}", segment(conversation)?), Some(token))
    }

    /// Encrypts a private conversation end to end, for good; the conversation as it is now.
    pub fn encrypt(&self, token: &str, conversation: &str) -> Result<Conversation> {
        let path = format!("/timu/conversations/{}/encryption", segment(conversation)?);
        self.server.post(&path, token, &serde_json::json!({}))
    }

    /// Whether Timu offers to encrypt conversations to the person.
    pub fn offers_encryption(&self, token: &str) -> Result<bool> {
        let me: serde_json::Value = self.server.get("/timu/me", Some(token))?;
        Ok(me["encryption"].as_bool().unwrap_or(false))
    }

    /// Changes the text of the person's message; the message as Timu keeps it now. In an
    /// encrypted conversation, `sealed` is the new text encrypted and its franking tag.
    pub fn edit(
        &self,
        token: &str,
        conversation: &str,
        message: &str,
        body: &str,
        sealed: Option<(serde_json::Value, String)>,
    ) -> Result<Message> {
        let path = format!("/timu/conversations/{}/messages/{}", segment(conversation)?, segment(message)?);
        let change = match sealed {
            Some((encrypted, franking_tag)) => {
                serde_json::json!({ "encrypted": encrypted, "franking_tag": franking_tag })
            }
            None => serde_json::json!({ "body": body }),
        };
        self.server.patch(&path, token, &change)
    }

    /// The newest messages of the person's conversations whose text holds
    /// `query`, case ignored: 25 at most.
    pub fn search(&self, token: &str, query: &str) -> Result<Vec<SearchHit>> {
        let query: String = url::form_urlencoded::byte_serialize(query.trim().as_bytes()).collect();
        self.server.get(&format!("/timu/search?q={query}"), Some(token))
    }

    /// Who is around among the person's colleagues, themselves included.
    pub fn presence(&self, token: &str) -> Result<Vec<Presence>> {
        self.server.get("/timu/presence", Some(token))
    }

    /// The person is using the app: active for the next minutes.
    pub fn seen(&self, token: &str) -> Result<()> {
        self.server.post_empty("/timu/presence", token, &serde_json::json!({}))
    }

    /// Sets the person's status, or clears it with none.
    pub fn set_status(&self, token: &str, status: Option<&Status>) -> Result<()> {
        match status {
            Some(status) => self.server.put_empty("/timu/me/status", token, status),
            None => self.server.delete("/timu/me/status", token),
        }
    }

    /// The person appears away whatever their apps say, or no longer.
    pub fn set_away(&self, token: &str, away: bool) -> Result<()> {
        self.server.put_empty("/timu/me/away", token, &serde_json::json!({ "away": away }))
    }

    /// How the person hears the conversation: `level`, its own one told as
    /// "default", and muted or not.
    pub fn set_preferences(&self, token: &str, conversation: &Conversation, level: Notify, muted: bool) -> Result<()> {
        let notify = if level == conversation.own_level() {
            "default"
        } else {
            match level {
                Notify::All => "all",
                Notify::Mentions => "mentions",
                Notify::None => "none",
            }
        };
        let path = format!("/timu/conversations/{}/preferences", segment(&conversation.id)?);
        self.server.patch_empty(&path, token, &serde_json::json!({ "notify": notify, "muted": muted }))
    }

    /// Leaves a channel.
    pub fn leave(&self, token: &str, channel: &str) -> Result<()> {
        self.server.post_empty(
            &format!("/timu/conversations/{}/leave", segment(channel)?),
            token,
            &serde_json::json!({}),
        )
    }

    /// Tells the conversation's members that the person is typing, or no longer.
    pub fn typing(&self, token: &str, conversation: &str, active: bool) -> Result<()> {
        #[derive(Serialize)]
        struct Typing {
            active: bool,
        }
        let path = format!("/timu/conversations/{}/typing", segment(conversation)?);
        self.server.post_empty(&path, token, &Typing { active })
    }

    /// Puts `emoji` on a message for the person, or takes theirs off.
    pub fn react(&self, token: &str, conversation: &str, message: &str, emoji: &str, active: bool) -> Result<()> {
        #[derive(Serialize)]
        struct Reacting<'a> {
            emoji: &'a str,
            active: bool,
        }
        let path = format!("/timu/conversations/{}/messages/{}/reactions", segment(conversation)?, segment(message)?);
        self.server.post_empty(&path, token, &Reacting { emoji, active })
    }

    /// Deletes a message: the person's own, or anyone's in a channel for an
    /// administrator.
    pub fn delete(&self, token: &str, conversation: &str, message: &str) -> Result<()> {
        let path = format!("/timu/conversations/{}/messages/{}", segment(conversation)?, segment(message)?);
        self.server.delete(&path, token)
    }

    /// Sends a file to the conversation, for a message to carry: `name` as
    /// the person's computer has it, `bytes` of `content_type`. Timu answers
    /// 413 for a file too large, 422 for one its antivirus refuses.
    pub fn upload(
        &self,
        token: &str,
        conversation: &str,
        name: &str,
        content_type: &str,
        bytes: &[u8],
        encrypted: bool,
    ) -> Result<Attachment> {
        let name: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
        let mut path = format!("/timu/conversations/{}/attachments?name={name}", segment(conversation)?);
        // Encrypted by the app, said so: Timu keeps it nameless and unscanned.
        if encrypted {
            path.push_str("&encrypted=true");
        }
        self.server.post_bytes(&path, token, content_type, bytes)
    }

    /// A file of the conversation, as it was sent.
    pub fn download(&self, token: &str, conversation: &str, attachment: &str) -> Result<Vec<u8>> {
        let path = format!("/timu/conversations/{}/attachments/{}", segment(conversation)?, segment(attachment)?);
        self.server.get_bytes(&path, token, MAX_FILE_SIZE).map(|(_, bytes)| bytes)
    }

    /// Everything up to `message` is read.
    pub fn mark_read(&self, token: &str, conversation: &str, message: &str) -> Result<()> {
        let path = format!("/timu/conversations/{}/read", segment(conversation)?);
        self.server.post_empty(&path, token, &ReadUpTo { message_id: message })
    }

    /// The conversations with unread messages.
    pub fn unread(&self, token: &str) -> Result<Vec<Unread>> {
        self.server.get("/timu/unread", Some(token))
    }

    /// The newest messages Timu tells the person of, read or not.
    pub fn notifications(&self, token: &str) -> Result<Vec<Notification>> {
        self.server.get("/timu/notifications", Some(token))
    }

    /// Marks read the notifications `ids`, or all of them when none is named.
    pub fn read_notifications(&self, token: &str, ids: &[String]) -> Result<()> {
        let body = if ids.is_empty() { serde_json::json!({}) } else { serde_json::json!({ "ids": ids }) };
        self.server.post_empty("/timu/notifications/read", token, &body)
    }

    /// The organization's own emojis, by name.
    pub fn custom_emoji(&self, token: &str) -> Result<Vec<CustomEmoji>> {
        self.server.get("/timu/emoji", Some(token))
    }

    /// An emoji's image: its type and its bytes, one of the types Timu takes.
    pub fn emoji_image(&self, token: &str, name: &str) -> Result<(String, Vec<u8>)> {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "_+-".contains(c)) {
            return Err(Error::Decode(format!("not an emoji's name: {name:?}")));
        }
        let (content_type, bytes) = self.server.get_bytes(&format!("/timu/emoji/{name}"), token, MAX_EMOJI_SIZE)?;
        let content_type = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
        if !EMOJI_TYPES.contains(&content_type.as_str()) {
            return Err(Error::Decode(format!("not an emoji's image: {content_type}")));
        }
        Ok((content_type, bytes))
    }

    /// The person's changes as they happen; see [`super::events::read`].
    pub fn events(&self, token: &str) -> Result<impl std::io::Read + use<>> {
        self.server.stream("/timu/events", token)
    }
}

/// An identifier from the server, safe to put in a path: Timu's are UUIDs.
fn segment(id: &str) -> Result<&str> {
    if !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        Ok(id)
    } else {
        Err(Error::Decode(format!("not an identifier: {id:?}")))
    }
}

#[cfg(test)]
mod tests {
    use super::{Conversation, Kind, Message, Part, People, Person, Visibility, segment};

    #[test]
    fn reads_conversations_as_timu_lists_them() {
        let json = r#"[
            {"id": "01a26c96-a567-7365-ac68-74786ec1cbb2", "kind": "channel", "name": "produit",
             "directory_group_id": null, "visibility": "private", "owner_subject": "u1",
             "members": ["u1", "u2", "u3"]},
            {"id": "01a26c96-9eca-7ca8-9e2f-da6884000720", "kind": "direct", "name": null,
             "directory_group_id": null, "visibility": "private", "owner_subject": null,
             "members": ["u1", "u2"]}
        ]"#;
        let conversations: Vec<Conversation> = serde_json::from_str(json).unwrap();
        assert_eq!(conversations[0].kind, Kind::Channel);
        assert_eq!(conversations[0].visibility, Visibility::Private);
        assert_eq!(conversations[0].name.as_deref(), Some("produit"));
        assert_eq!(conversations[1].kind, Kind::Direct);
        assert_eq!(conversations[1].members, ["u1", "u2"]);
    }

    #[test]
    fn reads_a_message_with_or_without_its_thread_and_reactions() {
        let json = r#"[
            {"id": "m1", "conversation_id": "c1", "author_subject": "u2",
             "body": "Je viens de pousser la nouvelle navigation.", "parent_id": null,
             "created_at_ms": 1797118146738, "reply_count": 1, "last_reply_at_ms": 1797118148281,
             "reactions": [{"emoji": "👀", "subjects": ["u3"]}],
             "quote": {"id": "m0", "author_subject": "u1", "excerpt": "On pousse ?"},
             "attachments": [{"id": "a1", "name": "devis.pdf", "content_type": "application/pdf", "size": 2048}]},
            {"id": "m2", "conversation_id": "c1", "author_subject": "u1", "body": "Bien noté.",
             "parent_id": null, "created_at_ms": 1797118144431}
        ]"#;
        let messages: Vec<Message> = serde_json::from_str(json).unwrap();
        assert_eq!(messages[0].reply_count, 1);
        assert_eq!(messages[0].reactions[0].emoji, "👀");
        assert_eq!(messages[0].attachments[0].name, "devis.pdf");
        assert_eq!(messages[0].last_reply_at_ms, Some(1797118148281));
        assert_eq!(messages[0].quote.as_ref().map(|quote| quote.excerpt.as_str()), Some("On pousse ?"));
        assert_eq!((messages[1].last_reply_at_ms, &messages[1].quote), (None, &None));
        assert_eq!((messages[1].reply_count, messages[1].reactions.len()), (0, 0));
    }

    fn people() -> People {
        [("u1", "Camille Laurent", "camille"), ("u2", "Hugo Bernard", "hugo"), ("u3", "Moi", "moi")]
            .map(|(id, name, username)| {
                (id.to_owned(), Person { name: name.into(), email: format!("{username}@amana.test") })
            })
            .into_iter()
            .collect()
    }

    fn conversation(kind: Kind, name: Option<&str>, members: &[&str]) -> Conversation {
        Conversation {
            id: "c1".into(),
            kind,
            name: name.map(Into::into),
            visibility: Visibility::Private,
            members: members.iter().map(|&member| member.into()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn reads_the_directory_people_by_their_address() {
        let json = r#"{"people": [{"id": "u1", "name": "Camille Laurent", "email": "camille@amana.test"}],
                       "groups": [{"id": "g1", "name": "direction", "email": "direction@amana.test"}]}"#;
        let directory: super::Directory = serde_json::from_str(json).unwrap();
        let people: People = directory.people.into_iter().map(|listed| (listed.id, listed.person)).collect();
        assert_eq!((people.name("u1"), people.username("u1")), ("Camille Laurent", "camille"));
        assert_eq!((people.name("u9"), people.username("u9")), ("?", "u9"));
        let settings =
            r#"{"id": "u1", "admin": true, "groups": [{"id": "g1", "name": "direction", "members": ["u1", "u2"]}]}"#;
        let settings: super::Settings = serde_json::from_str(settings).unwrap();
        assert!(settings.admin);
        assert_eq!(settings.groups[0].members, ["u1", "u2"]);
        let older: super::Settings = serde_json::from_str(r#"{"id": "u1"}"#).unwrap();
        assert_eq!(older, super::Settings::default());
    }

    #[test]
    fn finds_the_people_a_message_mentions() {
        let people = people();
        let direct = conversation(Kind::Direct, None, &["u1", "u2"]);
        let split = |body| people.split_mentions(body, &direct);
        let text = |s| Part::Text(s);
        let mention = |subject: &str, s| Part::Mention { subject: subject.into(), text: s };
        assert_eq!(
            split("@Hugo tu as vu ? (@camille.) mail@moi, @nobody"),
            [mention("u2", "@Hugo"), text(" tu as vu ? ("), mention("u1", "@camille"), text(".) mail@moi, @nobody"),]
        );
        assert_eq!(split("«@moi»"), [text("«"), mention("u3", "@moi"), text("»")]);
        assert_eq!(split("Sans personne."), [text("Sans personne.")]);
        assert_eq!(split(""), []);
        assert_eq!(split("@channel @here"), [text("@channel @here")], "a direct conversation has no channel");
    }

    fn groups() -> Vec<super::Group> {
        let group = |id: &str, name: &str, members: &[&str]| super::Group {
            id: id.into(),
            name: name.into(),
            members: members.iter().map(|&member| member.into()).collect(),
        };
        vec![group("g1", "direction", &["u1", "u9"]), group("g2", "compta", &["u8"])]
    }

    #[test]
    fn names_everyone_those_around_and_the_groups_of_a_channel() {
        let people = people().with_groups(groups());
        let channel = conversation(Kind::Channel, Some("produit"), &["u1", "u2"]);
        let mention = |subject: &str, s| Part::Mention { subject: subject.into(), text: s };
        assert_eq!(
            people.split_mentions("@channel @Here @direction @compta", &channel),
            [
                mention(super::EVERYONE, "@channel"),
                Part::Text(" "),
                mention(super::AROUND, "@Here"),
                Part::Text(" "),
                mention("group:g1", "@direction"),
                Part::Text(" @compta"),
            ],
            "a group without a member in the channel is not named"
        );
        let beyond = people.named_beyond("@here @direction @channel @direction", &channel);
        assert_eq!((beyond.groups, beyond.broadcast.as_deref()), (vec!["g1".to_owned()], Some("channel")));
        assert_eq!(people.named_beyond("@here", &channel).broadcast.as_deref(), Some("here"));
        assert_eq!(people.named_beyond("Rien.", &channel), super::Beyond::default());
        assert_eq!(people.groups_in(&channel).map(|group| group.name.as_str()).collect::<Vec<_>>(), ["direction"]);
        let direct = conversation(Kind::Direct, None, &["u1", "u2"]);
        assert_eq!(people.groups_in(&direct).count(), 0);
    }

    #[test]
    fn finds_the_mention_being_typed_at_the_end() {
        use super::mention_at_end;
        assert_eq!(mention_at_end("Salut @hu"), Some((6, "hu")));
        assert_eq!(mention_at_end("@"), Some((0, "")));
        assert_eq!(mention_at_end("(@in"), Some((1, "in")));
        assert_eq!(mention_at_end("mail@hugo"), None, "inside a word");
        assert_eq!(mention_at_end("@hugo tu"), None, "a space ends it");
        assert_eq!(mention_at_end("Bonjour"), None);
    }

    #[test]
    fn compares_without_case_or_accents() {
        assert_eq!(super::fold("Inès MOREL"), "ines morel");
        assert!(super::fold("Élodie").contains(&super::fold("elo")));
    }

    #[test]
    fn sends_only_what_a_message_has() {
        let message = super::NewMessage { body: "Oui".into(), ..Default::default() };
        assert_eq!(
            serde_json::to_value(&message).unwrap(),
            serde_json::json!({"body": "Oui", "mentions": [], "attachments": []})
        );
        let reply = super::NewMessage { reply_to_id: Some("m1".into()), ..message };
        assert_eq!(serde_json::to_value(&reply).unwrap()["reply_to_id"], "m1");
        let to_all =
            super::NewMessage { groups: vec!["g1".into()], broadcast: Some("here".into()), ..Default::default() };
        let sent = serde_json::to_value(&to_all).unwrap();
        assert_eq!((&sent["groups"], &sent["broadcast"]), (&serde_json::json!(["g1"]), &serde_json::json!("here")));
    }

    #[test]
    fn closes_an_archived_channel_and_an_announcement_one_to_its_members() {
        let mut channel = conversation(Kind::Channel, Some("annonces"), &["u1", "u2"]);
        assert_eq!(channel.closed("u1", false), None);
        channel.posting = super::Posting::Managers;
        channel.managers = vec!["u2".into()];
        assert_eq!(channel.closed("u1", false), Some(super::Closed::Announcements));
        assert_eq!(channel.closed("u2", false), None, "its manager posts");
        assert_eq!(channel.closed("u1", true), None, "an administrator manages it");
        channel.archived = true;
        assert_eq!(channel.closed("u2", true), Some(super::Closed::Archived));
        let listed: super::Conversation = serde_json::from_str(
            r#"{"id": "c1", "kind": "channel", "name": "annonces", "members": ["u1"], "description": "Les nouvelles",
                "archived": false, "managers": ["u1"], "posting": "managers"}"#,
        )
        .unwrap();
        assert_eq!((listed.posting, listed.description.as_str()), (super::Posting::Managers, "Les nouvelles"));
    }

    #[test]
    fn reads_who_is_around_and_their_status() {
        let json = r#"[{"subject": "u2", "active": true, "status": {"emoji": "🌴", "text": "En congé", "until_ms": null}},
                       {"subject": "u1", "active": false, "away": true}]"#;
        let presence: Vec<super::Presence> = serde_json::from_str(json).unwrap();
        assert_eq!(presence[0].status.as_ref().map(|status| status.text.as_str()), Some("En congé"));
        assert!(presence[1].away && !presence[1].active && presence[1].status.is_none());
        let status = super::Status { emoji: "🏠".into(), text: "En télétravail".into(), until_ms: Some(1) };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({"emoji": "🏠", "text": "En télétravail", "until_ms": 1})
        );
    }

    #[test]
    fn reads_what_a_search_found() {
        let json = r#"[{"id": "m1", "parent_id": null, "author_subject": "u2", "created_at_ms": 1,
                        "snippet": "le devis signé", "conversation": {"id": "c1", "name": "produit",
                        "owner_subject": "u2", "visibility": "public", "members": ["u1", "u2"]}}]"#;
        let hits: Vec<super::SearchHit> = serde_json::from_str(json).unwrap();
        assert_eq!(hits[0].snippet, "le devis signé");
        assert_eq!(hits[0].conversation.as_ref().map(|c| c.id.as_str()), Some("c1"));
    }

    #[test]
    fn hears_a_direct_conversation_wholly_and_a_channel_by_its_mentions_unless_told() {
        let mut channel = conversation(Kind::Channel, Some("produit"), &[]);
        assert_eq!(channel.level(), super::Notify::Mentions);
        channel.notify = Some(super::Notify::None);
        assert_eq!(channel.level(), super::Notify::None);
        assert_eq!(conversation(Kind::Direct, None, &[]).level(), super::Notify::All);
        let listed: super::Conversation = serde_json::from_str(
            r#"{"id": "c1", "kind": "direct", "members": [], "notify": "mentions", "muted": true}"#,
        )
        .unwrap();
        assert_eq!((listed.notify, listed.muted), (Some(super::Notify::Mentions), true));
    }

    #[test]
    fn checks_a_channel_before_creating_it() {
        let named = |name: &str, description: &str| super::NewChannel {
            name: name.into(),
            description: description.into(),
            ..Default::default()
        };
        assert!(named("projet-site", "").valid());
        assert!(!named("   ", "").valid(), "a name");
        assert!(!named(&"a".repeat(256), "").valid(), "too long");
        assert!(named(&"é".repeat(127), "").valid(), "255 bytes at most");
        assert!(!named("site", &"x".repeat(1001)).valid());
        assert_eq!(serde_json::to_value(Visibility::Public).unwrap(), "public");
    }

    #[test]
    fn lists_the_colleagues_by_name_without_the_person() {
        let names: Vec<String> = people().colleagues("u3").into_iter().map(|(_, person)| person.name).collect();
        assert_eq!(names, ["Camille Laurent", "Hugo Bernard"]);
    }

    #[test]
    fn notifies_the_members_a_message_mentions_once() {
        let direct = conversation(Kind::Direct, None, &["u1", "u2"]);
        assert_eq!(people().mentioned("@hugo @moi @Hugo et @camille", &direct), ["u2", "u1"]);
        assert!(people().mentioned("Personne ici.", &direct).is_empty());
    }

    #[test]
    fn names_a_channel_by_its_name_and_a_direct_conversation_by_the_others() {
        let channel = conversation(Kind::Channel, Some("produit"), &[]);
        assert_eq!(channel.title("u1", &people()), "produit");
        let group = conversation(Kind::Direct, None, &["u1", "u2", "u3"]);
        assert_eq!(group.title("u1", &people()), "Hugo Bernard, Moi");
        assert!(group.is_group());
        let alone = conversation(Kind::Direct, None, &["u1"]);
        assert_eq!(alone.title("u1", &people()), "Camille Laurent");
        assert_eq!(alone.peer("u1"), "u1");
        let stranger = conversation(Kind::Direct, None, &["u1", "u9"]);
        assert_eq!(stranger.title("u1", &people()), "?");
        assert_eq!(stranger.peer("u1"), "u9");
        assert!(!stranger.is_group() && !channel.is_group());
    }

    /// A Timu that lists `count` conversations, and as many messages in each, newest first, 50 at
    /// a time as the real one; it answers every request it gets.
    fn paging_timu(count: u32) -> (super::Timu, std::sync::mpsc::Receiver<String>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (asked, asks) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut line = String::new();
                let mut reader = BufReader::new(&stream);
                reader.read_line(&mut line).unwrap();
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header == "\r\n" {
                        break;
                    }
                }
                let target = line.split_whitespace().nth(1).unwrap().to_owned();
                let before = target.split("before=").nth(1).map(|id| u32::from_str_radix(id, 16).unwrap());
                let top = before.map_or(count, |id| id - 1);
                let ids = (1..=top).rev().take(50);
                let body = if target.starts_with("/timu/conversations?") || target == "/timu/conversations" {
                    let items: Vec<String> = ids
                        .map(|id| format!(r#"{{"id":"{id:08x}","kind":"channel","name":"c{id}","members":[]}}"#))
                        .collect();
                    format!("[{}]", items.join(","))
                } else {
                    let items: Vec<String> = ids
                        .map(|id| {
                            format!(r#"{{"id":"{id:08x}","author_subject":"u1","body":"m{id}","created_at_ms":{id}}}"#)
                        })
                        .collect();
                    format!("[{}]", items.join(","))
                };
                asked.send(target).unwrap();
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (super::Timu::new(crate::core::http::Server::new(&origin)), asks)
    }

    #[test]
    fn reads_every_page_of_conversations() {
        let (timu, asks) = paging_timu(120);
        let conversations = timu.conversations("token").unwrap();
        assert_eq!(conversations.len(), 120);
        assert_eq!((conversations[0].name.as_deref(), conversations[119].name.as_deref()), (Some("c120"), Some("c1")));
        let asked: Vec<String> = asks.try_iter().collect();
        assert_eq!(
            asked,
            ["/timu/conversations", "/timu/conversations?before=00000047", "/timu/conversations?before=00000015"]
        );
    }

    #[test]
    fn reads_messages_a_page_at_a_time_oldest_first() {
        let (timu, asks) = paging_timu(60);
        let conversation = "00000001";
        let newest = timu.messages("token", conversation, None).unwrap();
        assert_eq!(newest.messages.len(), 50);
        assert_eq!((newest.messages[0].body.as_str(), newest.messages[49].body.as_str()), ("m11", "m60"));
        assert!(newest.older, "a full page may have older ones");
        let older = timu.messages("token", conversation, Some(&newest.messages[0].id)).unwrap();
        assert_eq!(
            older.messages.iter().map(|m| m.body.as_str()).collect::<Vec<_>>(),
            (1..=10).map(|n| format!("m{n}")).collect::<Vec<_>>()
        );
        assert!(!older.older);
        let asked: Vec<String> = asks.try_iter().collect();
        assert_eq!(
            asked,
            ["/timu/conversations/00000001/messages", "/timu/conversations/00000001/messages?before=0000000b"]
        );
    }

    #[test]
    fn sends_a_file_as_the_body_named_in_the_query() {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let mut headers = Vec::new();
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header == "\r\n" {
                    break;
                }
                headers.push(header.trim_end().to_lowercase());
            }
            let length: usize =
                headers.iter().find_map(|header| header.strip_prefix("content-length: ")).unwrap().parse().unwrap();
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let answer = r#"{"id":"f1","name":"devis été.pdf","content_type":"application/pdf","size":3}"#;
            write!(
                stream,
                "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{answer}",
                answer.len()
            )
            .unwrap();
            (request, headers, body)
        });
        let timu = super::Timu::new(crate::core::http::Server::new(&origin));
        let attachment = timu.upload("token", "00000001", "devis été.pdf", "application/pdf", b"PDF", false).unwrap();
        assert_eq!(attachment.id, "f1");
        let (request, headers, body) = server.join().unwrap();
        assert_eq!(
            request.trim_end(),
            "POST /timu/conversations/00000001/attachments?name=devis+%C3%A9t%C3%A9.pdf HTTP/1.1"
        );
        assert!(headers.contains(&"content-type: application/pdf".to_owned()));
        assert!(headers.contains(&"authorization: bearer token".to_owned()));
        assert_eq!(body, b"PDF");
    }

    #[test]
    fn puts_only_identifiers_in_paths() {
        assert_eq!(segment("01a26c96-a567-7365-ac68-74786ec1cbb2"), Ok("01a26c96-a567-7365-ac68-74786ec1cbb2"));
        assert!(segment("../admin").is_err());
        assert!(segment("").is_err());
    }
}

/// Against the development stack (`docker compose up`): `cargo test -- --ignored`.
/// Signs in as a development user with the password grant, as the seed
/// scripts do; the app itself signs in through the browser.
#[cfg(test)]
mod stack {
    use std::sync::mpsc;
    use std::time::Duration;

    use super::Timu;
    use crate::core::events::{self, Event};
    use crate::core::http::Server;
    use crate::core::instance::Instance;

    const ORIGIN: &str = "http://127.0.0.1:5317";

    /// A session token of the sync service, as the app gets one.
    fn token(instance: &Instance, username: &str) -> String {
        crate::core::auth::sign_in_with_password(instance, username, "amana-dev").expect("signed in")
    }

    #[test]
    #[ignore = "needs the development stack"]
    fn reads_sends_and_hears_a_message() {
        let instance = Instance::discover(ORIGIN).expect("the development stack answers on 5317");
        let (camille, hugo) = (token(&instance, "camille"), token(&instance, "hugo"));
        let timu = Timu::new(Server::new(&instance.origin));

        let me = timu.me(&camille).unwrap();
        let people = timu.people(&camille).unwrap();
        assert_eq!(people.name(&me), "Camille Laurent");
        // One Hugo is in: Timu tells its members alone.
        let him = timu.me(&hugo).unwrap();
        let conversations = timu.conversations(&camille).unwrap();
        let shared = conversations
            .iter()
            .find(|conversation| conversation.members.contains(&him))
            .expect("a conversation with Hugo (script/seed-timu.py)");

        // Hugo listens, Camille writes.
        let (heard, hear) = mpsc::channel();
        let (listening, listens) = mpsc::channel();
        let listener = timu.clone();
        std::thread::spawn(move || {
            let stream = listener.events(&hugo).unwrap();
            // Subscribed once the stream is open: the message is sent after that.
            listening.send(()).unwrap();
            events::read(stream, |event| heard.send(event).is_ok()).unwrap();
        });
        listens.recv_timeout(Duration::from_secs(10)).expect("Hugo's event stream opens");
        let body = format!("Test du client desktop {}", std::process::id());
        let sent =
            timu.send(&camille, &shared.id, &super::NewMessage { body: body.clone(), ..Default::default() }).unwrap();
        assert_eq!(sent.body, body);

        let messages = timu.messages(&camille, &shared.id, None).unwrap().messages;
        assert_eq!(messages.last().map(|message| message.id.as_str()), Some(sent.id.as_str()), "oldest first");
        let event = loop {
            match hear.recv_timeout(Duration::from_secs(10)).expect("an event within 10 s") {
                event @ Event::Message { .. } => break event,
                _ => continue,
            }
        };
        assert_eq!(event, Event::Message { conversation: shared.id.clone(), message: sent.id.clone(), parent: None });
        timu.mark_read(&camille, &shared.id, &sent.id).unwrap();
        assert!(timu.unread(&camille).unwrap().iter().all(|unread| unread.conversation_id != shared.id));
    }
}
