//! Timu's encrypted conversations, as the screens read them: messages decrypted on the way in,
//! encrypted on the way out, their files too, through this computer's device. The rest of the app
//! reads text and files as in any conversation, as the web client's `sealed.ts` has it.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, PoisonError};

use amana_desktop::core::device::Device;
use amana_desktop::core::http::Error;
use amana_desktop::core::sealing::{self, Changed, Opened, Readiness, Sealed, SealedMessage};
use amana_desktop::core::timu::{Attachment, Conversation, Message, Quote, Sealing};
use serde_json::{Value, json};

use super::encryption::Slot;

/// Why a message was not encrypted.
#[derive(Debug, PartialEq)]
pub enum Refusal {
    /// This computer's device is not registered, or its identity cannot encrypt yet.
    NotReady,
    /// Nothing shared: the identity of these members changed, unaccepted; as found, to accept.
    Changed(Vec<Changed>),
    Failed(Error),
}

impl From<Error> for Refusal {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// Encrypted messages read through this computer's device, decrypted at each reading from what
/// Timu gives: what reads and whom to trust change as keys come and identities change. The keys
/// of their files kept, for them to be downloaded.
#[derive(Default)]
pub struct Sealer {
    slot: Slot,
    /// The files of the messages read, with their keys, by attachment.
    files: Mutex<HashMap<String, Value>>,
    /// The files of the messages read, by message: said again when one is changed.
    message_files: Mutex<HashMap<String, Vec<Value>>>,
    /// Files encrypted here, not sent yet.
    uploaded: Mutex<HashMap<String, Value>>,
    /// The files the server says each message read carries, by message.
    carried: Mutex<HashMap<String, Vec<String>>>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The files an encrypted message's content says it carries; none when it says nothing sound.
fn files_of(content: &Value) -> Option<Vec<Value>> {
    let files = content.get("amana.files").cloned().unwrap_or(Value::Array(Vec::new()));
    let files = files.as_array()?.clone();
    let sound = |file: &Value| {
        file["id"].is_string()
            && file["name"].is_string()
            && file["content_type"].is_string()
            && file["size"].is_u64()
            && file["file"].is_object()
    };
    files.iter().all(sound).then_some(files)
}

fn attachment(file: &Value) -> Attachment {
    Attachment {
        id: file["id"].as_str().unwrap_or_default().to_owned(),
        name: file["name"].as_str().unwrap_or_default().to_owned(),
        content_type: file["content_type"].as_str().unwrap_or_default().to_owned(),
        size: file["size"].as_u64().unwrap_or_default(),
    }
}

impl Sealer {
    pub fn new(slot: Slot) -> Self {
        Self { slot, ..Self::default() }
    }

    pub fn device(&self) -> Option<Arc<Device>> {
        locked(&self.slot).clone()
    }

