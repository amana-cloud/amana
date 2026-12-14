//! Tells the person of the messages an instance's Timu tells them of: with
//! the system's notifications while the app's window is not in front, as
//! the web client does in the browser; and, for the instance shown, in the
//! panel of the bell in the rail. Opening one shows its message.

use std::sync::Arc;

use amana_desktop::core::events::Event;
use amana_desktop::core::markup::plain;
use amana_desktop::core::notifications::{self, Ago, Notification, Seen, Told, unseen};
use amana_desktop::core::timu::People;
use dioxus::prelude::*;
use futures_channel::mpsc::unbounded;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::i18n::{Lang, Texts};
use super::icons::{Icon, Svg};
use super::live::{Change, Hub};
use super::notifier::Notifier;

/// A message a notification opens, on its instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opening {
    pub origin: String,
    pub conversation: String,
    /// The message to show: the first one of its thread for an answer in one; none for the
    /// conversation itself.
    pub message: Option<String>,
}

/// Hears an instance and shows its notifications; for the instance `shown`,
/// draws the bell and its panel.
#[component]
pub fn Herald(origin: String, chat: Shared, changes: Hub, shown: bool, on_open: EventHandler<Opening>) -> Element {
    let t = use_context::<Lang>().texts();
    let notifier = use_context::<Arc<dyn Notifier>>();
    let seen = try_use_context::<Seen>().unwrap_or_else(Seen::nowhere);
    let mut herald = use_signal(notifications::Herald::default);
    // What Timu tells of, newest first, and the names of their authors, read once.
    let mut listed = use_signal(Vec::<Notification>::new);
    let mut people = use_signal(People::default);
    let mut named = use_signal(|| false);
    let mut seen_at = use_signal({
        let (seen, origin) = (seen.clone(), origin.clone());
        move || seen.get(&origin)
    });
    let mut panel = use_signal(|| false);
    // What the notifications opened, on their threads, back to the interface's.
    let clicks = use_hook(|| {
        let (sender, mut receiver) = unbounded::<Opening>();
        let notifier = notifier.clone();
        spawn(async move {
            while let Ok(opening) = receiver.recv().await {
                notifier.raise();
                on_open.call(opening);
            }
        });
        sender
    });

    let read = use_callback({
        let (chat, origin) = (chat.0.clone(), origin.clone());
        move |()| {
            let (chat, notifier, clicks, origin) = (chat.clone(), notifier.clone(), clicks.clone(), origin.clone());
            spawn(async move {
                let known = named().then(|| people.peek().clone());
                let read = off_thread(move || {
                    let listed = chat.notifications()?;
                    let names = match known {
                        Some(names) => names,
                        None => chat.people()?,
                    };
                    Ok::<_, ChatFailure>((listed, names))
                })
                .await;
                // An instance whose session is over says so once shown.
                let Ok((all, names)) = read else { return };
                let fresh = herald.write().fresh(&all);
                if !named() {
                    people.set(names.clone());
                    named.set(true);
                }
                listed.set(all);
                if fresh.is_empty() || notifier.in_front() {
                    return;
                }
                for notification in fresh {
                    let opening = opening(&origin, &notification);
                    let clicks = clicks.clone();
                    notifier.show(
                        &title(t, &notification, &names),
                        &body(t, &notification),
                        t.notif_open,
                        Box::new(move || {
                            let _ = clicks.unbounded_send(opening);
                        }),
                    );
                }
            });
        }
    });

    use_hook(move || {
        let mut changes = changes.listen();
        spawn(async move {
            while let Ok(change) = changes.recv().await {
                match change {
                    Change::Event(Event::Message { .. } | Event::Read { .. } | Event::Resync) | Change::Fallback => {
                        read.call(());
                    }
                    Change::Event(_) | Change::Keys | Change::DeviceGone => {}
                    Change::SessionOver => return,
                }
            }
        });
    });

    // Marks read the notifications `ids`, or all of them, then reads them again.
    let mark_read = use_callback({
        let chat = chat.0.clone();
        move |ids: Vec<String>| {
            let chat = chat.clone();
            spawn(async move {
                if off_thread(move || chat.read_notifications(&ids)).await.is_ok() {
                    read.call(());
                }
            });
        }
    });

    if !shown {
        return rsx! {};
    }
    let all = listed();
    let new = unseen(&all, seen_at());
    let now = now_ms();
    rsx! {
        div { class: "rail-bell",
            button {
                class: "rail-button",
                "data-action": "notifications",
                title: t.notifications,
                "aria-label": if new > 0 { (t.notifications_new)(new) } else { t.notifications.to_owned() },
                "aria-current": if panel() { "page" } else { "false" },
                onclick: {
                    let (seen, origin) = (seen.clone(), origin.clone());
                    move |_| {
                        if !panel() {
                            let now = now_ms();
                            seen.set(&origin, now);
                            seen_at.set(now);
                        }
                        panel.set(!panel());
                    }
                },
                Svg { icon: Icon::Bell }
                if new > 0 {
                    b { class: "instance-badge", if new > 99 { "99+" } else { "{new}" } }
                }
            }
        }
        if panel() {
            div { class: "panel-overlay", onclick: move |_| panel.set(false),
            div {
                class: "notifications-panel",
                role: "dialog",
                "aria-label": t.notifications,
                // A click in it stays in it.
                onclick: |event: MouseEvent| event.stop_propagation(),
                header { class: "notifications-header",
                    h2 { {t.notifications} }
                    if all.iter().any(|notification| !notification.read) {
                        button {
                            class: "small-button",
                            "data-action": "read-all",
                            onclick: move |_| mark_read.call(vec![]),
                            {t.notif_mark_all_read}
                        }
                    }
                }
                if all.is_empty() {
                    div { class: "dialog-empty",
                        span { class: "dialog-empty-mark", Svg { icon: Icon::Bell } }
                        p { strong { {t.no_notifications} } }
                        p { {t.no_notifications_hint} }
                    }
                } else {
                    ul { class: "notices",
                        for notification in all {
                            li { key: "{notification.id}",
                                button {
                                    class: if notification.read { "notice" } else { "notice not-read" },
                                    "data-notification": "{notification.id}",
                                    onclick: {
                                        let notification = notification.clone();
                                        let origin = origin.clone();
                                        move |_| {
                                            panel.set(false);
                                            if !notification.read {
                                                mark_read.call(vec![notification.id.clone()]);
                                            }
                                            on_open.call(opening(&origin, &notification));
                                        }
                                    },
                                    span {
                                        class: if notification.kind == Told::Mention { "notice-mark mention" } else { "notice-mark" },
                                        Svg { icon: kind_icon(notification.kind) }
                                    }
                                    span { class: "notice-text",
                                        span { class: "notice-heading",
                                            span { class: "notice-title", {title(t, &notification, &people.read())} }
                                            time { class: "notice-time", {(t.ago)(Ago::between(notification.created_at_ms, now))} }
                                        }
                                        span { class: "notice-body", {body(t, &notification)} }
                                    }
                                    if !notification.read {
                                        i { class: "notice-dot", role: "img", "aria-label": t.notif_unread }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            }
        }
    }
}

/// What opening `notification` shows.
fn opening(origin: &str, notification: &Notification) -> Opening {
    Opening {
        origin: origin.to_owned(),
        conversation: notification.conversation_id.clone(),
        message: notification.shown_message().map(str::to_owned),
    }
}

/// The icon of a notification, as the web client draws it.
fn kind_icon(kind: Told) -> Icon {
    match kind {
        Told::Mention => Icon::AtSign,
        Told::Reply => Icon::Reply,
        Told::Direct => Icon::MessagesSquare,
        Told::Encrypted => Icon::LockKeyhole,
        Told::Message | Told::Other => Icon::Hash,
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(i64::MAX))
}

/// What a notification says first: who wrote, and where.
pub fn title(t: &Texts, notification: &Notification, people: &People) -> String {
    let author = people.name(&notification.author_subject);
    let place = notification.name.as_ref().map_or_else(|| t.notif_conversation.to_owned(), |name| format!("#{name}"));
    match notification.kind {
        Told::Direct => author.to_owned(),
        Told::Mention => (t.notif_mention)(author, &place),
        Told::Reply if notification.thread_id.is_some() => (t.notif_reply)(author, &place),
        Told::Reply => (t.notif_quoted_reply)(author, &place),
        Told::Message | Told::Other => (t.notif_message)(author, &place),
        Told::Encrypted => (t.notif_encrypted)(author, &place),
    }
}

/// What a notification says under its title: the message's beginning, or what is known of it.
pub fn body(t: &Texts, notification: &Notification) -> String {
    if notification.kind == Told::Encrypted {
        t.notif_encrypted_body.to_owned()
    } else if notification.encrypted {
        // Only this app reads it, and only in the conversation.
        t.encrypted_message.to_owned()
    } else {
        plain(&notification.body)
    }
}
