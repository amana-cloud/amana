//! Every emoji, found by its name or its words in the app's language, the
//! organization's own and the person's recent ones first, as the web
//! client's picker offers them.

use amana_desktop::core::emoji::{self, Language, Recent};
use amana_desktop::core::timu::fold;
use dioxus::prelude::*;

use super::i18n::Lang;
use super::markup::{CustomEmojis, EmojiText};

/// An emoji as the picker offers it: what it is, and its name.
#[derive(Clone, PartialEq)]
struct Choice {
    emoji: String,
    label: String,
}

fn language(lang: Lang) -> Language {
    match lang {
        Lang::Fr => Language::French,
        Lang::En => Language::English,
    }
}

#[component]
pub fn EmojiPicker(on_pick: EventHandler<String>) -> Element {
    let lang = use_context::<Lang>();
    let t = lang.texts();
    let language = language(lang);
    // Kept nowhere unless the app says where: tests leave the person's alone.
    let recent = try_use_context::<Recent>().unwrap_or_else(Recent::nowhere);
    let lately = use_hook({
        let recent = recent.clone();
        move || recent.get()
    });
    let mut query = use_signal(String::new);
    let ours: Vec<String> = {
        let mut names: Vec<String> = try_use_context::<CustomEmojis>()
            .map(|CustomEmojis(images)| images.read().keys().cloned().collect())
            .unwrap_or_default();
        names.sort();
        names
    };
    let pick = move |emoji: String| {
        recent.remember(&emoji);
        on_pick.call(emoji);
    };
    let words = query().trim().to_owned();
    let ours: Vec<Choice> = ours
        .into_iter()
        .filter(|name| words.is_empty() || name.contains(&fold(&words)))
        .map(|name| Choice { emoji: format!(":{name}:"), label: format!(":{name}:") })
        .collect();
    let named =
        |emoji: &'static emoji::Emoji| Choice { emoji: emoji.unicode().to_owned(), label: emoji.label().to_owned() };
    rsx! {
        div { class: "emoji-picker",
            input {
                class: "emoji-search",
                "data-field": "emoji-search",
                r#type: "search",
                "aria-label": t.find_emoji,
                placeholder: t.find_emoji,
                value: "{query}",
                oninput: move |event| query.set(event.value()),
            }
            div { class: "emoji-scroll",
                if !words.is_empty() {
                    {
                        let mut found = ours.clone();
                        found.extend(emoji::find(language, &words).into_iter().map(named));
                        if found.is_empty() {
                            rsx! { p { class: "emoji-none", {(t.no_emoji)(&words)} } }
                        } else {
                            rsx! { Grid { choices: found, on_pick: pick.clone() } }
                        }
                    }
                } else {
                    if !ours.is_empty() {
                        section { "aria-label": t.our_emoji,
                            h4 { {t.our_emoji} }
                            Grid { choices: ours.clone(), on_pick: pick.clone() }
                        }
                    }
                    if !lately.is_empty() {
                        section { "aria-label": t.recent_emoji,
                            h4 { {t.recent_emoji} }
                            Grid {
                                choices: lately.iter().map(|emoji| Choice { emoji: emoji.clone(), label: emoji::label(language, emoji) }).collect::<Vec<_>>(),
                                on_pick: pick.clone(),
                            }
                        }
                    }
                    for group in emoji::groups(language) {
                        section { key: "{group.name}", "aria-label": "{group.name}",
                            h4 { {group.name.clone()} }
                            Grid { choices: group.emojis.iter().map(named).collect::<Vec<_>>(), on_pick: pick.clone() }
                        }
                    }
                }
            }
        }
    }
}

#[component]
fn Grid(choices: Vec<Choice>, on_pick: EventHandler<String>) -> Element {
    rsx! {
        div { class: "emoji-grid",
            for choice in choices {
                button {
                    key: "{choice.emoji}",
                    class: "emoji-choice",
                    "data-emoji": "{choice.emoji}",
                    title: "{choice.label}",
                    "aria-label": "{choice.label}",
                    onclick: {
                        let emoji = choice.emoji.clone();
                        move |event: MouseEvent| {
                            // The field keeps the focus.
                            event.prevent_default();
                            on_pick.call(emoji.clone())
                        }
                    },
                    EmojiText { emoji: choice.emoji.clone() }
                }
            }
        }
    }
}
