//! Timu, as the screens read it: the person, their conversations and the
//! conversations' messages. Calls block, so screens make them off the
//! interface's thread, through `off_thread`.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use amana_desktop::core::events::{self, Event};
use amana_desktop::core::http::{Error, Server};
use amana_desktop::core::identity;
use amana_desktop::core::notifications::Notification;
use amana_desktop::core::sealing::{self, Changed, Readiness};
use amana_desktop::core::session::Session;
use amana_desktop::core::timu::{
    Attachment, Conversation, MAX_FILE_SIZE, Message, NewChannel, NewMessage, Notify, Page, People, Presence,
    PublicChannel, SearchHit, Settings, Status, Timu, Unread,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;

use super::encryption::Slot;
use super::sealed::{Refusal as SealRefusal, Sealer};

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
    fn send(&self, conversation: &str, message: &NewMessage) -> Result<Message, SendFailure>;
    /// Changes the text of the person's message; the message as Timu keeps it now.
    fn edit_message(&self, conversation: &str, message: &str, body: &str) -> Result<Message, SendFailure>;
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
    fn open_direct(&self, members: &[String], encrypted: bool) -> Result<Conversation, ChatFailure>;
    /// A file of the conversation, as it was sent.
    fn download(&self, conversation: &str, attachment: &str) -> Result<Vec<u8>, ChatFailure>;
    /// Sends the file at `path` to the conversation, for a message to carry.
    fn upload(&self, conversation: &str, path: &Path) -> Result<Attachment, UploadFailure>;
    /// What this computer does with encrypted conversations.
    fn encryption(&self) -> Result<Encryption, ChatFailure> {
        Ok(Encryption::default())
    }
    /// Messages shown read again here, those encrypted decrypted anew from what Timu gave of
    /// them: keys came, or identities and devices changed.
    fn reread(&self, conversation: &str, messages: Vec<Message>) -> Result<Vec<Message>, ChatFailure> {
        let _ = conversation;
        Ok(messages)
    }
    /// Encrypts a private conversation end to end, for good.
    fn encrypt_conversation(&self, conversation: &str) -> Result<Conversation, ChatFailure> {
        let _ = conversation;
        Err(ChatFailure::Unavailable)
    }
    /// Whether these people read what is encrypted for them, and why not.
    fn readiness(&self, members: &[String]) -> Result<BTreeMap<String, Readiness>, ChatFailure> {
        let _ = members;
        Ok(BTreeMap::new())
    }
    /// Accepts identities as a message found them changed: their devices are given the keys again.
    fn accept_identities(&self, changed: &[Changed]) -> Result<(), ChatFailure> {
        let _ = changed;
        Ok(())
    }
}

/// Why a message was not sent, or not changed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SendFailure {
    /// The session is over: the person signs in again.
    SessionOver,
    /// The server did not answer, or not as it should: try again.
    Unavailable,
    /// Not encrypted for these members, whose identity changed, as found: the person accepts
    /// it first.
    IdentityChanged(Vec<Changed>),
}

impl From<ChatFailure> for SendFailure {
    fn from(failure: ChatFailure) -> Self {
        match failure {
            ChatFailure::SessionOver => Self::SessionOver,
            ChatFailure::Unavailable => Self::Unavailable,
        }
    }
}

/// What this computer does with encrypted conversations.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Encryption {
    /// Timu offers to encrypt conversations.
    pub offered: bool,
    /// Whether this computer reads and writes them.
    pub computer: Standing,
}

/// Where this computer stands with encrypted conversations.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Standing {
    /// Not known: its device is being registered, or what it stands on could not be read.
    #[default]
    Unknown,
    /// The account has no identity yet: one is to be made.
    NoIdentity,
    /// The account has one, which did not sign this computer's device: it is to be verified.
    Unverified,
    /// It reads and writes them: its device signed by the account's identity.
    Verified,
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
    /// Encrypted conversations, through this computer's device.
    sealer: Sealer,
    /// The conversations seen encrypted: once one is, nothing goes to it unencrypted again,
    /// whatever Timu says later.
    encrypted: Mutex<HashSet<String>>,
}

