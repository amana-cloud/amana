//! Timu, as the screens read it: the person, their conversations and the
//! conversations' messages. Calls block, so screens make them off the
//! interface's thread, through `off_thread`.

use std::path::Path;
use std::sync::Arc;

use amana_desktop::core::events::{self, Event};
use amana_desktop::core::http::{Error, Server};
use amana_desktop::core::notifications::Notification;
use amana_desktop::core::session::Session;
use amana_desktop::core::timu::{
    Attachment, Conversation, MAX_FILE_SIZE, Message, NewChannel, NewMessage, Notify, Page, People, Presence,
    PublicChannel, SearchHit, Settings, Status, Timu, Unread,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;

/// Why Timu could not be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatFailure {
    /// The session is over: the person signs in again.
    SessionOver,
    /// The server did not answer, or not as it should: try again.
    Unavailable,
}

/// Why a file was not sent, as the field tells it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UploadFailure {
    /// Over Timu's limit.
    TooBig,
    /// Refused by Timu's antivirus.
    Infected,
    /// Not read, or not sent.
    Failed,
    /// The session is over: the person signs in again.
    SessionOver,
}

/// What the screens show first: who the person is, the names of the people
/// around them, and their conversations.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Opened {
    pub me: String,
    pub people: People,
    pub conversations: Vec<Conversation>,
    /// They administer the organization.
    pub admin: bool,
}

/// What the screens ask of Timu. Every call blocks.
pub trait Chat: Send + Sync + 'static {
    fn open(&self) -> Result<Opened, ChatFailure>;
    /// The person's conversations, read again.
    fn conversations(&self) -> Result<Vec<Conversation>, ChatFailure>;
    /// The conversations with unread messages.
    fn unread(&self) -> Result<Vec<Unread>, ChatFailure>;
    /// The newest messages Timu tells the person of, read or not.
    fn notifications(&self) -> Result<Vec<Notification>, ChatFailure>;
    /// The names of the people of the organization.
    fn people(&self) -> Result<People, ChatFailure>;
    /// Marks read the notifications `ids`, or all of them when none is named.
    fn read_notifications(&self, ids: &[String]) -> Result<(), ChatFailure>;
    /// Everything of the conversation up to `message` is read.
    fn mark_read(&self, conversation: &str, message: &str) -> Result<(), ChatFailure>;
    /// Timu's changes as they happen, each given to `on_event`, a `Resync`
    /// first once the stream is open: what changed before it was never told.
    /// Returns when the stream ends, as the server ends it every few minutes,
    /// or when `on_event` returns false.
    fn listen(&self, on_event: &mut dyn FnMut(Event) -> bool) -> Result<(), ChatFailure>;
    /// The names of the organization's own emojis.
    fn custom_emoji(&self) -> Result<Vec<String>, ChatFailure>;
    /// An emoji's image, as an address the screen shows without fetching
    /// anything: a `data:` one.
    fn emoji_image(&self, name: &str) -> Result<String, ChatFailure>;
    /// The newest messages of a conversation, or those before `before`.
    fn messages(&self, conversation: &str, before: Option<&str>) -> Result<Page, ChatFailure>;
    /// Sends a message to the conversation; the message as Timu kept it.
    fn send(&self, conversation: &str, message: &NewMessage) -> Result<Message, ChatFailure>;
    /// Changes the text of the person's message; the message as Timu keeps it now.
    fn edit_message(&self, conversation: &str, message: &str, body: &str) -> Result<Message, ChatFailure>;
    /// Deletes a message.
    fn delete_message(&self, conversation: &str, message: &str) -> Result<(), ChatFailure>;
    /// Puts an emoji on a message for the person, or takes theirs off.
    fn react(&self, conversation: &str, message: &str, emoji: &str, active: bool) -> Result<(), ChatFailure>;
    /// The newest messages whose text holds `query`.
    fn search(&self, query: &str) -> Result<Vec<SearchHit>, ChatFailure>;
    /// Who is around, and their status.
    fn presence(&self) -> Result<Vec<Presence>, ChatFailure>;
    /// The person is using the app.
    fn seen(&self) -> Result<(), ChatFailure>;
    /// Sets the person's status, or clears it with none.
    fn set_status(&self, status: Option<&Status>) -> Result<(), ChatFailure>;
    /// The person appears away whatever their apps say, or no longer.
    fn set_away(&self, away: bool) -> Result<(), ChatFailure>;
    /// How the person hears the conversation: `level`, and muted or not.
    fn set_preferences(&self, conversation: &Conversation, level: Notify, muted: bool) -> Result<(), ChatFailure>;
    /// Leaves a channel.
    fn leave_channel(&self, channel: &str) -> Result<(), ChatFailure>;
    /// Tells the conversation's members that the person is typing, or no longer.
    fn typing(&self, conversation: &str, active: bool) -> Result<(), ChatFailure>;
    /// The public channels the person can join.
    fn public_channels(&self) -> Result<Vec<PublicChannel>, ChatFailure>;
    /// Joins a public channel; the channel, the person in it.
    fn join_channel(&self, channel: &str) -> Result<Conversation, ChatFailure>;
    /// Creates a channel, the person its manager.
    fn create_channel(&self, channel: &NewChannel) -> Result<Conversation, ChatFailure>;
    /// Opens a private conversation with `members`, or the one they already share.
    fn open_direct(&self, members: &[String]) -> Result<Conversation, ChatFailure>;
    /// A file of the conversation, as it was sent.
    fn download(&self, conversation: &str, attachment: &str) -> Result<Vec<u8>, ChatFailure>;
    /// Sends the file at `path` to the conversation, for a message to carry.
    fn upload(&self, conversation: &str, path: &Path) -> Result<Attachment, UploadFailure>;
}

