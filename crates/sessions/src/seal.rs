//! Secrets as the database keeps them. What a request is looked up by (a session handle, a code,
//! a state) is kept as its SHA-256 digest: reading the database does not give it. What must be
//! read back (the identity provider's tokens, a PKCE verifier) is sealed with AES-256-GCM under a
//! key kept outside the database, so that its backups and write-ahead log do not give it either.

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};

/// A random secret for the wire: 32 bytes, base64url without padding (43 characters).
pub fn random_secret() -> String {
    let mut bytes = [0; 32];
    SystemRandom::new().fill(&mut bytes).expect("the system's randomness");
    URL_SAFE_NO_PAD.encode(bytes)
}

/// What the database keeps of a secret it looks requests up by.
pub fn digest(secret: &str) -> Vec<u8> {
    Sha256::digest(secret.as_bytes()).to_vec()
}

/// Seals and opens what the database keeps but must not be able to read.
pub struct Sealer {
    key: LessSafeKey,
}

#[derive(Debug, PartialEq, Eq)]
pub struct KeyError;

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SESSION_KEY must be 32 random bytes in base64 (openssl rand -base64 32)")
    }
}

impl Sealer {
    /// From the 32 bytes of `SESSION_KEY`, in base64.
    pub fn from_base64(key: &str) -> Result<Self, KeyError> {
        let bytes = STANDARD.decode(key.trim()).map_err(|_| KeyError)?;
        let key = UnboundKey::new(&AES_256_GCM, &bytes).map_err(|_| KeyError)?;
        Ok(Self { key: LessSafeKey::new(key) })
    }

    /// `plain` sealed: a random nonce, then the ciphertext and its tag. `context` says what it is
    /// for: something sealed for one purpose does not open for another.
    pub fn seal(&self, context: &str, plain: &[u8]) -> Vec<u8> {
        let mut nonce = [0; NONCE_LEN];
        SystemRandom::new().fill(&mut nonce).expect("the system's randomness");
        let mut sealed = plain.to_vec();
        self.key
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(context), &mut sealed)
            .expect("sealing a buffer this size");
        [nonce.as_slice(), &sealed].concat()
    }

    /// What `seal` sealed for the same `context` with the same key; none otherwise.
    pub fn open(&self, context: &str, sealed: &[u8]) -> Option<Vec<u8>> {
        let (nonce, sealed) = sealed.split_at_checked(NONCE_LEN)?;
        let nonce = Nonce::try_assume_unique_for_key(nonce).ok()?;
        let mut buffer = sealed.to_vec();
        let plain = self.key.open_in_place(nonce, Aad::from(context), &mut buffer).ok()?;
        Some(plain.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

    #[test]
    fn opens_what_it_sealed_for_the_same_purpose_only() {
        let sealer = Sealer::from_base64(KEY).unwrap();
        let sealed = sealer.seal("session", b"refresh token");
        assert_eq!(sealer.open("session", &sealed).as_deref(), Some(b"refresh token".as_slice()));
        assert_eq!(sealer.open("sign-in", &sealed), None);
        let mut tampered = sealed.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert_eq!(sealer.open("session", &tampered), None);
        assert_eq!(sealer.open("session", b"short"), None);
        // Another key opens nothing.
        let other = Sealer::from_base64("HwECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=").unwrap();
        assert_eq!(other.open("session", &sealed), None);
        // A fresh nonce each time: the same secret never seals the same way twice.
        assert_ne!(sealer.seal("session", b"x"), sealer.seal("session", b"x"));
    }

    #[test]
    fn takes_only_a_32_byte_key() {
        assert_eq!(Sealer::from_base64("c2hvcnQ=").err(), Some(KeyError));
        assert_eq!(Sealer::from_base64("not base64!").err(), Some(KeyError));
    }

    #[test]
    fn makes_secrets_long_enough_and_never_twice() {
        let (one, two) = (random_secret(), random_secret());
        assert_eq!(one.len(), 43);
        assert_ne!(one, two);
        assert_eq!(digest(&one).len(), 32);
        assert_ne!(digest(&one), digest(&two));
    }
}
