//! What the tests against the development stack share.

/// The development stack's sync service, where the tests sign in: `AMANA_STACK`, or the Compose
/// stack's own.
pub fn stack() -> String {
    std::env::var("AMANA_STACK").unwrap_or_else(|_| "http://127.0.0.1:8590".into())
}

/// A session token for `username` on the development stack, signed in with the development
/// password through the sync service, as an installed app signs in.
pub fn sign_in(username: &str) -> String {
    let answer: serde_json::Value = ureq::post(format!("{}/api/auth/password", stack()))
        .send_form([("username", username), ("password", "amana-dev"), ("app", "desktop")])
        .expect("the stack signs people in")
        .body_mut()
        .read_json()
        .expect("a token");
    answer["access_token"].as_str().expect("a session token").to_owned()
}