/// A `Chat` a component takes: the same one is the same Timu.
#[derive(Clone)]
pub struct Shared(pub Arc<dyn Chat>);

impl PartialEq for Shared {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// Timu on the person's server, with their session.
pub struct Live {
    session: Arc<Session>,
    timu: Timu,
}

impl Live {
    pub fn new(session: Arc<Session>) -> Self {
        let timu = Timu::new(Server::new(&session.instance().origin));
        Self { session, timu }
    }
}

impl Chat for Live {
    fn open(&self) -> Result<Opened, ChatFailure> {
        let me = self.session.call(|token| self.timu.me(token)).map_err(failed)?;
        let people = self.session.call(|token| self.timu.people(token)).map_err(failed)?;
        // Without them, the directory still names people, and the person
        // changes their own messages.
        let settings = match self.session.call(|token| self.timu.settings(token)) {
            Ok(settings) => settings,
            Err(Error::Unauthorized) => return Err(ChatFailure::SessionOver),
            Err(error) => {
                log::warn!("Timu: the person's settings: {error}");
                Settings::default()
            }
        };
        let people = people.with_groups(settings.groups);
        let conversations = self.session.call(|token| self.timu.conversations(token)).map_err(failed)?;
        Ok(Opened { me, people, conversations, admin: settings.admin })
    }

    fn conversations(&self) -> Result<Vec<Conversation>, ChatFailure> {
        self.session.call(|token| self.timu.conversations(token)).map_err(failed)
    }

    fn unread(&self) -> Result<Vec<Unread>, ChatFailure> {
        self.session.call(|token| self.timu.unread(token)).map_err(failed)
    }

    fn notifications(&self) -> Result<Vec<Notification>, ChatFailure> {
        self.session.call(|token| self.timu.notifications(token)).map_err(failed)
    }

    fn people(&self) -> Result<People, ChatFailure> {
        self.session.call(|token| self.timu.people(token)).map_err(failed)
    }

