//! Searching Timu, as the web client does: colleagues by name, to write to,
//! and messages by their text, to open where they are.

use std::time::Duration;

use amana_desktop::core::timu::{Conversation, MAX_SEARCH, People, SearchHit, fold};
use chrono::{Local, TimeZone};
use dioxus::prelude::*;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::dialog::Dialog;
use super::i18n::Lang;
use super::icons::{Icon, Svg};

/// How long the person stops typing before the messages are searched.
const SETTLE: Duration = Duration::from_millis(220);
/// How many colleagues show at first, and how many more each time.
const PEOPLE: usize = 6;
const MORE_PEOPLE: usize = 10;

/// What a search found for what was typed: none while it searches.
#[derive(Clone, PartialEq)]
struct Found {
    query: String,
    hits: Option<Result<Vec<SearchHit>, ()>>,
}

#[component]
pub fn SearchDialog(
    chat: Shared,
    me: String,
    people: People,
    conversations: Vec<Conversation>,
    on_person: EventHandler<String>,
    on_hit: EventHandler<SearchHit>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let mut text = use_signal(String::new);
    let mut shown_people = use_signal(|| PEOPLE);
    let mut found = use_signal(|| None::<Found>);
    let mut typed = use_signal(|| 0_u64);
    let term = text().trim().to_owned();

    let on_input = {
        let chat = chat.0.clone();
        move |event: FormEvent| {
            let value: String = event.value().chars().take(MAX_SEARCH).collect();
            text.set(value.clone());
            shown_people.set(PEOPLE);
            let query = value.trim().to_owned();
            let mark = typed() + 1;
            typed.set(mark);
            if query.is_empty() {
                return found.set(None);
            }
            found.set(Some(Found { query: query.clone(), hits: None }));
            let chat = chat.clone();
            spawn(async move {
                off_thread(|| std::thread::sleep(SETTLE)).await;
                // Typed on since: that search goes instead.
                if typed() != mark {
                    return;
                }
                let asked = query.clone();
                let hits = off_thread(move || chat.search(&asked)).await;
                if typed() != mark {
                    return;
                }
                match hits {
                    Ok(hits) => found.set(Some(Found { query, hits: Some(Ok(hits)) })),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => found.set(Some(Found { query, hits: Some(Err(())) })),
                }
            });
        }
    };

    let words = fold(term.trim_start_matches('@'));
    let matching: Vec<(String, String, String)> = people
        .colleagues(&me)
        .into_iter()
        .map(|(subject, person)| {
            let username = person.email.split('@').next().unwrap_or_default().to_owned();
            (subject, person.name, username)
        })
        .filter(|(_, name, username)| fold(&format!("{name} {username}")).contains(&words))
        .collect();
    let hits: Vec<SearchHit> = match found() {
        Some(Found { query, hits: Some(Ok(hits)) }) if query == term => hits,
        _ => vec![],
    };
    // Enter opens the first result: a colleague, or else a message.
    let first_person = matching.first().map(|(subject, ..)| subject.clone());
    let first_hit = hits.first().cloned();
    let title = |hit: &SearchHit| -> String {
        let Some(found_in) = &hit.conversation else { return String::new() };
        match conversations.iter().find(|c| c.id == found_in.id) {
            Some(listed) => listed.title(&me, &people),
            None => found_in.name.clone().unwrap_or_else(|| {
                found_in.members.iter().filter(|m| **m != me).map(|m| people.name(m)).collect::<Vec<_>>().join(", ")
            }),
        }
    };

    rsx! {
        Dialog { title: t.global_search, class: "search-dialog", on_close,
            div { class: "dialog-body",
                div { class: "dialog-search",
                    Svg { icon: Icon::Search }
                    input {
                        "data-field": "search",
                        "aria-label": t.search_hint,
                        placeholder: t.search_hint,
                        value: "{text}",
                        oninput: on_input,
                        onkeydown: move |event: KeyboardEvent| {
                            if event.key() != Key::Named(NamedKey::Enter) || event.is_composing() {
                                return;
                            }
                            event.prevent_default();
                            if let Some(subject) = &first_person {
                                on_person.call(subject.clone());
                            } else if let Some(hit) = &first_hit {
                                on_hit.call(hit.clone());
                            }
                        },
                    }
                }
                section { class: "search-section", "aria-label": t.colleagues,
                    h3 { class: "search-heading", {t.colleagues} }
                    for (subject, name, username) in matching.iter().take(shown_people()).cloned() {
                        button {
                            key: "{subject}",
                            class: "dialog-row search-result",
                            "data-person": "{subject}",
                            onclick: move |_| on_person.call(subject.clone()),
                            span { class: "dialog-row-text",
                                strong { {name} }
                                small { "@{username}" }
                            }
                        }
                    }
                    if matching.len() > shown_people() {
                        button {
                            class: "link-button",
                            "data-action": "more-people",
                            onclick: move |_| shown_people.set(shown_people() + MORE_PEOPLE),
                            {t.more_people}
                        }
                    }
                    if !term.is_empty() && matching.is_empty() {
                        p { class: "dialog-note", {(t.no_results)(&term)} }
                    }
                }
                if !term.is_empty() {
                    section { class: "search-section", "aria-label": t.search_messages,
                        h3 { class: "search-heading", {t.search_messages} }
                        match found() {
                            Some(Found { query, hits: Some(Err(())) }) if query == term => rsx! {
                                p { class: "dialog-error", role: "alert", {t.timu_unavailable} }
                            },
                            Some(Found { query, hits: Some(Ok(_)) }) if query == term => rsx! {
                                if hits.is_empty() {
                                    p { class: "dialog-note", {(t.no_results)(&term)} }
                                }
                                for hit in hits.iter().cloned() {
                                    button {
                                        key: "{hit.id}",
                                        class: "dialog-row search-result hit",
                                        "data-hit": "{hit.id}",
                                        onclick: {
                                            let hit = hit.clone();
                                            move |_| on_hit.call(hit.clone())
                                        },
                                        span { class: "dialog-row-text",
                                            strong { {title(&hit)} }
                                            small {
                                                {people.name(&hit.author_subject).to_owned()}
                                                " · "
                                                {Local.timestamp_millis_opt(hit.created_at_ms).single().map(|at| at.format(t.date_time_format).to_string()).unwrap_or_default()}
                                            }
                                            Snippet { snippet: hit.snippet.clone(), term: term.clone() }
                                        }
                                    }
                                }
                            },
                            _ => rsx! { p { class: "dialog-note", role: "status", {t.searching} } },
                        }
                    }
                }
            }
        }
    }
}

/// The text around what was found, what was found marked, case ignored.
#[component]
fn Snippet(snippet: String, term: String) -> Element {
    let lower = snippet.to_lowercase();
    let at = (!term.is_empty()).then(|| lower.find(&term.to_lowercase())).flatten();
    // Lowercasing may change lengths: marked only where the text lines up.
    match at.filter(|at| snippet.is_char_boundary(*at) && snippet.is_char_boundary(at + term.len())) {
        Some(at) => rsx! {
            span { class: "snippet",
                {snippet[..at].to_owned()}
                mark { {snippet[at..at + term.len()].to_owned()} }
                {snippet[at + term.len()..].to_owned()}
            }
        },
        None => rsx! { span { class: "snippet", {snippet} } },
    }
}
