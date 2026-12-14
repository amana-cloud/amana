//! The files a message carries, as the web client shows them: images in the
//! message, the others as cards. A click keeps the file in the downloads
//! folder and opens it with the system's app for it.

use std::collections::HashMap;
use std::sync::Arc;

use amana_desktop::core::timu::Attachment;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use dioxus::prelude::*;

use super::account::off_thread;
use super::chat::{ChatFailure, Shared};
use super::files::Opener;
use super::i18n::Lang;
use super::icons::{Icon, Svg};

/// Image types shown in the message; other files are cards.
const SHOWN: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/// The largest image shown in the message: a larger one is a card.
const LARGEST_SHOWN: u64 = 10_000_000;

/// The images read so far, by attachment, as `data:` addresses; none while
/// on their way, an error when they did not come. Given by the Timu screen,
/// so that a message drawn again does not read its images again.
#[derive(Clone, Copy, PartialEq)]
pub struct Images(pub Signal<HashMap<String, Option<Result<String, ()>>>>);

/// What a file of a message is opened with.
#[derive(Clone)]
struct Opening {
    chat: Shared,
    opener: Arc<dyn Opener>,
    on_session_over: EventHandler<()>,
}

/// Reads the file, keeps it and opens it, off the interface's thread.
async fn open(opening: Opening, conversation: String, file: Attachment) -> Result<(), ()> {
    let Opening { chat, opener, on_session_over } = opening;
    let read = off_thread(move || {
        let bytes = chat.0.download(&conversation, &file.id)?;
        let kept = opener.keep(&file.name, &bytes).map_err(|error| {
            log::warn!("keeping {}: {error}", file.name);
            ChatFailure::Unavailable
        })?;
        opener.open(&kept);
        Ok(())
    })
    .await;
    match read {
        Ok(()) => Ok(()),
        Err(ChatFailure::SessionOver) => {
            on_session_over.call(());
            Err(())
        }
        Err(ChatFailure::Unavailable) => Err(()),
    }
}

#[component]
pub fn MessageFiles(conversation: String, files: Vec<Attachment>) -> Element {
    let t = use_context::<Lang>().texts();
    rsx! {
        ul { class: "message-files", "aria-label": t.attachments,
            for file in files {
                li { key: "{file.id}",
                    if SHOWN.contains(&file.content_type.as_str()) && file.size <= LARGEST_SHOWN {
                        ImageFile { conversation: conversation.clone(), file }
                    } else {
                        FileCard { conversation: conversation.clone(), file }
                    }
                }
            }
        }
    }
}

fn opening() -> Opening {
    Opening {
        chat: use_context::<Shared>(),
        opener: use_context::<Arc<dyn Opener>>(),
        on_session_over: use_context::<SessionOver>().0,
    }
}

/// What the files call when the session is over. Given by the Timu screen.
#[derive(Clone, Copy)]
pub struct SessionOver(pub EventHandler<()>);

#[component]
fn ImageFile(conversation: String, file: Attachment) -> Element {
    let t = use_context::<Lang>().texts();
    let Images(mut images) = use_context::<Images>();
    let opening = opening();
    // Read once, whoever shows it first.
    use_hook({
        let (chat, conversation, file) = (opening.chat.clone(), conversation.clone(), file.clone());
        move || {
            if images.peek().contains_key(&file.id) {
                return;
            }
            images.write().insert(file.id.clone(), None);
            spawn(async move {
                let (id, content_type) = (file.id.clone(), file.content_type.clone());
                let read = off_thread(move || chat.0.download(&conversation, &file.id)).await;
                let shown =
                    read.map(|bytes| format!("data:{content_type};base64,{}", STANDARD.encode(bytes))).map_err(|_| ());
                images.write().insert(id, Some(shown));
            });
        }
    });
    let shown = images.read().get(&file.id).cloned().flatten();
    match shown {
        Some(Err(())) => rsx! { FileCard { conversation, file } },
        shown => rsx! {
            button {
                class: "file-image",
                "data-file": "{file.id}",
                title: "{file.name}",
                "aria-label": (t.open_file)(&file.name),
                onclick: {
                    let (conversation, file) = (conversation.clone(), file.clone());
                    move |_| {
                        let (opening, conversation, file) = (opening.clone(), conversation.clone(), file.clone());
                        spawn(async move {
                            let _ = open(opening, conversation, file).await;
                        });
                    }
                },
                match shown {
                    Some(Ok(src)) => rsx! { img { src, alt: "{file.name}" } },
                    _ => rsx! { span { class: "file-placeholder" } },
                }
            }
        },
    }
}

#[component]
fn FileCard(conversation: String, file: Attachment) -> Element {
    let t = use_context::<Lang>().texts();
    let opening = opening();
    let mut busy = use_signal(|| false);
    let mut failed = use_signal(|| false);
    rsx! {
        button {
            class: "file-card",
            "data-file": "{file.id}",
            "aria-label": (t.open_file)(&file.name),
            disabled: busy(),
            onclick: {
                let (conversation, file) = (conversation.clone(), file.clone());
                move |_| {
                    busy.set(true);
                    failed.set(false);
                    let (opening, conversation, file) = (opening.clone(), conversation.clone(), file.clone());
                    spawn(async move {
                        let opened = open(opening, conversation, file).await;
                        busy.set(false);
                        failed.set(opened.is_err());
                    });
                }
            },
            Svg { icon: Icon::FileText }
            span { class: "file-text",
                span { class: "file-name", {file.name.clone()} }
                span { class: if failed() { "file-detail failed" } else { "file-detail" },
                    if failed() { {(t.file_open_failed)(&file.name)} } else { {(t.file_size)(file.size)} }
                }
            }
        }
    }
}