    /// Reads a conversation's encrypted messages, and those they quote: decrypted, or said
    /// unreadable. Messages read here before are decrypted again from what Timu gave of them.
    /// Of every message, the files Timu says it carries are noted, for a change to say them again.
    /// Fails only as the session is over.
    pub fn read(&self, token: &str, conversation: &str, messages: Vec<Message>) -> Result<Vec<Message>, Error> {
        // Each envelope once: a message and a quote of it are read alike only if it is the same.
        let mut asked: Vec<(String, String, i64, Value)> = Vec::new();
        let mut want = |id: &str, author: &str, at: i64, encrypted: &Value| {
            if !asked.iter().any(|(it, _, _, sealed)| it == id && sealed == encrypted) {
                asked.push((id.to_owned(), author.to_owned(), at, encrypted.clone()));
            }
        };
        for message in &messages {
            if let Some(encrypted) = &message.encrypted {
                want(&message.id, &message.author_subject, message.created_at_ms, encrypted);
            }
            if let Some(Quote { id, author_subject, encrypted: Some(encrypted), created_at_ms: Some(at), .. }) =
                &message.quote
            {
                want(id, author_subject, *at, encrypted);
            }
        }
        // What this computer reads now of each envelope; none of those it cannot.
        let mut found: Vec<Opened> = Vec::new();
        if let (false, Some(device)) = (asked.is_empty(), self.device()) {
            let sealed: Vec<SealedMessage> = asked
                .iter()
                .map(|(id, author, at, encrypted)| SealedMessage { id, author, created_at_ms: *at, encrypted })
                .collect();
            match sealing::open(&device, token, conversation, &sealed) {
                Ok(read) => found = read,
                Err(Error::Unauthorized) => return Err(Error::Unauthorized),
                Err(error) => log::warn!("encrypted messages not read: {error}"),
            }
        }
        let opened = |id: &str, encrypted: &Value| {
            asked
                .iter()
                .position(|(it, _, _, sealed)| it == id && sealed == encrypted)
                .and_then(|at| found.get(at))
                .and_then(|read| match read {
                    Opened::Read { content, trusted } => Some((content, *trusted)),
                    Opened::Unreadable => None,
                })
        };
        let mut carried = locked(&self.carried);
        let (mut files, mut message_files) = (locked(&self.files), locked(&self.message_files));
        Ok(messages
            .into_iter()
            .map(|mut message| {
                // An encrypted one's excerpt is what this computer reads of it now, or nothing.
                if let Some(quote) = &mut message.quote
                    && let Some(encrypted) = quote.encrypted.clone()
                {
                    quote.excerpt = String::new();
                    if let (false, Some((content, _))) = (quote.deleted, opened(&quote.id, &encrypted)) {
                        let first = files_of(content).and_then(|files| files.first().map(attachment));
                        let body = content["body"].as_str().unwrap_or_default();
                        let excerpt = if body.is_empty() {
                            first.map(|file| file.name).unwrap_or_default()
                        } else {
                            body.to_owned()
                        };
                        quote.excerpt = excerpt.chars().take(160).collect();
                    }
                }
                let Some(encrypted) = message.encrypted.clone() else {
                    carried.insert(message.id.clone(), message.attachments.iter().map(|it| it.id.clone()).collect());
                    return message;
                };
                // The files Timu said it carries, whatever was read of them before.
                let sent = message.sealed_files.clone().unwrap_or_else(|| message.attachments.clone());
                carried.insert(message.id.clone(), sent.iter().map(|it| it.id.clone()).collect());
                message.sealed_files = Some(sent.clone());
                // What was read of its files stays known should it not read now: the same files,
                // their keys unchanged, a change of its text keeping them.
                let unreadable = |mut message: Message| {
                    message.body = String::new();
                    message.attachments = Vec::new();
                    message.sealing = Some(Sealing::Unreadable);
                    message
                };
                let Some((content, trusted)) = opened(&message.id, &encrypted) else {
                    return unreadable(message);
                };
                // What its sender's app wrote makes no sense: this message alone is not shown.
                let Some(said) = files_of(content) else { return unreadable(message) };
                let said: Vec<Value> = said
                    .into_iter()
                    .filter(|file| sent.iter().any(|it| Some(it.id.as_str()) == file["id"].as_str()))
                    .collect();
                for file in &said {
                    files.insert(file["id"].as_str().unwrap_or_default().to_owned(), file.clone());
                }
                message.attachments = said.iter().map(attachment).collect();
                message_files.insert(message.id.clone(), said);
                message.body = content["body"].as_str().unwrap_or_default().to_owned();
                message.sealing = Some(if trusted { Sealing::Trusted } else { Sealing::Untrusted });
                message
            })
            .collect())
    }

    /// A message's content, encrypted for the conversation's members as they are now, with its
    /// franking tag. `files`: those encrypted here for it, or those its earlier text carried.
    pub fn seal(
        &self,
        token: &str,
        conversation: &Conversation,
        body: &str,
        files: &[Value],
    ) -> Result<(Value, String), Refusal> {
        let device = self.device().ok_or(Refusal::NotReady)?;
        let mut content = json!({ "msgtype": "m.text", "body": body });
        if !files.is_empty() {
            content["amana.files"] = Value::Array(files.to_vec());
        }
        let (content, tag) = sealing::franked(&content)?;
        match sealing::seal(&device, token, &conversation.id, &conversation.members, &content)? {
            Sealed::Encrypted { content, .. } => Ok((content, tag)),
            Sealed::Changed(changed) => Err(Refusal::Changed(changed)),
        }
    }

