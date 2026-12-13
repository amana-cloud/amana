//! A message's text with its formatting (`core::markup`), drawn as elements,
//! never as HTML: the people it names stand out in its plain pieces, its
//! links open in the system's browser, and the organization's own emojis
//! show as their images.

use std::collections::HashMap;

use amana_desktop::core::markup::{Block, Inline, parse};
use amana_desktop::core::timu::{AROUND, Conversation, EVERYONE, Part, People};

use super::i18n::Lang;
use dioxus::prelude::*;

/// The organization's own emojis: each name with its image, once read, as a
/// `data:` address. Given by the Timu screen to what it shows.
#[derive(Clone, Copy, PartialEq)]
pub struct CustomEmojis(pub Signal<HashMap<String, String>>);

/// An emoji as text shows it: Unicode's as it is, the organization's
/// `:name:` as its image, or as its name while there is none.
#[component]
pub fn EmojiText(emoji: String) -> Element {
    let image = try_use_context::<CustomEmojis>().and_then(|CustomEmojis(images)| {
        let name = emoji.strip_prefix(':')?.strip_suffix(':')?;
        images.read().get(name).cloned()
    });
    match image {
        Some(src) => rsx! {
            img { class: "custom-emoji", src, alt: "{emoji}", title: "{emoji}" }
        },
        None => rsx! { "{emoji}" },
    }
}

/// Who reads the text: the person, and the people it may name.
#[derive(Clone, PartialEq)]
struct Readers {
    conversation: Conversation,
    me: String,
    people: People,
}

#[component]
pub fn Body(body: String, conversation: Conversation, me: String, people: People) -> Element {
    let blocks = parse(&body);
    let readers = Readers { conversation, me, people };
    rsx! {
        div { class: "message-body",
            Blocks { blocks, readers }
        }
    }
}

#[component]
fn Blocks(blocks: Vec<Block>, readers: Readers) -> Element {
    rsx! {
        for block in blocks {
            match block {
                Block::Paragraph(lines) => rsx! {
                    p {
                        for (i, line) in lines.into_iter().enumerate() {
                            if i > 0 {
                                br {}
                            }
                            Inlines { items: line, readers: readers.clone() }
                        }
                    }
                },
                Block::Code(text) => rsx! {
                    pre { class: "code-block", code { {text} } }
                },
                Block::Quote(blocks) => rsx! {
                    blockquote { class: "blockquote",
                        Blocks { blocks, readers: readers.clone() }
                    }
                },
                Block::List { ordered: true, start, items } => rsx! {
                    ol { class: "list list-ordered", start: "{start}",
                        for item in items {
                            li { Inlines { items: item, readers: readers.clone() } }
                        }
                    }
                },
                Block::List { items, .. } => rsx! {
                    ul { class: "list",
                        for item in items {
                            li { Inlines { items: item, readers: readers.clone() } }
                        }
                    }
                },
            }
        }
    }
}

#[component]
fn Inlines(items: Vec<Inline>, readers: Readers) -> Element {
    rsx! {
        for item in items {
            match item {
                Inline::Text(text) => rsx! { Mentions { text, readers: readers.clone() } },
                Inline::Bold(children) => rsx! { strong { Inlines { items: children, readers: readers.clone() } } },
                Inline::Italic(children) => rsx! { em { Inlines { items: children, readers: readers.clone() } } },
                Inline::Strike(children) => rsx! { s { Inlines { items: children, readers: readers.clone() } } },
                Inline::Code(text) => rsx! { code { class: "code", {text} } },
                Inline::Link { text, href } => rsx! {
                    a {
                        class: "link",
                        href: "{href}",
                        title: "{href}",
                        onclick: move |event: MouseEvent| {
                            // Never followed in the app: the system's browser opens it.
                            event.prevent_default();
                            if let Err(error) = webbrowser::open(&href) {
                                log::warn!("opening {href}: {error}");
                            }
                        },
                        {text}
                    }
                },
                Inline::Custom(name) => rsx! { EmojiText { emoji: format!(":{name}:") } },
            }
        }
    }
}

/// A plain piece of a message, whom and what it names standing out.
#[component]
fn Mentions(text: String, readers: Readers) -> Element {
    let t = use_context::<Lang>().texts();
    let named = |subject: &str, people: &People| -> String {
        match subject {
            EVERYONE => t.everyone.to_owned(),
            AROUND => t.around.to_owned(),
            group if group.starts_with("group:") => {
                let id = &group["group:".len()..];
                people.group_name(id).map_or_else(|| id.to_owned(), |name| (t.group)(name))
            }
            person => people.name(person).to_owned(),
        }
    };
    let Readers { conversation, me, people } = &readers;
    let parts = people.split_mentions(&text, conversation);
    rsx! {
        for part in parts {
            match part {
                Part::Text(text) => rsx! { "{text}" },
                Part::Mention { subject, text } => rsx! {
                    span {
                        class: if subject == *me { "mention mention-me" } else { "mention" },
                        title: named(&subject, people),
                        "{text}"
                    }
                },
            }
        }
    }
}
