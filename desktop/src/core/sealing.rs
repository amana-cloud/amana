//! Timu's encrypted conversations, as this computer's device encrypts and
//! decrypts them, the way the web client's tab that keeps the device does: in
//! Matrix's terms, a conversation is a room, a person a crypto user, a message
//! an event. The room key is shared with the devices the members' identities
//! signed alone; nothing is shared with someone whose identity changed unless
//! the person accepted it. Each message carries a franking tag, for a report
//! to prove what it said; its files are encrypted with it.

use std::collections::BTreeMap;
use std::io::Read;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use matrix_sdk_common::deserialized_responses::{AlgorithmInfo, VerificationLevel, VerificationState};
use matrix_sdk_crypto::{
    AttachmentDecryptor, AttachmentEncryptor, CollectStrategy, DecryptionSettings, EncryptionSettings,
    MediaEncryptionInfo, TrustRequirement, UserIdentity,
};
use ruma::events::AnyMessageLikeEventContent;
use ruma::serde::Raw;
use ruma::{OwnedRoomId, OwnedUserId};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::device::Device;
use super::http::{Error, Result};

/// How someone reads what is encrypted for them, and why not.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Readiness {
    /// An identity, and a device it signed.
    Ready,
    /// No identity yet: nothing is shared with them.
    NoIdentity,
    /// An identity, and no device it signed.
    NoVerifiedDevice,
}

/// What came of encrypting a message.
#[derive(Debug, PartialEq)]
pub enum Sealed {
    /// Its encrypted content, and those of the members who cannot read it.
    Encrypted { content: Value, unreadable: Vec<String> },
    /// Nothing shared: the identity of these members changed, unaccepted.
    Changed(Vec<Changed>),
}

/// A member whose identity changed, and the new identity's master key, as it was found: the one
/// accepted, should it change again meanwhile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changed {
    pub subject: String,
    pub master_key: String,
}

/// What came of decrypting a message.
#[derive(Clone, Debug, PartialEq)]
pub enum Opened {
    /// Its content, from a device its author's identity signed or not.
    Read { content: Value, trusted: bool },
    /// Its key not given to this computer, yet or ever.
    Unreadable,
}

/// A message of an encrypted conversation, as Timu gives it.
pub struct SealedMessage<'a> {
    pub id: &'a str,
    pub author: &'a str,
    pub created_at_ms: i64,
    pub encrypted: &'a Value,
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::Decode(error.to_string())
}

/// The deployment's name in crypto user IDs, from the account's own.
fn server(device: &Device) -> String {
    device.machine().user_id().server_name().to_string()
}