impl Live {
    pub fn new(session: Arc<Session>, slot: Slot) -> Self {
        let timu = Timu::new(Server::new(session.instance().timu_origin()));
        Self { session, timu, sealer: Sealer::new(slot), encrypted: Mutex::default() }
    }

    /// Notes the conversations seen encrypted.
    fn seen<'a>(&self, conversations: impl IntoIterator<Item = &'a Conversation>) {
        let mut encrypted = self.encrypted.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        encrypted.extend(conversations.into_iter().filter(|it| it.encrypted).map(|it| it.id.clone()));
    }

    /// Whether what goes to the conversation is encrypted: it is, or was once seen so.
    fn is_encrypted(&self, conversation: &Conversation) -> bool {
        self.seen([conversation]);
        self.encrypted.lock().unwrap_or_else(std::sync::PoisonError::into_inner).contains(&conversation.id)
    }

    fn token(&self) -> Result<String, ChatFailure> {
        self.session.call(|token| Ok(token.to_owned())).map_err(failed)
    }

    /// The conversation as it is now: who is in it, whether it is encrypted, to write to it.
    fn current(&self, conversation: &str) -> Result<Conversation, ChatFailure> {
        let found = self.session.call(|token| self.timu.conversation(token, conversation)).map_err(failed)?;
        if found.id != conversation {
            log::warn!("Timu answered of another conversation than the one asked");
            return Err(ChatFailure::Unavailable);
        }
        self.seen([&found]);
        Ok(found)
    }

    fn sealed(
        &self,
        token: &str,
        conversation: &Conversation,
        body: &str,
        files: &[serde_json::Value],
    ) -> Result<(serde_json::Value, String), SendFailure> {
        self.sealer.seal(token, conversation, body, files).map_err(|refusal| match refusal {
            SealRefusal::Failed(error) => failed(error).into(),
            SealRefusal::Changed(subjects) => SendFailure::IdentityChanged(subjects),
            // Said by `encryption`: the field is closed meanwhile.
            SealRefusal::NotReady => SendFailure::Unavailable,
        })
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
        self.seen(&conversations);
        Ok(Opened { me, people, conversations, admin: settings.admin })
    }

    fn conversations(&self) -> Result<Vec<Conversation>, ChatFailure> {
        let conversations = self.session.call(|token| self.timu.conversations(token)).map_err(failed)?;
        self.seen(&conversations);
        Ok(conversations)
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
        let mut page = self.session.call(|token| self.timu.messages(token, conversation, before)).map_err(failed)?;
        page.messages =
            self.session.call(|token| self.sealer.read(token, conversation, page.messages.clone())).map_err(failed)?;
        Ok(page)
    }

    fn reread(&self, conversation: &str, messages: Vec<Message>) -> Result<Vec<Message>, ChatFailure> {
        self.session.call(|token| self.sealer.read(token, conversation, messages.clone())).map_err(failed)
    }

    fn send(&self, conversation: &str, message: &NewMessage) -> Result<Message, SendFailure> {
        let open = self.current(conversation)?;
        if !self.is_encrypted(&open) {
            return Ok(self.session.call(|token| self.timu.send(token, conversation, message)).map_err(failed)?);
        }
        let token = self.token()?;
        let files = self.sealer.uploaded(&message.attachments).ok_or_else(|| {
            log::warn!("a file of an encrypted message was not encrypted here");
            SendFailure::Unavailable
        })?;
        let (encrypted, franking_tag) = self.sealed(&token, &open, &message.body, &files)?;
        let sealed = NewMessage {
            body: String::new(),
            encrypted: Some(encrypted),
            franking_tag: Some(franking_tag),
            ..message.clone()
        };
        let sent = self.session.call(|token| self.timu.send(token, conversation, &sealed)).map_err(failed)?;
        self.sealer.sent(&message.attachments);
        Ok(self.sealer.read(&token, conversation, vec![sent]).map_err(failed)?.remove(0))
    }

    fn edit_message(&self, conversation: &str, message: &str, body: &str) -> Result<Message, SendFailure> {
        let open = self.current(conversation)?;
        if !self.is_encrypted(&open) {
            let changed = self.session.call(|token| self.timu.edit(token, conversation, message, body, None));
            return Ok(changed.map_err(failed)?);
        }
        let token = self.token()?;
        // Its files stay as they are, said again with the new text; those it cannot keep, it is not changed.
        let files = self.sealer.files_of_message(message).ok_or(SendFailure::Unavailable)?;
        let sealed = self.sealed(&token, &open, body, &files)?;
        let changed = self
            .session
            .call(|token| self.timu.edit(token, conversation, message, "", Some(sealed.clone())))
            .map_err(failed)?;
        Ok(self.sealer.read(&token, conversation, vec![changed]).map_err(failed)?.remove(0))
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
        let created = self.session.call(|token| self.timu.create_channel(token, channel)).map_err(failed)?;
        self.seen([&created]);
        Ok(created)
    }

    fn open_direct(&self, members: &[String], encrypted: bool) -> Result<Conversation, ChatFailure> {
        let opened = self.session.call(|token| self.timu.open_direct(token, members, encrypted)).map_err(failed)?;
        self.seen([&opened]);
        Ok(opened)
    }

    fn download(&self, conversation: &str, attachment: &str) -> Result<Vec<u8>, ChatFailure> {
        let bytes = self.session.call(|token| self.timu.download(token, conversation, attachment)).map_err(failed)?;
        match self.sealer.file_key(attachment) {
            // Encrypted with its message: decrypted with the key it gave.
            Some(key) => sealing::decrypt_file(&bytes, &key).map_err(failed),
            None => Ok(bytes),
        }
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
        let open = self.current(conversation).map_err(|failure| match failure {
            ChatFailure::SessionOver => UploadFailure::SessionOver,
            ChatFailure::Unavailable => UploadFailure::Failed,
        })?;
        let encrypted = self.is_encrypted(&open);
        if encrypted {
            // Encrypted here: Timu keeps it nameless, untyped and unscanned, its key in its message.
            let (sealed, info) = sealing::encrypt_file(&bytes).map_err(|_| UploadFailure::Failed)?;
            let sent = self
                .session
                .call(|token| {
                    self.timu.upload(token, conversation, "encrypted", "application/octet-stream", &sealed, true)
                })
                .map_err(upload_failed)?;
            let attachment = Attachment { id: sent.id, name, content_type, size: bytes.len() as u64 };
            self.sealer.remember(&attachment, info);
            return Ok(attachment);
        }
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

    fn encryption(&self) -> Result<Encryption, ChatFailure> {
        let offered = self.session.call(|token| self.timu.offers_encryption(token)).map_err(failed)?;
        let Some(device) = self.sealer.device() else { return Ok(Encryption { offered, computer: Standing::Unknown }) };
        let token = self.token()?;
        let state = identity::state(&device, &token).map_err(|refusal| match refusal {
            identity::Refusal::Failed(error) => failed(error),
            refusal => {
                log::warn!("the account's encryption identity: {refusal:?}");
                ChatFailure::Unavailable
            }
        })?;
        let computer = match (state.published, state.signed) {
            (false, _) => Standing::NoIdentity,
            (true, false) => Standing::Unverified,
            (true, true) => Standing::Verified,
        };
        Ok(Encryption { offered, computer })
    }

    fn encrypt_conversation(&self, conversation: &str) -> Result<Conversation, ChatFailure> {
        let encrypted = self.session.call(|token| self.timu.encrypt(token, conversation)).map_err(failed)?;
        self.seen([&encrypted]);
        Ok(encrypted)
    }

    fn readiness(&self, members: &[String]) -> Result<BTreeMap<String, Readiness>, ChatFailure> {
        let token = self.token()?;
        self.sealer.readiness(&token, members).map_err(|_| ChatFailure::Unavailable)
    }

    fn accept_identities(&self, changed: &[Changed]) -> Result<(), ChatFailure> {
        self.sealer.accept(changed).map_err(|refusal| match refusal {
            SealRefusal::Failed(error) => failed(error),
            SealRefusal::Changed(_) | SealRefusal::NotReady => ChatFailure::Unavailable,
        })
    }
}

/// A file's name, as the person's computer has it.
pub fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

fn upload_failed(error: Error) -> UploadFailure {
    match error {
        Error::Unauthorized => UploadFailure::SessionOver,
        Error::Status(413) => UploadFailure::TooBig,
        error => {
            log::warn!("Timu: {error}");
            UploadFailure::Failed
        }
    }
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
