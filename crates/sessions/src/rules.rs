//! What the sign-in accepts, decided here and nowhere else: where a native app may be sent back,
//! where the web app may return, whether a PKCE verifier answers its challenge, whether a request
//! carried by the session cookie comes from the app's own pages. No I/O: every rule is tested.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};

/// A native app's redirect: exactly `http://127.0.0.1:<port>/`, the loopback interface the app
/// listens on (RFC 8252 §7.3). Nothing else: no other host spelling, path, query or fragment, no
/// user information. The port is the app's, chosen when it starts listening.
pub fn native_redirect(redirect: &str) -> Option<String> {
    let rest = redirect.strip_prefix("http://127.0.0.1:")?;
    let port = rest.strip_suffix('/')?;
    // Digits only: `+80`, ` 80` or `0x50` are other spellings.
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) || port.starts_with('0') {
        return None;
    }
    let port: u16 = port.parse().ok()?;
    (port > 0).then(|| format!("http://127.0.0.1:{port}/"))
}

/// Where the web app returns after signing in: a path of this site, never another site. `/` when
/// none is given or it is not one. Checked as the browser will read it, dot segments resolved:
/// `/a/..//host` is `//host`, another site.
pub fn return_path(asked: Option<&str>) -> String {
    let Some(path) = asked else { return "/".into() };
    if !path.starts_with('/') || path.len() > 2048 || path.chars().any(|c| c.is_control() || c == '\\') {
        return "/".into();
    }
    let base = url::Url::parse("https://amana.invalid/").expect("a URL");
    let Ok(url) = base.join(path) else { return "/".into() };
    let normalized = &url[url::Position::BeforePath..];
    if url.origin() != base.origin() || normalized.starts_with("//") {
        return "/".into();
    }
    normalized.to_owned()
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

/// The state a native app gives, sent back to it untouched: printable, short.
pub fn is_client_state(state: &str) -> bool {
    !state.is_empty() && state.len() <= 512 && state.bytes().all(|b| b.is_ascii_graphic())
}

/// Whether a request carried by the session cookie comes from the app's own pages: browsers send
/// `Origin` on every request that changes something, and another site cannot forge it. Requests
/// that only read are allowed without it, as the cookie is `SameSite=Strict` anyway.
pub fn same_origin(method_is_safe: bool, origin: Option<&str>, own: &str) -> bool {
    method_is_safe || origin.is_some_and(|origin| origin == own)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |differ, (x, y)| differ | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_a_native_app_back_to_its_loopback_port_only() {
        assert_eq!(native_redirect("http://127.0.0.1:53682/").as_deref(), Some("http://127.0.0.1:53682/"));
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
            assert_eq!(native_redirect(refused), None, "{refused}");
        }
    }

    #[test]
    fn returns_to_a_path_of_this_site_only() {
        assert_eq!(return_path(Some("/mail/inbox?x=1#top")), "/mail/inbox?x=1#top");
        assert_eq!(return_path(None), "/");
        assert_eq!(return_path(Some("/mail/./inbox/../sent")), "/mail/sent");
        for refused in [
            "//evil.example/",
            "/\\evil.example",
            "https://evil.example/",
            "mail",
            "/a\nb",
            "/a\\b",
            "/a/..//evil.example",
            "/././/evil.example",
            "/%2e%2e//evil.example",
        ] {
            assert_eq!(return_path(Some(refused)), "/", "{refused}");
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
    fn takes_a_native_app_s_state_as_it_is_if_printable() {
        assert!(is_client_state("Zr9-_.~x"));
        assert!(!is_client_state(""));
        assert!(!is_client_state("a b"));
        assert!(!is_client_state(&"a".repeat(513)));
    }

    #[test]
    fn lets_only_the_app_s_own_pages_change_things_with_the_cookie() {
        let own = "https://amana.example.org";
        assert!(same_origin(true, None, own));
        assert!(same_origin(false, Some(own), own));
        assert!(!same_origin(false, None, own));
        assert!(!same_origin(false, Some("https://evil.example"), own));
        assert!(!same_origin(false, Some("null"), own));
    }
}