    fn read_notifications(&self, ids: &[String]) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.read_notifications(token, ids)).map_err(failed)
    }

    fn mark_read(&self, conversation: &str, message: &str) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.mark_read(token, conversation, message)).map_err(failed)
    }

    fn listen(&self, on_event: &mut dyn FnMut(Event) -> bool) -> Result<(), ChatFailure> {
        let stream = self.session.call(|token| self.timu.events(token)).map_err(failed)?;
        if !on_event(Event::Resync) {
            return Ok(());
        }
        events::read(stream, on_event).map_err(|error| {
            log::info!("Timu: the event stream broke: {error}");
            ChatFailure::Unavailable
        })
    }

    fn custom_emoji(&self) -> Result<Vec<String>, ChatFailure> {
        let emojis = self.session.call(|token| self.timu.custom_emoji(token)).map_err(failed)?;
        Ok(emojis.into_iter().map(|emoji| emoji.name).collect())
    }

    fn emoji_image(&self, name: &str) -> Result<String, ChatFailure> {
        let (content_type, bytes) = self.session.call(|token| self.timu.emoji_image(token, name)).map_err(failed)?;
        Ok(format!("data:{content_type};base64,{}", STANDARD.encode(bytes)))
    }

    fn messages(&self, conversation: &str, before: Option<&str>) -> Result<Page, ChatFailure> {
        self.session.call(|token| self.timu.messages(token, conversation, before)).map_err(failed)
    }

    fn send(&self, conversation: &str, message: &NewMessage) -> Result<Message, ChatFailure> {
        self.session.call(|token| self.timu.send(token, conversation, message)).map_err(failed)
    }

    fn edit_message(&self, conversation: &str, message: &str, body: &str) -> Result<Message, ChatFailure> {
        self.session.call(|token| self.timu.edit(token, conversation, message, body, None)).map_err(failed)
    }

    fn delete_message(&self, conversation: &str, message: &str) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.delete(token, conversation, message)).map_err(failed)
    }

    fn react(&self, conversation: &str, message: &str, emoji: &str, active: bool) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.react(token, conversation, message, emoji, active)).map_err(failed)
    }

    fn search(&self, query: &str) -> Result<Vec<SearchHit>, ChatFailure> {
        self.session.call(|token| self.timu.search(token, query)).map_err(failed)
    }

    fn presence(&self) -> Result<Vec<Presence>, ChatFailure> {
        self.session.call(|token| self.timu.presence(token)).map_err(failed)
    }

    fn seen(&self) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.seen(token)).map_err(failed)
    }

    fn set_status(&self, status: Option<&Status>) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.set_status(token, status)).map_err(failed)
    }

    fn set_away(&self, away: bool) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.set_away(token, away)).map_err(failed)
    }

    fn set_preferences(&self, conversation: &Conversation, level: Notify, muted: bool) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.set_preferences(token, conversation, level, muted)).map_err(failed)
    }

    fn leave_channel(&self, channel: &str) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.leave(token, channel)).map_err(failed)
    }

    fn typing(&self, conversation: &str, active: bool) -> Result<(), ChatFailure> {
        self.session.call(|token| self.timu.typing(token, conversation, active)).map_err(failed)
    }

    fn public_channels(&self) -> Result<Vec<PublicChannel>, ChatFailure> {
        self.session.call(|token| self.timu.public_channels(token)).map_err(failed)
    }

    fn join_channel(&self, channel: &str) -> Result<Conversation, ChatFailure> {
        self.session.call(|token| self.timu.join(token, channel)).map_err(failed)
    }

    fn create_channel(&self, channel: &NewChannel) -> Result<Conversation, ChatFailure> {
        self.session.call(|token| self.timu.create_channel(token, channel)).map_err(failed)
    }

    fn open_direct(&self, members: &[String]) -> Result<Conversation, ChatFailure> {
        self.session.call(|token| self.timu.open_direct(token, members, false)).map_err(failed)
    }

    fn download(&self, conversation: &str, attachment: &str) -> Result<Vec<u8>, ChatFailure> {
        self.session.call(|token| self.timu.download(token, conversation, attachment)).map_err(failed)
    }

    fn upload(&self, conversation: &str, path: &Path) -> Result<Attachment, UploadFailure> {
        let name = file_name(path);
        if std::fs::metadata(path).map_err(|_| UploadFailure::Failed)?.len() > MAX_FILE_SIZE {
            return Err(UploadFailure::TooBig);
        }
        let bytes = std::fs::read(path).map_err(|error| {
            log::warn!("Timu: reading {}: {error}", path.display());
            UploadFailure::Failed
        })?;
        let content_type = mime_guess::from_path(path).first_or_octet_stream().to_string();
        self.session.call(|token| self.timu.upload(token, conversation, &name, &content_type, &bytes, false)).map_err(
            |error| match error {
                Error::Unauthorized => UploadFailure::SessionOver,
                Error::Status(413) => UploadFailure::TooBig,
                Error::Status(422) => UploadFailure::Infected,
                error => {
                    log::warn!("Timu: {error}");
                    UploadFailure::Failed
                }
            },
        )
    }
}

/// A file's name, as the person's computer has it.
pub fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

fn failed(error: Error) -> ChatFailure {
    match error {
        Error::Unauthorized => ChatFailure::SessionOver,
        error => {
            log::warn!("Timu: {error}");
            ChatFailure::Unavailable
        }
    }
}
