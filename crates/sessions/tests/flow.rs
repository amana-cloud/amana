//! The sign-in against a real database and a fake identity provider: the web app's and the desktop
//! app's, which the person allows or not, renewing and signing out, and what must happen once
//! only when requests race.
//!
//! Needs a PostgreSQL server: AMANA_TEST_DATABASE_URL points to a database of it whose user may
//! create databases. Each test makes one of its own.

mod common;

use std::sync::Arc;

use amana_sessions::rules::{Kind, PasswordRefusal};
use amana_sessions::seal::random_secret;
use amana_sessions::service::{Back, Callback, Client, PasswordRefused, Refused, Sessions};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use common::{ISSUER, NOW, back_from, bench, generation, query, renewal_asked, revoked};
use sha2::{Digest, Sha256};

const WEB: &str = "https://amana.example.org/";
const DESKTOP: &str = "http://127.0.0.1:5000/";

/// An app's sign-in request, and the verifier it keeps.
fn client(kind: Kind) -> (Client, String) {
    let verifier = random_secret();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let redirect = match kind {
        Kind::Web => WEB,
        Kind::Desktop => DESKTOP,
        Kind::Mobile => unreachable!("no redirect is taken for the mobile app yet"),
    };
    (Client { kind, redirect: redirect.into(), state: "app-state".into(), challenge }, verifier)
}

/// Where the app is sent back: its code, checked against its state.
fn code_in(back: Back, redirect: &str) -> String {
    let Back::App { location } = back else { panic!("back to the app, got {back:?}") };
    assert!(location.starts_with(&format!("{redirect}?")), "{location}");
    let sent = query(&location);
    assert_eq!(sent["state"], "app-state");
    sent["code"].clone()
}

/// The web app signed in: its session token.
async fn signed_in(sessions: &Sessions) -> String {
    let (client, verifier) = client(Kind::Web);
    let authorize = sessions.begin(client, *NOW).await.unwrap();
    let code = code_in(sessions.finish(back_from(&authorize), *NOW).await, WEB);
    sessions.claim(&code, &verifier, WEB, *NOW).await.unwrap().0
}

