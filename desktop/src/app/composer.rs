//! Writing to a conversation, as in the web client: Enter sends, Shift +
//! Enter goes to a new line; @ suggests the members to mention, and the tools
//! under the field add an emoji. Blitz gives no caret position to the app:
//! a mention is completed, and an emoji added, at the end of the text.

use std::path::PathBuf;

use amana_desktop::core::timu::{MAX_BODY, MAX_FILES, fold, mention_at_end};
use dioxus::html::{HasFileData, Modifiers, NamedKey};
use dioxus::prelude::*;

use super::avatar::Avatar;
use super::chat::UploadFailure;
use super::i18n::{Lang, Texts};
use super::icons::{Icon, Svg};

/// The most lines the field grows to before it scrolls.
const MAX_ROWS: usize = 8;
/// The most members suggested at once.
const MAX_SUGGESTIONS: usize = 6;
/// The emojis the menu offers, as the web client's.
const EMOJIS: [&str; 8] = ["🙂", "👍", "❤️", "🎉", "👋", "🙌", "💡", "✅"];

/// Someone the text can name after an @.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mentionable {
    pub name: String,
    pub username: String,
}

/// The message being answered, quoted over the field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Quoted {
    pub id: String,
    pub author: String,
    /// The start of its text; empty when it carried files alone.
    pub excerpt: String,
}

/// Where a file attached to the message being written stands.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileState {
    Uploading,
    /// Taken by Timu, under this identifier.
    Ready(String),
    Failed(UploadFailure),
}

/// A file attached to the message being written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingFile {
    pub key: u32,
    pub name: String,
    pub size: u64,
    pub state: FileState,
}

/// A voice message being recorded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Voice {
    /// The microphone is opening.
    Waiting,
    Recording,
}

/// Whether a message of `body` and `files` can be sent: some words or a file
/// Timu took, none still on its way, within Timu's limit.
pub fn sendable(body: &str, files: &[PendingFile]) -> bool {
    let ready = files.iter().any(|file| matches!(file.state, FileState::Ready(_)));
    let uploading = files.iter().any(|file| file.state == FileState::Uploading);
    (!body.trim().is_empty() || ready) && !uploading && body.len() <= MAX_BODY
}

/// What a file attached shows under its name: its size, or why it was not sent.
fn file_detail(t: &Texts, file: &PendingFile) -> String {
    match file.state {
        FileState::Uploading => (t.uploading)(&file.name),
        FileState::Ready(_) => (t.file_size)(file.size),
        FileState::Failed(UploadFailure::TooBig) => (t.file_too_big)(&file.name),
        FileState::Failed(UploadFailure::Infected) => (t.file_infected)(&file.name),
        FileState::Failed(UploadFailure::Failed | UploadFailure::SessionOver) => (t.file_failed)(&file.name),
    }
}

/// How many lines the field shows for `body`: as many as it has, within bounds.
fn rows(body: &str) -> usize {
    body.split('\n').count().clamp(1, MAX_ROWS)
}

/// The members whose name or username has the letters typed after the @,
/// case and accents ignored.
pub fn suggestions(members: &[Mentionable], query: &str) -> Vec<Mentionable> {
    let query = fold(query);
    members
        .iter()
        .filter(|member| fold(&format!("{} {}", member.name, member.username)).contains(&query))
        .take(MAX_SUGGESTIONS)
        .cloned()
        .collect()
}

/// `draft` with the mention being typed at its end completed with `member`.
fn complete(draft: &str, member: &Mentionable) -> String {
    match mention_at_end(draft) {
        Some((at, _)) => format!("{}@{} ", &draft[..at], member.username),
        None => draft.to_owned(),
    }
}

