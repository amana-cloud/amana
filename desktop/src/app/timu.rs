//! Timu, the chat: the person's conversations in the sidebar, and the
//! messages of the one they open, oldest first, older ones on request.

use std::sync::Arc;

use amana_desktop::core::timu::{Conversation, Message, Page};
use chrono::{DateTime, Local, TimeZone};
use dioxus::prelude::*;

use super::account::off_thread;
use super::chat::{ChatFailure, Opened, Shared};
use super::i18n::{Lang, Texts};

/// Something read from Timu, on its way or there.
#[derive(Clone, PartialEq)]
enum Load<T> {
    Loading,
    Ready(T),
    Failed,
}

/// The messages shown of the conversation open.
#[derive(Clone, PartialEq)]
struct Thread {
    conversation: String,
    messages: Vec<Message>,
    /// Whether older messages may come before them.
    older: bool,
    /// Older ones on their way.
    loading_older: bool,
    /// The older ones did not come: asked again from the oldest shown.
    older_failed: bool,
}

#[component]
pub fn TimuView(chat: Shared, on_session_over: EventHandler<()>) -> Element {
    let chat: Arc<_> = chat.0;
    let t = use_context::<Lang>().texts();
    let mut opened = use_signal(|| Load::<Opened>::Loading);
    let mut selected = use_signal(|| None::<String>);
    let mut thread = use_signal(|| Load::<Thread>::Loading);
    // Which read is the current one: a later one makes the earlier ones' answers stale.
    let mut reading = use_signal(|| 0_u32);

    let open = use_callback({
        let chat = chat.clone();
        move |()| {
            opened.set(Load::Loading);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.open()).await {
                    Ok(it) => opened.set(Load::Ready(it)),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => opened.set(Load::Failed),
                }
            });
        }
    });
    use_hook(move || open.call(()));

    // Reads the newest messages of a conversation, or those before the oldest shown.
    let read = use_callback({
        let chat = chat.clone();
        move |(conversation, older): (String, bool)| {
            let before = match (older, thread()) {
                (true, Load::Ready(shown)) if shown.conversation == conversation => {
                    if shown.loading_older {
                        return;
                    }
                    thread.set(Load::Ready(Thread { loading_older: true, older_failed: false, ..shown.clone() }));
                    shown.messages.first().map(|message| message.id.clone())
                }
                _ => {
                    thread.set(Load::Loading);
                    None
                }
            };
            let mine = reading() + 1;
            reading.set(mine);
            let chat = chat.clone();
            spawn(async move {
                let asked = conversation.clone();
                let page = off_thread(move || chat.messages(&asked, before.as_deref())).await;
                // The session is over for every conversation, whichever is open now.
                if page == Err(ChatFailure::SessionOver) {
                    return on_session_over.call(());
                }
                // Another read came after this one: its answer is the one shown.
                if reading() != mine {
                    return;
                }
                let shown = match thread() {
                    Load::Ready(shown) if older && shown.conversation == conversation => Some(shown),
                    _ => None,
                };
                match (page, shown) {
                    (Ok(Page { messages, older: more }), Some(shown)) => {
                        let mut all = messages;
                        all.extend(shown.messages);
                        thread.set(Load::Ready(Thread { messages: all, older: more, loading_older: false, ..shown }));
                    }
                    (Ok(Page { messages, older: more }), None) => thread.set(Load::Ready(Thread {
                        conversation,
                        messages,
                        older: more,
                        loading_older: false,
                        older_failed: false,
                    })),
                    // What was read stays: the older ones are asked again from there.
                    (Err(_), Some(shown)) => {
                        thread.set(Load::Ready(Thread { loading_older: false, older_failed: true, ..shown }))
                    }
                    (Err(_), None) => thread.set(Load::Failed),
                }
            });
        }
    });

    let choose = use_callback(move |conversation: String| {
        selected.set(Some(conversation.clone()));
        read.call((conversation, false));
    });

    let ready = match opened() {
        Load::Ready(it) => Some(it),
        _ => None,
    };
    let current: Option<Conversation> =
        ready.as_ref().and_then(|it| selected().and_then(|id| it.conversations.iter().find(|c| c.id == id).cloned()));
    let title = match (&ready, &current) {
        (Some(it), Some(conversation)) => conversation.title(&it.me, &it.people),
        _ => t.timu.to_owned(),
    };

    rsx! {
        aside { class: "sidebar",
            h2 { class: "sidebar-title", {t.timu} }
            match opened() {
                Load::Loading => rsx! {
                    p { class: "sidebar-note", role: "status", {t.loading} }
                },
                Load::Failed => rsx! {
                    p { class: "sidebar-note", role: "alert", {t.timu_unavailable} }
                    button {
                        class: "sidebar-retry",
                        "data-action": "retry",
                        onclick: move |_| open.call(()),
                        {t.retry}
                    }
                },
                Load::Ready(it) => rsx! {
                    if it.conversations.is_empty() {
                        p { class: "sidebar-note", {t.no_conversations} }
                    }
                    nav { class: "conversations", "aria-label": t.conversations,
                        for conversation in it.conversations.iter() {
                            button {
                                key: "{conversation.id}",
                                class: "conversation",
                                "data-conversation": "{conversation.id}",
                                "aria-current": if selected().as_deref() == Some(conversation.id.as_str()) { "page" } else { "false" },
                                onclick: {
                                    let id = conversation.id.clone();
                                    move |_| choose.call(id.clone())
                                },
                                {conversation.title(&it.me, &it.people)}
                            }
                        }
                    }
                },
            }
        }
        main { class: "content",
            header { class: "content-header",
                h1 { class: "content-title", {title} }
            }
            // Anchored at the bottom, as a chat is read: its newest messages show first.
            div { class: if selected().is_some() && matches!(thread(), Load::Ready(_)) { "content-body thread" } else { "content-body" },
                div { class: "thread-inner",
                match (selected(), thread(), &ready) {
                    (None, _, _) | (_, _, None) => rsx! {
                        p { class: "content-note", {t.choose_conversation} }
                    },
                    (Some(_), Load::Loading, _) => rsx! {
                        p { class: "content-note", role: "status", {t.loading} }
                    },
                    (Some(conversation), Load::Failed, _) => rsx! {
                        p { class: "content-note", role: "alert", {t.timu_unavailable} }
                        button {
                            class: "content-retry",
                            "data-action": "retry-messages",
                            onclick: move |_| read.call((conversation.clone(), false)),
                            {t.retry}
                        }
                    },
                    (Some(_), Load::Ready(shown), Some(it)) => rsx! {
                        if shown.older_failed {
                            p { class: "content-note", role: "alert", {t.timu_unavailable} }
                        }
                        if shown.older {
                            button {
                                class: "older",
                                "data-action": "older",
                                disabled: shown.loading_older,
                                onclick: {
                                    let conversation = shown.conversation.clone();
                                    move |_| read.call((conversation.clone(), true))
                                },
                                if shown.older_failed { {t.retry} } else { {t.older_messages} }
                            }
                        }
                        if shown.messages.is_empty() {
                            p { class: "content-note", {t.no_messages} }
                        }
                        ol { class: "messages",
                            for message in shown.messages.iter() {
                                li { key: "{message.id}", class: "message", "data-message": "{message.id}",
                                    div { class: "message-meta",
                                        span { class: "message-author", {it.people.name(&message.author_subject).to_owned()} }
                                        span { class: "message-time", {when(t, message.created_at_ms, &Local)} }
                                    }
                                    if !message.body.is_empty() {
                                        p { class: "message-body", {message.body.clone()} }
                                    }
                                    // Named only for now: opening them comes later.
                                    if !message.attachments.is_empty() {
                                        ul { class: "message-attachments", "aria-label": t.attachments,
                                            for attachment in message.attachments.iter() {
                                                li { key: "{attachment.id}", class: "message-attachment", {attachment.name.clone()} }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    },
                }
                }
            }
        }
    }
}

/// When a message was sent, in `zone`: its time on the day it is, its date
/// and time otherwise.
fn when<Z: TimeZone>(t: &Texts, sent_ms: i64, zone: &Z) -> String
where
    Z::Offset: std::fmt::Display,
{
    let Some(sent) = DateTime::from_timestamp_millis(sent_ms) else { return String::new() };
    let sent = sent.with_timezone(zone);
    let now = chrono::Utc::now().with_timezone(zone);
    let format = if sent.date_naive() == now.date_naive() { t.time_format } else { t.date_time_format };
    sent.format(format).to_string()
}

#[cfg(test)]
mod tests {
    use chrono::{FixedOffset, Utc};

    use super::when;
    use crate::app::i18n::Lang;

    #[test]
    fn tells_the_time_today_and_the_date_before() {
        let paris = FixedOffset::east_opt(3600).unwrap();
        let fr = Lang::Fr.texts();
        let now = Utc::now().timestamp_millis();
        let today = when(fr, now, &paris);
        assert_eq!(today.len(), 5, "HH:MM, got {today}");
        // 2026-12-01 08:05 UTC: 09:05 in Paris.
        assert_eq!(when(fr, 1_796_112_300_000, &paris), "01/12/2026 09:05");
        assert_eq!(when(Lang::En.texts(), 1_796_112_300_000, &paris), "Dec 1, 2026, 09:05");
    }
}