async fn kinds(db: &sqlx::PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT kind FROM session ORDER BY kind").fetch_all(db).await.unwrap()
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_web_app_signs_in_uses_its_session_and_signs_out() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let (client, verifier) = client(Kind::Web);
    let authorize = sessions.begin(client, *NOW).await.unwrap();
    assert!(authorize.starts_with(ISSUER));

    let code = code_in(sessions.finish(back_from(&authorize), *NOW).await, WEB);
    // The same state comes back once.
    assert!(matches!(sessions.finish(back_from(&authorize), *NOW).await, Back::Lost(_)));
    let (handle, _) = sessions.claim(&code, &verifier, WEB, *NOW).await.unwrap();
    assert_eq!(handle.len(), 43);
    assert_eq!(kinds(&bench.db).await, ["web"]);
    assert_eq!(generation(&sessions.resolve(&handle, *NOW).await.unwrap().access_token), 0);

    sessions.sign_out(&handle).await.unwrap();
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
    assert_eq!(sessions.resolve(&handle, *NOW).await, Err(Refused::Invalid));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn an_installed_app_signs_in_with_a_password_and_gets_a_session_alone() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let (handle, _) = sessions.sign_in_with_password("camille", "right", Kind::Mobile, *NOW).await.unwrap();
    assert_eq!(handle.len(), 43);
    assert_eq!(kinds(&bench.db).await, ["mobile"]);
    assert_eq!(generation(&sessions.resolve(&handle, *NOW).await.unwrap().access_token), 0);
    let (desktop, _) = sessions.sign_in_with_password("camille", "right", Kind::Desktop, *NOW).await.unwrap();
    assert_eq!(kinds(&bench.db).await, ["desktop", "mobile"]);

    // Renewed and ended as any other session.
    sessions.sign_out(&desktop).await.unwrap();
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
    assert_eq!(sessions.resolve(&desktop, *NOW).await, Err(Refused::Invalid));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_password_checked_says_whose_it_is_and_opens_nothing() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let subject = sessions.check_password("camille", "right", *NOW).await.unwrap();
    assert!(!subject.is_empty());
    assert!(kinds(&bench.db).await.is_empty(), "no session");
    // The provider's tokens are not left behind.
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
    assert!(matches!(
        sessions.check_password("camille", "wrong", *NOW).await,
        Err(amana_sessions::service::PasswordRefused::Person(_))
    ));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_refused_password_says_why_and_opens_nothing() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let refused = |username: &'static str, password: &'static str, kind| async move {
        sessions.sign_in_with_password(username, password, kind, *NOW).await.unwrap_err()
    };
    let person = PasswordRefused::Person;
    assert_eq!(refused("camille", "wrong", Kind::Mobile).await, person(PasswordRefusal::Wrong));
    assert_eq!(refused("temporary", "x", Kind::Mobile).await, person(PasswordRefusal::NotReady));
    assert_eq!(refused("disabled", "x", Kind::Desktop).await, person(PasswordRefusal::Disabled));
    // An ID token with a nonce nobody sent is someone else's sign-in: its tokens are revoked.
    assert_eq!(refused("with-nonce", "x", Kind::Mobile).await, PasswordRefused::Unavailable);
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
    // Nothing asked of the provider without credentials, or for the web app, which signs in on
    // the provider's page.
    let asked = bench.provided.lock().unwrap().passwords;
    assert_eq!(refused("", "right", Kind::Mobile).await, person(PasswordRefusal::Wrong));
    assert_eq!(refused("camille", "right", Kind::Web).await, PasswordRefused::NotOffered);
    assert_eq!(bench.provided.lock().unwrap().passwords, asked);

    bench.provided.lock().unwrap().no_password_grant = true;
    assert_eq!(refused("camille", "right", Kind::Mobile).await, person(PasswordRefusal::NotOffered));
    assert!(kinds(&bench.db).await.is_empty());
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_sign_in_expires_and_the_provider_s_errors_reach_the_app() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let authorize = sessions.begin(client(Kind::Web).0, *NOW).await.unwrap();
    let late = *NOW + amana_sessions::service::SIGN_IN_TTL + 1;
    assert_eq!(sessions.finish(back_from(&authorize), late).await, Back::Lost("this sign-in took too long"));

    let authorize = sessions.begin(client(Kind::Web).0, *NOW).await.unwrap();
    let denied = Callback { error: Some("access_denied".into()), code: None, ..back_from(&authorize) };
    let Back::App { location } = sessions.finish(denied, *NOW).await else { panic!("back to the app") };
    let sent = query(&location);
    assert_eq!((sent["error"].as_str(), sent["state"].as_str()), ("access_denied", "app-state"));

    // A response naming another issuer is a mix-up: not redeemed.
    let authorize = sessions.begin(client(Kind::Web).0, *NOW).await.unwrap();
    let mixed = Callback { iss: Some("https://evil.example".into()), ..back_from(&authorize) };
    let Back::App { location } = sessions.finish(mixed, *NOW).await else { panic!("back to the app") };
    assert_eq!(query(&location)["error"], "invalid_request");
    assert_eq!(bench.provided.lock().unwrap().redeemed, 0);
}

