//! What waits on an Amana instance not shown: its Timu heard in the
//! background, its mentions counted on its badge in the rail, a dot for its
//! other unread messages.

use amana_desktop::core::events::Event;
use amana_desktop::core::timu::{Conversation, Unread};
use dioxus::prelude::*;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::i18n::Lang;
use super::live::{Change, Hub};

/// What waits: the conversations with unread messages, the mentions among them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Waiting {
    pub conversations: u32,
    pub mentions: u32,
}

/// What the person has unread, as the list counts it: a muted conversation
/// by its mentions alone.
pub fn waiting(conversations: &[Conversation], unread: &[Unread]) -> Waiting {
    unread.iter().fold(Waiting::default(), |sum, counts| {
        let muted = conversations.iter().any(|c| c.id == counts.conversation_id && c.muted);
        let counted = if muted { counts.mentions > 0 } else { counts.unread > 0 || counts.mentions > 0 };
        Waiting { conversations: sum.conversations + u32::from(counted), mentions: sum.mentions + counts.mentions }
    })
}

/// Over an instance's badge in the rail: its mentions, or a dot for unread
/// messages; nothing when nothing waits.
#[component]
pub fn InstanceBadge(chat: Shared, changes: Hub) -> Element {
    let t = use_context::<Lang>().texts();
    let mut now = use_signal(Waiting::default);
    let read = use_callback({
        let chat = chat.0.clone();
        move |()| {
            let chat = chat.clone();
            spawn(async move {
                let counted = off_thread(move || Ok::<_, ChatFailure>((chat.conversations()?, chat.unread()?))).await;
                // An instance whose session is over says so once shown.
                if let Ok((conversations, unread)) = counted {
                    now.set(waiting(&conversations, &unread));
                }
            });
        }
    });
    use_hook({
        let changes = changes.clone();
        move || {
            let mut changes = changes.listen();
            spawn(async move {
                while let Ok(change) = changes.recv().await {
                    match change {
                        Change::Event(
                            Event::Message { .. } | Event::Read { .. } | Event::Conversation { .. } | Event::Resync,
                        )
                        | Change::Fallback => read.call(()),
                        Change::Event(_) | Change::Keys | Change::DeviceGone => {}
                        Change::SessionOver => return,
                    }
                }
            });
        }
    });
    let Waiting { conversations, mentions } = now();
    rsx! {
        if mentions > 0 {
            b { class: "instance-badge", "aria-label": (t.unread_mentions)(mentions), "{mentions}" }
        } else if conversations > 0 {
            i { class: "instance-dot", role: "img", "aria-label": t.unread_elsewhere }
        }
    }
}

#[cfg(test)]
mod tests {
    use amana_desktop::core::timu::{Conversation, Unread};

    use super::{Waiting, waiting};

    #[test]
    fn counts_what_waits_a_muted_conversation_by_its_mentions() {
        let conversation = |id: &str, muted: bool| Conversation { id: id.into(), muted, ..Default::default() };
        let unread = |id: &str, unread, mentions| Unread { conversation_id: id.into(), unread, mentions };
        let conversations = [conversation("a", false), conversation("b", true), conversation("c", true)];
        let counts = [unread("a", 3, 0), unread("b", 5, 0), unread("c", 1, 2)];
        assert_eq!(waiting(&conversations, &counts), Waiting { conversations: 2, mentions: 2 });
        assert_eq!(waiting(&conversations, &[]), Waiting::default());
    }
}
