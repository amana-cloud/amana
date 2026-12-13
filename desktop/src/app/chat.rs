//! Timu, as the screens read it: the person, their conversations and the
//! conversations' messages. Calls block, so screens make them off the
//! interface's thread, through `off_thread`.

use std::sync::Arc;

use amana_desktop::core::http::{Error, Server};
use amana_desktop::core::session::Session;
use amana_desktop::core::timu::{Conversation, Message, Page, People, Timu};

/// Why Timu could not be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatFailure {
    /// The session is over: the person signs in again.
    SessionOver,
    /// The server did not answer, or not as it should: try again.
    Unavailable,
}

/// What the screens show first: who the person is, the names of the people
/// around them, and their conversations.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Opened {
    pub me: String,
    pub people: People,
    pub conversations: Vec<Conversation>,
}

/// What the screens ask of Timu. Every call blocks.
pub trait Chat: Send + Sync + 'static {
    fn open(&self) -> Result<Opened, ChatFailure>;
    /// The newest messages of a conversation, or those before `before`.
    fn messages(&self, conversation: &str, before: Option<&str>) -> Result<Page, ChatFailure>;
    /// Sends `body` to the conversation, notifying the members it `mentions`;
    /// the message as Timu kept it.
    fn send(&self, conversation: &str, body: &str, mentions: &[String]) -> Result<Message, ChatFailure>;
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
        let conversations = self.session.call(|token| self.timu.conversations(token)).map_err(failed)?;
        Ok(Opened { me, people, conversations })
    }

    fn messages(&self, conversation: &str, before: Option<&str>) -> Result<Page, ChatFailure> {
        self.session.call(|token| self.timu.messages(token, conversation, before)).map_err(failed)
    }

    fn send(&self, conversation: &str, body: &str, mentions: &[String]) -> Result<Message, ChatFailure> {
        self.session.call(|token| self.timu.send(token, conversation, body, mentions)).map_err(failed)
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
