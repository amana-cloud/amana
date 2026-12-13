//! Writing to a conversation, as in the web client: Enter sends, Shift +
//! Enter goes to a new line; @ suggests the members to mention, and the tools
//! under the field add an emoji. Blitz gives no caret position to the app:
//! a mention is completed, and an emoji added, at the end of the text.

use amana_desktop::core::timu::{MAX_BODY, fold, mention_at_end};
use dioxus::html::{Modifiers, NamedKey};
use dioxus::prelude::*;

use super::avatar::Avatar;
use super::i18n::Lang;
use super::icons::{Icon, Svg};

/// The most lines the field grows to before it scrolls.
const MAX_ROWS: usize = 8;
/// The most members suggested at once.
const MAX_SUGGESTIONS: usize = 6;
/// The emojis the menu offers, as the web client's.
const EMOJIS: [&str; 8] = ["🙂", "👍", "❤️", "🎉", "👋", "🙌", "💡", "✅"];

/// Someone the text can name after an @.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mentionable {
    pub name: String,
    pub username: String,
}

/// The message being answered, quoted over the field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Quoted {
    pub id: String,
    pub author: String,
    /// The start of its text; empty when it carried files alone.
    pub excerpt: String,
}

/// Whether `body` can be sent: some words, within Timu's limit.
pub fn sendable(body: &str) -> bool {
    !body.trim().is_empty() && body.len() <= MAX_BODY
}

/// How many lines the field shows for `body`: as many as it has, within bounds.
fn rows(body: &str) -> usize {
    body.split('\n').count().clamp(1, MAX_ROWS)
}

/// The members whose name or username has the letters typed after the @,
/// case and accents ignored.
pub fn suggestions(members: &[Mentionable], query: &str) -> Vec<Mentionable> {
    let query = fold(query);
    members
        .iter()
        .filter(|member| fold(&format!("{} {}", member.name, member.username)).contains(&query))
        .take(MAX_SUGGESTIONS)
        .cloned()
        .collect()
}

/// `draft` with the mention being typed at its end completed with `member`.
fn complete(draft: &str, member: &Mentionable) -> String {
    match mention_at_end(draft) {
        Some((at, _)) => format!("{}@{} ", &draft[..at], member.username),
        None => draft.to_owned(),
    }
}

