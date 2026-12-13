//! The sign-in against a real database and a fake identity provider: a web sign-in, a native one
//! the person allows or not, renewing and signing out, and what must happen once only when
//! requests race.
//!
//! Needs a PostgreSQL server: AMANA_TEST_DATABASE_URL points to a database of it whose user may
//! create databases. Each test makes one of its own.

mod common;

use std::sync::Arc;

use amana_sessions::seal::random_secret;
use amana_sessions::service::{Back, Callback, Client, Refused, Sessions};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use common::{ISSUER, NOW, back_from, bench, generation, query, revoked};
use sha2::{Digest, Sha256};

const REDIRECT: &str = "http://127.0.0.1:5000/";

fn web() -> Client {
    Client::Web { return_to: "/mail".into() }
}

/// A browser signed in through the web app: its session handle.
async fn signed_in(sessions: &Sessions) -> String {
    let browser = random_secret();
    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    let Back::Web { handle, .. } = sessions.finish(Some(&browser), back_from(&authorize), *NOW).await else {
        panic!("signed in");
    };
    handle
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_browser_signs_in_uses_its_session_and_signs_out() {
    let (sessions, provided) = bench(300).await;
    let browser = random_secret();
    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    assert!(authorize.starts_with(ISSUER));

    let Back::Web { handle, return_to, .. } = sessions.finish(Some(&browser), back_from(&authorize), *NOW).await else {
        panic!("signed in");
    };
    assert_eq!(return_to, "/mail");
    assert_eq!(generation(&sessions.resolve(&handle, *NOW).await.unwrap().access_token), 0);
    // The same state comes back once.
    assert!(matches!(sessions.finish(Some(&browser), back_from(&authorize), *NOW).await, Back::Lost(_)));

    sessions.sign_out(&handle).await.unwrap();
    assert_eq!(revoked(&provided, 1).await, ["refresh-0"]);
    assert_eq!(sessions.resolve(&handle, *NOW).await, Err(Refused::Invalid));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn another_browser_can_neither_finish_nor_spend_a_sign_in() {
    let (sessions, provided) = bench(300).await;
    let browser = random_secret();
    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    // An attacker's sign-in, finished in the victim's browser, would sign the victim in as them.
    assert!(matches!(sessions.finish(Some(&random_secret()), back_from(&authorize), *NOW).await, Back::Lost(_)));
    // A link preview without the cookie does not spend it either.
    assert!(matches!(sessions.finish(None, back_from(&authorize), *NOW).await, Back::Lost(_)));
    assert_eq!(provided.lock().unwrap().redeemed, 0);
    // The browser that started it still finishes it.
    assert!(matches!(sessions.finish(Some(&browser), back_from(&authorize), *NOW).await, Back::Web { .. }));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_sign_in_expires_and_the_provider_s_errors_reach_the_app() {
    let (sessions, provided) = bench(300).await;
    let browser = random_secret();
    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    let late = *NOW + amana_sessions::service::SIGN_IN_TTL + 1;
    assert_eq!(
        sessions.finish(Some(&browser), back_from(&authorize), late).await,
        Back::Lost("this sign-in took too long")
    );

    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    let denied = Callback { error: Some("access_denied".into()), code: None, ..back_from(&authorize) };
    assert_eq!(
        sessions.finish(Some(&browser), denied, *NOW).await,
        Back::WebFailed { return_to: "/mail".into(), error: "access_denied".into() }
    );

    // A response naming another issuer is a mix-up: not redeemed.
    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    let mixed = Callback { iss: Some("https://evil.example".into()), ..back_from(&authorize) };
    assert!(matches!(sessions.finish(Some(&browser), mixed, *NOW).await, Back::WebFailed { .. }));
    assert_eq!(provided.lock().unwrap().redeemed, 0);
}

/// A native sign-in, back from the provider: the consent to answer, the browser that answers it,
/// and the app's verifier.
async fn native_sign_in(sessions: &Sessions) -> (String, String, String) {
    let verifier = random_secret();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let client = Client::Native { redirect: REDIRECT.into(), state: "app-state".into(), challenge };
    let browser = random_secret();
    let authorize = sessions.begin(&browser, client, *NOW).await.unwrap();
    let Back::Consent { id, username } = sessions.finish(Some(&browser), back_from(&authorize), *NOW).await else {
        panic!("the person is asked");
    };
    assert_eq!(username, "camille");
    (id, browser, verifier)
}

/// A native sign-in the person allowed: the code the app got, and its verifier.
async fn native_handoff(sessions: &Sessions) -> (String, String) {
    let (consent, browser, verifier) = native_sign_in(sessions).await;
    let Back::Native { location } = sessions.answer(Some(&browser), &consent, true, *NOW).await else {
        panic!("back to the app");
    };
    assert!(location.starts_with("http://127.0.0.1:5000/?"));
    let sent = query(&location);
    assert_eq!(sent["state"], "app-state");
    (sent["code"].clone(), verifier)
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_native_app_gets_nothing_until_the_person_allows_it() {
    let (sessions, _) = bench(300).await;
    let (consent, browser, _) = native_sign_in(&sessions).await;
    // Another browser cannot answer for this one, and does not spend the question.
    assert!(matches!(sessions.answer(Some(&random_secret()), &consent, true, *NOW).await, Back::Lost(_)));
    assert!(matches!(sessions.answer(None, &consent, true, *NOW).await, Back::Lost(_)));
    assert!(matches!(sessions.answer(Some(&browser), &consent, true, *NOW).await, Back::Native { .. }));
    // Answered once.
    assert!(matches!(sessions.answer(Some(&browser), &consent, true, *NOW).await, Back::Lost(_)));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_native_app_the_person_refuses_gets_an_error_and_the_tokens_are_revoked() {
    let (sessions, provided) = bench(300).await;
    let (consent, browser, _) = native_sign_in(&sessions).await;
    let Back::Native { location } = sessions.answer(Some(&browser), &consent, false, *NOW).await else {
        panic!("back to the app");
    };
    let sent = query(&location);
    assert_eq!((sent["error"].as_str(), sent["state"].as_str()), ("access_denied", "app-state"));
    assert!(!sent.contains_key("code"));
    assert_eq!(revoked(&provided, 1).await, ["refresh-0"]);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_question_left_unanswered_expires_and_the_tokens_are_revoked() {
    let (sessions, provided) = bench(300).await;
    let (consent, browser, _) = native_sign_in(&sessions).await;
    let late = *NOW + amana_sessions::service::CONSENT_TTL + 1;
    assert_eq!(sessions.answer(Some(&browser), &consent, true, late).await, Back::Lost("this request took too long"));
    assert_eq!(revoked(&provided, 1).await, ["refresh-0"]);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_native_app_claims_its_sign_in_once_with_its_verifier() {
    let (sessions, provided) = bench(300).await;
    let (code, verifier) = native_handoff(&sessions).await;
    // A wrong verifier or redirect is refused, and leaves the code to the app.
    assert_eq!(sessions.claim(&code, &random_secret(), REDIRECT, *NOW).await, Err(Refused::Invalid));
    assert_eq!(sessions.claim(&code, &verifier, "http://127.0.0.1:5001/", *NOW).await, Err(Refused::Invalid));

    let (handle, _) = sessions.claim(&code, &verifier, REDIRECT, *NOW).await.unwrap();
    assert_eq!(generation(&sessions.resolve(&handle, *NOW).await.unwrap().access_token), 0);
    assert_eq!(sessions.claim(&code, &verifier, REDIRECT, *NOW).await, Err(Refused::Invalid));
    // Redeemed at the provider once, when the browser came back.
    assert_eq!(provided.lock().unwrap().redeemed, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_code_claimed_by_several_requests_at_once_gives_one_session() {
    let (sessions, _) = bench(300).await;
    let (code, verifier) = native_handoff(&sessions).await;
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let claims: Vec<_> = (0..8)
        .map(|_| {
            let (sessions, code, verifier, start) = (sessions.clone(), code.clone(), verifier.clone(), start.clone());
            tokio::spawn(async move {
                start.wait().await;
                sessions.claim(&code, &verifier, REDIRECT, *NOW).await
            })
        })
        .collect();
    let mut granted = 0;
    for claim in claims {
        granted += usize::from(claim.await.unwrap().is_ok());
    }
    assert_eq!(granted, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_late_claim_is_refused() {
    let (sessions, _) = bench(300).await;
    let (code, verifier) = native_handoff(&sessions).await;
    let late = *NOW + amana_sessions::service::HANDOFF_TTL + 1;
    assert_eq!(sessions.claim(&code, &verifier, REDIRECT, late).await, Err(Refused::Invalid));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn requests_racing_on_a_due_session_renew_it_once() {
    // Access tokens that last 1 s: due at once.
    let (sessions, provided) = bench(1).await;
    let handle = signed_in(&sessions).await;
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let uses: Vec<_> = (0..8)
        .map(|_| {
            let (sessions, handle, start) = (sessions.clone(), handle.clone(), start.clone());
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
    assert_eq!(provided.lock().unwrap().refresh_attempts, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_session_the_provider_ended_ends_here() {
    let (sessions, provided) = bench(1).await;
    let handle = signed_in(&sessions).await;
    provided.lock().unwrap().next_refresh = Some("invalid_grant");
    assert_eq!(sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    // Gone: the provider is not asked again.
    assert_eq!(sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(provided.lock().unwrap().refresh_attempts, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_refusal_of_this_service_keeps_the_session() {
    let (sessions, provided) = bench(1).await;
    let handle = signed_in(&sessions).await;
    // As when its secret changed at the provider and not yet here.
    provided.lock().unwrap().next_refresh = Some("invalid_client");
    assert_eq!(sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Unavailable));
    assert_eq!(generation(&sessions.resolve(&handle, *NOW + 1).await.unwrap().access_token), 1);
    assert_eq!(provided.lock().unwrap().refresh_attempts, 2);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_renewal_whose_answer_is_lost_ends_the_session_rather_than_replay_its_token() {
    let (sessions, provided) = bench(1).await;
    let handle = signed_in(&sessions).await;
    provided.lock().unwrap().next_refresh = Some("unreadable");
    assert_eq!(sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
    assert_eq!(provided.lock().unwrap().refresh_attempts, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn signing_out_during_a_renewal_revokes_what_the_renewal_got() {
    let (sessions, provided) = bench(1).await;
    let handle = signed_in(&sessions).await;
    let renewing = {
        let (sessions, handle) = (sessions.clone(), handle.clone());
        tokio::spawn(async move { sessions.resolve(&handle, *NOW + 1).await })
    };
    // The provider takes 200 ms to answer: sign out meanwhile.
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    sessions.sign_out(&handle).await.unwrap();
    assert_eq!(renewing.await.unwrap(), Err(Refused::Invalid));
    let mut gone = revoked(&provided, 2).await;
    gone.sort();
    assert_eq!(gone, ["refresh-0", "refresh-1"]);
    assert_eq!(sessions.resolve(&handle, *NOW + 1).await, Err(Refused::Invalid));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_session_ends_after_its_lifetime_however_renewed() {
    let (sessions, _) = bench(300).await;
    let browser = random_secret();
    let authorize = sessions.begin(&browser, web(), *NOW).await.unwrap();
    let Back::Web { handle, expires_at, .. } = sessions.finish(Some(&browser), back_from(&authorize), *NOW).await
    else {
        panic!("signed in");
    };
    assert_eq!(expires_at, *NOW + amana_sessions::service::SESSION_TTL);
    assert_eq!(sessions.resolve(&handle, expires_at + 1).await, Err(Refused::Invalid));
}