/// A person's crypto user ID, as sync makes it: `@<SHA-256 of the subject, hex>:<server>`.
pub fn user_id(subject: &str, server: &str) -> Result<OwnedUserId> {
    let digest: String = Sha256::digest(subject.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    OwnedUserId::try_from(format!("@{digest}:{server}")).map_err(failed)
}

fn room_id(conversation: &str, server: &str) -> Result<OwnedRoomId> {
    OwnedRoomId::try_from(format!("!{conversation}:{server}")).map_err(failed)
}

/// The members, by crypto user ID, with their subjects.
fn members(device: &Device, subjects: &[String]) -> Result<BTreeMap<OwnedUserId, String>> {
    let server = server(device);
    subjects.iter().map(|subject| Ok((user_id(subject, &server)?, subject.clone()))).collect()
}

/// Follows these people's devices, and asks the server for those not known yet or changed.
fn track(device: &Device, token: &str, users: &[OwnedUserId]) -> Result<()> {
    device.wait(device.machine().update_tracked_users(users.iter().map(AsRef::as_ref))).map_err(failed)?;
    device.send_now(token)
}

/// Whether each of these people, by subject, reads what is encrypted for them.
pub fn readiness(device: &Device, token: &str, subjects: &[String]) -> Result<BTreeMap<String, Readiness>> {
    let members = members(device, subjects)?;
    let users: Vec<OwnedUserId> = members.keys().cloned().collect();
    track(device, token, &users)?;
    let machine = device.machine();
    let mut found = BTreeMap::new();
    for (user, subject) in &members {
        let state = if device.wait(machine.get_identity(user, None)).map_err(failed)?.is_none() {
            Readiness::NoIdentity
        } else {
            let devices = device.wait(machine.get_user_devices(user, None)).map_err(failed)?;
            if devices.devices().any(|device| device.is_cross_signed_by_owner()) {
                Readiness::Ready
            } else {
                Readiness::NoVerifiedDevice
            }
        };
        found.insert(subject.clone(), state);
    }
    Ok(found)
}

/// Encrypts a message's content for a conversation's members, by subject: their devices asked
/// for, sessions opened with those that have none, the room key shared with the devices their
/// identities signed alone, then the content encrypted with it.
pub fn seal(device: &Device, token: &str, conversation: &str, subjects: &[String], content: &Value) -> Result<Sealed> {
    let members = members(device, subjects)?;
    let users: Vec<OwnedUserId> = members.keys().cloned().collect();
    track(device, token, &users)?;
    // From checking the members to encrypting: no identity taken in meanwhile, which would be
    // given the key unaccepted, and one outbound session used at a time.
    device.exclusively(|| sealed(device, token, conversation, &members, &users, content))
}

fn sealed(
    device: &Device,
    token: &str,
    conversation: &str,
    members: &BTreeMap<OwnedUserId, String>,
    users: &[OwnedUserId],
    content: &Value,
) -> Result<Sealed> {
    let machine = device.machine();
    let (mut changed, mut unreadable) = (Vec::new(), Vec::new());
    for (user, subject) in members {
        let found = device.wait(machine.get_identity(user, None)).map_err(failed)?;
        let key = |identity: &UserIdentity| master_key(identity).unwrap_or_default();
        match &found {
            None => unreadable.push(subject.clone()),
            // The account's own changes as the person makes it; another's, behind their back maybe.
            Some(identity @ UserIdentity::Other(other))
                if other.identity_needs_user_approval() || other.has_verification_violation() =>
            {
                changed.push(Changed { subject: subject.clone(), master_key: key(identity) });
            }
            Some(identity @ UserIdentity::Own(own)) if own.has_verification_violation() => {
                changed.push(Changed { subject: subject.clone(), master_key: key(identity) });
            }
            Some(_) => {}
        }
    }
    if !changed.is_empty() {
        return Ok(Sealed::Changed(changed));
    }
    if let Some((id, claim)) =
        device.wait(machine.get_missing_sessions(users.iter().map(AsRef::as_ref))).map_err(failed)?
    {
        device.claim(token, &id, &claim)?;
    }
    let room = room_id(conversation, &server(device))?;
    let settings =
        EncryptionSettings { sharing_strategy: CollectStrategy::IdentityBasedStrategy, ..Default::default() };
    let shares =
        device.wait(machine.share_room_key(&room, users.iter().map(AsRef::as_ref), settings)).map_err(failed)?;
    for share in shares {
        device.to_device(token, &share.txn_id, &share)?;
    }
    let raw: Raw<AnyMessageLikeEventContent> = Raw::new(content).map_err(failed)?.cast_unchecked();
    let encrypted = device.wait(machine.encrypt_room_event_raw(&room, "m.room.message", &raw)).map_err(failed)?;
    let content = serde_json::from_str(encrypted.content.json().get()).map_err(failed)?;
    Ok(Sealed::Encrypted { content, unreadable })
}

/// Decrypts a conversation's messages, in their order. One that cannot be read yet is said so.
pub fn open(device: &Device, token: &str, conversation: &str, messages: &[SealedMessage]) -> Result<Vec<Opened>> {
    let server = server(device);
    let room = room_id(conversation, &server)?;
    // Their authors' devices known first: whether the one that wrote is theirs is told by them.
    let mut authors: Vec<OwnedUserId> = Vec::new();
    for message in messages {
        let author = user_id(message.author, &server)?;
        if !authors.contains(&author) {
            authors.push(author);
        }
    }
    // Not reached, what this computer knows of them is used: their keys may be here already.
    // Trusted only once they are known as they are now: one removed since may be known still.
    let known = match track(device, token, &authors) {
        Err(Error::Unauthorized) => return Err(Error::Unauthorized),
        Err(error) => {
            log::warn!("the authors' devices not asked for: {error}");
            false
        }
        Ok(()) => true,
    };
    let machine = device.machine();
    let settings = DecryptionSettings { sender_device_trust_requirement: TrustRequirement::Untrusted };
    let mut opened = Vec::with_capacity(messages.len());
    for message in messages {
        let event = json!({
            "type": "m.room.encrypted",
            "room_id": room,
            "event_id": format!("${}:{server}", message.id),
            "sender": user_id(message.author, &server)?,
            "origin_server_ts": message.created_at_ms,
            "content": message.encrypted,
        });
        let read = Raw::new(&event).map_err(failed).and_then(|raw| {
            device.wait(machine.decrypt_room_event(&raw.cast_unchecked(), &room, &settings)).map_err(failed)
        });
        let result = match read {
            Ok(decrypted) => {
                let event: Value = serde_json::from_str(decrypted.event.json().get()).map_err(failed)?;
                let info = &decrypted.encryption_info;
                // Sent by a device its owner's identity signed, the one whose key the session came
                // from, and no identity changed behind the person's back: as the web client has it.
                let session_key = match &info.algorithm_info {
                    AlgorithmInfo::MegolmV1AesSha2 { curve25519_key, .. } => Some(curve25519_key.as_str()),
                    _ => None,
                };
                let warned = matches!(
                    info.verification_state,
                    VerificationState::Unverified(
                        VerificationLevel::VerificationViolation
                            | VerificationLevel::MismatchedSender
                            | VerificationLevel::UnsignedDevice
                            | VerificationLevel::None(_)
                    )
                );
                let trusted = match &info.sender_device {
                    Some(sender) if known && !warned => device
                        .wait(machine.get_device(&info.sender, sender, None))
                        .map_err(failed)?
                        .is_some_and(|sender| {
                            sender.is_cross_signed_by_owner()
                                && sender.curve25519_key().map(|key| key.to_base64()).as_deref() == session_key
                        }),
                    _ => false,
                };
                Opened::Read { content: event["content"].clone(), trusted }
            }
            Err(_) => Opened::Unreadable,
        };
        opened.push(result);
    }
    Ok(opened)
}

/// An identity's master key, as base64.
fn master_key(identity: &UserIdentity) -> Option<String> {
    let key = match identity {
        UserIdentity::Own(own) => own.master_key().get_first_key(),
        UserIdentity::Other(other) => other.master_key().get_first_key(),
    };
    key.map(|key| key.to_base64())
}

/// Accepts a person's new identity, the one found with this master key: their devices are given
/// the keys again. Another one found by then is not accepted: `Ok(false)`, to be said again.
pub fn accept(device: &Device, changed: &Changed) -> Result<bool> {
    // Compared and pinned as no update takes another one in between.
    device.exclusively(|| accepted(device, changed))
}

fn accepted(device: &Device, changed: &Changed) -> Result<bool> {
    let user = user_id(&changed.subject, &server(device))?;
    let found = device.wait(device.machine().get_identity(&user, None)).map_err(failed)?;
    if found.as_ref().and_then(master_key).as_deref() != Some(changed.master_key.as_str()) {
        return Ok(false);
    }
    match found {
        Some(UserIdentity::Other(other)) => {
            if other.has_verification_violation() {
                device.wait(other.withdraw_verification()).map_err(failed)?;
            }
            device.wait(other.pin_current_master_key()).map_err(failed)?;
        }
        Some(UserIdentity::Own(own)) if own.has_verification_violation() => {
            device.wait(own.withdraw_verification()).map_err(failed)?;
        }
        _ => {}
    }
    Ok(true)
}

/// A JSON value with the members of each object in the order of their names: canonical once
/// written without spaces.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(members) => {
            let mut members: Vec<(&String, &Value)> = members.iter().collect();
            members.sort_by_key(|(name, _)| *name);
            Value::Object(members.into_iter().map(|(name, value)| (name.clone(), sorted(value))).collect())
        }
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        other => other.clone(),
    }
}

