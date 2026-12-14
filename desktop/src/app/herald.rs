//! Tells the person of the messages an instance's Timu tells them of, with
//! the system's notifications, while the app's window is not in front; as
//! the web client does in the browser. Opening one shows its message.

use std::sync::Arc;

use amana_desktop::core::events::Event;
use amana_desktop::core::markup::plain;
use amana_desktop::core::notifications::{self, Notification, Told};
use amana_desktop::core::timu::People;
use dioxus::prelude::*;
use futures_channel::mpsc::unbounded;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::i18n::{Lang, Texts};
use super::live::{Change, Hub};
use super::notifier::Notifier;

/// A message a notification opens, on its instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opening {
    pub origin: String,
    pub conversation: String,
    /// The message to show: the first one of its thread for an answer in one.
    pub message: String,
}

/// Hears an instance and shows its notifications; draws nothing.
#[component]
pub fn Herald(origin: String, chat: Shared, changes: Hub, on_open: EventHandler<Opening>) -> Element {
    let t = use_context::<Lang>().texts();
    let notifier = use_context::<Arc<dyn Notifier>>();
    let mut herald = use_signal(notifications::Herald::default);
    // The names of the authors, read once.
    let mut people = use_signal(|| None::<People>);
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
        let chat = chat.0.clone();
        move |()| {
            let (chat, notifier, clicks, origin) = (chat.clone(), notifier.clone(), clicks.clone(), origin.clone());
            spawn(async move {
                let known = people.peek().clone();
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
                let Ok((listed, names)) = read else { return };
                let fresh = herald.write().fresh(&listed);
                if people.peek().is_none() {
                    people.set(Some(names.clone()));
                }
                if fresh.is_empty() || notifier.in_front() {
                    return;
                }
                for notification in fresh {
                    let opening = Opening {
                        origin: origin.clone(),
                        conversation: notification.conversation_id.clone(),
                        message: notification.shown_message().to_owned(),
                    };
                    let clicks = clicks.clone();
                    notifier.show(
                        &title(t, &notification, &names),
                        &plain(&notification.body),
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
                    Change::Event(_) => {}
                    Change::SessionOver => return,
                }
            }
        });
    });

    rsx! {}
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
    }
}