    /// The files encrypted here for a message about to go, by attachment; none missing.
    pub fn uploaded(&self, attachments: &[String]) -> Option<Vec<Value>> {
        let uploaded = locked(&self.uploaded);
        attachments.iter().map(|id| uploaded.get(id).cloned()).collect()
    }

    pub fn sent(&self, attachments: &[String]) {
        let mut uploaded = locked(&self.uploaded);
        for id in attachments {
            uploaded.remove(id);
        }
    }

    /// The files a message read carries, with their keys: none when some of them could not be
    /// kept, or what it carries is not known.
    pub fn files_of_message(&self, message: &str) -> Option<Vec<Value>> {
        let files = locked(&self.message_files).get(message).cloned().unwrap_or_default();
        let carried = locked(&self.carried).get(message).cloned()?;
        carried.iter().all(|id| files.iter().any(|file| file["id"].as_str() == Some(id))).then_some(files)
    }

    /// A file encrypted here, kept until its message goes: what that message will say of it.
    pub fn remember(&self, attachment: &Attachment, info: Value) {
        let file = json!({
            "id": attachment.id, "name": attachment.name, "content_type": attachment.content_type,
            "size": attachment.size, "file": info,
        });
        locked(&self.uploaded).insert(attachment.id.clone(), file);
    }

    /// The key of a file of an encrypted message, if this computer read it.
    pub fn file_key(&self, attachment: &str) -> Option<Value> {
        let file =
            locked(&self.files).get(attachment).cloned().or_else(|| locked(&self.uploaded).get(attachment).cloned());
        file.map(|file| file["file"].clone())
    }

    pub fn readiness(&self, token: &str, members: &[String]) -> Result<BTreeMap<String, Readiness>, Refusal> {
        let device = self.device().ok_or(Refusal::NotReady)?;
        Ok(sealing::readiness(&device, token, members)?)
    }

    /// Accepts identities as a message found them changed: one changed again since is not, and
    /// is found again at the next message.
    pub fn accept(&self, changed: &[Changed]) -> Result<(), Refusal> {
        let device = self.device().ok_or(Refusal::NotReady)?;
        for it in changed {
            if !sealing::accept(&device, it)? {
                log::info!("an identity changed again before it was accepted: asked again");
            }
        }
        Ok(())
    }
}

/// Against the development stack, and a Timu that encrypts behind a web client's development
/// server joining them, at `AMANA_SEALED_ORIGIN` (`http://127.0.0.1:5399` unless said):
/// `cargo test -- --ignored`. Replaces camille's and hugo's identities.
#[cfg(test)]
mod stack {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use amana_desktop::core::device::{Device, Enrolled, Place};
    use amana_desktop::core::http::Server;
    use amana_desktop::core::identity::{new_key, reset};
    use amana_desktop::core::instance::{Instance, SignIn};
    use amana_desktop::core::session::{Secrets, Session};
    use amana_desktop::core::timu::{NewMessage, Sealing};

    use crate::app::chat::{Chat, Live};
    use crate::app::encryption::Slot;

    #[derive(Default)]
    struct Kept(Mutex<HashMap<String, String>>);

    impl Secrets for Kept {
        fn get(&self, origin: &str) -> Option<String> {
            self.0.lock().unwrap().get(origin).cloned()
        }
        fn set(&self, origin: &str, secret: &str) {
            self.0.lock().unwrap().insert(origin.into(), secret.into());
        }
        fn forget(&self, origin: &str) {
            self.0.lock().unwrap().remove(origin);
        }
    }

    /// Someone signed in, with this computer's device registered and verified, and their Timu.
    struct Someone {
        chat: Live,
        device: Arc<Device>,
        session: Arc<Session>,
    }