/// The field, its tools and its send button. `draft` is what is written and
/// `quote` the message answered; the parent keeps both, per conversation.
#[component]
pub fn Composer(
    draft: String,
    placeholder: String,
    /// The members the text can mention: the person left out.
    members: Vec<Mentionable>,
    quote: Option<Quoted>,
    /// The files attached, and whether more were refused.
    files: Vec<PendingFile>,
    too_many: bool,
    on_input: EventHandler<String>,
    on_send: EventHandler<String>,
    on_cancel_quote: EventHandler<()>,
    /// The person asks to attach files, or drops some.
    on_attach: EventHandler<()>,
    on_drop: EventHandler<Vec<PathBuf>>,
    on_remove_file: EventHandler<u32>,
    /// The voice message recorded here, and whether recording failed.
    voice: Option<Voice>,
    voice_failed: bool,
    on_voice_start: EventHandler<()>,
    /// Ends the recording: the voice message joins the files, and the
    /// message goes with it when `true`.
    on_voice_stop: EventHandler<bool>,
    on_voice_cancel: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let picked = use_signal(|| 0_usize);
    // Escape closes the suggestions until the text changes.
    let dismissed = use_signal(|| None::<String>);
    let mut emojis_open = use_signal(|| false);
    // Files are dragged over the field.
    let mut dropping = use_signal(|| false);

    // While recording, sending ends the recording and sends the message with it.
    let recording = voice == Some(Voice::Recording);
    let ready = if voice.is_some() { recording && files.len() < MAX_FILES } else { sendable(&draft, &files) };
    let too_long = draft.len() > MAX_BODY;
    let candidates = match mention_at_end(&draft) {
        Some(_) if dismissed().as_deref() == Some(draft.as_str()) => Vec::new(),
        Some((_, query)) => suggestions(&members, query),
        None => Vec::new(),
    };
    let current = picked().min(candidates.len().saturating_sub(1));

    let send = {
        let draft = draft.clone();
        move || {
            if !ready {
            } else if voice.is_some() {
                on_voice_stop.call(true);
            } else {
                on_send.call(draft.clone());
            }
        }
    };
    let choose = {
        let draft = draft.clone();
        move |member: &Mentionable| {
            let mut picked = picked;
            on_input.call(complete(&draft, member));
            picked.set(0);
        }
    };
    let on_keydown = {
        let (send, choose, candidates, draft) = (send.clone(), choose.clone(), candidates.clone(), draft.clone());
        move |event: KeyboardEvent| {
            let (mut picked, mut dismissed) = (picked, dismissed);
            let key = event.key();
            if !candidates.is_empty() {
                let count = candidates.len();
                match key {
                    Key::Named(NamedKey::ArrowDown) => {
                        event.prevent_default();
                        return picked.set((current + 1) % count);
                    }
                    Key::Named(NamedKey::ArrowUp) => {
                        event.prevent_default();
                        return picked.set((current + count - 1) % count);
                    }
                    Key::Named(NamedKey::Enter | NamedKey::Tab) if !event.is_composing() => {
                        event.prevent_default();
                        return choose(&candidates[current]);
                    }
                    Key::Named(NamedKey::Escape) => {
                        event.prevent_default();
                        return dismissed.set(Some(draft.clone()));
                    }
                    _ => {}
                }
            }
            if key == Key::Named(NamedKey::Enter)
                && !event.modifiers().contains(Modifiers::SHIFT)
                && !event.is_composing()
            {
                // Enter sends; the new line is Shift + Enter's.
                event.prevent_default();
                send();
            }
        }
    };

    rsx! {
        div {
            class: if dropping() { "compose dropping" } else { "compose" },
            ondragover: move |event| {
                // Taken: the files can be dropped here.
                event.prevent_default();
                dropping.set(true);
            },
            ondragleave: move |_| dropping.set(false),
            ondrop: move |event| {
                event.prevent_default();
                dropping.set(false);
                let paths: Vec<PathBuf> = event.files().iter().map(|file| file.path()).collect();
                if !paths.is_empty() {
                    on_drop.call(paths);
                }
            },
            if dropping() {
                p { class: "drop-hint", {t.drop_files} }
            }
            if too_long {
                p { class: "compose-error", role: "alert", {t.message_too_long} }
            }
            if too_many {
                p { class: "compose-error", role: "alert", {t.too_many_files} }
            }
            if voice_failed {
                p { class: "compose-error", role: "alert", {t.voice_error} }
            }
            div { class: "compose-box",
                if !candidates.is_empty() {
                    div { class: "mentions", role: "listbox", "aria-label": t.mention_someone,
                        for (index, member) in candidates.iter().enumerate() {
                            div {
                                key: "{member.username}",
                                class: "mention-option",
                                role: "option",
                                "data-username": "{member.username}",
                                "aria-selected": if index == current { "true" } else { "false" },
                                onclick: {
                                    let (choose, member) = (choose.clone(), member.clone());
                                    move |event: MouseEvent| {
                                        // Keeps the focus in the field, which Blitz's click would
                                        // take away: the typing goes on.
                                        event.prevent_default();
                                        choose(&member)
                                    }
                                },
                                Avatar { name: member.name.clone(), seed: member.username.clone(), size: 24 }
                                strong { {member.name.clone()} }
                                small { "@{member.username}" }
                            }
                        }
                    }
                }
                if let Some(quote) = &quote {
                    div { class: "compose-quote",
                        blockquote { class: "quote",
                            strong { {(t.in_reply_to)(&quote.author)} }
                            span { class: "quote-excerpt",
                                if quote.excerpt.is_empty() { {t.attachments} } else { {quote.excerpt.clone()} }
                            }
                        }
                        button {
                            class: "tool",
                            "data-action": "cancel-reply",
                            title: t.cancel_reply,
                            "aria-label": t.cancel_reply,
                            onclick: move |_| on_cancel_quote.call(()),
                            Svg { icon: Icon::X }
                        }
                    }
                }
                if !files.is_empty() {
                    ul { class: "pending-files", "aria-label": t.attachments,
                        for file in files.iter() {
                            li {
                                key: "{file.key}",
                                class: if matches!(file.state, FileState::Failed(_)) { "pending-file failed" } else { "pending-file" },
                                "data-file": "{file.name}",
                                Svg { icon: Icon::FileText }
                                span { class: "file-text",
                                    span { class: "file-name", {file.name.clone()} }
                                    span {
                                        class: "file-detail",
                                        role: if matches!(file.state, FileState::Failed(_)) { "alert" } else { "status" },
                                        {file_detail(t, file)}
                                    }
                                }
                                button {
                                    class: "tool",
                                    "data-action": "remove-file",
                                    title: (t.remove_file)(&file.name),
                                    "aria-label": (t.remove_file)(&file.name),
                                    onclick: {
                                        let key = file.key;
                                        move |event: MouseEvent| {
                                            event.prevent_default();
                                            on_remove_file.call(key)
                                        }
                                    },
                                    Svg { icon: Icon::X }
                                }
                            }
                        }
                    }
                }
                textarea {
                    class: "compose-input",
                    "data-field": "message",
                    "aria-label": t.write,
                    placeholder: "{placeholder}",
                    rows: "{rows(&draft)}",
                    value: "{draft}",
                    oninput: move |event| on_input.call(event.value()),
                    onkeydown: on_keydown,
                }
                div { class: "compose-tools",
                    div { class: "compose-tools-start",
                        button {
                            class: "tool",
                            "data-action": "attach",
                            title: t.attach,
                            "aria-label": t.attach,
                            disabled: files.len() >= MAX_FILES,
                            onclick: move |event| {
                                event.prevent_default();
                                on_attach.call(())
                            },
                            Svg { icon: Icon::Paperclip }
                        }
                        button {
                            class: "tool",
                            "data-action": "emoji",
                            title: t.emoji,
                            "aria-label": t.emoji,
                            "aria-expanded": if emojis_open() { "true" } else { "false" },
                            onclick: move |event| {
                                event.prevent_default();
                                emojis_open.set(!emojis_open())
                            },
                            Svg { icon: Icon::Smile }
                        }
                        if emojis_open() {
                            div { class: "emoji-menu", role: "group", "aria-label": t.emoji,
                                for emoji in EMOJIS {
                                    button {
                                        key: "{emoji}",
                                        class: "emoji-choice",
                                        "data-emoji": emoji,
                                        onclick: {
                                            let draft = draft.clone();
                                            move |event: MouseEvent| {
                                                event.prevent_default();
                                                on_input.call(format!("{draft}{emoji}"));
                                                emojis_open.set(false);
                                            }
                                        },
                                        {emoji}
                                    }
                                }
                            }
                        }
                        match voice {
                            Some(state) => rsx! {
                                button {
                                    class: "tool",
                                    "data-action": "voice-stop",
                                    title: t.voice_stop,
                                    "aria-label": t.voice_stop,
                                    disabled: state == Voice::Waiting,
                                    onclick: move |event| {
                                        event.prevent_default();
                                        on_voice_stop.call(false)
                                    },
                                    Svg { icon: Icon::Square }
                                }
                                button {
                                    class: "tool",
                                    "data-action": "voice-cancel",
                                    title: t.cancel,
                                    "aria-label": t.cancel,
                                    onclick: move |event| {
                                        event.prevent_default();
                                        on_voice_cancel.call(())
                                    },
                                    Svg { icon: Icon::X }
                                }
                                span { class: "voice-status", role: "status",
                                    if state == Voice::Recording { {t.voice_recording} } else { {t.voice_waiting} }
                                }
                            },
                            None => rsx! {
                                button {
                                    class: "tool",
                                    "data-action": "voice-start",
                                    title: t.voice_start,
                                    "aria-label": t.voice_start,
                                    disabled: files.len() >= MAX_FILES,
                                    onclick: move |event| {
                                        event.prevent_default();
                                        on_voice_start.call(())
                                    },
                                    Svg { icon: Icon::Mic }
                                }
                            },
                        }
                    }
                    button {
                        class: "compose-send",
                        "data-action": "send",
                        "aria-label": t.send,
                        disabled: !ready,
                        onclick: move |_| send(),
                        Svg { icon: Icon::Send }
                        span { {t.send} }
                    }
                }
            }
            p { class: "compose-keyboard", {t.keyboard} }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{FileState, MAX_BODY, Mentionable, PendingFile, complete, rows, sendable, suggestions};
    use crate::app::chat::UploadFailure;

    fn member(name: &str, username: &str) -> Mentionable {
        Mentionable { name: name.into(), username: username.into() }
    }

    fn file(state: FileState) -> PendingFile {
        PendingFile { key: 1, name: "devis.pdf".into(), size: 2048, state }
    }

    #[test]
    fn sends_words_within_timus_limit() {
        assert!(sendable("Bonjour", &[]));
        assert!(!sendable("", &[]));
        assert!(!sendable(" \n\t ", &[]));
        assert!(sendable(&"a".repeat(MAX_BODY), &[]));
        assert!(!sendable(&"a".repeat(MAX_BODY + 1), &[]));
    }

    #[test]
    fn sends_files_once_timu_took_them() {
        let ready = file(FileState::Ready("a1".into()));
        assert!(sendable("", std::slice::from_ref(&ready)), "a file alone");
        assert!(!sendable("Voilà", &[ready.clone(), file(FileState::Uploading)]), "one still on its way");
        assert!(!sendable("", &[file(FileState::Failed(UploadFailure::TooBig))]), "none taken");
        assert!(sendable("Voilà", &[ready, file(FileState::Failed(UploadFailure::Infected))]));
    }

    #[test]
    fn grows_with_its_lines_up_to_eight() {
        assert_eq!(rows(""), 1);
        assert_eq!(rows("un\ndeux\ntrois"), 3);
        assert_eq!(rows(&"\n".repeat(20)), 8);
    }

    #[test]
    fn suggests_members_by_name_or_username() {
        let members = [member("Hugo Bernard", "hugo"), member("Inès Morel", "ines"), member("Camille Laurent", "cl")];
        let names = |query| suggestions(&members, query).into_iter().map(|m| m.username).collect::<Vec<_>>();
        assert_eq!(names(""), ["hugo", "ines", "cl"]);
        assert_eq!(names("INÈ"), ["ines"]);
        assert_eq!(names("laur"), ["cl"]);
        assert!(names("zoé").is_empty());
    }

    #[test]
    fn completes_the_mention_at_the_end() {
        assert_eq!(complete("Tu vois @hu", &member("Hugo Bernard", "hugo")), "Tu vois @hugo ");
        assert_eq!(complete("@", &member("Hugo Bernard", "hugo")), "@hugo ");
    }
}
