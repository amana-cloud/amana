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

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub kind: Kind,
    /// A channel's name; none for a direct conversation.
    pub name: Option<String>,
    /// The members' subjects, the person included.
    pub members: Vec<String>,
}

impl Conversation {
    /// What to call it: a channel by its name, a direct conversation by the
    /// others in it, as the directory names them.
    pub fn title(&self, me: &str, people: &People) -> String {
        match (&self.kind, &self.name) {
            (Kind::Channel, Some(name)) => format!("# {name}"),
            _ => {
                let others: Vec<&str> =
                    self.members.iter().filter(|member| *member != me).map(|member| people.name(member)).collect();
                if others.is_empty() { people.name(me).to_owned() } else { others.join(", ") }
            }
        }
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

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
struct Person {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct Directory {
    people: Vec<Person>,
}

/// The organization's people, by subject.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct People(HashMap<String, String>);

impl People {
    /// The person's name; someone the directory does not know is "?".
    pub fn name<'a>(&'a self, subject: &str) -> &'a str {
        self.0.get(subject).map_or("?", String::as_str)
    }
}

#[derive(Deserialize)]
struct Me {
    id: String,
}

#[derive(Serialize)]
struct Send<'a> {
    body: &'a str,
}

#[derive(Serialize)]
struct ReadUpTo<'a> {
    message_id: &'a str,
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
        Ok(People(directory.people.into_iter().map(|person| (person.id, person.name)).collect()))
    }

    /// The person's conversations.
    pub fn conversations(&self, token: &str) -> Result<Vec<Conversation>> {
        self.server.get("/timu/conversations", Some(token))
    }

    /// The conversation's top-level messages, oldest first.
    pub fn messages(&self, token: &str, conversation: &str) -> Result<Vec<Message>> {
        let path = format!("/timu/conversations/{}/messages", segment(conversation)?);
        // The server lists them newest first.
        let mut messages: Vec<Message> = self.server.get(&path, Some(token))?;
        messages.reverse();
        Ok(messages)
    }

    pub fn send(&self, token: &str, conversation: &str, body: &str) -> Result<Message> {
        let path = format!("/timu/conversations/{}/messages", segment(conversation)?);
        self.server.post(&path, token, &Send { body })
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
    use super::{Conversation, Kind, Message, People, segment};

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
             "attachments": [{"id": "a1", "name": "devis.pdf", "content_type": "application/pdf", "size": 2048}]},
            {"id": "m2", "conversation_id": "c1", "author_subject": "u1", "body": "Bien noté.",
             "parent_id": null, "created_at_ms": 1797118144431}
        ]"#;
        let messages: Vec<Message> = serde_json::from_str(json).unwrap();
        assert_eq!(messages[0].reply_count, 1);
        assert_eq!(messages[0].reactions[0].emoji, "👀");
        assert_eq!(messages[0].attachments[0].name, "devis.pdf");
        assert_eq!((messages[1].reply_count, messages[1].reactions.len()), (0, 0));
    }

    fn people() -> People {
        People(
            [("u1", "Camille Laurent"), ("u2", "Hugo Bernard"), ("u3", "Moi")]
                .map(|(a, b)| (a.into(), b.into()))
                .into(),
        )
    }

    #[test]
    fn names_a_channel_by_its_name_and_a_direct_conversation_by_the_others() {
        let channel =
            Conversation { id: "c1".into(), kind: Kind::Channel, name: Some("produit".into()), members: vec![] };
        assert_eq!(channel.title("u1", &people()), "# produit");
        let direct = Conversation {
            id: "c2".into(),
            kind: Kind::Direct,
            name: None,
            members: vec!["u1".into(), "u2".into(), "u3".into()],
        };
        assert_eq!(direct.title("u1", &people()), "Hugo Bernard, Moi");
        let alone = Conversation { id: "c3".into(), kind: Kind::Direct, name: None, members: vec!["u1".into()] };
        assert_eq!(alone.title("u1", &people()), "Camille Laurent");
        let stranger =
            Conversation { id: "c4".into(), kind: Kind::Direct, name: None, members: vec!["u1".into(), "u9".into()] };
        assert_eq!(stranger.title("u1", &people()), "?");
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

    fn token(instance: &Instance, username: &str) -> String {
        let mut response = ureq::post(format!("{}/protocol/openid-connect/token", instance.issuer))
            .send_form([
                ("grant_type", "password"),
                ("client_id", instance.client_id.as_str()),
                ("username", username),
                ("password", "amana-dev"),
            ])
            .expect("the development provider answers");
        let body: serde_json::Value = response.body_mut().read_json().unwrap();
        body["access_token"].as_str().expect("an access token").to_owned()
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
        let sent = timu.send(&camille, &shared.id, &body).unwrap();
        assert_eq!(sent.body, body);

        let messages = timu.messages(&camille, &shared.id).unwrap();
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
