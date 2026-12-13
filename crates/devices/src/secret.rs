//! A device's own secret: given once, when the device is first registered, and asked for by every
//! route that acts as that device (its inbox, its keys, what it sends). Another session of the
//! account, a stolen token among them, holds no device's secret: it cannot read or empty a device's
//! inbox, nor publish keys in its name. Only its SHA-256 is kept.

use axum::http::{HeaderMap, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::failed;

/// `<device id> <secret>`, sent by the device with every request that acts as it.
pub(crate) const HEADER: &str = "x-amana-device";

/// A new secret, as the device keeps it, and what the server keeps of it.
pub(crate) fn new_secret() -> (String, Vec<u8>) {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the system's random source");
    let secret = URL_SAFE_NO_PAD.encode(bytes);
    let kept = digest(&secret);
    (secret, kept)
}

fn digest(secret: &str) -> Vec<u8> {
    Sha256::digest(secret.as_bytes()).to_vec()
}

/// The device a request says it acts as, and the secret it gives, from `HEADER`.
pub(crate) fn presented(headers: &HeaderMap) -> Option<(Uuid, String)> {
    let value = headers.get(HEADER)?.to_str().ok()?;
    let (id_text, secret) = value.split_once(' ')?;
    let id = Uuid::parse_str(id_text).ok()?;
    // The canonical spelling only: a device ID is compared as text elsewhere.
    (id.to_string() == id_text && !secret.is_empty() && secret.len() <= 64).then(|| (id, secret.to_owned()))
}

/// The device of the account a request acts as, once it gave that device's secret.
pub(crate) async fn acting(db: &mut PgConnection, subject: &str, headers: &HeaderMap) -> Result<Uuid, StatusCode> {
    acting_as(db, subject, headers, "SELECT secret FROM device WHERE subject = $1 AND id = $2").await
}

/// The same, the device then kept until the transaction ends: forgetting it waits. Its key share
/// lock lets the sendings that lock it as a recipient go on.
pub(crate) async fn acting_held(
    tx: &mut PgConnection,
    subject: &str,
    headers: &HeaderMap,
) -> Result<Uuid, StatusCode> {
    acting_as(tx, subject, headers, "SELECT secret FROM device WHERE subject = $1 AND id = $2 FOR KEY SHARE").await
}

async fn acting_as(
    db: &mut PgConnection,
    subject: &str,
    headers: &HeaderMap,
    read: &'static str,
) -> Result<Uuid, StatusCode> {
    let (id, given) = presented(headers).ok_or_else(refused)?;
    let kept: Option<Option<Vec<u8>>> = sqlx::query_scalar(read)
        .bind(subject)
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(failed)?;
    if may_act(kept.flatten().as_deref(), &given) { Ok(id) } else { Err(refused()) }
}

/// Whether a request may act as a device: it gives the secret the device was given. A device
/// registered before secrets existed has none, and no request may act as it.
pub(crate) fn may_act(kept: Option<&[u8]>, given: &str) -> bool {
    kept.is_some_and(|kept| bool::from(kept.ct_eq(&digest(given))))
}

/// Why a request may not act as a device: told apart from a server failure. A device it may not act
/// as answers 410, as a forgotten one does: the client starts again as a new device. So does one
/// that gives no secret, a client from before secrets existed.
pub(crate) fn refused() -> StatusCode {
    StatusCode::GONE
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;

    use super::*;

    #[test]
    fn only_the_secret_given_lets_a_request_act_as_the_device() {
        let (secret, kept) = new_secret();
        assert_eq!(secret.len(), 43);
        assert!(may_act(Some(&kept), &secret));
        assert!(!may_act(Some(&kept), "something else"));
        assert!(!may_act(None, &secret), "a device without a secret");
        let (other, _) = new_secret();
        assert_ne!(secret, other);
    }

    #[test]
    fn a_device_is_named_by_its_canonical_id_and_its_secret() {
        let id = Uuid::from_u128(0xabcdef);
        let with = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(HEADER, HeaderValue::from_str(value).unwrap());
            presented(&headers)
        };
        assert_eq!(with(&format!("{id} abc")), Some((id, "abc".to_owned())));
        assert_eq!(with(&format!("{} abc", id.to_string().to_uppercase())), None);
        assert_eq!(with(&format!("{} abc", id.simple())), None);
        assert_eq!(with(&format!("{id}")), None);
        assert_eq!(with(&format!("{id} ")), None);
        assert_eq!(with(&format!("{id} {}", "a".repeat(65))), None);
        assert_eq!(presented(&HeaderMap::new()), None);
    }
}
