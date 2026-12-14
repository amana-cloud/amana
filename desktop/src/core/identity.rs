//! The account's encryption identity, as this computer's device takes part in
//! it, the way the web client's devices page does: made here the first time,
//! its private keys kept by the account under a recovery key the person keeps;
//! taken up with that key on another device, which it then signs; or made anew
//! with the person's password when the key is lost.
//!
//! The secrets are kept as Matrix's secret storage has them
//! (`m.secret_storage.v1.aes-hmac-sha2`, the recovery key in base58): the web
//! client writes and reads the same.

use matrix_sdk_crypto::UserIdentity;
use matrix_sdk_crypto::secret_storage::{AesHmacSha2EncryptedData, DecodeError, SecretStorageKey};
use matrix_sdk_crypto::store::types::CrossSigningKeyExport;
use ruma::events::EventContentFromType;
use ruma::events::secret::request::SecretName;
use ruma::events::secret_storage::key::SecretStorageKeyEventContent;
use ruma::events::secret_storage::secret::AesHmacSha2EncryptedData as Stored;
use serde_json::{Value, json};

use super::device::Device;
use super::http::Error;

/// The secrets the account keeps under its recovery key, by the name Matrix gives them.
const SECRETS: [&str; 3] = ["m.cross_signing.master", "m.cross_signing.self_signing", "m.cross_signing.user_signing"];
const DEFAULT_KEY: &str = "m.secret_storage.default_key";

/// The account's identity, as the server and this device have it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct State {
    /// The account has an identity: its keys are published.
    pub published: bool,
    /// This device holds its private keys.
    pub ours: bool,
    /// This device is signed by it, its signature checked.
    pub signed: bool,
    /// Its private keys are all kept under the recovery key the account uses.
    pub stored: bool,
    /// Some of them are, or the recovery key is chosen: only that key finishes.
    pub started: bool,
}

/// Why something asked of the identity was not done, as the person is told.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The account has an identity whose keys another device holds: verify this one instead.
    Elsewhere,
    /// Not the recovery key the account uses.
    OtherKey,
    /// What was typed is not a recovery key.
    NotAKey,
    /// The account keeps secrets this identity does not match.
    StorageElsewhere,
    /// The account's keys are not kept under a recovery key: only a reset helps.
    NotStored,
    /// The password given is not the account's.
    WrongPassword,
    /// The account signs in without a password here.
    NoPassword,
    /// Too many passwords given lately.
    TooMany,
    /// The server could not be reached, or answered otherwise.
    Failed(Error),
}

impl From<Error> for Refusal {
    fn from(error: Error) -> Self {
        match &error {
            Error::Refused(409, reason) if reason == "password-wrong" || reason == "password-needed" => {
                Self::WrongPassword
            }
            Error::Refused(409, reason) if reason == "password-unavailable" => Self::NoPassword,
            Error::Refused(429, _) => Self::TooMany,
            _ => Self::Failed(error),
        }
    }
}

type Result<T> = std::result::Result<T, Refusal>;

fn failed(error: impl std::fmt::Display) -> Refusal {
    Refusal::Failed(Error::Decode(error.to_string()))
}

/// A new recovery key: shown once to the person, who keeps it.
pub fn new_key() -> SecretStorageKey {
    SecretStorageKey::new()
}

/// What the account keeps of its secret storage: the key it uses, and each secret, by key ID.
struct Kept {
    default_key: Option<String>,
    secrets: Vec<Option<serde_json::Map<String, Value>>>,
}

fn kept(device: &Device, token: &str) -> Result<Kept> {
    let default_key =
        device.account_data(token, DEFAULT_KEY)?.and_then(|content| content["key"].as_str().map(str::to_owned));
    let mut secrets = Vec::new();
    for name in SECRETS {
        let content = device.account_data(token, name)?;
        secrets.push(content.and_then(|content| content["encrypted"].as_object().cloned()));
    }
    Ok(Kept { default_key, secrets })
}

/// The description of a key the account keeps, under its ID.
fn description(device: &Device, token: &str, key_id: &str) -> Result<Option<SecretStorageKeyEventContent>> {
    let Some(content) = device.account_data(token, &format!("m.secret_storage.key.{key_id}"))? else { return Ok(None) };
    let kind = format!("m.secret_storage.key.{key_id}");
    let raw = serde_json::value::to_raw_value(&content).map_err(failed)?;
    Ok(Some(SecretStorageKeyEventContent::from_parts(&kind, &raw).map_err(failed)?))
}

