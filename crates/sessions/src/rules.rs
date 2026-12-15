//! What the sign-in accepts, decided here and nowhere else: where an app may be sent back, and
//! whether a PKCE verifier answers its challenge. No I/O: every rule is tested.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};

/// Which app signs in, as its redirect says.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Kind {
    /// The web app, back on Amana's own address.
    Web,
    /// The desktop app, back on a port of the computer it runs on.
    Desktop,
    /// The mobile app, back through its own scheme ([`MOBILE_REDIRECT`]).
    Mobile,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Desktop => "desktop",
            Self::Mobile => "mobile",
        }
    }

    /// An app installed on the person's device, which any program there could pose as: the person
    /// allows it before it gets its code.
    pub fn installed(self) -> bool {
        self != Self::Web
    }
}

/// The mobile app's way back: a private-use scheme named after the app's identifier, the reverse
/// of a domain name (RFC 8252 §7.1). Another app of the phone may claim the same scheme, as no
/// store checks it; what it would get is a code good only with the verifier of the PKCE challenge
/// the app sent, and only once the person has allowed the sign-in.
pub const MOBILE_REDIRECT: &str = "test.amana.mobile:/auth";

/// Where an app may be sent back, and which app that makes it; none when it may not be sent
/// there. `root` is Amana's own address, as the browser opens it, ending with `/`: the web app's
/// one way back. It comes first: in development, Amana itself may answer on the loopback.
pub fn redirect(redirect: &str, root: &str) -> Option<(String, Kind)> {
    if redirect == root {
        return Some((root.to_owned(), Kind::Web));
    }
    if redirect == MOBILE_REDIRECT {
        return Some((MOBILE_REDIRECT.to_owned(), Kind::Mobile));
    }
    desktop_redirect(redirect).map(|r| (r, Kind::Desktop))
}

/// The desktop app's redirect: exactly `http://127.0.0.1:<port>/`, the loopback interface the app
/// listens on (RFC 8252 §7.3). Nothing else: no other host spelling, path, query or fragment, no
/// user information. The port is the app's, chosen when it starts listening.
pub fn desktop_redirect(redirect: &str) -> Option<String> {
    let rest = redirect.strip_prefix("http://127.0.0.1:")?;
    let port = rest.strip_suffix('/')?;
    // Digits only: `+80`, ` 80` or `0x50` are other spellings.
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) || port.starts_with('0') {
        return None;
    }
    let port: u16 = port.parse().ok()?;
    (port > 0).then(|| format!("http://127.0.0.1:{port}/"))
}

/// A PKCE challenge as RFC 7636 makes it with S256: 43 characters of base64url.
pub fn is_challenge(challenge: &str) -> bool {
    challenge.len() == 43 && challenge.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Whether `verifier` is a PKCE verifier (RFC 7636 §4.1) whose S256 challenge is `challenge`.
pub fn answers(verifier: &str, challenge: &str) -> bool {
    let valid = (43..=128).contains(&verifier.len())
        && verifier.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b));
    // Equal lengths: the comparison below takes the same time whatever differs.
    valid && constant_time_eq(URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)).as_bytes(), challenge.as_bytes())
}

/// The state an app gives, sent back to it untouched: printable, short.
pub fn is_client_state(state: &str) -> bool {
    !state.is_empty() && state.len() <= 512 && state.bytes().all(|b| b.is_ascii_graphic())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |differ, (x, y)| differ | (x ^ y)) == 0
}

/// Why the provider refused a password, as the app tells the person.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasswordRefusal {
    /// The username or the password is wrong.
    Wrong,
    /// The account is disabled, or locked for a while after too many attempts.
    Disabled,
    /// The account needs a step only the provider's page offers: a temporary password to change,
    /// a second factor to set up or give.
    NotReady,
    /// The provider does not take passwords from this service: signing in goes through its page.
    NotOffered,
}

/// What the provider's refusal of the password grant means, from its OAuth error code and
/// description (RFC 6749 §5.2); none when the refusal is about this service, not the person.
/// issuerd and Keycloak word the account's state alike.
pub fn password_refusal(code: &str, description: &str) -> Option<PasswordRefusal> {
    let description = description.to_ascii_lowercase();
    match code {
        "invalid_grant" if description.contains("not fully set up") => Some(PasswordRefusal::NotReady),
        "invalid_grant" if description.contains("disabled") => Some(PasswordRefusal::Disabled),
        "invalid_grant" => Some(PasswordRefusal::Wrong),
        "unauthorized_client" | "unsupported_grant_type" => Some(PasswordRefusal::NotOffered),
        _ => None,
    }
}

