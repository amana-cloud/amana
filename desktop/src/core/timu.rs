//! Timu, the chat: its conversations and messages, through its HTTP API
//! (`timu/README.md`), and the organization's people, through sync's
//! directory, to name them.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::http::{Error, Result, Server};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Direct,
    Channel,
}

/// Who may find a channel and join it: anyone in the organization, or the
/// people added alone. A direct conversation is private.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Visibility {
    Public,
    #[default]
    Private,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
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
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Unread {
    pub conversation_id: String,
    pub unread: u32,
    pub mentions: u32,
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

/// The organization's people, by subject.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct People(HashMap<String, Person>);

impl FromIterator<(String, Person)> for People {
    /// People from their subjects.
    fn from_iter<T: IntoIterator<Item = (String, Person)>>(people: T) -> Self {
        Self(people.into_iter().collect())
    }
}

impl People {
    /// The person's name; someone the directory does not know is "?".
    pub fn name<'a>(&'a self, subject: &str) -> &'a str {
        self.0.get(subject).map_or("?", |person| person.name.as_str())
    }

    /// The name a message mentions them by after an @, unique in the
    /// directory: their address before the domain. Their subject for someone
    /// the directory does not know.
    pub fn username<'a>(&'a self, subject: &'a str) -> &'a str {
        self.0.get(subject).map_or(subject, |person| person.email.split('@').next().unwrap_or_default())
    }

    /// Whom `username` names, case ignored.
    fn named(&self, username: &str) -> Option<&str> {
        let username = username.to_lowercase();
        self.0.iter().find(|(subject, _)| self.username(subject).to_lowercase() == username).map(|(id, _)| id.as_str())
    }

    /// The people `body` mentions among `members`, each once, in order.
    pub fn mentioned(&self, body: &str, members: &[String]) -> Vec<String> {
        let mut found: Vec<String> = Vec::new();
        for part in self.split_mentions(body) {
            if let Part::Mention { subject, .. } = part
                && members.contains(&subject)
                && !found.contains(&subject)
            {
                found.push(subject);
            }
        }
        found
    }

    /// A message's text cut at the people it mentions, as `@username`.
    pub fn split_mentions<'a>(&self, body: &'a str) -> Vec<Part<'a>> {
        let mut parts = Vec::new();
        let mut last = 0;
        for (start, username) in mentions(body) {
            let Some(subject) = self.named(username) else { continue };
            if start > last {
                parts.push(Part::Text(&body[last..start]));
            }
            let end = start + 1 + username.len();
            parts.push(Part::Mention { subject: subject.to_owned(), text: &body[start..end] });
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
        Ok(People(directory.people.into_iter().map(|listed| (listed.id, listed.person)).collect()))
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
    ) -> Result<Attachment> {
        let name: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
        let path = format!("/timu/conversations/{}/attachments?name={name}", segment(conversation)?);
        self.server.post_bytes(&path, token, content_type, bytes)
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
            muted: false,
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
    }

    #[test]
    fn finds_the_people_a_message_mentions() {
        let people = people();
        let text = |s| Part::Text(s);
        let mention = |subject: &str, s| Part::Mention { subject: subject.into(), text: s };
        assert_eq!(
            people.split_mentions("@Hugo tu as vu ? (@camille.) mail@moi, @nobody"),
            [mention("u2", "@Hugo"), text(" tu as vu ? ("), mention("u1", "@camille"), text(".) mail@moi, @nobody"),]
        );
        assert_eq!(people.split_mentions("«@moi»"), [text("«"), mention("u3", "@moi"), text("»")]);
        assert_eq!(people.split_mentions("Sans personne."), [text("Sans personne.")]);
        assert_eq!(people.split_mentions(""), []);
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
    }

    #[test]
    fn notifies_the_members_a_message_mentions_once() {
        let members = ["u1".to_owned(), "u2".to_owned()];
        assert_eq!(people().mentioned("@hugo @moi @Hugo et @camille", &members), ["u2", "u1"]);
        assert!(people().mentioned("Personne ici.", &members).is_empty());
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
        let attachment = timu.upload("token", "00000001", "devis été.pdf", "application/pdf", b"PDF").unwrap();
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