/// The field, its tools and its send button. `draft` is what is written and
/// `quote` the message answered; the parent keeps both, per conversation.
#[component]
pub fn Composer(
    draft: String,
    placeholder: String,
    /// The members the text can mention: the person left out.
    members: Vec<Mentionable>,
    quote: Option<Quoted>,
    on_input: EventHandler<String>,
    on_send: EventHandler<String>,
    on_cancel_quote: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let picked = use_signal(|| 0_usize);
    // Escape closes the suggestions until the text changes.
    let dismissed = use_signal(|| None::<String>);
    let mut emojis_open = use_signal(|| false);

    let ready = sendable(&draft);
    let too_long = draft.len() > MAX_BODY;
    let candidates = match mention_at_end(&draft) {
        Some(_) if dismissed().as_deref() == Some(draft.as_str()) => Vec::new(),
        Some((_, query)) => suggestions(&members, query),
        None => Vec::new(),
    };
    let current = picked().min(candidates.len().saturating_sub(1));

    let send = {
        let draft = draft.clone();
        move || {
            if sendable(&draft) {
                on_send.call(draft.clone());
            }
        }
    };
    let choose = {
        let draft = draft.clone();
        move |member: &Mentionable| {
            let mut picked = picked;
            on_input.call(complete(&draft, member));
            picked.set(0);
        }
    };
    let on_keydown = {
        let (send, choose, candidates, draft) = (send.clone(), choose.clone(), candidates.clone(), draft.clone());
        move |event: KeyboardEvent| {
            let (mut picked, mut dismissed) = (picked, dismissed);
            let key = event.key();
            if !candidates.is_empty() {
                let count = candidates.len();
                match key {
                    Key::Named(NamedKey::ArrowDown) => {
                        event.prevent_default();
                        return picked.set((current + 1) % count);
                    }
                    Key::Named(NamedKey::ArrowUp) => {
                        event.prevent_default();
                        return picked.set((current + count - 1) % count);
                    }
                    Key::Named(NamedKey::Enter | NamedKey::Tab) if !event.is_composing() => {
                        event.prevent_default();
                        return choose(&candidates[current]);
                    }
                    Key::Named(NamedKey::Escape) => {
                        event.prevent_default();
                        return dismissed.set(Some(draft.clone()));
                    }
                    _ => {}
                }
            }
            if key == Key::Named(NamedKey::Enter)
                && !event.modifiers().contains(Modifiers::SHIFT)
                && !event.is_composing()
            {
                // Enter sends; the new line is Shift + Enter's.
                event.prevent_default();
                send();
            }
        }
    };

    rsx! {
        div { class: "compose",
            if too_long {
                p { class: "compose-error", role: "alert", {t.message_too_long} }
            }
            div { class: "compose-box",
                if !candidates.is_empty() {
                    div { class: "mentions", role: "listbox", "aria-label": t.mention_someone,
                        for (index, member) in candidates.iter().enumerate() {
                            div {
                                key: "{member.username}",
                                class: "mention-option",
                                role: "option",
                                "data-username": "{member.username}",
                                "aria-selected": if index == current { "true" } else { "false" },
                                onclick: {
                                    let (choose, member) = (choose.clone(), member.clone());
                                    move |event: MouseEvent| {
                                        // Keeps the focus in the field, which Blitz's click would
                                        // take away: the typing goes on.
                                        event.prevent_default();
                                        choose(&member)
                                    }
                                },
                                Avatar { name: member.name.clone(), seed: member.username.clone(), size: 24 }
                                strong { {member.name.clone()} }
                                small { "@{member.username}" }
                            }
                        }
                    }
                }
                if let Some(quote) = &quote {
                    div { class: "compose-quote",
                        blockquote { class: "quote",
                            strong { {(t.in_reply_to)(&quote.author)} }
                            span { class: "quote-excerpt",
                                if quote.excerpt.is_empty() { {t.attachments} } else { {quote.excerpt.clone()} }
                            }
                        }
                        button {
                            class: "tool",
                            "data-action": "cancel-reply",
                            title: t.cancel_reply,
                            "aria-label": t.cancel_reply,
                            onclick: move |_| on_cancel_quote.call(()),
                            Svg { icon: Icon::X }
                        }
                    }
                }
                textarea {
                    class: "compose-input",
                    "data-field": "message",
                    "aria-label": t.write,
                    placeholder: "{placeholder}",
                    rows: "{rows(&draft)}",
                    value: "{draft}",
                    oninput: move |event| on_input.call(event.value()),
                    onkeydown: on_keydown,
                }
                div { class: "compose-tools",
                    div { class: "compose-tools-start",
                        button {
                            class: "tool",
                            "data-action": "emoji",
                            title: t.emoji,
                            "aria-label": t.emoji,
                            "aria-expanded": if emojis_open() { "true" } else { "false" },
                            onclick: move |event| {
                                event.prevent_default();
                                emojis_open.set(!emojis_open())
                            },
                            Svg { icon: Icon::Smile }
                        }
                        if emojis_open() {
                            div { class: "emoji-menu", role: "group", "aria-label": t.emoji,
                                for emoji in EMOJIS {
                                    button {
                                        key: "{emoji}",
                                        class: "emoji-choice",
                                        "data-emoji": emoji,
                                        onclick: {
                                            let draft = draft.clone();
                                            move |event: MouseEvent| {
                                                event.prevent_default();
                                                on_input.call(format!("{draft}{emoji}"));
                                                emojis_open.set(false);
                                            }
                                        },
                                        {emoji}
                                    }
                                }
                            }
                        }
                    }
                    button {
                        class: "compose-send",
                        "data-action": "send",
                        "aria-label": t.send,
                        disabled: !ready,
                        onclick: move |_| send(),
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
    use super::{MAX_BODY, Mentionable, complete, rows, sendable, suggestions};

    fn member(name: &str, username: &str) -> Mentionable {
        Mentionable { name: name.into(), username: username.into() }
    }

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

    #[test]
    fn suggests_members_by_name_or_username() {
        let members = [member("Hugo Bernard", "hugo"), member("Inès Morel", "ines"), member("Camille Laurent", "cl")];
        let names = |query| suggestions(&members, query).into_iter().map(|m| m.username).collect::<Vec<_>>();
        assert_eq!(names(""), ["hugo", "ines", "cl"]);
        assert_eq!(names("INÈ"), ["ines"]);
        assert_eq!(names("laur"), ["cl"]);
        assert!(names("zoé").is_empty());
    }

    #[test]
    fn completes_the_mention_at_the_end() {
        assert_eq!(complete("Tu vois @hu", &member("Hugo Bernard", "hugo")), "Tu vois @hugo ");
        assert_eq!(complete("@", &member("Hugo Bernard", "hugo")), "@hugo ");
    }
}