/// The recovery key as typed, checked against the key the account keeps under `key_id`.
fn opened(typed: &str, description: SecretStorageKeyEventContent) -> Result<SecretStorageKey> {
    SecretStorageKey::from_account_data(typed, description).map_err(|error| match error {
        // A recovery key, but not the one the description is of.
        DecodeError::Mac(_) => Refusal::OtherKey,
        _ => Refusal::NotAKey,
    })
}

fn decrypt(key: &SecretStorageKey, name: &str, encrypted: &Value) -> Option<String> {
    let data: AesHmacSha2EncryptedData = serde_json::from_value::<Stored>(encrypted.clone()).ok()?.try_into().ok()?;
    let plain = key.decrypt(&data, &SecretName::from(name)).ok()?;
    String::from_utf8(plain).ok()
}

fn encrypted(key: &SecretStorageKey, name: &str, secret: &str) -> Result<Value> {
    let data = key.encrypt(secret.as_bytes().to_vec(), &SecretName::from(name));
    let data: Stored = data.into();
    serde_json::to_value(data).map_err(failed)
}

/// The private keys this device holds, by secret, in the order of `SECRETS`.
fn private_keys(device: &Device) -> Result<[String; 3]> {
    let export = device.wait(device.machine().export_cross_signing_keys()).map_err(failed)?;
    let keys = export
        .as_ref()
        .map(|export| (export.master_key.clone(), export.self_signing_key.clone(), export.user_signing_key.clone()));
    let Some((Some(master), Some(self_signing), Some(user_signing))) = keys else {
        return Err(failed("this device holds no private key of the identity"));
    };
    Ok([master, self_signing, user_signing])
}

/// The account's identity, as the server publishes it now and this device holds it.
pub fn state(device: &Device, token: &str) -> Result<State> {
    device.refresh(token)?;
    let machine = device.machine();
    let user = machine.user_id().to_owned();
    let identity = device.wait(machine.get_identity(&user, None)).map_err(failed)?;
    let published = matches!(identity, Some(UserIdentity::Own(_)));
    let status = device.wait(machine.cross_signing_status());
    // The SDK lets go of private keys that are not the published identity's once it hears of it.
    let ours = published && status.has_master && status.has_self_signing && status.has_user_signing;
    let own = device.wait(machine.get_device(&user, machine.device_id(), None)).map_err(failed)?;
    let signed = own.is_some_and(|own| own.is_cross_signed_by_owner());
    let Kept { default_key, secrets } = kept(device, token)?;
    let stored = default_key
        .as_ref()
        .is_some_and(|key| secrets.iter().all(|secret| secret.as_ref().is_some_and(|s| s.contains_key(key))));
    // A reset this device began and did not finish: the backup is still the identity's before.
    let stored = stored && !device.resetting();
    let started = !stored && (default_key.is_some() || secrets.iter().any(Option::is_some));
    Ok(State { published, ours, signed, stored, started })
}

/// Signs this device with the identity it holds the keys of, and publishes the signature.
fn sign_device(device: &Device, token: &str) -> Result<()> {
    let machine = device.machine();
    let own = device
        .wait(machine.get_device(machine.user_id(), machine.device_id(), None))
        .map_err(failed)?
        .ok_or_else(|| failed("this device is not known to its own keys"))?;
    let request = device.wait(own.verify()).map_err(failed)?;
    device.upload_signatures(token, serde_json::to_value(&request.signed_keys).map_err(failed)?)?;
    device.refresh(token)?;
    Ok(())
}

/// Makes a new identity, its three keys, signs this device with it, and publishes both, the keys
/// with the person's password when they replace the account's. This device takes it up only once
/// the server took its keys: refused, the private keys it had stay.
fn bootstrap(device: &Device, token: &str, auth: Option<&Value>) -> Result<()> {
    let reset = device.wait(device.machine().reset_cross_signing()).map_err(failed)?;
    // The device's keys first, should the SDK have any to publish.
    device.send_now(token)?;
    let keys = reset.upload_signing_keys_req();
    let mut body = json!({
        "master_key": keys.master_key,
        "self_signing_key": keys.self_signing_key,
        "user_signing_key": keys.user_signing_key,
    });
    if let Some(auth) = auth {
        body["auth"] = auth.clone();
    }
    device.post(token, "/api/me/crypto/keys/device_signing/upload", &body)?;
    // Taken up as nothing else changes identities meanwhile.
    let signatures = device.exclusively(|| device.wait(reset.commit())).map_err(failed)?;
    device.upload_signatures(token, serde_json::to_value(&signatures.signed_keys).map_err(failed)?)?;
    device.refresh(token)?;
    Ok(())
}