/// A desktop sign-in, back from the provider: the consent to answer, and the app's verifier.
async fn desktop_sign_in(sessions: &Sessions) -> (String, String) {
    let (client, verifier) = client(Kind::Desktop);
    let authorize = sessions.begin(client, *NOW).await.unwrap();
    let Back::Consent { id, username, app } = sessions.finish(back_from(&authorize), *NOW).await else {
        panic!("the person is asked");
    };
    assert_eq!((username.as_str(), app.as_str()), ("camille", DESKTOP));
    (id, verifier)
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn the_desktop_app_gets_its_code_once_the_person_allows_it() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let (consent, verifier) = desktop_sign_in(sessions).await;
    let code = code_in(sessions.answer(&consent, true, *NOW).await, DESKTOP);
    // Answered once.
    assert!(matches!(sessions.answer(&consent, true, *NOW).await, Back::Lost(_)));
    sessions.claim(&code, &verifier, DESKTOP, *NOW).await.unwrap();
    assert_eq!(kinds(&bench.db).await, ["desktop"]);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_desktop_app_the_person_refuses_gets_an_error_and_the_tokens_are_revoked() {
    let bench = bench(300).await;
    let (consent, _) = desktop_sign_in(&bench.sessions).await;
    let Back::App { location } = bench.sessions.answer(&consent, false, *NOW).await else { panic!("back to the app") };
    let sent = query(&location);
    assert_eq!((sent["error"].as_str(), sent["state"].as_str()), ("access_denied", "app-state"));
    assert!(!sent.contains_key("code"));
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_question_left_unanswered_expires_and_the_tokens_are_revoked() {
    let bench = bench(300).await;
    let (consent, _) = desktop_sign_in(&bench.sessions).await;
    let late = *NOW + amana_sessions::service::CONSENT_TTL + 1;
    assert_eq!(bench.sessions.answer(&consent, true, late).await, Back::Lost("this request took too long"));
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn an_app_claims_its_sign_in_once_with_its_verifier() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let (client, verifier) = client(Kind::Web);
    let authorize = sessions.begin(client, *NOW).await.unwrap();
    let code = code_in(sessions.finish(back_from(&authorize), *NOW).await, WEB);
    // A wrong verifier or redirect is refused, and leaves the code to the app.
    assert_eq!(sessions.claim(&code, &random_secret(), WEB, *NOW).await, Err(Refused::Invalid));
    assert_eq!(sessions.claim(&code, &verifier, DESKTOP, *NOW).await, Err(Refused::Invalid));
    sessions.claim(&code, &verifier, WEB, *NOW).await.unwrap();
    assert_eq!(sessions.claim(&code, &verifier, WEB, *NOW).await, Err(Refused::Invalid));
    // Redeemed at the provider once, when the browser came back.
    assert_eq!(bench.provided.lock().unwrap().redeemed, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_code_claimed_by_several_requests_at_once_gives_one_session() {
    let bench = bench(300).await;
    let sessions = bench.sessions.clone();
    let (client, verifier) = client(Kind::Web);
    let authorize = sessions.begin(client, *NOW).await.unwrap();
    let code = code_in(sessions.finish(back_from(&authorize), *NOW).await, WEB);
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let claims: Vec<_> = (0..8)
        .map(|_| {
            let (sessions, code, verifier, start) = (sessions.clone(), code.clone(), verifier.clone(), start.clone());
            tokio::spawn(async move {
                start.wait().await;
                sessions.claim(&code, &verifier, WEB, *NOW).await
            })
        })
        .collect();
    let mut granted = 0;
    for claim in claims {
        granted += usize::from(claim.await.unwrap().is_ok());
    }
    assert_eq!(granted, 1);
    assert_eq!(kinds(&bench.db).await, ["web"]);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_code_left_unclaimed_expires_and_its_tokens_are_revoked() {
    let bench = bench(300).await;
    let sessions = &bench.sessions;
    let (client, verifier) = client(Kind::Web);
    let authorize = sessions.begin(client, *NOW).await.unwrap();
    let code = code_in(sessions.finish(back_from(&authorize), *NOW).await, WEB);
    let late = *NOW + amana_sessions::service::HANDOFF_TTL + 1;
    assert_eq!(sessions.claim(&code, &verifier, WEB, late).await, Err(Refused::Invalid));
    assert_eq!(sessions.expire(late).await, Ok(1));
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn requests_racing_on_a_due_session_renew_it_once() {
    // Access tokens that last 1 s: due at once.
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let uses: Vec<_> = (0..8)
        .map(|_| {
            let (sessions, handle, start) = (bench.sessions.clone(), handle.clone(), start.clone());
            tokio::spawn(async move {
                start.wait().await;
                sessions.resolve(&handle, *NOW + 1).await
            })
        })
        .collect();
    for used in uses {
        assert_eq!(generation(&used.await.unwrap().unwrap().access_token), 1);
    }
    // One request asked the provider: a second, with the spent refresh token, would be refused.
    assert_eq!(bench.provided.lock().unwrap().refresh_attempts, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_session_the_provider_ended_ends_here() {
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    bench.provided.lock().unwrap().next_refresh = Some("invalid_grant");
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    // Gone: the provider is not asked again.
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(bench.provided.lock().unwrap().refresh_attempts, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_refusal_of_this_service_keeps_the_session() {
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    // As when its secret changed at the provider and not yet here.
    bench.provided.lock().unwrap().next_refresh = Some("invalid_client");
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Unavailable));
    assert_eq!(generation(&bench.sessions.resolve(&handle, *NOW + 1).await.unwrap().access_token), 1);
    assert_eq!(bench.provided.lock().unwrap().refresh_attempts, 2);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_renewal_whose_answer_is_lost_ends_the_session_rather_than_replay_its_token() {
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    bench.provided.lock().unwrap().next_refresh = Some("unreadable");
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(bench.provided.lock().unwrap().refresh_attempts, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_renewal_abandoned_midway_ends_the_session_rather_than_replay_its_token() {
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    // As left by a service stopped while the provider renewed it.
    sqlx::query("UPDATE session SET renewal = gen_random_uuid(), renewal_until = $1")
        .bind(*NOW - 1)
        .execute(&bench.db)
        .await
        .unwrap();
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(bench.provided.lock().unwrap().refresh_attempts, 0);
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-0"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn signing_out_during_a_renewal_revokes_what_the_renewal_got() {
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    // The provider answers the renewal only once signed out.
    bench.provided.lock().unwrap().hold_refresh = true;
    let renewing = {
        let (sessions, handle) = (bench.sessions.clone(), handle.clone());
        tokio::spawn(async move { sessions.resolve(&handle, *NOW + 1).await })
    };
    renewal_asked(&bench.provided).await;
    bench.sessions.sign_out(&handle).await.unwrap();
    bench.provided.lock().unwrap().hold_refresh = false;
    assert_eq!(renewing.await.unwrap(), Err(Refused::Invalid));
    let mut gone = revoked(&bench.provided, 2).await;
    gone.sort();
    assert_eq!(gone, ["refresh-0", "refresh-1"]);
    assert_eq!(bench.sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_session_ends_after_its_lifetime_however_renewed() {
    let bench = bench(300).await;
    let handle = signed_in(&bench.sessions).await;
    let end = *NOW + amana_sessions::service::SESSION_TTL;
    assert!(bench.sessions.resolve(&handle, end).await.is_ok());
    assert_eq!(bench.sessions.resolve(&handle, end + 1).await, Err(Refused::Invalid));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_renewal_that_ends_after_the_session_did_gives_nothing() {
    let bench = bench(1).await;
    let handle = signed_in(&bench.sessions).await;
    bench.provided.lock().unwrap().hold_refresh = true;
    let renewing = {
        let (sessions, handle) = (bench.sessions.clone(), handle.clone());
        tokio::spawn(async move { sessions.resolve(&handle, *NOW + 1).await })
    };
    renewal_asked(&bench.provided).await;
    // The session reaches its end while the provider renews it.
    sqlx::query("UPDATE session SET expires_at = $1").bind(*NOW).execute(&bench.db).await.unwrap();
    bench.provided.lock().unwrap().hold_refresh = false;
    assert_eq!(renewing.await.unwrap(), Err(Refused::Invalid));
    assert_eq!(revoked(&bench.provided, 1).await, ["refresh-1"]);
}
