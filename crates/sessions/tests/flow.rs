//! The sign-in against a real database and a fake identity provider: a web sign-in, a native one,
//! renewing and signing out, and what must happen once only when requests race.
//!
//! Needs a PostgreSQL server: AMANA_TEST_DATABASE_URL points to a database of it whose user may
//! create databases. Each test makes one of its own.

mod common;

use std::sync::Arc;

use amana_sessions::seal::random_secret;
use amana_sessions::service::{Back, Callback, Client, Refused, Sessions};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use common::{ISSUER, NOW, back_from, bench, generation, query};
use sha2::{Digest, Sha256};

fn web() -> Client {
    Client::Web { return_to: "/mail".into() }
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_browser_signs_in_uses_its_session_and_signs_out() {
    let (sessions, provided) = bench(300).await;
    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let browser = browser.expect("a sign-in cookie for a new browser");
    assert!(authorize.starts_with(ISSUER));

    let Back::Web { handle, return_to, .. } = sessions.finish(Some(&browser), back_from(&authorize), NOW).await else {
        panic!("signed in");
    };
    assert_eq!(return_to, "/mail");
    assert_eq!(generation(&sessions.resolve(&handle, NOW).await.unwrap().access_token), 0);
    // The same state comes back once.
    assert_eq!(
        sessions.finish(Some(&browser), back_from(&authorize), NOW).await,
        Back::Lost("no such sign-in, or it already ended")
    );

    assert!(sessions.sign_out(&handle).await.unwrap().is_some());
    assert_eq!(provided.lock().unwrap().revoked, ["refresh-0"]);
    assert_eq!(sessions.resolve(&handle, NOW).await, Err(Refused::Invalid));
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn another_browser_cannot_finish_a_sign_in() {
    let (sessions, provided) = bench(300).await;
    let (authorize, _) = sessions.begin(None, web(), NOW).await.unwrap();
    // An attacker's sign-in, finished in the victim's browser, would sign the victim in as them.
    assert_eq!(
        sessions.finish(Some(&random_secret()), back_from(&authorize), NOW).await,
        Back::Lost("this sign-in was started by another browser")
    );
    assert_eq!(
        sessions.finish(None, back_from(&authorize), NOW).await,
        Back::Lost("no such sign-in, or it already ended")
    );
    assert_eq!(provided.lock().unwrap().redeemed, 0);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_sign_in_expires_and_the_provider_s_errors_reach_the_app() {
    let (sessions, _) = bench(300).await;
    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let late = NOW + amana_sessions::service::SIGN_IN_TTL + 1;
    assert_eq!(
        sessions.finish(browser.as_deref(), back_from(&authorize), late).await,
        Back::Lost("this sign-in took too long")
    );

    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let denied = Callback { error: Some("access_denied".into()), code: None, ..back_from(&authorize) };
    assert_eq!(
        sessions.finish(browser.as_deref(), denied, NOW).await,
        Back::WebFailed { return_to: "/mail".into(), error: "access_denied".into() }
    );

    // A response naming another issuer is a mix-up: not redeemed.
    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let mixed = Callback { iss: Some("https://evil.example".into()), ..back_from(&authorize) };
    assert!(matches!(sessions.finish(browser.as_deref(), mixed, NOW).await, Back::WebFailed { .. }));
}

/// A native sign-in, back from the provider: the code the app got, and its verifier.
async fn native_handoff(sessions: &Sessions) -> (String, String) {
    let verifier = random_secret();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let client = Client::Native { redirect: "http://127.0.0.1:5000/".into(), state: "app-state".into(), challenge };
    let (authorize, browser) = sessions.begin(None, client, NOW).await.unwrap();
    let Back::Native { location } = sessions.finish(browser.as_deref(), back_from(&authorize), NOW).await else {
        panic!("back to the app");
    };
    assert!(location.starts_with("http://127.0.0.1:5000/?"));
    let sent = query(&location);
    assert_eq!(sent["state"], "app-state");
    (sent["code"].clone(), verifier)
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_native_app_claims_its_sign_in_once_with_its_verifier() {
    let (sessions, provided) = bench(300).await;
    let (code, verifier) = native_handoff(&sessions).await;
    // Not redeemed at the provider until the app claims it.
    assert_eq!(provided.lock().unwrap().redeemed, 0);

    let redirect = "http://127.0.0.1:5000/";
    // A wrong verifier or redirect is refused, and leaves the code to the app.
    assert_eq!(sessions.claim(&code, &random_secret(), redirect, NOW).await, Err(Refused::Invalid));
    assert_eq!(sessions.claim(&code, &verifier, "http://127.0.0.1:5001/", NOW).await, Err(Refused::Invalid));

    let (handle, _) = sessions.claim(&code, &verifier, redirect, NOW).await.unwrap();
    assert_eq!(generation(&sessions.resolve(&handle, NOW).await.unwrap().access_token), 0);
    assert_eq!(sessions.claim(&code, &verifier, redirect, NOW).await, Err(Refused::Invalid));
    assert_eq!(provided.lock().unwrap().redeemed, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_code_claimed_by_several_requests_at_once_gives_one_session() {
    let (sessions, provided) = bench(300).await;
    let (code, verifier) = native_handoff(&sessions).await;
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let claims: Vec<_> = (0..8)
        .map(|_| {
            let (sessions, code, verifier, start) = (sessions.clone(), code.clone(), verifier.clone(), start.clone());
            tokio::spawn(async move {
                start.wait().await;
                sessions.claim(&code, &verifier, "http://127.0.0.1:5000/", NOW).await
            })
        })
        .collect();
    let mut granted = 0;
    for claim in claims {
        granted += usize::from(claim.await.unwrap().is_ok());
    }
    assert_eq!(granted, 1);
    assert_eq!(provided.lock().unwrap().redeemed, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_late_claim_is_refused() {
    let (sessions, _) = bench(300).await;
    let (code, verifier) = native_handoff(&sessions).await;
    let late = NOW + amana_sessions::service::HANDOFF_TTL + 1;
    assert_eq!(sessions.claim(&code, &verifier, "http://127.0.0.1:5000/", late).await, Err(Refused::Invalid));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn requests_racing_on_an_expiring_session_renew_it_once() {
    // Access tokens that last 30 s: always within the margin, so the first use renews.
    let (sessions, provided) = bench(30).await;
    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let Back::Web { handle, .. } = sessions.finish(browser.as_deref(), back_from(&authorize), NOW).await else {
        panic!("signed in");
    };
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let uses: Vec<_> = (0..8)
        .map(|_| {
            let (sessions, handle, start) = (sessions.clone(), handle.clone(), start.clone());
            tokio::spawn(async move {
                start.wait().await;
                sessions.resolve(&handle, NOW).await
            })
        })
        .collect();
    for used in uses {
        assert_eq!(generation(&used.await.unwrap().unwrap().access_token), 1);
    }
    assert_eq!(provided.lock().unwrap().refreshes, 1);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_session_the_provider_ended_ends_here() {
    let (sessions, provided) = bench(30).await;
    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let Back::Web { handle, .. } = sessions.finish(browser.as_deref(), back_from(&authorize), NOW).await else {
        panic!("signed in");
    };
    provided.lock().unwrap().refused.push("refresh-0".into());
    assert_eq!(sessions.resolve(&handle, NOW).await, Err(Refused::Invalid));
    // Gone: not asked again.
    assert_eq!(sessions.resolve(&handle, NOW).await, Err(Refused::Invalid));
    assert_eq!(provided.lock().unwrap().refreshes, 0);
}

#[tokio::test]
#[ignore = "requires AMANA_TEST_DATABASE_URL"]
async fn a_session_ends_after_its_lifetime_however_renewed() {
    let (sessions, _) = bench(300).await;
    let (authorize, browser) = sessions.begin(None, web(), NOW).await.unwrap();
    let Back::Web { handle, expires_at, .. } = sessions.finish(browser.as_deref(), back_from(&authorize), NOW).await
    else {
        panic!("signed in");
    };
    assert_eq!(expires_at, NOW + amana_sessions::service::SESSION_TTL);
    assert_eq!(sessions.resolve(&handle, expires_at + 1).await, Err(Refused::Invalid));
}
