//! Starting a conversation, as the web client does: joining a public
//! channel, creating one, or writing to one colleague or several.

use amana_desktop::core::timu::{
    Conversation, MAX_CHANNEL_NAME, MAX_DESCRIPTION, NewChannel, People, Person, PublicChannel, Visibility, fold,
};
use dioxus::prelude::*;

use super::account::off_thread;
use super::avatar::Avatar;
use super::chat::{ChatFailure, Shared};
use super::dialog::Dialog;
use super::i18n::Lang;
use super::icons::{Icon, Svg};

/// What starts a conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Starting {
    Browse,
    Create,
    Direct,
}

/// How many colleagues the lists show at once: the search finds the others.
const SHOWN: usize = 50;

/// The public channels the person can join, found by name.
#[component]
pub fn BrowseChannels(
    chat: Shared,
    on_open: EventHandler<Conversation>,
    on_create: EventHandler<()>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let mut channels = use_signal(|| None::<Result<Vec<PublicChannel>, ()>>);
    let mut query = use_signal(String::new);
    let mut joining = use_signal(|| None::<String>);
    let mut failed = use_signal(|| false);
    let load = use_callback({
        let chat = chat.0.clone();
        move |()| {
            channels.set(None);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.public_channels()).await {
                    Ok(found) => channels.set(Some(Ok(found))),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => channels.set(Some(Err(()))),
                }
            });
        }
    });
    use_hook(move || load.call(()));
    let join = {
        let chat = chat.0.clone();
        move |id: String| {
            joining.set(Some(id.clone()));
            failed.set(false);
            let chat = chat.clone();
            spawn(async move {
                match off_thread(move || chat.join_channel(&id)).await {
                    Ok(channel) => on_open.call(channel),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        joining.set(None);
                        failed.set(true);
                    }
                }
            });
        }
    };
    let words = fold(query().trim());
    rsx! {
        Dialog { title: t.browse_channels, class: "browse-channels", on_close,
            div { class: "dialog-body",
                match channels() {
                    None => rsx! { p { class: "dialog-note", role: "status", {t.loading} } },
                    Some(Err(())) => rsx! {
                        p { class: "dialog-note", role: "alert",
                            {t.timu_unavailable}
                            " "
                            button { class: "link-button", "data-action": "retry", onclick: move |_| load.call(()), {t.retry} }
                        }
                    },
                    Some(Ok(all)) if all.is_empty() => rsx! {
                        div { class: "dialog-empty",
                            span { class: "dialog-empty-mark", Svg { icon: Icon::Compass } }
                            strong { {t.no_public_channels} }
                            p { {t.no_public_channels_hint} }
                        }
                    },
                    Some(Ok(all)) => {
                        let shown: Vec<PublicChannel> =
                            all.into_iter().filter(|channel| fold(&channel.name).contains(&words)).collect();
                        rsx! {
                            Search { label: t.find_channel, field: "channel-search", value: query(), on_input: move |text| query.set(text) }
                            if failed() {
                                p { class: "dialog-error", role: "alert", {t.channel_failed} }
                            }
                            if shown.is_empty() {
                                p { class: "dialog-note", {(t.no_results)(query().trim())} }
                            }
                            ul { class: "dialog-list",
                                for channel in shown {
                                    li { key: "{channel.id}", class: "dialog-row",
                                        span { class: "dialog-row-mark", Svg { icon: Icon::Hash } }
                                        span { class: "dialog-row-text",
                                            strong { {channel.name.clone()} }
                                            if !channel.description.is_empty() {
                                                small { {channel.description.clone()} }
                                            }
                                        }
                                        button {
                                            class: "small-button",
                                            "data-join": "{channel.id}",
                                            disabled: joining().is_some(),
                                            onclick: {
                                                let (mut join, id) = (join.clone(), channel.id.clone());
                                                move |_| join(id.clone())
                                            },
                                            {t.join}
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            footer { class: "dialog-footer",
                span { class: "grow", {t.create_hint} }
                button {
                    class: "small-button",
                    "data-action": "create-instead",
                    onclick: move |_| on_create.call(()),
                    Svg { icon: Icon::Plus }
                    {t.create_channel}
                }
            }
        }
    }
}

/// A channel to create: its name, what it is for, who sees it, and the
/// colleagues in it with the person.
#[component]
pub fn CreateChannel(
    chat: Shared,
    me: String,
    people: People,
    on_open: EventHandler<Conversation>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
    /// Timu offers to encrypt conversations.
    #[props(default)]
    offer_encryption: bool,
) -> Element {
    let t = use_context::<Lang>().texts();
    let mut encrypted = use_signal(|| false);
    let mut name = use_signal(String::new);
    let mut description = use_signal(String::new);
    let mut visibility = use_signal(|| Visibility::Private);
    let mut members = use_signal(Vec::<String>::new);
    let mut query = use_signal(String::new);
    let mut saving = use_signal(|| false);
    let mut failed = use_signal(|| false);
    let channel = NewChannel {
        name: name(),
        description: description(),
        visibility: visibility(),
        members: members(),
        // Chosen for a private channel, it is asked for, offered still or not: Timu refuses rather
        // than creates it unencrypted. A public one is not encrypted, its option not shown.
        encrypted: encrypted() && visibility() == Visibility::Private,
    };
    let name_too_long = channel.name.trim().len() > MAX_CHANNEL_NAME;
    let description_too_long = channel.description.trim().chars().count() > MAX_DESCRIPTION;
    let valid = channel.valid();
    let mut create = {
        let chat = chat.0.clone();
        let channel = channel.clone();
        move || {
            if !channel.valid() || saving() {
                return;
            }
            saving.set(true);
            failed.set(false);
            let (chat, channel) = (chat.clone(), channel.clone());
            spawn(async move {
                match off_thread(move || chat.create_channel(&channel)).await {
                    Ok(created) => on_open.call(created),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        saving.set(false);
                        failed.set(true);
                    }
                }
            });
        }
    };
    rsx! {
        Dialog { title: t.create_channel, class: "create-channel", on_close,
            div { class: "dialog-body",
                label { class: "field-label", r#for: "channel-name", {t.channel_name} }
                div { class: "field-with-mark",
                    Svg { icon: Icon::Hash }
                    input {
                        id: "channel-name",
                        "data-field": "channel-name",
                        placeholder: t.channel_placeholder,
                        value: "{name}",
                        oninput: move |event| name.set(event.value()),
                    }
                }
                p { class: if name_too_long { "field-hint invalid" } else { "field-hint" },
                    if name_too_long { {t.name_too_long} } else { {t.channel_name_hint} }
                }
                label { class: "field-label", r#for: "channel-description", {t.description} }
                textarea {
                    id: "channel-description",
                    class: "field-input",
                    "data-field": "channel-description",
                    rows: "2",
                    value: "{description}",
                    oninput: move |event| description.set(event.value()),
                }
                p { class: if description_too_long { "field-hint invalid" } else { "field-hint" },
                    if description_too_long { {t.description_too_long} } else { {t.description_hint} }
                }
                div { class: "field-label", {t.visibility} }
                div { class: "choices", role: "radiogroup", "aria-label": t.visibility,
                    for (value, icon, title, hint) in [
                        (Visibility::Private, Icon::LockKeyhole, t.private_channel, t.private_hint),
                        (Visibility::Public, Icon::Globe, t.public_channel, t.public_hint),
                    ] {
                        button {
                            key: "{title}",
                            class: "choice",
                            role: "radio",
                            "data-visibility": if value == Visibility::Public { "public" } else { "private" },
                            "aria-checked": if visibility() == value { "true" } else { "false" },
                            onclick: move |_| visibility.set(value),
                            span { class: "choice-title",
                                Svg { icon }
                                strong { {title} }
                            }
                            span { class: "choice-hint", {hint} }
                        }
                    }
                }
                if (offer_encryption || encrypted()) && visibility() == Visibility::Private {
                    button {
                        class: "toggle",
                        role: "switch",
                        "data-action": "encrypt-at-creation",
                        "aria-checked": if encrypted() { "true" } else { "false" },
                        onclick: move |_| encrypted.set(!encrypted()),
                        span { class: "toggle-mark" }
                        span { class: "dialog-row-text",
                            strong { {t.encrypt_at_creation} }
                            small { {t.encrypt_at_creation_hint} }
                        }
                    }
                }
                div { class: "field-label", {t.add_members} }
                Chosen { chosen: members(), people: people.clone(), on_remove: move |subject: String| members.write().retain(|it| *it != subject) }
                Search { label: t.find_colleague, field: "member-search", value: query(), on_input: move |text| query.set(text) }
                Colleagues {
                    colleagues: people.colleagues(&me),
                    people: people.clone(),
                    chosen: members(),
                    query: query(),
                    on_toggle: move |subject: String| {
                        let mut all = members.write();
                        if let Some(at) = all.iter().position(|it| *it == subject) {
                            all.remove(at);
                        } else {
                            all.push(subject);
                        }
                    },
                }
                if failed() {
                    p { class: "dialog-error", role: "alert", {t.channel_failed} }
                }
            }
            footer { class: "dialog-footer",
                span { class: "grow" }
                button { class: "small-button", "data-action": "cancel", onclick: move |_| on_close.call(()), {t.cancel} }
                button {
                    class: "small-button primary",
                    "data-action": "create",
                    disabled: !valid || saving(),
                    onclick: move |_| create(),
                    {t.create_channel}
                }
            }
        }
    }
}

/// A conversation with one colleague or several, opened, or found when they
/// already share one.
#[component]
pub fn NewDirect(
    chat: Shared,
    me: String,
    people: People,
    on_open: EventHandler<Conversation>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
    /// Timu offers to encrypt conversations.
    #[props(default)]
    offer_encryption: bool,
) -> Element {
    let t = use_context::<Lang>().texts();
    let mut encrypted = use_signal(|| false);
    let mut recipients = use_signal(Vec::<String>::new);
    let mut query = use_signal(String::new);
    let mut opening = use_signal(|| false);
    let mut failed = use_signal(|| false);
    let colleagues = people.colleagues(&me);
    let mut open = {
        let chat = chat.0.clone();
        move || {
            let chosen = recipients();
            if chosen.is_empty() || opening() {
                return;
            }
            opening.set(true);
            failed.set(false);
            // Chosen, it is asked for, offered still or not: Timu refuses rather than opens it unencrypted.
            let (chat, encrypted) = (chat.clone(), encrypted());
            spawn(async move {
                match off_thread(move || chat.open_direct(&chosen, encrypted)).await {
                    Ok(conversation) => on_open.call(conversation),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        opening.set(false);
                        failed.set(true);
                    }
                }
            });
        }
    };
    let mut toggle = move |subject: String| {
        let mut all = recipients.write();
        if let Some(at) = all.iter().position(|it| *it == subject) {
            all.remove(at);
        } else {
            all.push(subject);
        }
    };
    // Enter takes the first colleague found; with nothing typed, it opens.
    let first = matching(&colleagues, &query()).first().map(|(subject, _)| subject.clone());
    let on_keydown = {
        let mut open = open.clone();
        move |event: KeyboardEvent| {
            if event.key() != Key::Named(NamedKey::Enter) {
                return;
            }
            event.prevent_default();
            match (&first, query().trim().is_empty()) {
                (Some(subject), false) => {
                    if !recipients().contains(subject) {
                        recipients.write().push(subject.clone());
                    }
                    query.set(String::new());
                }
                _ => open(),
            }
        }
    };
    let several = recipients().len() > 1;
    rsx! {
        Dialog { title: t.new_conversation, class: "new-direct", on_close,
            div { class: "dialog-body",
                p { class: "dialog-note", {t.pick_colleagues} }
                div { class: "recipients",
                    span { class: "recipients-to", {t.to} }
                    Chosen { chosen: recipients(), people: people.clone(), on_remove: move |subject: String| recipients.write().retain(|it| *it != subject) }
                    input {
                        class: "recipients-search",
                        "data-field": "recipient-search",
                        "aria-label": t.find_colleague,
                        placeholder: t.find_colleague,
                        value: "{query}",
                        oninput: move |event| query.set(event.value()),
                        onkeydown: on_keydown,
                    }
                }
                if offer_encryption || encrypted() {
                    button {
                        class: "toggle",
                        role: "switch",
                        "data-action": "encrypt-at-creation",
                        "aria-checked": if encrypted() { "true" } else { "false" },
                        onclick: move |_| encrypted.set(!encrypted()),
                        span { class: "toggle-mark" }
                        span { class: "dialog-row-text",
                            strong { {t.encrypt_at_creation} }
                            small { {t.encrypt_at_creation_hint} }
                        }
                    }
                }
                if failed() {
                    p { class: "dialog-error", role: "alert", {t.open_failed} }
                }
                h3 { class: "field-label", {t.colleagues} }
                Colleagues {
                    colleagues,
                    people: people.clone(),
                    chosen: recipients(),
                    query: query(),
                    on_toggle: move |subject| {
                        toggle(subject);
                        query.set(String::new());
                    },
                }
            }
            footer { class: "dialog-footer",
                span { class: "grow" }
                button { class: "small-button", "data-action": "cancel", onclick: move |_| on_close.call(()), {t.cancel} }
                button {
                    class: "small-button primary",
                    "data-action": "open-direct",
                    disabled: recipients().is_empty() || opening(),
                    onclick: move |_| open(),
                    if several { {t.start_group} } else { {t.start} }
                }
            }
        }
    }
}

/// The colleagues whose name or username holds `query`, case and accents ignored.
fn matching<'a>(colleagues: &'a [(String, Person)], query: &str) -> Vec<&'a (String, Person)> {
    let words = fold(query.trim());
    colleagues
        .iter()
        .filter(|(_, person)| {
            let username = person.email.split('@').next().unwrap_or_default();
            fold(&format!("{} {username}", person.name)).contains(&words)
        })
        .collect()
}

/// A search field, its label shown as its placeholder.
#[component]
fn Search(label: &'static str, field: &'static str, value: String, on_input: EventHandler<String>) -> Element {
    rsx! {
        div { class: "dialog-search",
            Svg { icon: Icon::Search }
            input {
                "data-field": field,
                "aria-label": label,
                placeholder: label,
                value: "{value}",
                oninput: move |event| on_input.call(event.value()),
            }
        }
    }
}

/// The colleagues chosen, each with a button to take them back out.
#[component]
fn Chosen(chosen: Vec<String>, people: People, on_remove: EventHandler<String>) -> Element {
    let t = use_context::<Lang>().texts();
    rsx! {
        if !chosen.is_empty() {
            span { class: "chips",
                for subject in chosen {
                    span { key: "{subject}", class: "chip", "data-chosen": "{subject}",
                        Avatar { name: people.name(&subject).to_owned(), seed: people.username(&subject).to_owned(), size: 20 }
                        {people.name(&subject).to_owned()}
                        button {
                            class: "chip-remove",
                            "data-remove": "{subject}",
                            "aria-label": (t.remove_recipient)(people.name(&subject)),
                            onclick: {
                                let subject = subject.clone();
                                move |_| on_remove.call(subject.clone())
                            },
                            Svg { icon: Icon::X }
                        }
                    }
                }
            }
        }
    }
}

/// The colleagues found, each chosen or not with a click.
#[component]
fn Colleagues(
    colleagues: Vec<(String, Person)>,
    people: People,
    chosen: Vec<String>,
    query: String,
    on_toggle: EventHandler<String>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let found = matching(&colleagues, &query);
    rsx! {
        if found.is_empty() {
            p { class: "dialog-note",
                if query.trim().is_empty() { {t.no_colleagues} } else { {(t.no_results)(query.trim())} }
            }
        }
        ul { class: "dialog-list colleagues",
            for (subject, person) in found.into_iter().take(SHOWN) {
                li { key: "{subject}",
                    button {
                        class: "dialog-row colleague",
                        "data-colleague": "{subject}",
                        "aria-pressed": if chosen.contains(subject) { "true" } else { "false" },
                        onclick: {
                            let subject = subject.clone();
                            move |_| on_toggle.call(subject.clone())
                        },
                        Avatar { name: person.name.clone(), seed: people.username(subject).to_owned(), size: 32 }
                        span { class: "dialog-row-text",
                            strong { {person.name.clone()} }
                            small { "@{people.username(subject)}" }
                        }
                        span { class: "check",
                            if chosen.contains(subject) {
                                Svg { icon: Icon::Check }
                            } else {
                                Svg { icon: Icon::Plus }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// A channel as its members see it: what it is for, who is in it and who
/// manages it, and the way out of it.
#[component]
pub fn ChannelDetails(
    chat: Shared,
    channel: Conversation,
    people: People,
    on_left: EventHandler<String>,
    on_close: EventHandler<()>,
    on_session_over: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let mut leaving = use_signal(|| false);
    let mut failed = use_signal(|| false);
    let leave = {
        let chat = chat.0.clone();
        let id = channel.id.clone();
        move |_| {
            leaving.set(true);
            failed.set(false);
            let (chat, id) = (chat.clone(), id.clone());
            spawn(async move {
                let asked = id.clone();
                match off_thread(move || chat.leave_channel(&asked)).await {
                    Ok(()) => on_left.call(id),
                    Err(ChatFailure::SessionOver) => on_session_over.call(()),
                    Err(ChatFailure::Unavailable) => {
                        leaving.set(false);
                        failed.set(true);
                    }
                }
            });
        }
    };
    let mut members = channel.members.clone();
    members.sort_by_key(|member| fold(people.name(member)));
    rsx! {
        Dialog { title: t.channel_details, class: "channel-details", on_close,
            div { class: "dialog-body",
                div { class: "dialog-row",
                    span { class: "dialog-row-mark",
                        Svg { icon: if channel.visibility == Visibility::Public { Icon::Hash } else { Icon::LockKeyhole } }
                    }
                    span { class: "dialog-row-text",
                        strong { {channel.name.clone().unwrap_or_default()} }
                        small { {(t.member_count)(channel.members.len())} }
                    }
                }
                if channel.archived {
                    p { class: "dialog-note", role: "status", {t.archived} }
                }
                if !channel.description.is_empty() {
                    h3 { class: "field-label", {t.description} }
                    p { class: "channel-description", {channel.description.clone()} }
                }
                h3 { class: "field-label", "{t.members} " span { class: "count", "{channel.members.len()}" } }
                ul { class: "dialog-list members",
                    for member in members {
                        li { key: "{member}", class: "dialog-row", "data-member": "{member}",
                            Avatar { name: people.name(&member).to_owned(), seed: people.username(&member).to_owned(), size: 28 }
                            span { class: "dialog-row-text", {people.name(&member).to_owned()} }
                            if channel.managers.contains(&member) {
                                span { class: "badge", {t.manager} }
                            }
                        }
                    }
                }
                if failed() {
                    p { class: "dialog-error", role: "alert", {t.channel_failed} }
                }
            }
            footer { class: "dialog-footer",
                span { class: "grow" }
                button {
                    class: "small-button",
                    "data-action": "leave",
                    disabled: leaving(),
                    onclick: leave,
                    Svg { icon: Icon::LogOut }
                    {t.leave_channel}
                }
            }
        }
    }
}
