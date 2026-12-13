//! Timu, the chat: the person's conversations in the sidebar, channels then
//! direct messages, and the messages of the one they open, oldest first,
//! older ones on request.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use amana_desktop::core::timu::{Conversation, MAX_FILES, Message, NewMessage, Page, People, Visibility};
use dioxus::prelude::*;

use super::account::off_thread;
use super::avatar::{Avatar, Badge, Group, channel_icon};
use super::chat::{ChatFailure, Opened, Shared, UploadFailure, file_name};
use super::composer::{Composer, FileState, Mentionable, PendingFile, Quoted};
use super::files::Picker;
use super::i18n::{Lang, Texts};
use super::icons::Svg;
use super::thread::Messages;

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

/// A message on its way to Timu, or that did not go.
#[derive(Clone, PartialEq)]
struct Outgoing {
    key: u32,
    conversation: String,
    message: NewMessage,
    /// The message it answers, as quoted over the field.
    quote: Option<Quoted>,
    /// The files it carries.
    files: Vec<PendingFile>,
    failed: bool,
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
    // What is written in each conversation, not sent yet.
    let mut drafts = use_signal(HashMap::<String, String>::new);
    // The message answered in each conversation, quoted over its field.
    let mut quotes = use_signal(HashMap::<String, Quoted>::new);
    let mut outgoing = use_signal(Vec::<Outgoing>::new);
    let mut next_key = use_signal(|| 0_u32);
    // The files attached in each conversation, and those where more were refused.
    let mut attached = use_signal(HashMap::<String, Vec<PendingFile>>::new);
    let mut too_many = use_signal(HashSet::<String>::new);
    let picker = use_context::<Arc<dyn Picker>>();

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

