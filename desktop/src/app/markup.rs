//! A message's text with its formatting (`core::markup`), drawn as elements,
//! never as HTML: the people it names stand out in its plain pieces, and its
//! links open in the system's browser.

use amana_desktop::core::markup::{Block, Inline, parse};
use amana_desktop::core::timu::{Part, People};
use dioxus::prelude::*;

/// Who reads the text: the person, and the people it may name.
#[derive(Clone, PartialEq)]
struct Readers {
    me: String,
    people: People,
}

#[component]
pub fn Body(body: String, me: String, people: People) -> Element {
    let blocks = parse(&body);
    let readers = Readers { me, people };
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
                // The organization's emojis, as their names until the app reads them.
                Inline::Custom(name) => rsx! { ":{name}:" },
            }
        }
    }
}

/// A plain piece of a message, the people it names standing out.
#[component]
fn Mentions(text: String, readers: Readers) -> Element {
    let Readers { me, people } = &readers;
    let parts = people.split_mentions(&text);
    rsx! {
        for part in parts {
            match part {
                Part::Text(text) => rsx! { "{text}" },
                Part::Mention { subject, text } => rsx! {
                    span {
                        class: if subject == *me { "mention mention-me" } else { "mention" },
                        title: people.name(&subject).to_owned(),
                        "{text}"
                    }
                },
            }
        }
    }
}