/// A message's content with its franking key, and its franking tag: the HMAC-SHA256, under that
/// key, of the rest of it as canonical JSON. Reported, the content proves what its author said.
pub fn franked(content: &Value) -> Result<(Value, String)> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(failed)?;
    let canonical = serde_json::to_vec(&sorted(content)).map_err(failed)?;
    let tag = hmac_sha256(&key, &canonical);
    let mut with_key = content.clone();
    with_key["franking_key"] = Value::String(STANDARD.encode(key));
    Ok((with_key, STANDARD.encode(tag)))
}

/// HMAC-SHA256, as RFC 2104 makes it.
fn hmac_sha256(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    block[..32].copy_from_slice(key);
    let pad = |byte: u8| block.map(|b| b ^ byte);
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(message).finalize();
    Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize().into()
}

/// A file encrypted for an encrypted message: its bytes as Timu keeps them, and what its
/// message says of its key (Matrix's media encryption information).
pub fn encrypt_file(mut bytes: &[u8]) -> Result<(Vec<u8>, Value)> {
    let mut encryptor = AttachmentEncryptor::new(&mut bytes);
    let mut encrypted = Vec::new();
    encryptor.read_to_end(&mut encrypted).map_err(failed)?;
    let info = serde_json::to_value(encryptor.finish()).map_err(failed)?;
    Ok((encrypted, info))
}