/// A username and a password the provider may be asked about: not empty, and of a sane size.
pub fn is_credentials(username: &str, password: &str) -> bool {
    !username.trim().is_empty() && username.len() <= 255 && !password.is_empty() && password.len() <= 1024
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_why_the_provider_refused_a_password() {
        use PasswordRefusal::*;
        assert_eq!(password_refusal("invalid_grant", "Invalid user credentials"), Some(Wrong));
        assert_eq!(password_refusal("invalid_grant", ""), Some(Wrong));
        assert_eq!(password_refusal("invalid_grant", "Account disabled"), Some(Disabled));
        assert_eq!(password_refusal("invalid_grant", "Account temporarily disabled"), Some(Disabled));
        assert_eq!(password_refusal("invalid_grant", "Account is not fully set up"), Some(NotReady));
        assert_eq!(password_refusal("unauthorized_client", ""), Some(NotOffered));
        assert_eq!(password_refusal("unsupported_grant_type", ""), Some(NotOffered));
        // This service's own fault: not the person's.
        assert_eq!(password_refusal("invalid_client", ""), None);
        assert_eq!(password_refusal("invalid_scope", ""), None);
    }

    #[test]
    fn asks_the_provider_only_about_sane_credentials() {
        assert!(is_credentials("camille", "secret"));
        assert!(!is_credentials("", "secret"));
        assert!(!is_credentials("  ", "secret"));
        assert!(!is_credentials("camille", ""));
        assert!(!is_credentials(&"a".repeat(256), "secret"));
        assert!(!is_credentials("camille", &"a".repeat(1025)));
    }

    const AMANA: &str = "https://amana.example.org/";

    #[test]
    fn sends_the_desktop_app_back_to_its_loopback_port_only() {
        assert_eq!(desktop_redirect("http://127.0.0.1:53682/").as_deref(), Some("http://127.0.0.1:53682/"));
        for refused in [
            "http://127.0.0.1:53682",
            "http://127.0.0.1:53682/callback",
            "http://127.0.0.1:53682/?x=1",
            "http://127.0.0.1:53682/#x",
            "http://127.0.0.1/",
            "http://127.0.0.1:0/",
            "http://127.0.0.1:080/",
            "http://127.0.0.1:65536/",
            "http://127.0.0.1:+80/",
            "http://localhost:53682/",
            "http://[::1]:53682/",
            "http://127.0.0.2:53682/",
            "http://user@127.0.0.1:53682/",
            "https://127.0.0.1:53682/",
            "http://127.0.0.1.evil.example:53682/",
            "amana://auth",
            "",
        ] {
            assert_eq!(desktop_redirect(refused), None, "{refused}");
        }
    }

    #[test]
    fn sends_the_web_app_back_to_amana_s_own_address_only_and_before_any_desktop_app() {
        assert_eq!(redirect(AMANA, AMANA), Some((AMANA.into(), Kind::Web)));
        for refused in [
            "https://amana.example.org",
            "https://amana.example.org/mail",
            "https://amana.example.org/?x=1",
            "https://amana.example.org/#x",
            "https://evil.example/",
            "http://amana.example.org/",
        ] {
            assert_eq!(redirect(refused, AMANA), None, "{refused}");
        }
        // In development, Amana answers on the loopback: its own address is the web app's.
        let local = "http://127.0.0.1:5317/";
        assert_eq!(redirect(local, local), Some((local.into(), Kind::Web)));
        assert_eq!(redirect("http://127.0.0.1:53682/", local).map(|(_, kind)| kind), Some(Kind::Desktop));
        // The mobile app's, through its scheme exactly.
        assert_eq!(redirect(MOBILE_REDIRECT, AMANA), Some((MOBILE_REDIRECT.into(), Kind::Mobile)));
        for refused in [
            "amana://auth",
            "test.amana.mobile:/auth/",
            "test.amana.mobile:/auth?x=1",
            "test.amana.mobile://auth",
            "TEST.amana.mobile:/auth",
        ] {
            assert_eq!(redirect(refused, AMANA), None, "{refused}");
        }
    }

    #[test]
    fn checks_a_verifier_against_its_s256_challenge() {
        // RFC 7636, appendix B.
        let (verifier, challenge) =
            ("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        assert!(is_challenge(challenge));
        assert!(answers(verifier, challenge));
        assert!(!answers("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXK", challenge));
        // The challenge itself, sent as the verifier (a downgrade to `plain`), does not answer.
        assert!(!answers(challenge, challenge));
        assert!(!answers("short", challenge));
        assert!(!is_challenge("too-short"));
        assert!(!is_challenge("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c="));
    }

    #[test]
    fn takes_an_app_s_state_as_it_is_if_printable() {
        assert!(is_client_state("Zr9-_.~x"));
        assert!(!is_client_state(""));
        assert!(!is_client_state("a b"));
        assert!(!is_client_state(&"a".repeat(513)));
    }
}