/// Makes the account's identity, signs this device with it, and keeps its private keys under
/// the recovery key: what a first device does. The recovery key is bound to the account first,
/// before anything is made: done again after a failure, only that key goes on, from where it
/// stopped, as long as this device holds the keys it made.
pub fn create(device: &Device, token: &str, key: &SecretStorageKey) -> Result<State> {
    let state = state(device, token)?;
    if state.published && !state.ours {
        return Err(Refusal::Elsewhere);
    }
    let Kept { default_key, secrets } = kept(device, token)?;
    // Secrets kept with no key chosen, or for no identity published: not this setup's to replace.
    if (default_key.is_none() || !state.published) && secrets.iter().any(Option::is_some) {
        return Err(Refusal::StorageElsewhere);
    }
    // The recovery key chosen already, under the ID it was given, or this one, bound now.
    let key_id = default_key.clone().unwrap_or_else(|| key.key_id().to_owned());
    let key = match description(device, token, &key_id)? {
        Some(described) => opened(&key.to_base58(), described)?,
        None if default_key.is_some() => return Err(Refusal::OtherKey),
        None => {
            let content = serde_json::to_value(key.event_content()).map_err(failed)?;
            device.keep_account_data(token, &format!("m.secret_storage.key.{key_id}"), &content, None)?;
            opened(&key.to_base58(), key.event_content().clone())?
        }
    };
    if default_key.is_none() {
        device.keep_account_data(token, DEFAULT_KEY, &json!({ "key": key_id }), None)?;
    }
    if !state.published {
        bootstrap(device, token, None)?;
    } else if !state.signed {
        sign_device(device, token)?;
    }
    let seeds = private_keys(device)?;
    // Every secret kept checked first: one of another identity stops it before anything is added.
    for ((name, seed), secret) in SECRETS.iter().zip(&seeds).zip(&secrets) {
        if let Some(secret) = secret {
            let opened = secret.get(&key_id).and_then(|encrypted| decrypt(&key, name, encrypted));
            if opened.as_deref() != Some(seed.as_str()) {
                return Err(Refusal::StorageElsewhere);
            }
        }
    }
    for ((name, seed), secret) in SECRETS.iter().zip(&seeds).zip(&secrets) {
        if secret.is_none() {
            let content = json!({ "encrypted": { &key_id: encrypted(&key, name, seed)? } });
            device.keep_account_data(token, name, &content, None)?;
        }
    }
    state_of(device, token)
}

/// Finishes the identity this device began with the recovery key chosen then, typed again.
pub fn resume(device: &Device, token: &str, typed: &str) -> Result<State> {
    let default_key = kept(device, token)?.default_key.ok_or(Refusal::NotStored)?;
    let key = opened(typed, description(device, token, &default_key)?.ok_or(Refusal::OtherKey)?)?;
    create(device, token, &key)
}

/// The private keys kept under the recovery key the account uses, opened with the key typed.
fn stored_seeds(device: &Device, token: &str, typed: &str) -> Result<Vec<String>> {
    let Kept { default_key, secrets } = kept(device, token)?;
    let key_id = default_key.ok_or(Refusal::NotStored)?;
    let key = opened(typed, description(device, token, &key_id)?.ok_or(Refusal::NotStored)?)?;
    let mut seeds = Vec::new();
    for (name, secret) in SECRETS.iter().zip(&secrets) {
        let encrypted = secret.as_ref().and_then(|secret| secret.get(&key_id)).ok_or(Refusal::NotStored)?;
        seeds.push(decrypt(&key, name, encrypted).ok_or(Refusal::StorageElsewhere)?);
    }
    Ok(seeds)
}