/// A file of an encrypted message, decrypted with the key its message gave.
pub fn decrypt_file(mut bytes: &[u8], info: &Value) -> Result<Vec<u8>> {
    let info: MediaEncryptionInfo = serde_json::from_value(info.clone()).map_err(failed)?;
    let mut decryptor = AttachmentDecryptor::new(&mut bytes, info).map_err(failed)?;
    let mut plain = Vec::new();
    decryptor.read_to_end(&mut plain).map_err(failed)?;
    Ok(plain)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;

    use super::{decrypt_file, encrypt_file, franked, hmac_sha256, sorted};

    #[test]
    fn franks_as_the_server_checks_canonical_json_under_hmac_sha256() {
        // Python's `hmac` over `json.dumps(..., separators=(',', ':'), sort_keys=True)`.
        let key: [u8; 32] = std::array::from_fn(|i| i as u8);
        let canonical = serde_json::to_vec(&sorted(&json!({"msgtype": "m.text", "body": "Tu es nul"}))).unwrap();
        assert_eq!(canonical, br#"{"body":"Tu es nul","msgtype":"m.text"}"#);
        let tag: String = hmac_sha256(&key, &canonical).iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(tag, "29d035d1fb82ec8a8c9c00e04cdf6e1c2db30b0fbf46a2ff9817ce48aaf796a1");
        // Nested and in arrays too: a message's files.
        let content = json!({"msgtype": "m.text", "body": "Tu es nul", "amana.files": [
            {"size": 3, "name": "a.png", "id": "f1", "file": {"v": "v2", "key": {"k": "x", "alg": "A256CTR"}}}]});
        let canonical = serde_json::to_vec(&sorted(&content)).unwrap();
        assert_eq!(
            std::str::from_utf8(&canonical).unwrap(),
            r#"{"amana.files":[{"file":{"key":{"alg":"A256CTR","k":"x"},"v":"v2"},"id":"f1","name":"a.png","size":3}],"body":"Tu es nul","msgtype":"m.text"}"#
        );
        let tag: String = hmac_sha256(&key, &canonical).iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(tag, "0f67b15b94db116174e487883c1552aa1beb6cbc0cd14ae24ec92fc8e0496b55");
    }

    #[test]
    fn franks_a_message_with_its_key_and_a_tag_a_report_checks() {
        let content = json!({"msgtype": "m.text", "body": "Tu es nul 😠",
            "amana.files": [{"id": "f1", "name": "capture.png", "size": 3, "file": {"v": "v2"}}]});
        let (with_key, tag) = franked(&content).unwrap();
        // The key travels encrypted with the message; the tag, to Timu, 32 bytes in padded base64.
        let key: [u8; 32] = STANDARD.decode(with_key["franking_key"].as_str().unwrap()).unwrap().try_into().unwrap();
        assert_eq!((tag.len(), tag.ends_with('=')), (44, true));
        let mut said = with_key.clone();
        said.as_object_mut().unwrap().remove("franking_key");
        assert_eq!(said, content, "the rest as written");
        let canonical = serde_json::to_vec(&sorted(&said)).unwrap();
        assert_eq!(STANDARD.decode(&tag).unwrap(), hmac_sha256(&key, &canonical), "what a report checks");
        // A key each time: a tag tells nothing of the text without it.
        assert_ne!(franked(&content).unwrap().1, tag);
    }

    #[test]
    fn a_file_goes_encrypted_and_comes_back_whole_and_only_whole() {
        let (encrypted, info) = encrypt_file(b"plan de lundi").unwrap();
        assert_ne!(encrypted, b"plan de lundi");
        assert_eq!(decrypt_file(&encrypted, &info).unwrap(), b"plan de lundi");
        // As the web client reads it: Matrix's encrypted file, key and hash included.
        assert_eq!((&info["v"], &info["key"]["alg"]), (&json!("v2"), &json!("A256CTR")));
        let mut changed = encrypted.clone();
        changed[0] ^= 1;
        assert!(decrypt_file(&changed, &info).is_err(), "a file changed on the way is refused");
    }
}

/// Against the development stack: `cargo test -- --ignored`. Replaces camille's and hugo's identities.
#[cfg(test)]
mod stack {
    use serde_json::json;

    use super::{Opened, Readiness, Sealed, SealedMessage, open, readiness, seal};
    use crate::core::auth;
    use crate::core::device::{Device, Enrolled, Place};
    use crate::core::http::Server;
    use crate::core::identity::{new_key, reset};
    use crate::core::instance::Instance;
    use crate::core::session::memory::Memory;

    fn verified(server: &Server, config: &std::path::Path, origin: &str, token: &str, who: &str) -> Device {
        let place = Place::new(config.join(who), origin, who);
        let Enrolled::Device(device) =
            Device::enroll(server.clone(), place, &Memory::default(), token, who, true).unwrap()
        else {
            panic!("no device for {who}");
        };
        reset(&device, token, &new_key(), "amana-dev").unwrap();
        *device
    }

    #[test]
    #[ignore = "needs the development stack"]
    fn a_message_encrypted_by_one_computer_is_read_by_a_colleague_s_verified_one_alone() {
        let instance = Instance::discover("http://127.0.0.1:8590").unwrap();
        let server = Server::new(&instance.origin);
        let camille_token = auth::sign_in_with_password(&instance, "camille", "amana-dev").expect("camille signs in");
        let hugo_token = auth::sign_in_with_password(&instance, "hugo", "amana-dev").expect("hugo signs in");
        // The subjects, as sync gives them to Timu.
        let subject = |token: &str| {
            let me: serde_json::Value = server.get("/api/me", Some(token)).unwrap();
            me["id"].as_str().unwrap().to_owned()
        };
        let (camille, hugo) = (subject(&camille_token), subject(&hugo_token));
        let config = std::env::temp_dir().join(format!("amana-sealing-{}", std::process::id()));
        let camille_device = verified(&server, &config, &instance.origin, &camille_token, "camille");
        let hugo_device = verified(&server, &config, &instance.origin, &hugo_token, "hugo");
        // Another computer of Hugo's, which his identity did not sign.
        let place = Place::new(config.join("hugo-elsewhere"), &instance.origin, "hugo");
        let Enrolled::Device(unsigned) =
            Device::enroll(server.clone(), place, &Memory::default(), &hugo_token, "hugo elsewhere", true).unwrap()
        else {
            panic!("no second device for hugo");
        };
        let members = vec![camille.clone(), hugo.clone()];

        let ready = readiness(&camille_device, &camille_token, &members).unwrap();
        assert_eq!(ready.get(&hugo), Some(&Readiness::Ready));

        let content = json!({"msgtype": "m.text", "body": "Le planning de lundi ne tient pas"});
        let Sealed::Encrypted { content: encrypted, unreadable } =
            seal(&camille_device, &camille_token, "conversation-test", &members, &content).unwrap()
        else {
            panic!("an identity changed");
        };
        assert!(unreadable.is_empty());
        assert_eq!(encrypted["algorithm"], "m.megolm.v1.aes-sha2");
        assert!(!encrypted.to_string().contains("planning"));

        // Hugo's computer is given the key through its sync, then reads it, from a signed device.
        hugo_device.step(&hugo_token, std::time::Duration::from_secs(5)).unwrap();
        let message = SealedMessage { id: "m1", author: &camille, created_at_ms: 1, encrypted: &encrypted };
        let opened = open(&hugo_device, &hugo_token, "conversation-test", &[message]).unwrap();
        assert_eq!(opened[0], Opened::Read { content: content.clone(), trusted: true });
        // Not his computer his identity did not sign: the key was not shared with it.
        unsigned.step(&hugo_token, std::time::Duration::from_secs(5)).unwrap();
        let message = SealedMessage { id: "m1", author: &camille, created_at_ms: 1, encrypted: &encrypted };
        let opened = open(&unsigned, &hugo_token, "conversation-test", &[message]).unwrap();
        assert_eq!(opened[0], Opened::Unreadable, "a device not signed reads nothing");
        // Not in another conversation: the room is in what was encrypted.
        let elsewhere = SealedMessage { id: "m2", author: &camille, created_at_ms: 1, encrypted: &encrypted };
        let moved = open(&hugo_device, &hugo_token, "another-conversation", &[elsewhere]).unwrap();
        assert_eq!(moved[0], Opened::Unreadable);

        for (device, token) in
            [(&camille_device, &camille_token), (&hugo_device, &hugo_token), (&*unsigned, &hugo_token)]
        {
            server.delete(&format!("/api/me/devices/{}", device.id()), token).unwrap();
        }
        let _ = std::fs::remove_dir_all(config);
    }
}
