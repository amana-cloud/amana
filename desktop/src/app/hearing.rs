//! How the person hears a conversation, as the web client offers it from the
//! conversation's header: every message, mentions and replies, or nothing;
//! and muted, kept out of the way in the list.

use amana_desktop::core::timu::{Conversation, Notify};
use dioxus::prelude::*;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::dialog::Dialog;
use super::i18n::Lang;

/// The conversation's level and mute, saved: `on_saved` takes the
/// conversation as the person hears it now.
#[component]
pub fn Hearing(
    chat: Shared,
    conversation: Conversation,
    /// The conversation's name, as the list shows it.
    title: String,
    on_saved: EventHandler<Conversation>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let own = conversation.own_level();
    let mut level = use_signal(|| conversation.level());
    let mut muted = use_signal(|| conversation.muted);
    let mut busy = use_signal(|| false);
    let mut failed = use_signal(|| false);
    let save = {
        let chat = chat.0.clone();
        let conversation = conversation.clone();
        move |_| {
            busy.set(true);
            failed.set(false);
            let (chat, asked, level, muted) = (chat.clone(), conversation.clone(), level(), muted());
            spawn(async move {
                let mut heard = asked.clone();
                match off_thread(move || chat.set_preferences(&asked, level, muted)).await {
                    Ok(()) => {
                        heard.notify = (level != heard.own_level()).then_some(level);
                        heard.muted = muted;
                        on_saved.call(heard);
                    }
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        busy.set(false);
                        failed.set(true);
                    }
                }
            });
        }
    };
    let heading = (t.notify_for)(&title);
    rsx! {
        Dialog { title: heading.clone(), class: "hearing", on_close,
            div { class: "dialog-body",
                div { class: "choices stacked", role: "radiogroup", "aria-label": "{heading}",
                    for (value, label, hint) in [
                        (Notify::All, t.notify_all, t.notify_all_hint),
                        (Notify::Mentions, t.notify_mentions, t.notify_mentions_hint),
                        (Notify::None, t.notify_none, t.notify_none_hint),
                    ] {
                        button {
                            key: "{label}",
                            class: "choice",
                            role: "radio",
                            "data-level": "{value:?}",
                            "aria-checked": if level() == value { "true" } else { "false" },
                            onclick: move |_| level.set(value),
                            span { class: "choice-title",
                                strong { {label} }
                                if value == own {
                                    span { class: "choice-default", "· {t.notify_default}" }
                                }
                            }
                            span { class: "choice-hint", {hint} }
                        }
                    }
                }
                button {
                    class: "toggle",
                    role: "switch",
                    "data-action": "mute",
                    "aria-checked": if muted() { "true" } else { "false" },
                    onclick: move |_| muted.set(!muted()),
                    span { class: "toggle-mark" }
                    span { class: "dialog-row-text",
                        strong { {t.mute} }
                        small { {t.mute_hint} }
                    }
                }
                if failed() {
                    p { class: "dialog-error", role: "alert", {t.channel_failed} }
                }
            }
            footer { class: "dialog-footer",
                span { class: "grow" }
                button { class: "small-button", "data-action": "cancel", onclick: move |_| on_close.call(()), {t.cancel} }
                button { class: "small-button primary", "data-action": "save-hearing", disabled: busy(), onclick: save, {t.save} }
            }
        }
    }
}