    // Sends a message: shown on its way at once, the draft emptied, then put in
    // the thread as Timu kept it; one that did not go waits to be taken back.
    let send = use_callback({
        let chat = chat.clone();
        move |(conversation, message): (String, NewMessage)| {
            let key = next_key();
            next_key.set(key + 1);
            let quote = quotes.write().remove(&conversation);
            let files = attached.write().remove(&conversation).unwrap_or_default();
            too_many.write().remove(&conversation);
            outgoing.write().push(Outgoing {
                key,
                conversation: conversation.clone(),
                message: message.clone(),
                quote,
                files: files.into_iter().filter(|file| matches!(file.state, FileState::Ready(_))).collect(),
                failed: false,
            });
            drafts.write().remove(&conversation);
            let chat = chat.clone();
            spawn(async move {
                let asked = conversation.clone();
                match off_thread(move || chat.send(&asked, &message)).await {
                    Ok(message) => {
                        outgoing.write().retain(|it| it.key != key);
                        if let Load::Ready(shown) = &mut *thread.write()
                            && shown.conversation == conversation
                            && !shown.messages.iter().any(|it| it.id == message.id)
                        {
                            shown.messages.push(message);
                        }
                    }
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        if let Some(it) = outgoing.write().iter_mut().find(|it| it.key == key) {
                            it.failed = true;
                        }
                    }
                }
            });
        }
    });

    // Puts a message that did not go back in its conversation's empty field.
    let restore = use_callback(move |key: u32| {
        let Some(failed) = outgoing().into_iter().find(|it| it.key == key) else { return };
        let mut drafts = drafts.write();
        let draft = drafts.entry(failed.conversation.clone()).or_default();
        if draft.trim().is_empty() {
            *draft = failed.message.body;
            if let Some(quote) = failed.quote {
                quotes.write().insert(failed.conversation.clone(), quote);
            }
            if !failed.files.is_empty() {
                attached.write().entry(failed.conversation).or_default().extend(failed.files);
            }
            outgoing.write().retain(|it| it.key != key);
        }
    });

    // Sends each file as soon as it is attached, at most ten per message.
    let attach = use_callback({
        let chat = chat.clone();
        move |(conversation, paths): (String, Vec<PathBuf>)| {
            let room = MAX_FILES.saturating_sub(attached().get(&conversation).map_or(0, Vec::len));
            if paths.len() > room {
                too_many.write().insert(conversation.clone());
            }
            for path in paths.into_iter().take(room) {
                let key = next_key();
                next_key.set(key + 1);
                let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
                let file = PendingFile { key, name: file_name(&path), size, state: FileState::Uploading };
                attached.write().entry(conversation.clone()).or_default().push(file);
                let (chat, conversation) = (chat.clone(), conversation.clone());
                spawn(async move {
                    let asked = conversation.clone();
                    let result = off_thread(move || chat.upload(&asked, &path)).await;
                    if result == Err(UploadFailure::SessionOver) {
                        return on_session_over.call(());
                    }
                    // A file removed meanwhile stays removed.
                    if let Some(file) = attached
                        .write()
                        .get_mut(&conversation)
                        .and_then(|files| files.iter_mut().find(|file| file.key == key))
                    {
                        file.state = match result {
                            Ok(attachment) => FileState::Ready(attachment.id),
                            Err(failure) => FileState::Failed(failure),
                        };
                    }
                });
            }
        }
    });

    // Asks the system's picker for files to attach, off the interface's thread.
    let pick = use_callback(move |conversation: String| {
        let picker = picker.clone();
        let title = t.attach;
        spawn(async move {
            let paths = off_thread(move || picker.pick(title)).await;
            if !paths.is_empty() {
                attach.call((conversation, paths));
            }
        });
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

    rsx! {
        aside { class: "sidebar",
            // Timu's own mark, as in the web client: a landscape at sunrise.
            header { class: "cover",
                div { class: "landscape", "aria-hidden": "true",
                    span { class: "sun" }
                    span { class: "ridge" }
                    span { class: "hill" }
                }
                h2 { class: "cover-title", {t.timu} }
            }
            div { class: "sidebar-body",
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
                            for (label, channels) in [(t.channels, true), (t.direct_messages, false)] {
                                if it.conversations.iter().any(|c| c.name.is_some() == channels) {
                                    section { key: "{label}", class: "section",
                                        h3 { class: "section-heading", {label} }
                                        for conversation in it.conversations.iter().filter(|c| c.name.is_some() == channels) {
                                            ConversationRow {
                                                key: "{conversation.id}",
                                                conversation: conversation.clone(),
                                                me: it.me.clone(),
                                                people: it.people.clone(),
                                                current: selected().as_deref() == Some(conversation.id.as_str()),
                                                on_choose: move |id| choose.call(id),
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
        main { class: "content",
            header { class: "content-header",
                match (&ready, &current) {
                    (Some(it), Some(conversation)) => rsx! {
                        Badge { conversation: conversation.clone(), me: it.me.clone(), people: it.people.clone(), size: 32 }
                        div { class: "content-heading",
                            h1 { class: "content-title", {conversation.title(&it.me, &it.people)} }
                            p { class: "content-subtitle", {subtitle(t, conversation, &it.me, &it.people)} }
                        }
                    },
                    _ => rsx! {
                        h1 { class: "content-title", {t.timu} }
                    },
                }
            }
            // Anchored at the bottom, as a chat is read: its newest messages show first.
            div { class: if selected().is_some() && matches!(thread(), Load::Ready(_)) { "content-body thread" } else { "content-body" },
                div { class: "thread-inner",
                match (selected(), thread(), &ready, &current) {
                    (None, _, _, _) | (_, _, None, _) | (_, _, _, None) => rsx! {
                        p { class: "content-note", {t.choose_conversation} }
                    },
                    (Some(_), Load::Loading, _, _) => rsx! {
                        p { class: "content-note", role: "status", {t.loading} }
                    },
                    (Some(conversation), Load::Failed, _, _) => rsx! {
                        p { class: "content-note", role: "alert", {t.timu_unavailable} }
                        button {
                            class: "content-retry",
                            "data-action": "retry-messages",
                            onclick: move |_| read.call((conversation.clone(), false)),
                            {t.retry}
                        }
                    },
                    (Some(_), Load::Ready(shown), Some(it), Some(conversation)) => rsx! {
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
                            div { class: "first",
                                Badge { conversation: conversation.clone(), me: it.me.clone(), people: it.people.clone(), size: 52 }
                                h3 { class: "first-title", {conversation.title(&it.me, &it.people)} }
                                p { class: "first-note", {t.first_message} }
                            }
                        }
                        Messages {
                            messages: shown.messages.clone(),
                            me: it.me.clone(),
                            people: it.people.clone(),
                            on_reply: {
                                let conversation = shown.conversation.clone();
                                move |quote| {
                                    quotes.write().insert(conversation.clone(), quote);
                                }
                            },
                        }
                        Pending {
                            outgoing: outgoing().into_iter().filter(|it| it.conversation == shown.conversation).collect::<Vec<_>>(),
                            author: it.people.name(&it.me).to_owned(),
                            draft_empty: drafts().get(&shown.conversation).is_none_or(|draft| draft.trim().is_empty()),
                            on_restore: move |key| restore.call(key),
                        }
                    },
                }
                }
            }
            if let (Some(it), Some(conversation)) = (&ready, &current) {
                Composer {
                    key: "{conversation.id}",
                    draft: drafts().get(&conversation.id).cloned().unwrap_or_default(),
                    placeholder: placeholder(t, conversation, &it.me, &it.people),
                    on_input: {
                        let id = conversation.id.clone();
                        move |text| {
                            drafts.write().insert(id.clone(), text);
                        }
                    },
                    members: mentionable(conversation, &it.me, &it.people),
                    quote: quotes().get(&conversation.id).cloned(),
                    on_send: {
                        let (id, members, people) = (conversation.id.clone(), conversation.members.clone(), it.people.clone());
                        move |body: String| {
                            let message = NewMessage {
                                mentions: people.mentioned(&body, &members),
                                reply_to_id: quotes().get(&id).map(|quote| quote.id.clone()),
                                body,
                                attachments: attached()
                                    .get(&id)
                                    .into_iter()
                                    .flatten()
                                    .filter_map(|file| match &file.state {
                                        FileState::Ready(attachment) => Some(attachment.clone()),
                                        _ => None,
                                    })
                                    .collect(),
                            };
                            send.call((id.clone(), message));
                        }
                    },
                    on_cancel_quote: {
                        let id = conversation.id.clone();
                        move |()| {
                            quotes.write().remove(&id);
                        }
                    },
                    files: attached().get(&conversation.id).cloned().unwrap_or_default(),
                    too_many: too_many().contains(&conversation.id),
                    on_attach: {
                        let id = conversation.id.clone();
                        move |()| pick.call(id.clone())
                    },
                    on_drop: {
                        let id = conversation.id.clone();
                        move |paths| attach.call((id.clone(), paths))
                    },
                    on_remove_file: {
                        let id = conversation.id.clone();
                        move |key| {
                            if let Some(files) = attached.write().get_mut(&id) {
                                files.retain(|file| file.key != key);
                            }
                            too_many.write().remove(&id);
                        }
                    },
                }
            }
        }
    }
}

/// The person's messages on their way to Timu, under the thread; one that did
/// not go can be taken back into the empty field.
#[component]
fn Pending(outgoing: Vec<Outgoing>, author: String, draft_empty: bool, on_restore: EventHandler<u32>) -> Element {
    let t = use_context::<Lang>().texts();
    if outgoing.is_empty() {
        return rsx! {};
    }
    rsx! {
        ol { class: "messages pending",
            for message in outgoing.iter() {
                li { key: "{message.key}", class: "pending-message", "data-pending": "{message.key}",
                    strong { class: "message-author", {author.clone()} }
                    if let Some(quote) = &message.quote {
                        blockquote { class: "quote",
                            strong { {(t.in_reply_to)(&quote.author)} }
                            span { class: "quote-excerpt", {quote.excerpt.clone()} }
                        }
                    }
                    if !message.message.body.is_empty() {
                        p { class: "message-body", {message.message.body.clone()} }
                    }
                    if !message.files.is_empty() {
                        ul { class: "message-files", "aria-label": t.attachments,
                            for file in message.files.iter() {
                                li { key: "{file.key}", class: "file-card",
                                    span { class: "file-name", {file.name.clone()} }
                                }
                            }
                        }
                    }
                    span { class: "send-status", role: "status",
                        if message.failed { {t.send_failed} } else { {t.sending} }
                    }
                    if message.failed {
                        button {
                            class: "restore-draft",
                            "data-action": "restore-draft",
                            disabled: !draft_empty,
                            onclick: {
                                let key = message.key;
                                move |_| on_restore.call(key)
                            },
                            {t.restore_draft}
                        }
                    }
                }
            }
        }
    }
}

/// The members the person can mention in the conversation: the others.
fn mentionable(conversation: &Conversation, me: &str, people: &People) -> Vec<Mentionable> {
    conversation
        .members
        .iter()
        .filter(|member| *member != me)
        .map(|member| Mentionable {
            name: people.name(member).to_owned(),
            username: people.username(member).to_owned(),
        })
        .collect()
}

/// What the field suggests: to write to the others, or in the channel.
fn placeholder(t: &Texts, conversation: &Conversation, me: &str, people: &People) -> String {
    match &conversation.name {
        Some(name) => (t.write_in_channel)(name),
        None => (t.write_to)(&conversation.title(me, people)),
    }
}

/// A conversation in the sidebar: its mark, then its title.
#[component]
fn ConversationRow(
    conversation: Conversation,
    me: String,
    people: People,
    current: bool,
    on_choose: EventHandler<String>,
) -> Element {
    let title = conversation.title(&me, &people);
    let id = conversation.id.clone();
    rsx! {
        button {
            class: "conversation",
            "data-conversation": "{conversation.id}",
            "aria-current": if current { "page" } else { "false" },
            onclick: move |_| on_choose.call(id.clone()),
            if conversation.name.is_some() {
                span { class: "conversation-mark", Svg { icon: channel_icon(&conversation) } }
            } else if conversation.is_group() {
                Group { conversation: conversation.clone(), size: 22 }
            } else {
                Avatar { name: people.name(conversation.peer(&me)).to_owned(), seed: people.username(conversation.peer(&me)).to_owned(), size: 22 }
            }
            span { class: "conversation-name", {title} }
        }
    }
}

/// Under a conversation's title: a channel's visibility, a group's size, or
/// the other person's username.
fn subtitle(t: &Texts, conversation: &Conversation, me: &str, people: &People) -> String {
    match (&conversation.name, conversation.visibility) {
        (Some(_), Visibility::Public) => t.public_channel.to_owned(),
        (Some(_), Visibility::Private) => t.private_channel.to_owned(),
        (None, _) if conversation.is_group() => (t.member_count)(conversation.members.len()),
        (None, _) => format!("@{}", people.username(conversation.peer(me))),
    }
}