/// Verifies this device with the recovery key: takes up the account's identity from its
/// private keys, kept under that key, and signs this device with it. The key is checked even
/// when this device holds the keys already: verifying with it says it works.
pub fn recover(device: &Device, token: &str, typed: &str) -> Result<State> {
    let state = state(device, token)?;
    if !state.published || !state.stored {
        return Err(Refusal::NotStored);
    }
    let seeds = stored_seeds(device, token, typed)?;
    if state.ours {
        if private_keys(device)?.as_slice() != seeds.as_slice() {
            return Err(Refusal::StorageElsewhere);
        }
    } else {
        let export = CrossSigningKeyExport {
            master_key: Some(seeds[0].clone()),
            self_signing_key: Some(seeds[1].clone()),
            user_signing_key: Some(seeds[2].clone()),
        };
        // The SDK takes them only if they are those of the identity the server publishes.
        let status = device
            .exclusively(|| device.wait(device.machine().import_cross_signing_keys(export)))
            .map_err(|_| Refusal::StorageElsewhere)?;
        if !(status.has_master && status.has_self_signing && status.has_user_signing) {
            return Err(Refusal::StorageElsewhere);
        }
    }
    sign_device(device, token)?;
    state_of(device, token)
}

/// Makes the account a new identity in place of the one it had, with the person's password:
/// this device signed by it, its private keys kept under a new recovery key. The other
/// devices, and the people who verified the account, have to verify it again. Interrupted, it
/// is done again whole.
pub fn reset(device: &Device, token: &str, key: &SecretStorageKey, password: &str) -> Result<State> {
    let auth = json!({ "type": "m.login.password", "password": password });
    let key_id = key.key_id().to_owned();
    // Until it is all kept, the backup is the identity's before: not said kept meanwhile.
    device.set_resetting(true).map_err(Refusal::Failed)?;
    // The new keys first: the password is checked there, before anything is kept for them.
    bootstrap(device, token, Some(&auth))?;
    let seeds = private_keys(device)?;
    if description(device, token, &key_id)?.is_none() {
        let content = serde_json::to_value(key.event_content()).map_err(failed)?;
        device.keep_account_data(token, &format!("m.secret_storage.key.{key_id}"), &content, None)?;
    }
    device.keep_account_data(token, DEFAULT_KEY, &json!({ "key": key_id }), Some(&auth))?;
    for (name, seed) in SECRETS.iter().zip(&seeds) {
        let content = json!({ "encrypted": { &key_id: encrypted(key, name, seed)? } });
        device.keep_account_data(token, name, &content, Some(&auth))?;
    }
    // Another reset at once, from another device, may have replaced some of it: said, not hidden.
    let kept = kept(device, token)?;
    let ours = kept.default_key.as_deref() == Some(key_id.as_str())
        && SECRETS.iter().zip(&seeds).zip(&kept.secrets).all(|((name, seed), secret)| {
            secret.as_ref().and_then(|secret| secret.get(&key_id)).and_then(|encrypted| decrypt(key, name, encrypted))
                == Some(seed.clone())
        });
    if !ours {
        return Err(Refusal::StorageElsewhere);
    }
    device.set_resetting(false).map_err(Refusal::Failed)?;
    let state = state_of(device, token)?;
    if !state.ours || !state.stored {
        return Err(Refusal::StorageElsewhere);
    }
    Ok(state)
}

fn state_of(device: &Device, token: &str) -> Result<State> {
    state(device, token)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Refusal, opened};

    /// Made by the web client's `secretStorage.ts`, from a fixed key: what the account keeps
    /// when a browser made its identity.
    fn web() -> serde_json::Value {
        json!({
            "recoveryKey": "EsT2 V3fg dVMA tRfw aQJh sEYd zZC4 LGQt 5KNU 8pwz tzRK mcYy",
            "keyId": "KsH1PCrruerViLqIioX8hrPV",
            "description": {
                "algorithm": "m.secret_storage.v1.aes-hmac-sha2",
                "iv": "b9QzPcS8BxxiF7urtSgnOw==",
                "mac": "tmtY39uMm9RUL3ubTRZob98Cq0Ca/WxaeLANL0bLWkE="
            },
            "master": {
                "iv": "dB6i6qCCH0URe+sTuCooCQ==",
                "ciphertext": "axeoVfWh8QTlYkIeuII28iN8IFD64RVTWpl/DdNvrjDj+H+mpmqJRtTTJjM=",
                "mac": "jSwpefDUC+v4pI80on/oU1A3Pl+4NYTYRGb2ku/1xKE="
            }
        })
    }

    fn description(value: &serde_json::Value) -> ruma::events::secret_storage::key::SecretStorageKeyEventContent {
        use ruma::events::EventContentFromType;
        let kind = format!("m.secret_storage.key.{}", value["keyId"].as_str().unwrap());
        let raw = serde_json::value::to_raw_value(&value["description"]).unwrap();
        ruma::events::secret_storage::key::SecretStorageKeyEventContent::from_parts(&kind, &raw).unwrap()
    }

    #[test]
    fn opens_what_the_web_client_kept_with_its_recovery_key_and_no_other() {
        let web = web();
        let key = opened(web["recoveryKey"].as_str().unwrap(), description(&web)).unwrap();
        let seed = super::decrypt(&key, "m.cross_signing.master", &web["master"]);
        assert_eq!(seed.as_deref(), Some("c2VlZCBvZiB0aGUgbWFzdGVyIGtleSBmb3IgYSB0ZXN0"));
        // Read under another secret's name, it is not one.
        assert_eq!(super::decrypt(&key, "m.cross_signing.self_signing", &web["master"]), None);
        // Another recovery key, and something that is none.
        let other = super::new_key().to_base58();
        assert_eq!(opened(&other, description(&web)).err(), Some(Refusal::OtherKey));
        assert_eq!(opened("not a key", description(&web)).err(), Some(Refusal::NotAKey));
    }

    #[test]
    fn what_it_encrypts_the_web_client_reads_the_same_way() {
        let key = super::new_key();
        let stored = super::encrypted(&key, "m.cross_signing.master", "seed").unwrap();
        // The fields the web client's `decrypt` reads.
        for field in ["iv", "ciphertext", "mac"] {
            assert!(stored[field].as_str().is_some_and(|value| !value.is_empty()), "{field}");
        }
        assert_eq!(super::decrypt(&key, "m.cross_signing.master", &stored).as_deref(), Some("seed"));
        let typed = key.to_base58();
        assert!(typed.starts_with('E') && typed.split(' ').count() == 12, "as the web client shows it");
    }
}

