//! Encrypting a conversation, as the web client offers it from the conversation's header: who
//! will not read the new messages told first, then the conversation encrypted for good.

use std::collections::BTreeMap;

use amana_desktop::core::sealing::Readiness;
use amana_desktop::core::timu::{Conversation, People};
use dioxus::prelude::*;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::dialog::Dialog;
use super::i18n::{Lang, Texts};

/// Who will read the new messages, as far as is known.
#[derive(Clone, Debug, PartialEq)]
enum Members {
    Checking,
    Known(BTreeMap<String, Readiness>),
    Unknown,
}

/// What a member who will not read the new messages lacks, said with their name.
fn lacks(t: &Texts, name: &str, readiness: Readiness) -> Option<String> {
    match readiness {
        Readiness::Ready => None,
        Readiness::NoIdentity => Some((t.no_identity)(name)),
        Readiness::NoVerifiedDevice => Some((t.no_verified_device)(name)),
    }
}

/// Encrypts the conversation once the person confirms: `on_encrypted` takes it as it is now.
#[component]
pub fn EncryptConversation(
    chat: Shared,
    conversation: Conversation,
    people: People,
    on_encrypted: EventHandler<Conversation>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let mut members = use_signal(|| Members::Checking);
    let mut busy = use_signal(|| false);
    let mut failed = use_signal(|| false);
    use_hook({
        let (chat, asked) = (chat.0.clone(), conversation.members.clone());
        move || {
            spawn(async move {
                members.set(match off_thread(move || chat.readiness(&asked)).await {
                    Ok(found) => Members::Known(found),
                    Err(_) => Members::Unknown,
                });
            });
        }
    });
    let encrypt = {
        let (chat, id) = (chat.0.clone(), conversation.id.clone());
        move |_| {
            busy.set(true);
            failed.set(false);
            let (chat, id) = (chat.clone(), id.clone());
            spawn(async move {
                match off_thread(move || chat.encrypt_conversation(&id)).await {
                    Ok(encrypted) => on_encrypted.call(encrypted),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        busy.set(false);
                        failed.set(true);
                    }
                }
            });
        }
    };
    let missing: Vec<String> = match &*members.read() {
        Members::Known(found) => {
            found.iter().filter_map(|(subject, readiness)| lacks(t, people.name(subject), *readiness)).collect()
        }
        _ => Vec::new(),
    };
    rsx! {
        Dialog { title: t.encrypt, class: "encrypt", on_close,
            div { class: "dialog-body",
                p { class: "dialog-note", {t.encrypt_explained} }
                match &*members.read() {
                    Members::Checking => rsx! { p { class: "dialog-note", role: "status", {t.checking_members} } },
                    Members::Unknown => rsx! { p { class: "dialog-note", role: "status", {t.readiness_unknown} } },
                    Members::Known(_) if missing.is_empty() => rsx! {
                        p { class: "dialog-note", role: "status", "data-readiness": "all", {t.all_can_read} }
                    },
                    Members::Known(_) => rsx! {
                        div { class: "cannot-read", role: "status", "data-readiness": "missing",
                            p { {t.cannot_read} }
                            ul {
                                for line in missing.iter() {
                                    li { key: "{line}", {line.clone()} }
                                }
                            }
                        }
                    },
                }
                if failed() {
                    p { class: "dialog-error", role: "alert", {t.encrypt_failed} }
                }
            }
            footer { class: "dialog-footer",
                span { class: "grow" }
                button { class: "small-button", "data-action": "cancel", onclick: move |_| on_close.call(()), {t.cancel} }
                button {
                    class: "small-button primary",
                    "data-action": "confirm-encrypt",
                    disabled: busy() || members() == Members::Checking,
                    onclick: encrypt,
                    {t.encrypt_confirm}
                }
            }
        }
    }
}
