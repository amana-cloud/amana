//! Writing to a conversation, as in the web client: Enter sends, Shift +
//! Enter goes to a new line.

use amana_desktop::core::timu::MAX_BODY;
use dioxus::html::{Modifiers, NamedKey};
use dioxus::prelude::*;

use super::i18n::Lang;
use super::icons::{Icon, Svg};

/// The most lines the field grows to before it scrolls.
const MAX_ROWS: usize = 8;

/// Whether `body` can be sent: some words, within Timu's limit.
pub fn sendable(body: &str) -> bool {
    !body.trim().is_empty() && body.len() <= MAX_BODY
}

/// How many lines the field shows for `body`: as many as it has, within bounds.
fn rows(body: &str) -> usize {
    body.split('\n').count().clamp(1, MAX_ROWS)
}

/// The field and its send button. `draft` is what is written; the parent
/// keeps it, one per conversation.
#[component]
pub fn Composer(
    draft: String,
    placeholder: String,
    on_input: EventHandler<String>,
    on_send: EventHandler<String>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let ready = sendable(&draft);
    let too_long = draft.len() > MAX_BODY;
    let send = {
        let draft = draft.clone();
        move || {
            if sendable(&draft) {
                on_send.call(draft.clone());
            }
        }
    };
    let send_on_enter = send.clone();
    let send_on_click = send;
    rsx! {
        div { class: "compose",
            if too_long {
                p { class: "compose-error", role: "alert", {t.message_too_long} }
            }
            div { class: "compose-box",
                textarea {
                    class: "compose-input",
                    "data-field": "message",
                    "aria-label": t.write,
                    placeholder: "{placeholder}",
                    rows: "{rows(&draft)}",
                    value: "{draft}",
                    oninput: move |event| on_input.call(event.value()),
                    onkeydown: move |event| {
                        if event.key() == Key::Named(NamedKey::Enter)
                            && !event.modifiers().contains(Modifiers::SHIFT)
                            && !event.is_composing()
                        {
                            // Enter sends; the new line is Shift + Enter's.
                            event.prevent_default();
                            send_on_enter();
                        }
                    },
                }
                div { class: "compose-tools",
                    button {
                        class: "compose-send",
                        "data-action": "send",
                        "aria-label": t.send,
                        disabled: !ready,
                        onclick: move |_| send_on_click(),
                        Svg { icon: Icon::Send }
                        span { {t.send} }
                    }
                }
            }
            p { class: "compose-keyboard", {t.keyboard} }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_BODY, rows, sendable};

    #[test]
    fn sends_words_within_timus_limit() {
        assert!(sendable("Bonjour"));
        assert!(!sendable(""));
        assert!(!sendable(" \n\t "));
        assert!(sendable(&"a".repeat(MAX_BODY)));
        assert!(!sendable(&"a".repeat(MAX_BODY + 1)));
    }

    #[test]
    fn grows_with_its_lines_up_to_eight() {
        assert_eq!(rows(""), 1);
        assert_eq!(rows("un\ndeux\ntrois"), 3);
        assert_eq!(rows(&"\n".repeat(20)), 8);
    }
}
