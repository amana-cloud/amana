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
    /// The mobile app. No redirect is taken for it yet: how a phone sends the browser back to the
    /// app alone (a verified link, or the app's own scheme, which another app may claim) is still
    /// to be settled.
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

/// Where an app may be sent back, and which app that makes it; none when it may not be sent
/// there. `origin` is Amana's own, as the browser opens it.
pub fn redirect(redirect: &str, origin: &str) -> Option<(String, Kind)> {
    desktop_redirect(redirect)
        .map(|r| (r, Kind::Desktop))
        .or_else(|| web_redirect(redirect, origin).map(|r| (r, Kind::Web)))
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

/// The web app's redirect: a page of Amana's own address, as the browser will read it (dot
/// segments resolved), without user information, query or fragment.
pub fn web_redirect(redirect: &str, origin: &str) -> Option<String> {
    if redirect.len() > 2048 || redirect.chars().any(|c| c.is_control() || c == '\\') {
        return None;
    }
    let url = url::Url::parse(redirect).ok()?;
    let own = url::Url::parse(origin).ok()?;
    let plain =
        url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none();
    // `//host` as a path is another site to the browser.
    (plain && url.origin() == own.origin() && !url.path().starts_with("//")).then(|| url.into())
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

#[cfg(test)]
mod tests {
    use super::*;

    const AMANA: &str = "https://amana.example.org";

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
    fn sends_the_web_app_back_to_its_own_pages_only() {
        assert_eq!(web_redirect("https://amana.example.org/", AMANA).as_deref(), Some("https://amana.example.org/"));
        assert_eq!(
            web_redirect("https://amana.example.org/mail/./x/../signed-in", AMANA).as_deref(),
            Some("https://amana.example.org/mail/signed-in")
        );
        for refused in [
            "https://evil.example/",
            "http://amana.example.org/",
            "https://amana.example.org:8443/",
            "https://amana.example.org.evil.example/",
            "https://user@amana.example.org/",
            "https://amana.example.org/?x=1",
            "https://amana.example.org/#x",
            "https://amana.example.org/a/..//evil.example",
            "https://amana.example.org/a\\b",
            "/mail",
            "",
        ] {
            assert_eq!(web_redirect(refused, AMANA), None, "{refused}");
        }
    }

    #[test]
    fn tells_which_app_a_redirect_belongs_to() {
        assert_eq!(redirect("http://127.0.0.1:5000/", AMANA).map(|(_, kind)| kind), Some(Kind::Desktop));
        // The mobile app's way back is not settled yet.
        assert_eq!(redirect("amana://auth", AMANA), None);
        assert_eq!(redirect("https://amana.example.org/", AMANA).map(|(_, kind)| kind), Some(Kind::Web));
        assert_eq!(redirect("https://evil.example/", AMANA), None);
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
