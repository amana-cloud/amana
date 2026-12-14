//! Signing in, in two steps. The person gives their Amana server's address
//! first, which tells how it signs people in. Then their username and
//! password, which the server checks with their provider, when it takes
//! them; or the provider's page, in the system's browser, when they prefer or
//! the server signs people in there only.

use std::sync::Arc;

use dioxus::prelude::*;

use super::account::{Account, Failure, Found, Signed, off_thread, origin_of};
use super::host;
use super::i18n::Lang;

/// What the person is waiting for, if anything.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Waiting {
    /// The server, to say how it signs people in.
    Server,
    /// The server, checking the password.
    Password,
    /// The person, in the browser.
    Browser,
}

#[component]
pub fn SignIn(
    failure: Option<Failure>,
    /// The address the field starts with.
    server: String,
    on_signed: EventHandler<Signed>,
    /// Going back to the servers the person is signed in to, when adding one.
    on_cancel: Option<EventHandler<()>>,
) -> Element {
    let account = use_context::<Arc<dyn Account>>();
    let t = use_context::<Lang>().texts();
    let mut address = use_signal(move || server);
    // The server found at the address: the second step.
    let mut found = use_signal(|| None::<Found>);
    let mut username = use_signal(String::new);
    let mut password = use_signal(String::new);
    let mut error = use_signal(|| failure);
    let mut waiting = use_signal(|| None::<Waiting>);
    // Which request is the current one: a cancelled one's answer is dropped.
    let mut attempt = use_signal(|| 0_u32);

    // Starts a request, unless one is under way: its number.
    let mut start = move |what: Waiting| -> Option<u32> {
        if waiting().is_some() {
            return None;
        }
        error.set(None);
        waiting.set(Some(what));
        let current = attempt() + 1;
        attempt.set(current);
        Some(current)
    };

    let find = use_callback({
        let account = account.clone();
        move |()| {
            let origin = match origin_of(&address()) {
                Ok(origin) => origin,
                Err(failure) => return error.set(Some(failure)),
            };
            let Some(current) = start(Waiting::Server) else { return };
            let account = account.clone();
            spawn(async move {
                let answer = off_thread(move || account.discover(&origin)).await;
                if attempt() != current {
                    return;
                }
                waiting.set(None);
                match answer {
                    Ok(server) => found.set(Some(server)),
                    Err(failure) => error.set(Some(failure)),
                }
            });
        }
    });

    let sign_in = use_callback({
        let account = account.clone();
        move |way: Waiting| {
            let Some(server) = found() else { return };
            if way == Waiting::Password && (username().trim().is_empty() || password().is_empty()) {
                return;
            }
            let Some(current) = start(way) else { return };
            let account = account.clone();
            let (typed_username, typed_password) = (username().trim().to_owned(), password());
            spawn(async move {
                let signing = account.clone();
                let origin = server.origin.clone();
                let signed = off_thread(move || match way {
                    Waiting::Password => signing.sign_in_with_password(&origin, &typed_username, &typed_password),
                    _ => signing.sign_in(&origin),
                })
                .await;
                if attempt() != current {
                    // Cancelled meanwhile: a sign-in that went through all the same ends at once.
                    if let Ok(signed) = signed {
                        std::thread::spawn(move || signed.sign_out());
                    }
                    return;
                }
                waiting.set(None);
                match signed {
                    Ok(signed) => {
                        let signed = off_thread(move || {
                            account.accept(&signed);
                            signed
                        })
                        .await;
                        on_signed.call(signed);
                    }
                    Err(failure) => {
                        if failure == Failure::WrongCredentials {
                            password.set(String::new());
                        }
                        error.set(Some(failure));
                    }
                }
            });
        }
    });

    let busy = waiting().is_some();
    let status = waiting().map(|what| match what {
        Waiting::Server => t.finding_server,
        Waiting::Password => t.signing_in,
        Waiting::Browser => t.finish_in_browser,
    });
    let browser_label =
        if error().is_some_and(Failure::needs_browser) { t.continue_in_browser } else { t.sign_in_with_browser };

    rsx! {
        main { class: "sign-in",
            div { class: "sign-in-card",
                h1 { class: "sign-in-title", if on_cancel.is_some() { {t.add_instance} } else { {t.your_server} } }
                match found() {
                    None => rsx! {
                        p { class: "sign-in-intro", {t.server_intro} }
                        label { class: "sign-in-label",
                            {t.server_address}
                            input {
                                class: "sign-in-field",
                                "data-field": "server",
                                r#type: "url",
                                placeholder: t.server_example,
                                value: address(),
                                disabled: busy,
                                oninput: move |event| address.set(event.value()),
                                onkeydown: move |event: KeyboardEvent| {
                                    if event.key() == Key::Named(NamedKey::Enter) {
                                        find.call(());
                                    }
                                },
                            }
                        }
                    },
                    Some(server) => rsx! {
                        p { class: "sign-in-intro", "data-field": "found",
                            {host(&server.origin)}
                            " · "
                            button {
                                class: "sign-in-link",
                                "data-action": "change-server",
                                disabled: busy,
                                onclick: move |_| {
                                    found.set(None);
                                    error.set(None);
                                },
                                {t.change_server}
                            }
                        }
                        if server.password {
                            label { class: "sign-in-label",
                                {t.username}
                                input {
                                    class: "sign-in-field",
                                    "data-field": "username",
                                    r#type: "text",
                                    autocomplete: "username",
                                    value: username(),
                                    disabled: busy,
                                    oninput: move |event| username.set(event.value()),
                                    onkeydown: move |event: KeyboardEvent| {
                                        if event.key() == Key::Named(NamedKey::Enter) {
                                            sign_in.call(Waiting::Password);
                                        }
                                    },
                                }
                            }
                            label { class: "sign-in-label",
                                {t.password}
                                input {
                                    class: "sign-in-field",
                                    "data-field": "password",
                                    r#type: "password",
                                    autocomplete: "current-password",
                                    value: password(),
                                    disabled: busy,
                                    oninput: move |event| password.set(event.value()),
                                    onkeydown: move |event: KeyboardEvent| {
                                        if event.key() == Key::Named(NamedKey::Enter) {
                                            sign_in.call(Waiting::Password);
                                        }
                                    },
                                }
                            }
                        } else {
                            p { class: "sign-in-intro", {t.browser_only} }
                        }
                    },
                }
                if let Some(failure) = error() {
                    p { class: "sign-in-error", role: "alert", {failure.message(t)} }
                }
                if let Some(status) = status {
                    p { class: "sign-in-waiting", role: "status", {status} }
                    button {
                        class: "sign-in-button secondary",
                        "data-action": "cancel",
                        onclick: move |_| {
                            attempt += 1;
                            waiting.set(None);
                        },
                        {t.cancel}
                    }
                } else {
                    match found() {
                        None => rsx! {
                            button {
                                class: "sign-in-button",
                                "data-action": "continue",
                                disabled: address().trim().is_empty(),
                                onclick: move |_| find.call(()),
                                {t.continue_}
                            }
                        },
                        Some(server) => rsx! {
                            if server.password {
                                button {
                                    class: "sign-in-button",
                                    "data-action": "sign-in",
                                    disabled: username().trim().is_empty() || password().is_empty(),
                                    onclick: move |_| sign_in.call(Waiting::Password),
                                    {t.sign_in}
                                }
                            }
                            button {
                                class: if server.password { "sign-in-button secondary" } else { "sign-in-button" },
                                "data-action": "sign-in-browser",
                                onclick: move |_| sign_in.call(Waiting::Browser),
                                {browser_label}
                            }
                        },
                    }
                    if let Some(on_cancel) = on_cancel {
                        button {
                            class: "sign-in-link back",
                            "data-action": "back",
                            onclick: move |_| on_cancel.call(()),
                            {t.back_to_instances}
                        }
                    }
                }
            }
        }
    }
}