/// Against the development stack: `cargo test -- --ignored`. Replaces camille's identity.
#[cfg(test)]
mod stack {
    use super::{Refusal, State, create, new_key, recover, reset, state};
    use crate::core::auth;
    use crate::core::device::{Device, Enrolled, Place};
    use crate::core::http::Server;
    use crate::core::instance::Instance;
    use crate::core::session::memory::Memory;

    fn device(server: &Server, config: &std::path::Path, origin: &str, token: &str, which: &str) -> Device {
        let place = Place::new(config.join(which), origin, "camille");
        match Device::enroll(server.clone(), place, &Memory::default(), token, which, true).unwrap() {
            Enrolled::Device(device) => *device,
            _ => panic!("no device"),
        }
    }

    #[test]
    #[ignore = "needs the development stack"]
    fn a_device_makes_a_new_identity_with_the_password_and_another_takes_it_up_with_the_recovery_key() {
        let instance = Instance::discover("http://127.0.0.1:8590").unwrap();
        let token = auth::sign_in_with_password(&instance, "camille", "amana-dev").expect("camille signs in");
        let server = Server::new(&instance.origin);
        let config = std::env::temp_dir().join(format!("amana-identity-{}", std::process::id()));
        let first = device(&server, &config, &instance.origin, &token, "first");

        // An identity first, whatever the account had: a reset with the password.
        reset(&first, &token, &new_key(), "amana-dev").unwrap();
        // A wrong password replaces nothing, here as at the server.
        let before = state(&first, &token).unwrap();
        let key = new_key();
        assert_eq!(reset(&first, &token, &key, "wrong").err(), Some(Refusal::WrongPassword));
        assert!(state(&first, &token).unwrap().ours, "its private keys kept: {before:?}");
        let made = reset(&first, &token, &key, "amana-dev").unwrap();
        assert_eq!(made, State { published: true, ours: true, signed: true, stored: true, started: false });

        // Another device of the account: not part of it yet, and cannot make another over it.
        let second = device(&server, &config, &instance.origin, &token, "second");
        let seen = state(&second, &token).unwrap();
        assert!(seen.published && seen.stored && !seen.ours && !seen.signed);
        assert_eq!(create(&second, &token, &new_key()).err(), Some(Refusal::Elsewhere));
        // Taken up with the recovery key alone.
        assert_eq!(recover(&second, &token, &new_key().to_base58()).err(), Some(Refusal::OtherKey));
        assert_eq!(recover(&second, &token, "not a key").err(), Some(Refusal::NotAKey));
        let verified = recover(&second, &token, &key.to_base58()).unwrap();
        assert!(verified.ours && verified.signed);
        // The first one is still signed, by the same identity.
        assert!(state(&first, &token).unwrap().signed);

        for device in [&first, &second] {
            server.delete(&format!("/api/me/devices/{}", device.id()), &token).unwrap();
        }
        let _ = std::fs::remove_dir_all(config);
    }
}