    fn signed_in(origin: &str, config: &std::path::Path, who: &str) -> Someone {
        let instance = Instance {
            origin: origin.to_owned(),
            sign_in: Some(SignIn { path: "/api/auth".into(), password: true }),
            name: None,
            logo_url: None,
            timu_url: None,
        };
        let session = Session::sign_in_with_password(instance, Box::new(Kept::default()), who, "amana-dev")
            .unwrap_or_else(|_| panic!("{who} signs in"));
        let token = session.call(|token| Ok(token.to_owned())).unwrap();
        let server = Server::new(origin);
        let me: serde_json::Value = server.get("/api/me", Some(&token)).unwrap();
        let place = Place::new(config.join(who), origin, me["id"].as_str().unwrap());
        let Enrolled::Device(device) = Device::enroll(server, place, &Kept::default(), &token, who, true).unwrap()
        else {
            panic!("no device for {who}");
        };
        reset(&device, &token, &new_key(), "amana-dev").unwrap();
        let device = Arc::new(*device);
        let slot = Slot::default();
        *slot.lock().unwrap() = Some(device.clone());
        let session = Arc::new(session);
        Someone { chat: Live::new(session.clone(), slot), device, session }
    }

    #[test]
    #[ignore = "needs the development stack and a Timu that encrypts"]
    fn what_one_computer_sends_encrypted_another_reads_files_and_changes_included() {
        let origin = std::env::var("AMANA_SEALED_ORIGIN").unwrap_or_else(|_| "http://127.0.0.1:5399".into());
        let config = std::env::temp_dir().join(format!("amana-sealed-{}", std::process::id()));
        let camille = signed_in(&origin, &config, "camille");
        let hugo = signed_in(&origin, &config, "hugo");
        let encryption = camille.chat.encryption().unwrap();
        assert!(encryption.offered && encryption.computer == crate::app::chat::Standing::Verified);
        let opened = hugo.chat.open().unwrap();
        let hugo_subject = opened.me.clone();

        let conversation = camille.chat.open_direct(std::slice::from_ref(&hugo_subject), false).unwrap();
        let conversation = camille.chat.encrypt_conversation(&conversation.id).unwrap();
        assert!(conversation.encrypted);

        let file = config.join("plan.txt");
        std::fs::write(&file, b"le plan de lundi").unwrap();
        let attachment = camille.chat.upload(&conversation.id, &file).unwrap();
        assert_eq!(attachment.name, "plan.txt");
        let message =
            NewMessage { body: "Entre nous".into(), attachments: vec![attachment.id.clone()], ..NewMessage::default() };
        let sent = camille.chat.send(&conversation.id, &message).unwrap();
        assert_eq!((sent.body.as_str(), sent.sealing), ("Entre nous", Some(Sealing::Trusted)), "read back as sent");

        // Hugo's computer is given the key through its sync.
        let token = hugo.session.call(|token| Ok(token.to_owned())).unwrap();
        hugo.device.step(&token, std::time::Duration::from_secs(5)).unwrap();
        let read = hugo.chat.messages(&conversation.id, None).unwrap();
        let got = read.messages.iter().find(|it| it.id == sent.id).expect("the message is there");
        assert_eq!((got.body.as_str(), got.sealing), ("Entre nous", Some(Sealing::Trusted)));
        assert_eq!(got.attachments.iter().map(|it| it.name.as_str()).collect::<Vec<_>>(), ["plan.txt"]);
        assert_eq!(hugo.chat.download(&conversation.id, &attachment.id).unwrap(), b"le plan de lundi");

        // Changed, it keeps its file, and still says nothing to Timu.
        camille.chat.edit_message(&conversation.id, &sent.id, "Entre nous deux").unwrap();
        let read = hugo.chat.messages(&conversation.id, None).unwrap();
        let got = read.messages.iter().find(|it| it.id == sent.id).unwrap();
        assert_eq!((got.body.as_str(), got.attachments.len()), ("Entre nous deux", 1));

        for someone in [&camille, &hugo] {
            let token = someone.session.call(|token| Ok(token.to_owned())).unwrap();
            Server::new(&origin).delete(&format!("/api/me/devices/{}", someone.device.id()), &token).unwrap();
        }
        let _ = std::fs::remove_dir_all(config);
    }
}
