//! The app: signing in to one Amana instance or several, then Timu, the
//! chat, for now the only app.

mod account;
mod attachments;
mod avatar;
mod chat;
mod composer;
mod dialog;
mod emoji_picker;
mod encrypt;
mod encryption;
mod files;
mod hearing;
mod herald;
pub mod i18n;
mod icons;
mod instance_badge;
mod live;
mod markup;
mod microphone;
mod new_conversation;
mod notifier;
mod presence;
mod sealed;
mod search;
mod sign_in;
mod speaker;
mod thread;
mod timu;

use std::sync::Arc;

use amana_desktop::ui::theme::{self, Theme};
use dioxus::prelude::*;

pub use account::{Account, Live, Offline};
use account::{Failure, Signed, off_thread};
use avatar::Avatar;
pub use files::{Opener, Picker, SystemOpener, SystemPicker};
use herald::{Herald, Opening};
use i18n::{Lang, Texts};
use icons::{Icon, Svg};
use instance_badge::InstanceBadge;
pub use microphone::{Microphone, SystemMicrophone};
pub use notifier::{Notifier, SystemNotifier};
use sign_in::SignIn;
pub use speaker::{Speaker, SystemSpeaker};
use timu::TimuView;

/// How the app opens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Start {
    pub theme: Theme,
    pub lang: Lang,
}

/// The sign-in screen, when it shows: why, and the address it starts with.
#[derive(Clone, PartialEq)]
struct Signing {
    failure: Option<Failure>,
    server: String,
}

/// The root component; it opens as the `Start` in its context says, on the
/// `Arc<dyn Account>` in its context, or on none.
pub fn root() -> Element {
    let start = try_consume_context::<Start>().unwrap_or_default();
    // The screens below take the language from here.
    let lang = use_context_provider(|| start.lang);
    let t = lang.texts();
    let account = use_hook(|| {
        let account = try_consume_context::<Arc<dyn Account>>().unwrap_or_else(|| Arc::new(Offline));
        provide_context(account)
    });
    // The notifications show with the notifier in the context, the system's
    // for the app's window by default.
    use_hook(|| {
        let notifier = try_consume_context::<Arc<dyn Notifier>>().unwrap_or_else(|| {
            let window = try_consume_context::<Arc<dyn dioxus_native::winit::window::Window>>();
            Arc::new(SystemNotifier::new(window))
        });
        provide_context(notifier)
    });
    // The screens below choose files with the picker in the context, the system's by default.
    use_hook(|| {
        let picker = try_consume_context::<Arc<dyn Picker>>().unwrap_or_else(|| Arc::new(SystemPicker));
        provide_context(picker)
    });
    // And keep and open the files received with the opener in the context, the system's by default.
    use_hook(|| {
        let opener = try_consume_context::<Arc<dyn Opener>>().unwrap_or_else(|| Arc::new(SystemOpener));
        provide_context(opener)
    });
    // And play voice messages on the speaker in the context, the system's by default.
    use_hook(|| {
        let speaker = try_consume_context::<Arc<dyn Speaker>>().unwrap_or_else(|| Arc::new(SystemSpeaker));
        provide_context(speaker)
    });
    // And record with the microphone in the context, the system's by default.
    use_hook(|| {
        let microphone = try_consume_context::<Arc<dyn Microphone>>().unwrap_or_else(|| Arc::new(SystemMicrophone));
        provide_context(microphone)
    });
    let mut theme = use_signal(|| start.theme);
    let css = use_hook(theme::stylesheet);
    // Renewing the sessions kept from an earlier launch.
    let mut starting = use_signal(|| true);
    // The servers the person is signed in to, in the order they added them,
    // and the one shown.
    let mut instances = use_signal(Vec::<Signed>::new);
    let mut active = use_signal(|| None::<String>);
    // The message a notification opened, for its instance's screen to show.
    let mut opening = use_signal(|| None::<Opening>);
    // The sign-in screen: with no server signed in to, or to add one.
    let mut signing = use_signal(|| None::<Signing>);
    // The account's encryption identity, shown over the window.
    let mut encrypting = use_signal(|| false);

    use_hook({
        let account = account.clone();
        move || {
            spawn(async move {
                let resuming = account.clone();
                let (resumed, last) = off_thread(move || {
                    let last = resuming.last_server();
                    // Each server on a thread of its own: one slow to answer holds none of the others.
                    let threads: Vec<_> = resuming
                        .servers()
                        .into_iter()
                        .map(|origin| {
                            let account = resuming.clone();
                            std::thread::spawn(move || account.resume(&origin))
                        })
                        .collect();
                    let resumed: Vec<_> = threads.into_iter().filter_map(|thread| thread.join().ok()).collect();
                    (resumed, last)
                })
                .await;
                let failure = resumed.iter().find_map(|it| it.as_ref().err().copied());
                let signed: Vec<Signed> = resumed.into_iter().filter_map(|it| it.ok().flatten()).collect();
                let shown = last
                    .filter(|origin| signed.iter().any(|it| it.origin == *origin))
                    .or_else(|| signed.first().map(|it| it.origin.clone()));
                if signed.is_empty() {
                    signing.set(Some(Signing { failure, server: account.last_server().unwrap_or_default() }));
                }
                instances.set(signed);
                active.set(shown);
                starting.set(false);
            });
        }
    });

    // Shows the server at `origin`, the app opening there next time.
    let go_to = use_callback({
        let account = account.clone();
        move |origin: String| {
            active.set(Some(origin.clone()));
            let account = account.clone();
            std::thread::spawn(move || account.activate(&origin));
        }
    });

    // Takes a server out of the rail: the next one shows, or the sign-in screen.
    let leave = use_callback({
        let account = account.clone();
        move |(origin, why): (String, Option<Failure>)| {
            instances.write().retain(|it| it.origin != origin);
            let account = account.clone();
            let forgotten = origin.clone();
            std::thread::spawn(move || account.forget(&forgotten));
            let next = instances().first().map(|it| it.origin.clone());
            match (why, next) {
                // Its session is over: signing in again to it, the others still there.
                (Some(failure), _) => {
                    signing.set(Some(Signing { failure: Some(failure), server: origin }));
                    if let Some(next) = instances().first().map(|it| it.origin.clone()) {
                        active.set(Some(next));
                    }
                }
                (None, Some(next)) => go_to.call(next),
                (None, None) => signing.set(Some(Signing { failure: None, server: String::new() })),
            }
        }
    });

    let theme_button = rsx! {
        button {
            class: "rail-button",
            "data-action": "theme",
            title: theme_label(t, theme()),
            "aria-label": theme_label(t, theme()),
            onclick: move |_| theme.set(theme().other()),
            Svg { icon: if theme() == Theme::Dark { Icon::Sun } else { Icon::Moon } }
        }
    };

    if starting() {
        return rsx! {
            style { {css} }
            div { class: "app starting", "data-theme": theme().name(), lang: lang_tag(lang), "aria-busy": "true",
                p { class: "starting-text", {t.starting} }
            }
        };
    }

    let shown = active().and_then(|origin| instances().into_iter().find(|it| it.origin == origin));
    rsx! {
        style { {css} }
        match (signing(), shown) {
            (Some(Signing { failure, server }), shown) => rsx! {
                div { class: "app", "data-theme": theme().name(), lang: lang_tag(lang),
                    SignIn {
                        key: "{server}",
                        failure,
                        server,
                        on_signed: move |signed: Signed| {
                            let origin = signed.origin.clone();
                            let mut all = instances.write();
                            match all.iter_mut().find(|it| it.origin == origin) {
                                Some(kept) => *kept = signed,
                                None => all.push(signed),
                            }
                            drop(all);
                            signing.set(None);
                            active.set(Some(origin));
                        },
                        // Back to the servers signed in to, if there are some.
                        on_cancel: shown.is_some().then(|| EventHandler::new(move |()| signing.set(None))),
                    }
                }
            },
            (None, Some(signed)) => rsx! {
                div { class: "app", "data-theme": theme().name(), lang: lang_tag(lang),
                    nav { class: "rail", "aria-label": t.applications,
                        div { class: "rail-instances", role: "group", "aria-label": t.instances,
                            for instance in instances() {
                                button {
                                    key: "{instance.origin}",
                                    class: "rail-instance",
                                    "data-instance": "{instance.origin}",
                                    title: instance_title(&instance),
                                    "aria-label": instance_title(&instance),
                                    "aria-current": if instance.origin == signed.origin { "true" } else { "false" },
                                    onclick: {
                                        let origin = instance.origin.clone();
                                        move |_| go_to.call(origin.clone())
                                    },
                                    InstanceMark {
                                        name: instance.name.clone().unwrap_or_else(|| instance_name(&instance.origin)),
                                        seed: instance.origin.clone(),
                                        logo: instance.logo.clone(),
                                    }
                                    // The instance shown counts its unread in its own list.
                                    if instance.origin != signed.origin {
                                        InstanceBadge { chat: chat::Shared(instance.chat.clone()), changes: instance.changes.clone() }
                                    }
                                }
                            }
                            button {
                                class: "rail-button",
                                "data-action": "add-instance",
                                title: t.add_instance,
                                "aria-label": t.add_instance,
                                onclick: move |_| signing.set(Some(Signing { failure: None, server: String::new() })),
                                Svg { icon: Icon::Plus }
                            }
                        }
                        div { class: "rail-spacer" }
                        // Every instance tells of its messages, the one shown or not.
                        for instance in instances() {
                            Herald {
                                key: "{instance.origin}",
                                origin: instance.origin.clone(),
                                chat: chat::Shared(instance.chat.clone()),
                                changes: instance.changes.clone(),
                                shown: instance.origin == signed.origin,
                                on_open: move |asked: Opening| {
                                    if active.peek().as_deref() != Some(asked.origin.as_str()) {
                                        go_to.call(asked.origin.clone());
                                    }
                                    opening.set(Some(asked));
                                },
                            }
                        }
                        if signed.identity.is_some() {
                            button {
                                class: "rail-button",
                                "data-action": "encryption",
                                title: t.identity_heading,
                                "aria-label": t.identity_heading,
                                onclick: move |_| encrypting.set(true),
                                Svg { icon: Icon::LockKeyhole }
                            }
                        }
                        {theme_button}
                        button {
                            class: "rail-button",
                            "data-action": "sign-out",
                            title: "{t.sign_out_of} {instance_title(&signed)}",
                            "aria-label": t.sign_out,
                            onclick: {
                                let signed = signed.clone();
                                move |_| {
                                    // Off the interface's thread: the secret store and the server may be slow.
                                    let leaving = signed.clone();
                                    std::thread::spawn(move || leaving.sign_out());
                                    leave.call((signed.origin.clone(), None));
                                }
                            },
                            Svg { icon: Icon::LogOut }
                        }
                    }
                    if let Some(identity) = signed.identity.clone().filter(|_| encrypting()) {
                        // Keyed by the account: another one shown, nothing typed for this one stays.
                        encryption::EncryptionDialog {
                            key: "{signed.origin}",
                            identity,
                            on_close: {
                                let changes = signed.changes.clone();
                                // This computer may be verified now: what is encrypted is read again.
                                move |()| {
                                    encrypting.set(false);
                                    changes.keys();
                                }
                            },
                        }
                    }
                    TimuView {
                        key: "{signed.origin}",
                        origin: signed.origin.clone(),
                        on_set_up_encryption: move |()| encrypting.set(true),
                        chat: chat::Shared(signed.chat.clone()),
                        changes: signed.changes.clone(),
                        opening,
                        on_session_over: {
                            let origin = signed.origin.clone();
                            move |()| leave.call((origin.clone(), Some(Failure::SessionOver)))
                        },
                    }
                }
            },
            // Not reached: without a server shown, the sign-in screen is.
            (None, None) => rsx! {
                div { class: "app", "data-theme": theme().name(), lang: lang_tag(lang) }
            },
        }
    }
}

/// What a server is called in the rail: the first part of its name, or its
/// address for one without a name.
fn instance_name(origin: &str) -> String {
    let host = host(origin);
    let name = host.split(':').next().unwrap_or(host);
    if name.parse::<std::net::IpAddr>().is_ok() || !name.contains('.') {
        return name.to_owned();
    }
    name.split('.').next().unwrap_or(name).to_owned()
}

/// An instance in the rail: its logo once fetched, its initials until then
/// or without one.
#[component]
fn InstanceMark(name: String, seed: String, logo: account::Logo) -> Element {
    let mut image = use_signal(|| None::<std::sync::Arc<str>>);
    use_hook(move || {
        spawn(async move {
            if let Some(fetched) = off_thread(move || logo.image()).await {
                image.set(Some(fetched));
            }
        });
    });
    match image() {
        Some(src) => rsx! { img { class: "instance-logo", src: "{src}", alt: "" } },
        None => rsx! { Avatar { name, seed, size: 32 } },
    }
}

/// What the rail calls a server: the name its administrators gave it,
/// with its address, or its address alone.
fn instance_title(instance: &Signed) -> String {
    match &instance.name {
        Some(name) => format!("{name} · {}", host(&instance.origin)),
        None => host(&instance.origin).to_owned(),
    }
}

/// The server's name, as the person would type it.
pub(super) fn host(origin: &str) -> &str {
    origin.split_once("://").map_or(origin, |(_, rest)| rest)
}

/// What the theme button does: switch to the other theme.
fn theme_label(t: &Texts, theme: Theme) -> &'static str {
    match theme {
        Theme::Light => t.dark_theme,
        Theme::Dark => t.light_theme,
    }
}

/// The language's tag, for the `lang` attribute.
fn lang_tag(lang: Lang) -> &'static str {
    match lang {
        Lang::En => "en",
        Lang::Fr => "fr",
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use amana_desktop::ui::fonts;
    use amana_desktop::ui::headless::Headless;
    use dioxus::prelude::VirtualDom;

    use std::path::{Path, PathBuf};

    use std::collections::{BTreeMap, VecDeque};

    use amana_desktop::core::events::Event;
    use amana_desktop::core::notifications::{Notification, Told};
    use amana_desktop::core::sealing::{Changed, Readiness};
    use amana_desktop::core::timu::{
        Attachment, Conversation, FoundIn, Group, Kind, Message, NewChannel, NewMessage, Notify, Page, People, Person,
        Posting, Presence, PublicChannel, Quote, Reaction, Sealing, SearchHit, Status, Unread, Visibility,
    };

    use super::chat::UploadFailure;
    use super::files::{Opener, Picker};
    use super::microphone::{Microphone, Recording};
    use super::notifier::Notifier;
    use super::speaker::{Playing, Speaker};

    use super::account::{Account, Failure, Found, Signed};
    use super::chat::{Chat, ChatFailure, Encryption, Opened, SendFailure, Standing};
    use super::i18n::Lang;

    /// 2026-12-01 12:00 UTC: the same day in every time zone of Europe.
    const NOON: i64 = 1_796_126_400_000;
    const MINUTE: i64 = 60_000;
    const DAY: i64 = 24 * 60 * MINUTE;

    /// A message of `author` at `at`, saying `body`, as Timu sends it.
    fn said(id: &str, author: &str, at: i64, body: &str) -> Message {
        Message {
            id: id.into(),
            author_subject: author.into(),
            body: body.into(),
            created_at_ms: at,
            reply_count: 0,
            last_reply_at_ms: None,
            quote: None,
            reactions: vec![],
            attachments: vec![],
            edited_at_ms: None,
            deleted: false,
            encrypted: None,
            sealing: None,
            sealed_files: None,
        }
    }

    /// A red square of 4 by 4, in PNG.
    const SHIPIT: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8AARwzEcQCukw/x0F8jngAAAABJRU5ErkJggg==";

    /// A Timu without a server: Camille, a public channel with Hugo of 60 messages, a direct
    /// conversation with him, empty, and a group with Hugo and Inès.
    #[derive(Default)]
    struct FakeChat {
        open: Mutex<Option<ChatFailure>>,
        /// How asking for older messages fails, if it does.
        older: Mutex<Option<ChatFailure>>,
        /// How sending fails, if it does.
        send: Mutex<Option<ChatFailure>>,
        asked: Mutex<Vec<String>>,
        /// What is unread, as Timu counts it.
        unread: Mutex<Vec<Unread>>,
        /// The conversations marked read, and up to which message.
        marked: Mutex<Vec<String>>,
        /// Messages others sent since, by conversation.
        arrived: Mutex<Vec<(String, Message)>>,
        /// A channel the person was added to since.
        joined: Mutex<bool>,
        /// The changes still to tell the screen.
        events: Mutex<VecDeque<Event>>,
        /// The person administers the organization.
        admin: Mutex<bool>,
        /// The messages deleted since.
        deleted: Mutex<Vec<String>>,
        /// The emojis Camille put on messages since: the message, the emoji.
        reacted: Mutex<Vec<(String, String)>>,
        /// The conversations she joined, created or opened since.
        started: Mutex<Vec<Conversation>>,
        /// Her signals that she is typing, or no longer.
        typed: Mutex<Vec<String>>,
        /// #produit is archived, or an announcement channel that Hugo manages.
        archived: Mutex<bool>,
        announcements: Mutex<bool>,
        /// The channels she left.
        left: Mutex<Vec<String>>,
        /// Her status, whether she appears away, and how often she was said to be around.
        status: Mutex<Option<Status>>,
        away: Mutex<bool>,
        seen: Mutex<u32>,
        /// What Timu tells her of, newest first, and how often the app read it.
        notifications: Mutex<Vec<Notification>>,
        notifications_read: Mutex<u32>,
        /// How she hears each conversation she set: its level, muted or not.
        hearing: Mutex<Vec<(String, Notify, bool)>>,
        /// What this computer does with encrypted conversations.
        encryption: Mutex<Encryption>,
        /// The conversation with Hugo is encrypted, since the day after noon, by him.
        sealed: Mutex<bool>,
        /// The members whose identity changed, unaccepted.
        changed: Mutex<Vec<Changed>>,
        /// The keys of what this computer could not read came.
        keys_given: Mutex<bool>,
    }

    impl FakeChat {
        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }

        fn marked(&self) -> Vec<String> {
            self.marked.lock().unwrap().clone()
        }

        /// Tells the screen of a change.
        fn tell(&self, event: Event) {
            self.events.lock().unwrap().push_back(event);
        }

        /// Timu tells her of what Hugo wrote, as `kind`, and says a message came.
        fn tell_of(
            &self,
            id: &str,
            kind: Told,
            conversation: (&str, Option<&str>),
            message: &str,
            thread: Option<&str>,
        ) {
            let notification = Notification {
                id: id.into(),
                kind,
                conversation_id: conversation.0.into(),
                name: conversation.1.map(Into::into),
                message_id: Some(message.into()),
                thread_id: thread.map(Into::into),
                author_subject: "u2".into(),
                body: "Le **devis** <signé>".into(),
                encrypted: false,
                created_at_ms: NOON,
                read: false,
            };
            self.notifications.lock().unwrap().insert(0, notification);
            self.tell(Event::Message {
                conversation: conversation.0.into(),
                message: message.into(),
                parent: thread.map(Into::into),
            });
        }

        /// The app read what Timu tells her of at least once.
        fn notifications_read(&self) -> bool {
            *self.notifications_read.lock().unwrap() > 0
        }

        /// Hugo writes in the conversation, and Timu tells it.
        fn hugo_writes(&self, conversation: &str, id: &str, body: &str) {
            self.arrived.lock().unwrap().push((conversation.into(), said(id, "u2", NOON + 3 * DAY, body)));
            self.tell(Event::Message { conversation: conversation.into(), message: id.into(), parent: None });
        }

        fn conversations(&self) -> Vec<Conversation> {
            let conversation = |id: &str, kind, name: Option<&str>, members: &[&str]| Conversation {
                id: id.into(),
                kind,
                name: name.map(Into::into),
                visibility: if name.is_some() { Visibility::Public } else { Visibility::Private },
                members: members.iter().map(|&member| member.into()).collect(),
                ..Default::default()
            };
            let mut all = vec![
                conversation("a1", Kind::Channel, Some("produit"), &["u1", "u2"]),
                conversation("b2", Kind::Direct, None, &["u1", "u2"]),
                conversation("c3", Kind::Direct, None, &["u1", "u2", "u3"]),
            ];
            if *self.joined.lock().unwrap() {
                all.push(conversation("d4", Kind::Channel, Some("design"), &["u1", "u3"]));
            }
            all.extend(self.started.lock().unwrap().iter().cloned());
            if *self.sealed.lock().unwrap() {
                all[1].encrypted = true;
                all[1].encrypted_by = Some("u2".into());
                all[1].encrypted_at_ms = Some(NOON + DAY);
            }
            all[0].description = "Le produit, ses versions et ses clients".into();
            all[0].managers = vec!["u2".into()];
            all[0].archived = *self.archived.lock().unwrap();
            if *self.announcements.lock().unwrap() {
                all[0].posting = Posting::Managers;
            }
            let left = self.left.lock().unwrap();
            all.retain(|conversation| !left.contains(&conversation.id));
            for (id, level, muted) in self.hearing.lock().unwrap().iter() {
                if let Some(conversation) = all.iter_mut().find(|c| c.id == *id) {
                    conversation.notify = (*level != conversation.own_level()).then_some(*level);
                    conversation.muted = *muted;
                }
            }
            all
        }
    }

    /// Camille, Hugo and Inès.
    fn directory() -> People {
        [("u1", "Camille Laurent", "camille"), ("u2", "Hugo Bernard", "hugo"), ("u3", "Inès Morel", "ines")]
            .map(|(id, name, username)| {
                (id.to_owned(), Person { name: name.into(), email: format!("{username}@amana.test") })
            })
            .into_iter()
            .collect()
    }

    impl Chat for FakeChat {
        fn open(&self) -> Result<Opened, ChatFailure> {
            self.asked.lock().unwrap().push("open".into());
            if let Some(failure) = *self.open.lock().unwrap() {
                return Err(failure);
            }
            Ok(Opened {
                me: "u1".into(),
                people: directory().with_groups(vec![
                    Group { id: "g1".into(), name: "direction".into(), members: vec!["u2".into(), "u9".into()] },
                    Group { id: "g2".into(), name: "compta".into(), members: vec!["u8".into()] },
                ]),
                conversations: FakeChat::conversations(self),
                admin: *self.admin.lock().unwrap(),
            })
        }

        fn conversations(&self) -> Result<Vec<Conversation>, ChatFailure> {
            Ok(FakeChat::conversations(self))
        }

        fn notifications(&self) -> Result<Vec<Notification>, ChatFailure> {
            *self.notifications_read.lock().unwrap() += 1;
            Ok(self.notifications.lock().unwrap().clone())
        }

        fn people(&self) -> Result<People, ChatFailure> {
            Ok(directory())
        }

        fn read_notifications(&self, ids: &[String]) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("read notifications {}", ids.join(" ")).trim_end().to_owned());
            for notification in self.notifications.lock().unwrap().iter_mut() {
                if ids.is_empty() || ids.contains(&notification.id) {
                    notification.read = true;
                }
            }
            Ok(())
        }

        fn unread(&self) -> Result<Vec<Unread>, ChatFailure> {
            Ok(self.unread.lock().unwrap().clone())
        }

        fn mark_read(&self, conversation: &str, message: &str) -> Result<(), ChatFailure> {
            self.marked.lock().unwrap().push(format!("{conversation} {message}"));
            self.unread.lock().unwrap().retain(|counts| counts.conversation_id != conversation);
            Ok(())
        }

        /// Tells the changes as they are told to it; while there are none, a
        /// typing that is not shown, as the server pings a quiet stream, so
        /// that the stream ends once the screen is gone.
        fn listen(&self, on_event: &mut dyn FnMut(Event) -> bool) -> Result<(), ChatFailure> {
            let quiet = || Event::Typing { conversation: "z9".into(), typer: "u2".into(), active: false, parent: None };
            let mut next = Event::Resync;
            while on_event(next) {
                let told = self.events.lock().unwrap().pop_front();
                next = told.unwrap_or_else(|| {
                    std::thread::sleep(Duration::from_millis(20));
                    quiet()
                });
            }
            Ok(())
        }

        /// One: :shipit:, a red square.
        fn custom_emoji(&self) -> Result<Vec<String>, ChatFailure> {
            Ok(vec!["shipit".into()])
        }

        fn emoji_image(&self, name: &str) -> Result<String, ChatFailure> {
            assert_eq!(name, "shipit");
            Ok(SHIPIT.into())
        }

        fn messages(&self, conversation: &str, before: Option<&str>) -> Result<Page, ChatFailure> {
            self.asked.lock().unwrap().push(format!("messages {conversation} {}", before.unwrap_or("-")));
            let mut page = (|| -> Result<Page, ChatFailure> {
                if conversation == "c3" {
                    // Hugo twice in a row, Inès naming Camille, then the next day a reply with its
                    // reactions and its thread.
                    let mut next_day = said("m4", "u2", NOON + DAY, "Je l’ai relancé ce matin.");
                    next_day.quote = Some(Quote {
                        id: "m3".into(),
                        author_subject: "u3".into(),
                        excerpt: "Et le devis ?".into(),
                        deleted: false,
                        encrypted: None,
                        created_at_ms: None,
                    });
                    next_day.reactions =
                        vec![Reaction { emoji: "👀".into(), subjects: vec!["u1".into(), "u3".into()] }];
                    next_day.reply_count = 2;
                    return Ok(Page {
                        messages: vec![
                            said("m1", "u2", NOON, "On fait le point ?"),
                            said("m2", "u2", NOON + 2 * MINUTE, "Avant midi si possible."),
                            said("m3", "u3", NOON + 3 * MINUTE, "@camille et le devis ?"),
                            next_day,
                        ],
                        older: false,
                    });
                }
                if conversation == "b2" && *self.sealed.lock().unwrap() {
                    // One before encryption, then one read, one this computer cannot read, one
                    // from a device Hugo did not verify.
                    let sealed = |id: &str, at: i64, body: &str, sealing: Sealing| Message {
                        encrypted: Some(serde_json::json!({"algorithm": "m.megolm.v1.aes-sha2"})),
                        sealing: Some(sealing),
                        ..said(id, "u2", at, body)
                    };
                    return Ok(Page {
                        messages: vec![
                            said("p1", "u2", NOON, "Avant le chiffrement"),
                            sealed("s1", NOON + DAY + MINUTE, "Entre nous", Sealing::Trusted),
                            sealed("s2", NOON + DAY + 2 * MINUTE, "", Sealing::Unreadable),
                            sealed("s3", NOON + DAY + 3 * MINUTE, "D’un appareil inconnu", Sealing::Untrusted),
                        ],
                        older: false,
                    });
                }
                if conversation != "a1" {
                    return Ok(Page::default());
                }
                if before.is_some()
                    && let Some(failure) = *self.older.lock().unwrap()
                {
                    return Err(failure);
                }
                // The newest is a file sent without a word.
                let message = |n: i64| Message {
                    attachments: if n == 60 {
                        vec![Attachment {
                            id: "f1".into(),
                            name: "devis.pdf".into(),
                            content_type: "application/pdf".into(),
                            size: 2048,
                        }]
                    } else {
                        vec![]
                    },
                    ..said(
                        &format!("m{n}"),
                        if n % 2 == 0 { "u1" } else { "u2" },
                        NOON + n * MINUTE,
                        &if n == 60 { String::new() } else { format!("Message {n}") },
                    )
                };
                Ok(match before {
                    None => Page { messages: (11..=60).map(message).collect(), older: true },
                    Some(_) => Page { messages: (1..=10).map(message).collect(), older: false },
                })
            })()?;
            let deleted = self.deleted.lock().unwrap();
            page.messages.retain(|message| !deleted.contains(&message.id));
            for (id, emoji) in self.reacted.lock().unwrap().iter() {
                if let Some(message) = page.messages.iter_mut().find(|message| message.id == *id) {
                    match message.reactions.iter_mut().find(|reaction| reaction.emoji == *emoji) {
                        Some(reaction) => reaction.subjects.push("u1".into()),
                        None => message.reactions.push(Reaction { emoji: emoji.clone(), subjects: vec!["u1".into()] }),
                    }
                }
            }
            // What others sent since comes last, in the newest page.
            if before.is_none() {
                let arrived = self.arrived.lock().unwrap();
                page.messages.extend(arrived.iter().filter(|(id, _)| id == conversation).map(|(_, m)| m.clone()));
            }
            Ok(page)
        }

        fn send(&self, conversation: &str, message: &NewMessage) -> Result<Message, SendFailure> {
            let changed = self.changed.lock().unwrap().clone();
            let mut asked = self.asked.lock().unwrap();
            let NewMessage { body, mentions, reply_to_id, groups, broadcast, .. } = message;
            asked.push(format!("send {conversation} {body:?} {mentions:?} {reply_to_id:?}"));
            if !groups.is_empty() || broadcast.is_some() {
                asked.push(format!("naming {groups:?} {broadcast:?}"));
            }
            if let Some(failure) = *self.send.lock().unwrap() {
                return Err(failure.into());
            }
            if !changed.is_empty() {
                return Err(SendFailure::IdentityChanged(changed));
            }
            let mut sent = said(&format!("sent{}", asked.len()), "u1", NOON + 2 * DAY, body);
            sent.attachments = message
                .attachments
                .iter()
                .map(|id| Attachment { id: id.clone(), name: id.clone(), content_type: "text/plain".into(), size: 1 })
                .collect();
            Ok(sent)
        }

        /// Changes the text, as Timu does, at the time of the next message.
        fn edit_message(&self, conversation: &str, message: &str, body: &str) -> Result<Message, SendFailure> {
            self.asked.lock().unwrap().push(format!("edit {conversation} {message} {body:?}"));
            if let Some(failure) = *self.send.lock().unwrap() {
                return Err(failure.into());
            }
            let changed = self.changed.lock().unwrap().clone();
            if !changed.is_empty() {
                return Err(SendFailure::IdentityChanged(changed));
            }
            let n: i64 = message.trim_start_matches('m').parse().unwrap_or_default();
            let mut changed = said(message, "u1", NOON + n * MINUTE, body);
            changed.edited_at_ms = Some(NOON + 3 * DAY);
            Ok(changed)
        }

        fn react(&self, conversation: &str, message: &str, emoji: &str, active: bool) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("react {conversation} {message} {emoji} {active}"));
            let mut reacted = self.reacted.lock().unwrap();
            reacted.retain(|(id, it)| !(id == message && it == emoji));
            if active {
                reacted.push((message.into(), emoji.into()));
            }
            Ok(())
        }

        /// Two: support, and compta, which fails to be joined.
        /// In #produit, the messages whose number starts with what is searched, newest first.
        fn search(&self, query: &str) -> Result<Vec<SearchHit>, ChatFailure> {
            let query = query.to_lowercase();
            Ok((1..=60)
                .rev()
                .filter(|n| format!("message {n}").starts_with(&query))
                .map(|n| SearchHit {
                    id: format!("m{n}"),
                    parent_id: None,
                    author_subject: if n % 2 == 0 { "u1".into() } else { "u2".into() },
                    created_at_ms: NOON + n * MINUTE,
                    snippet: format!("Message {n}"),
                    conversation: Some(FoundIn { id: "a1".into(), name: Some("produit".into()), members: vec![] }),
                })
                .collect())
        }

        /// Hugo around and on holiday, Inès away, Camille as she says.
        fn presence(&self) -> Result<Vec<Presence>, ChatFailure> {
            let holiday = Status { emoji: "🌴".into(), text: "En congé".into(), until_ms: None };
            let away = *self.away.lock().unwrap();
            Ok(vec![
                Presence { subject: "u1".into(), active: !away, status: self.status.lock().unwrap().clone(), away },
                Presence { subject: "u2".into(), active: true, status: Some(holiday), away: false },
                Presence { subject: "u3".into(), active: false, status: None, away: false },
            ])
        }

        fn seen(&self) -> Result<(), ChatFailure> {
            *self.seen.lock().unwrap() += 1;
            Ok(())
        }

        fn set_status(&self, status: Option<&Status>) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("status {status:?}"));
            *self.status.lock().unwrap() = status.cloned();
            Ok(())
        }

        fn set_away(&self, away: bool) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("away {away}"));
            *self.away.lock().unwrap() = away;
            Ok(())
        }

        fn set_preferences(&self, conversation: &Conversation, level: Notify, muted: bool) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("preferences {} {level:?} {muted}", conversation.id));
            self.hearing.lock().unwrap().push((conversation.id.clone(), level, muted));
            Ok(())
        }

        fn leave_channel(&self, channel: &str) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("leave {channel}"));
            self.left.lock().unwrap().push(channel.into());
            Ok(())
        }

        fn typing(&self, conversation: &str, active: bool) -> Result<(), ChatFailure> {
            self.typed.lock().unwrap().push(format!("{conversation} {active}"));
            Ok(())
        }

        fn public_channels(&self) -> Result<Vec<PublicChannel>, ChatFailure> {
            let channel = |id: &str, name: &str, description: &str| PublicChannel {
                id: id.into(),
                name: name.into(),
                description: description.into(),
            };
            Ok(vec![channel("e5", "support", "Les demandes des clients"), channel("f6", "compta", "")])
        }

        fn join_channel(&self, channel: &str) -> Result<Conversation, ChatFailure> {
            self.asked.lock().unwrap().push(format!("join {channel}"));
            if channel == "f6" {
                return Err(ChatFailure::Unavailable);
            }
            let joined = Conversation {
                id: channel.into(),
                kind: Kind::Channel,
                name: Some("support".into()),
                visibility: Visibility::Public,
                members: vec!["u1".into(), "u3".into()],
                ..Default::default()
            };
            self.started.lock().unwrap().push(joined.clone());
            Ok(joined)
        }

        fn create_channel(&self, channel: &NewChannel) -> Result<Conversation, ChatFailure> {
            let NewChannel { name, description, visibility, members, encrypted } = channel;
            let sealed = if *encrypted { " encrypted" } else { "" };
            self.asked
                .lock()
                .unwrap()
                .push(format!("create {name:?} {description:?} {visibility:?} {members:?}{sealed}"));
            let mut all = vec!["u1".to_owned()];
            all.extend(members.iter().cloned());
            let created = Conversation {
                id: "n7".into(),
                kind: Kind::Channel,
                name: Some(name.trim().into()),
                visibility: *visibility,
                members: all,
                ..Default::default()
            };
            self.started.lock().unwrap().push(created.clone());
            Ok(created)
        }

        /// Decrypts anew what is shown: once keys are given, the unreadable one reads.
        fn reread(&self, _conversation: &str, messages: Vec<Message>) -> Result<Vec<Message>, ChatFailure> {
            self.asked.lock().unwrap().push("reread".into());
            let given = *self.keys_given.lock().unwrap();
            Ok(messages
                .into_iter()
                .map(|mut message| {
                    if given && message.sealing == Some(Sealing::Unreadable) {
                        message.body = "Enfin lisible".into();
                        message.sealing = Some(Sealing::Trusted);
                    }
                    message
                })
                .collect())
        }

        fn encryption(&self) -> Result<Encryption, ChatFailure> {
            Ok(*self.encryption.lock().unwrap())
        }

        fn encrypt_conversation(&self, conversation: &str) -> Result<Conversation, ChatFailure> {
            self.asked.lock().unwrap().push(format!("encrypt {conversation}"));
            *self.sealed.lock().unwrap() = true;
            FakeChat::conversations(self).into_iter().find(|c| c.id == conversation).ok_or(ChatFailure::Unavailable)
        }

        /// Camille reads what is encrypted; Hugo, on no verified device; Inès has no identity.
        fn readiness(&self, members: &[String]) -> Result<BTreeMap<String, Readiness>, ChatFailure> {
            let of = |member: &str| match member {
                "u1" => Readiness::Ready,
                "u2" => Readiness::NoVerifiedDevice,
                _ => Readiness::NoIdentity,
            };
            Ok(members.iter().map(|member| (member.clone(), of(member))).collect())
        }

        /// Accepts the keys asked, those found changed since staying so.
        fn accept_identities(&self, accepted: &[Changed]) -> Result<(), ChatFailure> {
            let told: Vec<String> = accepted.iter().map(|it| format!("{}:{}", it.subject, it.master_key)).collect();
            self.asked.lock().unwrap().push(format!("accept {}", told.join(" ")));
            self.changed.lock().unwrap().retain(|it| !accepted.contains(it));
            Ok(())
        }

        /// The one Camille shares with Hugo alone is found again.
        fn open_direct(&self, members: &[String], encrypted: bool) -> Result<Conversation, ChatFailure> {
            let sealed = if encrypted { " encrypted" } else { "" };
            self.asked.lock().unwrap().push(format!("direct {members:?}{sealed}"));
            if members == ["u2"] {
                return Ok(FakeChat::conversations(self).into_iter().find(|c| c.id == "b2").unwrap());
            }
            let mut all = vec!["u1".to_owned()];
            all.extend(members.iter().cloned());
            let opened = Conversation {
                id: "g8".into(),
                kind: Kind::Direct,
                name: None,
                visibility: Visibility::Private,
                members: all,
                ..Default::default()
            };
            self.started.lock().unwrap().push(opened.clone());
            Ok(opened)
        }

        fn delete_message(&self, conversation: &str, message: &str) -> Result<(), ChatFailure> {
            self.asked.lock().unwrap().push(format!("delete {conversation} {message}"));
            if let Some(failure) = *self.send.lock().unwrap() {
                return Err(failure);
            }
            self.deleted.lock().unwrap().push(message.into());
            Ok(())
        }

        /// `broken` does not come; an image is :shipit:'s, any other file a few bytes.
        fn download(&self, conversation: &str, attachment: &str) -> Result<Vec<u8>, ChatFailure> {
            self.asked.lock().unwrap().push(format!("download {conversation} {attachment}"));
            match attachment {
                "broken" => Err(ChatFailure::Unavailable),
                // A fifth of a second of a tone, as the desktop records it.
                "voice1" => Ok(amana_desktop::core::voice::encode(&[0.25; 9600]).unwrap()),
                "img1" => {
                    use base64::Engine;
                    let png = SHIPIT.split_once(',').unwrap().1;
                    Ok(base64::engine::general_purpose::STANDARD.decode(png).unwrap())
                }
                _ => Ok(b"%PDF".to_vec()),
            }
        }

        /// Takes any file but `gros.bin`, too big, and `virus.exe`, infected.
        fn upload(&self, conversation: &str, path: &Path) -> Result<Attachment, UploadFailure> {
            let name = super::chat::file_name(path);
            self.asked.lock().unwrap().push(format!("upload {conversation} {name}"));
            match name.as_str() {
                "gros.bin" => Err(UploadFailure::TooBig),
                "virus.exe" => Err(UploadFailure::Infected),
                _ => Ok(Attachment { id: format!("file-{name}"), name, content_type: "text/plain".into(), size: 1 }),
            }
        }
    }

    /// A microphone that hears a second of a tone, or cannot open.
    #[derive(Default)]
    struct FakeMicrophone {
        fails: Mutex<bool>,
    }

    struct FakeRecording;

    impl Microphone for FakeMicrophone {
        fn start(&self) -> Result<Box<dyn Recording>, ()> {
            if *self.fails.lock().unwrap() { Err(()) } else { Ok(Box::new(FakeRecording)) }
        }
    }

    impl Recording for FakeRecording {
        fn stop(self: Box<Self>) -> Vec<f32> {
            (0..48_000).map(|n| (n as f32 / 20.0).sin() * 0.3).collect()
        }
    }

    /// The downloads folder and the system's apps, as told: the files kept, and those opened.
    #[derive(Default)]
    struct FakeOpener {
        kept: Mutex<Vec<(String, usize)>>,
        opened: Mutex<Vec<PathBuf>>,
    }

    impl Opener for FakeOpener {
        fn keep(&self, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
            self.kept.lock().unwrap().push((name.to_owned(), bytes.len()));
            Ok(PathBuf::from("/downloads").join(name))
        }

        fn open(&self, path: &Path) {
            self.opened.lock().unwrap().push(path.to_owned());
        }
    }

    /// A speaker that plays nothing: what it was given, and whether the
    /// sound is over, as told.
    #[derive(Default)]
    struct FakeSpeaker {
        played: Mutex<Vec<usize>>,
        over: Arc<Mutex<bool>>,
        stopped: Arc<Mutex<u32>>,
    }

    struct FakePlaying {
        over: Arc<Mutex<bool>>,
        stopped: Arc<Mutex<u32>>,
    }

    impl Speaker for FakeSpeaker {
        fn play(&self, samples: Vec<f32>) -> Result<Box<dyn Playing>, ()> {
            self.played.lock().unwrap().push(samples.len());
            Ok(Box::new(FakePlaying { over: self.over.clone(), stopped: self.stopped.clone() }))
        }
    }

    impl Playing for FakePlaying {
        fn done(&self) -> bool {
            *self.over.lock().unwrap()
        }

        fn stop(self: Box<Self>) {
            *self.stopped.lock().unwrap() += 1;
        }
    }

    /// A file picker that gives the files it was told to.
    #[derive(Default)]
    struct FakePicker(Mutex<Vec<PathBuf>>);

    /// Notifications shown, as their title and text, and what opening each does.
    #[derive(Default)]
    struct FakeNotifier {
        in_front: Mutex<bool>,
        /// How often the app asked whether it is in front.
        looked: Mutex<u32>,
        shown: Mutex<Vec<(String, String)>>,
        clicks: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
        raised: Mutex<u32>,
    }

    impl FakeNotifier {
        fn shown(&self) -> Vec<(String, String)> {
            self.shown.lock().unwrap().clone()
        }

        fn looked(&self) -> u32 {
            *self.looked.lock().unwrap()
        }

        /// The person opens the notification shown `nth`.
        fn open(&self, nth: usize) {
            let click = self.clicks.lock().unwrap().remove(nth);
            click();
        }
    }

    impl Notifier for FakeNotifier {
        fn in_front(&self) -> bool {
            *self.looked.lock().unwrap() += 1;
            *self.in_front.lock().unwrap()
        }

        fn show(&self, title: &str, body: &str, open: &str, on_click: Box<dyn FnOnce() + Send>) {
            assert_eq!(open, "Ouvrir");
            self.shown.lock().unwrap().push((title.into(), body.into()));
            self.clicks.lock().unwrap().push(on_click);
        }

        fn raise(&self) {
            *self.raised.lock().unwrap() += 1;
        }
    }

    impl Picker for FakePicker {
        fn pick(&self, _title: &str) -> Vec<PathBuf> {
            self.0.lock().unwrap().clone()
        }
    }
    use super::{Start, root};

    /// The server whose session the fake account kept.
    const KEPT: &str = "https://kept.example.org";

    /// An account without a server, answering as told.
    struct Fake {
        last: Option<String>,
        kept: bool,
        /// Other servers whose sessions were kept, after the first.
        others: Vec<String>,
        /// What the server says it takes: passwords, or the browser only.
        found: Result<bool, Failure>,
        sign_in: Result<(), Failure>,
        password: Result<(), Failure>,
        /// How long signing in takes, as if the person were in the browser.
        delay: Duration,
        asked: Mutex<Vec<String>>,
        /// The sign-ins the screen took, to keep.
        accepted: Mutex<Vec<String>>,
        chat: Arc<FakeChat>,
        /// The Timu of the other servers, apart from the first's.
        elsewhere: Arc<FakeChat>,
        picker: Arc<FakePicker>,
        microphone: Arc<FakeMicrophone>,
        opener: Arc<FakeOpener>,
        speaker: Arc<FakeSpeaker>,
        notifier: Arc<FakeNotifier>,
        /// The kept instance's changes, to tell of keys as this computer's device would.
        hub: Mutex<Option<super::live::Hub>>,
    }

    impl Default for Fake {
        fn default() -> Self {
            Self {
                last: None,
                kept: false,
                others: vec![],
                found: Ok(true),
                sign_in: Ok(()),
                password: Ok(()),
                delay: Duration::ZERO,
                asked: Mutex::default(),
                accepted: Mutex::default(),
                chat: Arc::default(),
                elsewhere: Arc::default(),
                picker: Arc::default(),
                microphone: Arc::default(),
                opener: Arc::default(),
                speaker: Arc::default(),
                notifier: Arc::default(),
                hub: Mutex::default(),
            }
        }
    }

    impl Fake {
        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }

        fn accepted(&self) -> Vec<String> {
            self.accepted.lock().unwrap().clone()
        }
    }

    impl Account for Fake {
        fn last_server(&self) -> Option<String> {
            self.last.clone()
        }

        fn servers(&self) -> Vec<String> {
            let mut all: Vec<String> = self.kept.then(|| KEPT.to_owned()).into_iter().collect();
            all.extend(self.others.iter().cloned());
            all
        }

        fn resume(&self, origin: &str) -> Result<Option<Signed>, Failure> {
            let kept = self.servers().iter().any(|it| it == origin);
            let chat = if origin == KEPT { self.chat.clone() } else { self.elsewhere.clone() };
            let signed = kept.then(|| Signed::without_session(origin, chat)).map(|mut signed| {
                if origin == NAMED {
                    signed.name = Some("Mairie de Lyon".into());
                }
                if origin == WITH_LOGO {
                    signed.logo = super::account::Logo::given(LOGO);
                }
                signed
            });
            if let Some(signed) = signed.as_ref().filter(|_| origin == KEPT) {
                *self.hub.lock().unwrap() = Some(signed.changes.clone());
            }
            Ok(signed)
        }

        fn activate(&self, origin: &str) {
            self.asked.lock().unwrap().push(format!("activate {origin}"));
        }

        fn forget(&self, origin: &str) {
            self.asked.lock().unwrap().push(format!("forget {origin}"));
        }

        fn discover(&self, origin: &str) -> Result<Found, Failure> {
            self.asked.lock().unwrap().push(format!("discover {origin}"));
            self.found.map(|password| Found { origin: origin.to_owned(), password })
        }

        fn sign_in(&self, origin: &str) -> Result<Signed, Failure> {
            self.asked.lock().unwrap().push(format!("browser {origin}"));
            std::thread::sleep(self.delay);
            self.sign_in.map(|()| Signed::without_session(origin, self.chat.clone()))
        }

        fn sign_in_with_password(&self, origin: &str, username: &str, password: &str) -> Result<Signed, Failure> {
            self.asked.lock().unwrap().push(format!("password {origin} {username} {password}"));
            std::thread::sleep(self.delay);
            self.password.map(|()| Signed::without_session(origin, self.chat.clone()))
        }

        fn accept(&self, signed: &Signed) {
            self.accepted.lock().unwrap().push(signed.origin.clone());
        }
    }

    fn open_with(fake: &Arc<Fake>) -> Headless {
        open_in(fake, Lang::Fr)
    }

    fn open_in(fake: &Arc<Fake>, lang: Lang) -> Headless {
        let account: Arc<dyn Account> = fake.clone();
        let picker: Arc<dyn Picker> = fake.picker.clone();
        // Never the system's microphone in a test.
        let microphone: Arc<dyn Microphone> = fake.microphone.clone();
        // Nor the person's downloads.
        let opener: Arc<dyn Opener> = fake.opener.clone();
        // Nor its speaker.
        let speaker: Arc<dyn Speaker> = fake.speaker.clone();
        // Nor its notifications.
        let notifier: Arc<dyn Notifier> = fake.notifier.clone();
        let start = Start { lang, ..Start::default() };
        let vdom = VirtualDom::new(root)
            .with_root_context(start)
            .with_root_context(account)
            .with_root_context(picker)
            .with_root_context(microphone)
            .with_root_context(opener)
            .with_root_context(speaker)
            .with_root_context(notifier);
        let mut app = Headless::new(vdom, 1200, 800, 1.0, fonts::shipped_only());
        assert!(app.wait_until(|app| !app.exists(".starting")), "the app is still opening");
        app
    }

    /// Signed in, on Timu.
    fn open() -> Headless {
        open_with(&Arc::new(Fake { kept: true, ..Fake::default() }))
    }

    /// Gives the server's address, and waits for the second step.
    fn find(app: &mut Headless, server: &str) {
        app.type_into(r#"[data-field="server"]"#, server).unwrap();
        app.click(r#"[data-action="continue"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-field="found"]"#)), "the server is found");
    }

    /// Types the person's credentials.
    fn fill(app: &mut Headless) {
        app.type_into(r#"[data-field="username"]"#, "camille").unwrap();
        app.type_into(r#"[data-field="password"]"#, "secret").unwrap();
    }

    #[test]
    fn opens_on_the_kept_session() {
        let app = open();
        assert!(!app.exists(".sign-in"));
        assert_eq!(
            app.attr(r#"[data-action="sign-out"]"#, "title").unwrap().as_deref(),
            Some("Se déconnecter de kept.example.org")
        );
    }

    #[test]
    fn asks_for_the_server_first_suggesting_the_last_one() {
        let fake = Arc::new(Fake { last: Some("https://amana.example.org".into()), ..Fake::default() });
        let app = open_with(&fake);
        assert!(app.exists(".sign-in") && !app.exists(".rail"));
        assert_eq!(
            app.attr(r#"[data-field="server"]"#, "value").unwrap().as_deref(),
            Some("https://amana.example.org")
        );
        // No credentials before the server says it takes them.
        assert!(!app.exists(r#"[data-field="username"]"#) && !app.exists(r#"[data-field="password"]"#));
        assert!(!app.exists(".sign-in-error"));
    }

    #[test]
    fn speaks_the_language_it_opens_in() {
        let fake = Arc::new(Fake { found: Err(Failure::NotAmana), ..Fake::default() });
        let mut english = open_in(&fake, Lang::En);
        assert_eq!(english.attr(".app", "lang").unwrap().as_deref(), Some("en"));
        assert_eq!(english.text(".sign-in-title").unwrap(), "Your Amana server");
        assert_eq!(english.text(r#"[data-action="continue"]"#).unwrap(), "Continue");
        english.type_into(r#"[data-field="server"]"#, "example.org").unwrap();
        english.press_enter();
        assert!(english.wait_until(|app| app.exists(".sign-in-error")));
        assert_eq!(english.text(".sign-in-error").unwrap(), "No Amana server answers at this address.");

        let french = open_in(&fake, Lang::Fr);
        assert_eq!(french.attr(".app", "lang").unwrap().as_deref(), Some("fr"));
        assert_eq!(french.text(".sign-in-title").unwrap(), "Votre instance Amana");
    }

    #[test]
    fn refuses_what_cannot_be_an_address_without_asking_the_server() {
        let fake = Arc::new(Fake::default());
        let mut app = open_with(&fake);
        app.type_into(r#"[data-field="server"]"#, "ftp://example.org").unwrap();
        app.click(r#"[data-action="continue"]"#).unwrap();
        assert_eq!(app.text(".sign-in-error").unwrap(), "Cette adresse n’est pas valide.");
        assert!(fake.asked().is_empty());
    }

    #[test]
    fn tells_why_the_server_cannot_be_used() {
        let fake = Arc::new(Fake { found: Err(Failure::NotAmana), ..Fake::default() });
        let mut app = open_with(&fake);
        app.type_into(r#"[data-field="server"]"#, "example.org").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(".sign-in-error")));
        assert_eq!(app.text(".sign-in-error").unwrap(), "Aucune instance Amana ne répond à cette adresse.");
        assert!(app.exists(r#"[data-field="server"]"#) && !app.exists(r#"[data-field="username"]"#));
    }

    #[test]
    fn signs_in_with_the_password_on_enter() {
        let fake = Arc::new(Fake::default());
        let mut app = open_with(&fake);
        find(&mut app, "amana.example.org");
        assert_eq!(app.text(r#"[data-field="found"]"#).unwrap(), "amana.example.org · Changer d’instance");
        fill(&mut app);
        assert_eq!(app.attr(r#"[data-field="password"]"#, "type").unwrap().as_deref(), Some("password"));
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(".rail")), "signed in");
        assert_eq!(
            fake.asked(),
            ["discover https://amana.example.org", "password https://amana.example.org camille secret"]
        );
        assert_eq!(fake.accepted(), ["https://amana.example.org"], "kept for the next launch");
        assert_eq!(app.text(".content-title").unwrap(), "Timu");
    }

    #[test]
    fn asks_nothing_without_a_username_and_a_password() {
        let fake = Arc::new(Fake::default());
        let mut app = open_with(&fake);
        find(&mut app, "amana.example.org");
        assert!(app.attr(r#"[data-action="sign-in"]"#, "disabled").unwrap().is_some());
        app.type_into(r#"[data-field="username"]"#, "camille").unwrap();
        app.press_enter();
        assert_eq!(fake.asked(), ["discover https://amana.example.org"]);
    }

    #[test]
    fn tells_why_signing_in_failed_and_lets_the_person_try_again() {
        let fake = Arc::new(Fake { password: Err(Failure::WrongCredentials), ..Fake::default() });
        let mut app = open_with(&fake);
        find(&mut app, "example.org");
        fill(&mut app);
        app.click(r#"[data-action="sign-in"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".sign-in-error")));
        assert_eq!(app.text(".sign-in-error").unwrap(), "Identifiant ou mot de passe incorrect.");
        // The password is typed again; the rest stays.
        assert_eq!(app.attr(r#"[data-field="password"]"#, "value").unwrap().as_deref(), Some(""));
        assert_eq!(app.attr(r#"[data-field="username"]"#, "value").unwrap().as_deref(), Some("camille"));
        assert!(app.exists(r#"[data-action="sign-in"]"#));
    }

    #[test]
    fn goes_on_in_the_browser_when_the_server_asks_for_it() {
        let fake = Arc::new(Fake { password: Err(Failure::AccountNeedsBrowser), ..Fake::default() });
        let mut app = open_with(&fake);
        find(&mut app, "amana.example.org");
        fill(&mut app);
        app.click(r#"[data-action="sign-in"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".sign-in-error")));
        assert_eq!(app.text(r#"[data-action="sign-in-browser"]"#).unwrap(), "Continuer dans le navigateur");
        app.click(r#"[data-action="sign-in-browser"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".rail")), "signed in");
        assert_eq!(fake.asked().last().map(String::as_str), Some("browser https://amana.example.org"));
    }

    #[test]
    fn asks_for_no_password_where_the_server_takes_none() {
        let fake = Arc::new(Fake { found: Ok(false), ..Fake::default() });
        let mut app = open_with(&fake);
        find(&mut app, "amana.example.org");
        assert!(!app.exists(r#"[data-field="username"]"#) && !app.exists(r#"[data-field="password"]"#));
        assert!(!app.exists(r#"[data-action="sign-in"]"#));
        app.click(r#"[data-action="sign-in-browser"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".rail")), "signed in");
        assert_eq!(fake.asked(), ["discover https://amana.example.org", "browser https://amana.example.org"]);
    }

    #[test]
    fn goes_back_to_another_server() {
        let fake = Arc::new(Fake::default());
        let mut app = open_with(&fake);
        find(&mut app, "amana.example.org");
        app.click(r#"[data-action="change-server"]"#).unwrap();
        assert!(app.exists(r#"[data-field="server"]"#) && !app.exists(r#"[data-field="username"]"#));
        assert_eq!(app.attr(r#"[data-field="server"]"#, "value").unwrap().as_deref(), Some("amana.example.org"));
    }

    #[test]
    fn waits_for_the_browser_and_drops_a_cancelled_sign_in() {
        let fake = Arc::new(Fake { delay: Duration::from_millis(300), ..Fake::default() });
        let mut app = open_with(&fake);
        find(&mut app, "amana.example.org");
        assert_eq!(app.text(r#"[data-action="sign-in-browser"]"#).unwrap(), "Se connecter avec le navigateur");
        app.click(r#"[data-action="sign-in-browser"]"#).unwrap();
        assert_eq!(app.text(".sign-in-waiting").unwrap(), "Terminez la connexion dans votre navigateur.");
        assert!(app.attr(r#"[data-field="username"]"#, "disabled").unwrap().is_some());

        app.click(r#"[data-action="cancel"]"#).unwrap();
        assert!(app.exists(r#"[data-action="sign-in-browser"]"#));
        // The cancelled sign-in ends, and the app stays where it is.
        std::thread::sleep(Duration::from_millis(400));
        assert!(!app.wait_until(|app| app.exists(".rail")));
        assert!(app.exists(".sign-in"));
        // Gone through all the same, it is not kept.
        assert!(fake.accepted().is_empty());
    }

    #[test]
    fn hears_an_instance_once_for_all_its_listeners() {
        let chat = Arc::new(FakeChat::default());
        let hub = super::live::Hub::new(chat.clone());
        let next = |changes: &mut futures_channel::mpsc::UnboundedReceiver<super::live::Change>| {
            let start = Instant::now();
            loop {
                match changes.try_recv() {
                    // What the fake tells while nothing happens.
                    Ok(super::live::Change::Event(Event::Typing { .. })) => {}
                    Ok(change) => return change,
                    Err(_) if start.elapsed() < Duration::from_secs(2) => std::thread::sleep(Duration::from_millis(5)),
                    Err(_) => panic!("nothing heard"),
                }
            }
        };
        let mut screen = hub.listen();
        assert_eq!(next(&mut screen), super::live::Change::Event(Event::Resync), "the stream opened");
        let mut badge = hub.listen();
        assert_eq!(next(&mut badge), super::live::Change::Event(Event::Resync), "told nothing before");
        chat.tell(Event::Read { conversation: None });
        assert_eq!(next(&mut screen), super::live::Change::Event(Event::Read { conversation: None }));
        assert_eq!(next(&mut badge), super::live::Change::Event(Event::Read { conversation: None }));
    }

    /// Signed in, Timu's conversations listed.
    fn on_timu(fake: &Arc<Fake>) -> Headless {
        let mut app = open_with(fake);
        assert!(app.wait_until(|app| app.count("[data-conversation]") == 3), "the conversations are listed");
        app
    }

    #[test]
    fn lists_the_conversations_and_opens_one() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        assert_eq!(app.text(r#"[data-conversation="a1"] .conversation-name"#).unwrap(), "produit");
        assert_eq!(app.text(r#"[data-conversation="b2"] .conversation-name"#).unwrap(), "Hugo Bernard");
        assert_eq!(app.text(".content-note").unwrap(), "Choisissez une conversation.");

        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50), "the newest page");
        assert_eq!(app.text(".content-title").unwrap(), "produit");
        assert_eq!(app.text(".content-subtitle").unwrap(), "Canal public");
        assert_eq!(app.attr(r#"[data-conversation="a1"]"#, "aria-current").unwrap().as_deref(), Some("page"));
        // Oldest first, each by its author's name.
        assert_eq!(app.text(r#"[data-message="m11"] .message-body"#).unwrap(), "Message 11");
        assert_eq!(app.text(r#"[data-message="m11"] .message-author"#).unwrap(), "Hugo Bernard");
        assert_eq!(app.text(r#"[data-message="m12"] .message-author"#).unwrap(), "Camille Laurent");
        assert_eq!(fake.chat.asked(), ["open", "messages a1 -"]);
    }

    #[test]
    fn reads_older_messages_on_request() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        app.click(r#"[data-action="older"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 60), "the older page, before");
        assert!(app.exists(r#"[data-message="m1"]"#));
        assert!(!app.exists(r#"[data-action="older"]"#), "none older left");
        assert_eq!(fake.chat.asked().last().map(String::as_str), Some("messages a1 m11"));
    }

    #[test]
    fn keeps_what_was_read_when_older_messages_do_not_come() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.older.lock().unwrap() = Some(ChatFailure::Unavailable);
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        app.click(r#"[data-action="older"]"#).unwrap();
        assert!(app.wait_until(|app| app.text(r#"[data-action="older"]"#).ok().as_deref() == Some("Réessayer")));
        assert_eq!(app.count(".message"), 50, "the messages read stay");
        *fake.chat.older.lock().unwrap() = None;
        app.click(r#"[data-action="older"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 60));
        assert_eq!(fake.chat.asked().last().map(String::as_str), Some("messages a1 m11"), "from where it was");
    }

    #[test]
    fn names_a_file_sent_without_a_word() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        assert!(!app.exists(r#"[data-message="m60"] .message-body"#));
        assert_eq!(app.text(r#"[data-message="m60"] .file-name"#).unwrap(), "devis.pdf");
        assert_eq!(app.text(r#"[data-message="m60"] .file-detail"#).unwrap(), "2\u{a0}ko");
    }

    #[test]
    fn invites_to_write_the_first_message() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".first")));
        assert_eq!(app.text(".first-title").unwrap(), "Hugo Bernard");
        assert_eq!(app.text(".first-note").unwrap(), "Écrivez le premier message.");
        assert_eq!(app.text(".content-title").unwrap(), "Hugo Bernard");
        // His username, then his status.
        assert!(app.text(".content-subtitle").unwrap().starts_with("@hugo"));
    }

    /// Signed in, the channel open on its newest messages.
    fn in_channel(fake: &Arc<Fake>) -> Headless {
        let mut app = on_timu(fake);
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        app
    }

    const FIELD: &str = r#"[data-field="message"]"#;

    #[test]
    fn sends_on_enter_and_shows_the_message_in_the_thread() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        assert_eq!(app.attr(FIELD, "placeholder").unwrap().as_deref(), Some("Écrire dans #produit…"));
        assert!(app.attr(r#"[data-action="send"]"#, "disabled").unwrap().is_some(), "nothing to send yet");
        app.type_into(FIELD, "Tu as vu @hugo ?").unwrap();
        assert!(app.attr(r#"[data-action="send"]"#, "disabled").unwrap().is_none());
        app.press_enter();
        assert!(app.wait_until(|app| app.count(".message") == 51), "the message joins the thread");
        assert_eq!(fake.chat.asked().last().map(String::as_str), Some(r#"send a1 "Tu as vu @hugo ?" ["u2"] None"#));
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some(""), "the field is emptied");
        assert!(!app.exists(".pending-message"));
        assert_eq!(app.text(".message-row:last-child .message-body").unwrap(), "Tu as vu @hugo ?");
    }

    #[test]
    fn goes_to_a_new_line_on_shift_enter() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "Un").unwrap();
        app.press_shift_enter();
        app.type_text("deux");
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("Un\ndeux"));
        assert_eq!(app.attr(FIELD, "rows").unwrap().as_deref(), Some("2"));
        assert!(fake.chat.asked().iter().all(|asked| !asked.starts_with("send")), "nothing sent");
    }

    #[test]
    fn sends_no_blank_message() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "   ").unwrap();
        app.press_enter();
        app.click(r#"[data-action="send"]"#).unwrap();
        assert!(fake.chat.asked().iter().all(|asked| !asked.starts_with("send")));
        assert!(app.attr(r#"[data-action="send"]"#, "disabled").unwrap().is_some());
    }

    #[test]
    fn gives_back_a_message_that_did_not_go() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.send.lock().unwrap() = Some(ChatFailure::Unavailable);
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "Bonjour").unwrap();
        app.click(r#"[data-action="send"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="restore-draft"]"#)));
        assert_eq!(app.text(".send-status").unwrap(), "Le message n’a pas pu être envoyé.");
        assert_eq!(app.text(".pending-message .message-body").unwrap(), "Bonjour");
        assert_eq!(app.count(".message"), 50, "not in the thread");
        app.click(r#"[data-action="restore-draft"]"#).unwrap();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("Bonjour"));
        assert!(!app.exists(".pending-message"));
    }

    #[test]
    fn adds_an_emoji_from_the_menu() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "Bien vu").unwrap();
        assert!(!app.exists(".emoji-menu"));
        app.click(r#"[data-action="emoji"]"#).unwrap();
        app.click(r#"[data-emoji="🎉"]"#).unwrap();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("Bien vu🎉"));
        assert!(!app.exists(".emoji-menu"), "closed once chosen");
        // The field kept the focus, its caret at the end.
        app.type_text(" !");
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("Bien vu🎉 !"));
    }

    #[test]
    fn suggests_the_members_to_mention() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="c3"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 4));
        app.type_into(FIELD, "Merci @").unwrap();
        // The others, not the person.
        assert_eq!(app.count(".mention-option"), 2);
        assert!(!app.exists(r#"[data-username="camille"]"#));
        app.type_text("IN");
        assert_eq!(app.count(".mention-option"), 1);
        assert_eq!(app.attr(r#"[data-username="ines"]"#, "aria-selected").unwrap().as_deref(), Some("true"));
        app.press_enter();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("Merci @ines "));
        assert!(!app.exists(".mentions"));
        assert!(fake.chat.asked().iter().all(|asked| !asked.starts_with("send")), "Enter chose, it did not send");
        app.type_text("@");
        app.click(r#"[data-username="hugo"]"#).unwrap();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("Merci @ines @hugo "));
        app.press_enter();
        assert!(app.wait_until(|app| app.count(".message") == 5));
        assert_eq!(
            fake.chat.asked().last().map(String::as_str),
            Some(r#"send c3 "Merci @ines @hugo " ["u3", "u2"] None"#)
        );
    }

    #[test]
    fn answers_a_message_quoting_it() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="c3"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 4));
        assert_eq!(
            app.attr(r#"[data-message="m3"] [data-action="reply"]"#, "aria-label").unwrap().as_deref(),
            Some("Répondre à Inès Morel")
        );
        app.click(r#"[data-message="m3"] [data-action="reply"]"#).unwrap();
        assert_eq!(app.text(".compose-quote .quote strong").unwrap(), "En réponse à Inès Morel");
        assert_eq!(app.text(".compose-quote .quote-excerpt").unwrap(), "@camille et le devis ?");
        app.click(r#"[data-action="cancel-reply"]"#).unwrap();
        assert!(!app.exists(".compose-quote"));
        app.click(r#"[data-message="m3"] [data-action="reply"]"#).unwrap();
        app.type_into(FIELD, "Envoyé hier").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.count(".message") == 5));
        assert_eq!(fake.chat.asked().last().map(String::as_str), Some(r#"send c3 "Envoyé hier" [] Some("m3")"#));
        assert!(!app.exists(".compose-quote"), "the quote went with it");
    }

    /// Files of `size` bytes named `names`, in a folder of the test's own.
    fn files(test: &str, names: &[(&str, usize)]) -> Vec<PathBuf> {
        let folder = std::env::temp_dir().join(format!("amana-desktop-{}-{test}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        names
            .iter()
            .map(|(name, size)| {
                let path = folder.join(name);
                std::fs::write(&path, vec![b'a'; *size]).unwrap();
                path
            })
            .collect()
    }

    #[test]
    fn attaches_files_from_the_picker_and_sends_them() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.picker.0.lock().unwrap() = files("picker", &[("devis.pdf", 2048), ("gros.bin", 10), ("virus.exe", 10)]);
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="attach"]"#).unwrap();
        // A file being sent is a status too: waited for until none is.
        assert!(app.wait_until(|app| app.count(".pending-file") == 3
            && app.count(r#".pending-file [role="status"]"#) + app.count(r#".pending-file [role="alert"]"#) == 3
            && !app.text(".pending-files").unwrap_or_default().contains("Envoi de")
            && app.text(r#"[data-file="devis.pdf"] .file-detail"#).ok().as_deref() == Some("2\u{a0}ko")));
        assert_eq!(app.text(r#"[data-file="gros.bin"] .file-detail"#).unwrap(), "gros.bin dépasse 25 Mo.");
        assert_eq!(
            app.text(r#"[data-file="virus.exe"] .file-detail"#).unwrap(),
            "virus.exe a été refusé par l’antivirus."
        );
        // A file alone is a message.
        assert!(app.attr(r#"[data-action="send"]"#, "disabled").unwrap().is_none());
        app.click(r#"[data-file="virus.exe"] [data-action="remove-file"]"#).unwrap();
        assert_eq!(app.count(".pending-file"), 2);
        app.click(r#"[data-action="send"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 51));
        let asked = fake.chat.asked();
        assert!(asked.contains(&"upload a1 devis.pdf".to_owned()));
        assert_eq!(asked.last().map(String::as_str), Some(r#"send a1 "" [] None"#));
        assert!(!app.exists(".pending-file"), "sent with the message");
        assert_eq!(app.text(".message-row:last-child .file-name").unwrap(), "file-devis.pdf");
    }

    #[test]
    fn attaches_files_dropped_on_the_field() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let dropped = files("drop", &[("photo.png", 10), ("notes.txt", 10)]);
        app.drop_files(".compose-box", &dropped).unwrap();
        // Each file is sent on a thread of its own: waited for until none is being sent.
        assert!(app.wait_until(|app| app.count(".pending-file") == 2
            && !app.text(".pending-files").unwrap_or_default().contains("Envoi de")));
        assert!(fake.chat.asked().contains(&"upload a1 notes.txt".to_owned()));
    }

    #[test]
    fn attaches_ten_files_at_most() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let names: Vec<String> = (1..=12).map(|n| format!("f{n}.txt")).collect();
        let named: Vec<(&str, usize)> = names.iter().map(|name| (name.as_str(), 1)).collect();
        *fake.picker.0.lock().unwrap() = files("ten", &named);
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="attach"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".pending-file") == 10));
        assert_eq!(app.text(".compose-error").unwrap(), "Dix fichiers au plus par message.");
        assert!(app.attr(r#"[data-action="attach"]"#, "disabled").unwrap().is_some());
    }

    const VOICE: &str = r#"[data-file="Message vocal.ogg"]"#;

    #[test]
    fn records_a_voice_message_and_attaches_it() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="voice-start"]"#).unwrap();
        assert!(app.wait_until(|app| app.text(".voice-status").ok().as_deref() == Some("Enregistrement…")));
        assert!(app.attr(r#"[data-action="send"]"#, "disabled").unwrap().is_none(), "sending ends it");
        app.click(r#"[data-action="voice-stop"]"#).unwrap();
        assert!(app.wait_until(|app| {
            app.text(&format!("{VOICE} .file-detail")).ok().as_deref().is_some_and(|d| d.ends_with("ko"))
        }));
        assert!(!app.exists(".voice-status"));
        assert!(fake.chat.asked().contains(&"upload a1 Message vocal.ogg".to_owned()));
        assert!(fake.chat.asked().iter().all(|asked| !asked.starts_with("send")), "attached, not sent");
    }

    #[test]
    fn sends_the_voice_message_when_sending_during_the_recording() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "Écoute ça").unwrap();
        app.click(r#"[data-action="voice-start"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="voice-stop"]:not([disabled])"#)));
        app.click(r#"[data-action="send"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 51), "sent once the voice message is in");
        assert_eq!(fake.chat.asked().last().map(String::as_str), Some(r#"send a1 "Écoute ça" [] None"#));
        assert_eq!(app.text(".message-row:last-child .file-name").unwrap(), "file-Message vocal.ogg");
        assert!(!app.exists(".pending-file"));
    }

    #[test]
    fn drops_a_cancelled_recording() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="voice-start"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="voice-cancel"]"#)));
        app.click(r#"[data-action="voice-cancel"]"#).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        assert!(!app.wait_until(|app| app.exists(".pending-file")), "nothing attached");
        assert!(app.exists(r#"[data-action="voice-start"]"#));
        assert!(fake.chat.asked().iter().all(|asked| !asked.starts_with("upload")));
    }

    #[test]
    fn says_when_the_microphone_does_not_open() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.microphone.fails.lock().unwrap() = true;
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="voice-start"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".compose-error")));
        assert_eq!(app.text(".compose-error").unwrap(), "Enregistrement impossible. Vérifiez le micro et son accès.");
        assert!(app.exists(r#"[data-action="voice-start"]"#), "it can be tried again");
    }

    #[test]
    fn keeps_a_draft_per_conversation() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "À finir").unwrap();
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".first")));
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some(""));
        assert_eq!(app.attr(FIELD, "placeholder").unwrap().as_deref(), Some("Écrire à Hugo Bernard…"));
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("À finir"));
    }

    #[test]
    fn lists_channels_then_direct_messages() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let app = on_timu(&fake);
        assert_eq!(app.count(".section"), 2);
        assert_eq!(app.text(".section:first-child .section-heading").unwrap(), "Canaux");
        assert_eq!(app.text(".section:last-child .section-heading").unwrap(), "Messages directs");
        assert!(app.exists(r#".section:first-child [data-conversation="a1"] .conversation-mark"#));
        // Hugo by his initials, the group by the number of the others.
        assert_eq!(app.text(r#"[data-conversation="b2"] .avatar"#).unwrap(), "HB");
        assert_eq!(app.text(r#"[data-conversation="c3"] .group-badge"#).unwrap(), "2");
        assert_eq!(app.text(r#"[data-conversation="c3"] .conversation-name"#).unwrap(), "Hugo Bernard, Inès Morel");
    }

    #[test]
    fn lays_out_a_conversation_as_the_web_client() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="c3"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 4));
        assert_eq!(app.text(".content-subtitle").unwrap(), "3 membres");
        // A line for each day.
        assert_eq!(app.count(".day"), 2);
        assert_eq!(app.text(r#"[data-message="m1"] .day"#).unwrap(), "1 décembre 2026");
        assert_eq!(app.text(r#"[data-message="m4"] .day"#).unwrap(), "2 décembre 2026");
        // Hugo's second message goes under his first, without his name.
        assert_eq!(app.text(r#"[data-message="m1"] .message-author"#).unwrap(), "Hugo Bernard");
        assert_eq!(app.text(r#"[data-message="m1"] .avatar"#).unwrap(), "HB");
        assert!(!app.exists(r#"[data-message="m2"] .message-author"#));
        assert!(app.exists(r#"[data-message="m2"] .gutter-time"#));
        assert!(app.exists(r#"[data-message="m3"] .message-author"#));
        // Inès names Camille, who reads it.
        assert_eq!(app.text(r#"[data-message="m3"] .mention"#).unwrap(), "@camille");
        assert!(app.exists(r#"[data-message="m3"] .message.for-me .mention-me"#));
        assert!(!app.exists(r#"[data-message="m1"] .for-me"#));
        // The next day: the message quoted, the reactions and the thread.
        assert_eq!(app.text(r#"[data-message="m4"] .quote strong"#).unwrap(), "En réponse à Inès Morel");
        assert_eq!(app.text(r#"[data-message="m4"] .quote-excerpt"#).unwrap(), "Et le devis ?");
        assert_eq!(app.text(r#"[data-message="m4"] .reaction"#).unwrap(), "👀2");
        assert_eq!(app.attr(r#"[data-message="m4"] .reaction"#, "data-mine").unwrap().as_deref(), Some("true"));
        assert_eq!(
            app.attr(r#"[data-message="m4"] .reaction"#, "aria-label").unwrap().as_deref(),
            Some("vous et Inès Morel\u{a0}: 👀")
        );
        assert_eq!(app.text(r#"[data-message="m4"] .thread-summary strong"#).unwrap(), "2 réponses");
    }

    #[test]
    fn asks_to_sign_in_again_once_the_session_is_over() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.open.lock().unwrap() = Some(ChatFailure::SessionOver);
        let mut app = open_with(&fake);
        assert!(app.wait_until(|app| app.exists(".sign-in")), "back to signing in");
        assert_eq!(app.text(".sign-in-error").unwrap(), "Votre session a pris fin. Reconnectez-vous.");
    }

    #[test]
    fn tries_timu_again_when_it_did_not_answer() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.open.lock().unwrap() = Some(ChatFailure::Unavailable);
        let mut app = open_with(&fake);
        assert!(app.wait_until(|app| app.exists(r#"[data-action="retry"]"#)));
        assert_eq!(app.text(".sidebar-note").unwrap(), "Timu ne répond pas. Réessayez.");
        *fake.chat.open.lock().unwrap() = None;
        app.click(r#"[data-action="retry"]"#).unwrap();
        assert!(app.wait_until(|app| app.count("[data-conversation]") == 3));
    }

    #[test]
    fn signs_out() {
        let mut app = open();
        app.click(r#"[data-action="sign-out"]"#).unwrap();
        assert!(app.exists(".sign-in") && !app.exists(".rail"));
    }

    #[test]
    fn opens_on_timu() {
        let app = open();
        // The rail holds the instances, not the apps: Timu is the only one.
        assert_eq!(app.count(".rail [data-app]"), 0);
        assert_eq!(app.count(".rail-instance"), 1);
        assert_eq!(app.text(".content-title").unwrap(), "Timu");
    }

    #[test]
    fn switches_theme_and_back() {
        let mut app = open();
        assert_eq!(app.attr(".app", "data-theme").unwrap().as_deref(), Some("light"));
        app.click(r#"[data-action="theme"]"#).unwrap();
        assert_eq!(app.attr(".app", "data-theme").unwrap().as_deref(), Some("dark"));
        assert_eq!(app.attr(r#"[data-action="theme"]"#, "aria-label").unwrap().as_deref(), Some("Thème clair"));
        app.click(r#"[data-action="theme"]"#).unwrap();
        assert_eq!(app.attr(".app", "data-theme").unwrap().as_deref(), Some("light"));
    }

    #[test]
    fn lays_out_rail_sidebar_and_content_side_by_side() {
        let app = open();
        let (rail_x, _, rail_width, rail_height) = app.rect(".rail").unwrap();
        let (sidebar_x, _, sidebar_width, _) = app.rect(".sidebar").unwrap();
        let (content_x, content_y, content_width, content_height) = app.rect(".content").unwrap();
        assert_eq!((rail_x, rail_width, rail_height), (0.0, 56.0, 800.0));
        assert_eq!((sidebar_x, sidebar_width), (56.0, 248.0));
        // The content fills the rest, as in the web client.
        assert_eq!((content_x, content_y), (56.0 + 248.0, 0.0));
        assert_eq!((content_width, content_height), (1200.0 - content_x, 800.0));
    }

    #[test]
    fn shows_a_message_as_it_comes_in_the_conversation_open_and_reads_it() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        fake.chat.hugo_writes("a1", "m61", "Tu es là ?");
        assert!(app.wait_until(|app| app.count(".message") == 51), "the message joins the thread");
        assert_eq!(app.text(".message-row:last-child .message-body").unwrap(), "Tu es là ?");
        assert!(
            app.wait_until(|_| fake.chat.marked().last().map(String::as_str) == Some("a1 m61")),
            "read as it shows: {:?}",
            fake.chat.marked()
        );
    }

    #[test]
    fn counts_what_is_unread_beside_each_conversation_until_it_is_opened() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.unread.lock().unwrap() = vec![
            Unread { conversation_id: "a1".into(), unread: 4, mentions: 0 },
            Unread { conversation_id: "c3".into(), unread: 2, mentions: 1 },
        ];
        let mut app = on_timu(&fake);
        let badge = |id: &str| format!(r#"[data-conversation="{id}"] .unread"#);
        assert!(app.wait_until(|app| app.exists(&badge("a1"))), "counted");
        assert_eq!(app.text(&badge("a1")).unwrap(), "4");
        assert_eq!(app.attr(&badge("a1"), "aria-label").unwrap().as_deref(), Some("4 messages non lus"));
        // Mentions first.
        assert_eq!(app.text(&badge("c3")).unwrap(), "@1");
        assert_eq!(app.attr(&badge("c3"), "aria-label").unwrap().as_deref(), Some("1 mention non lue"));
        assert!(app.exists(r#"[data-conversation="c3"] .unread-mention"#));
        assert!(!app.exists(&badge("b2")), "nothing unread there");

        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(&badge("a1"))), "read once open");
        assert!(app.wait_until(|_| fake.chat.marked() == ["a1 m60"]), "up to its latest message");
        assert_eq!(app.text(&badge("c3")).unwrap(), "@1", "the others stay unread");

        // Hugo writes in another conversation: counted there.
        fake.chat.unread.lock().unwrap().push(Unread { conversation_id: "b2".into(), unread: 1, mentions: 0 });
        fake.chat.hugo_writes("b2", "n1", "Coucou");
        assert!(app.wait_until(|app| app.text(&badge("b2")).ok().as_deref() == Some("1")), "counted as it comes");
    }

    #[test]
    fn lists_a_conversation_the_person_is_added_to() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        *fake.chat.joined.lock().unwrap() = true;
        fake.chat.tell(Event::Conversation { conversation: "d4".into() });
        assert!(app.wait_until(|app| app.exists(r#"[data-conversation="d4"]"#)), "listed as it comes");
        assert_eq!(app.text(r#"[data-conversation="d4"] .conversation-name"#).unwrap(), "design");
    }

    #[test]
    fn draws_a_message_s_formatting_and_the_people_it_names() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let body = "**Relis _vite_** le `devis`, @camille :\n- https://amana.cloud/devis.\n- ~~vendredi~~\n> cité";
        fake.chat.hugo_writes("a1", "m61", body);
        let last = r#"[data-message="m61"] .message-body"#;
        assert!(app.wait_until(|app| app.exists(last)), "the message comes");
        assert_eq!(app.text(&format!("{last} strong")).unwrap(), "Relis vite");
        assert_eq!(app.text(&format!("{last} strong em")).unwrap(), "vite");
        assert_eq!(app.text(&format!("{last} .code")).unwrap(), "devis");
        assert_eq!(app.text(&format!("{last} .mention-me")).unwrap(), "@camille");
        assert_eq!(app.count(&format!("{last} ul li")), 2);
        assert_eq!(app.text(&format!("{last} .link")).unwrap(), "https://amana.cloud/devis");
        assert_eq!(app.attr(&format!("{last} .link"), "href").unwrap().as_deref(), Some("https://amana.cloud/devis"));
        assert_eq!(app.text(&format!("{last} s")).unwrap(), "vendredi");
        assert_eq!(app.text(&format!("{last} .blockquote")).unwrap(), "cité");
        assert!(!app.text(last).unwrap().contains("**"), "no mark is shown");
    }

    #[test]
    fn shows_the_organization_s_emojis_in_messages_and_reactions() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let mut reacted = said("m61", "u2", NOON + 3 * DAY, "On livre :shipit: ou :inconnu: ?");
        reacted.reactions = vec![Reaction { emoji: ":shipit:".into(), subjects: vec!["u1".into()] }];
        fake.chat.arrived.lock().unwrap().push(("a1".into(), reacted));
        fake.chat.tell(Event::Message { conversation: "a1".into(), message: "m61".into(), parent: None });
        let message = r#"[data-message="m61"]"#;
        assert!(app.wait_until(|app| app.exists(&format!("{message} .message-body .custom-emoji"))), "drawn");
        let image = format!("{message} .message-body .custom-emoji");
        assert_eq!(app.attr(&image, "alt").unwrap().as_deref(), Some(":shipit:"));
        assert_eq!(app.attr(&image, "src").unwrap().as_deref(), Some(SHIPIT));
        assert_eq!(app.count(&format!("{message} .message-body .custom-emoji")), 1, "an unknown name stays text");
        assert!(app.text(&format!("{message} .message-body")).unwrap().contains(":inconnu:"));
        assert!(app.exists(&format!("{message} .reaction .custom-emoji")), "as a reaction too");
    }

    #[test]
    fn names_everyone_those_around_and_a_group_in_a_channel() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "@").unwrap();
        // Hugo, then everyone, those around, and the group with a member here.
        assert_eq!(app.count(".mention-option"), 4);
        assert!(app.exists(r#"[data-username="channel"]"#) && app.exists(r#"[data-username="here"]"#));
        assert!(app.exists(r#"[data-username="direction"]"#) && !app.exists(r#"[data-username="compta"]"#));
        assert!(app.text(r#"[data-username="direction"]"#).unwrap().contains("Groupe direction"));
        app.type_text("dir");
        app.press_enter();
        app.type_text("et @chan");
        app.press_enter();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("@direction et @channel "));
        app.press_enter();
        assert!(app.wait_until(|app| app.count(".message") == 51), "sent");
        assert_eq!(fake.chat.asked().last().map(String::as_str), Some(r#"naming ["g1"] Some("channel")"#));
    }

    #[test]
    fn shows_a_message_to_everyone_as_one_for_the_person() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        fake.chat.hugo_writes("a1", "m61", "@here et @direction : on livre");
        let message = r#"[data-message="m61"]"#;
        assert!(app.wait_until(|app| app.exists(message)), "the message comes");
        assert!(app.exists(&format!("{message} .message.for-me")), "for the person too");
        assert_eq!(app.count(&format!("{message} .mention")), 2);
        assert_eq!(app.attr(&format!("{message} .mention"), "title").unwrap().as_deref(), Some("Les membres présents"));
        assert_eq!(
            app.attr(&format!("{message} .mention:last-child"), "title").unwrap().as_deref(),
            Some("Groupe direction")
        );
    }

    #[test]
    fn changes_the_person_s_message_in_place() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        // Camille's messages are even, Hugo's odd: only hers can be changed.
        assert!(!app.exists(r#"[data-message="m59"] [data-action="edit"]"#));
        assert!(!app.exists(r#"[data-message="m59"] [data-action="delete"]"#), "nor deleted, not being admin");
        app.click(r#"[data-message="m58"] [data-action="edit"]"#).unwrap();
        let field = r#"[data-message="m58"] [data-field="edit"]"#;
        assert_eq!(app.attr(field, "value").unwrap().as_deref(), Some("Message 58"));
        app.type_into(field, " corrigé").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| !app.exists(field)), "saved, the field goes");
        assert!(fake.chat.asked().contains(&r#"edit a1 m58 "Message 58 corrigé""#.to_owned()));
        assert_eq!(app.text(r#"[data-message="m58"] .message-body"#).unwrap(), "Message 58 corrigé");
        assert_eq!(app.text(r#"[data-message="m58"] .edited"#).unwrap(), "(modifié)");

        // Escape stops without saving.
        app.click(r#"[data-message="m56"] [data-action="edit"]"#).unwrap();
        app.type_into(r#"[data-field="edit"]"#, " non").unwrap();
        app.press_escape();
        assert!(!app.exists(r#"[data-field="edit"]"#));
        assert_eq!(app.text(r#"[data-message="m56"] .message-body"#).unwrap(), "Message 56");
        assert!(fake.chat.asked().iter().all(|asked| !asked.starts_with("edit a1 m56")));
    }

    #[test]
    fn says_when_a_change_was_not_saved() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        *fake.chat.send.lock().unwrap() = Some(ChatFailure::Unavailable);
        app.click(r#"[data-message="m58"] [data-action="edit"]"#).unwrap();
        app.type_into(r#"[data-field="edit"]"#, "!").unwrap();
        app.click(r#"[data-action="save-edit"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".edit-failed")), "told");
        assert_eq!(app.text(".edit-failed").unwrap(), "Le message n’a pas pu être modifié.");
        assert_eq!(app.attr(r#"[data-field="edit"]"#, "value").unwrap().as_deref(), Some("Message 58!"), "kept");
    }

    #[test]
    fn deletes_a_message_once_confirmed() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.click(r#"[data-message="m58"] [data-action="delete"]"#).unwrap();
        assert_eq!(app.text(".confirm .grow").unwrap(), "Supprimer ce message ? Il disparaît pour tout le monde.");
        app.click(r#"[data-action="cancel-delete"]"#).unwrap();
        assert!(!app.exists(".confirm"));
        app.click(r#"[data-message="m58"] [data-action="delete"]"#).unwrap();
        app.click(r#"[data-action="confirm-delete"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(r#"[data-message="m58"]"#)), "gone");
        assert!(fake.chat.asked().contains(&"delete a1 m58".to_owned()));
        assert_eq!(app.count(".message"), 49);
    }

    #[test]
    fn lets_an_administrator_delete_anyone_s_message_in_a_channel() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.admin.lock().unwrap() = true;
        let mut app = in_channel(&fake);
        assert!(app.exists(r#"[data-message="m59"] [data-action="delete"]"#));
        assert!(!app.exists(r#"[data-message="m59"] [data-action="edit"]"#), "changed by Hugo alone");
        app.click(r#"[data-conversation="c3"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 4));
        assert!(!app.exists(r#"[data-message="m1"] [data-action="delete"]"#), "not in a direct conversation");
    }

    #[test]
    fn shows_a_deleted_message_kept_for_its_thread() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let mut gone = said("m61", "u2", NOON + 3 * DAY, "");
        gone.deleted = true;
        gone.reply_count = 1;
        fake.chat.arrived.lock().unwrap().push(("a1".into(), gone));
        fake.chat.tell(Event::Message { conversation: "a1".into(), message: "m61".into(), parent: None });
        let message = r#"[data-message="m61"]"#;
        assert!(app.wait_until(|app| app.exists(message)));
        assert_eq!(app.text(&format!("{message} .message-body")).unwrap(), "Ce message a été supprimé.");
        assert!(!app.exists(&format!("{message} [data-action=\"reply\"]")), "nothing to do with it");
    }

    #[test]
    fn finds_any_emoji_by_its_name_in_the_app_s_language() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="emoji"]"#).unwrap();
        // Every group, the organization's own first.
        assert!(app.count(".emoji-picker section") >= 10);
        assert_eq!(app.text(".emoji-picker section h4").unwrap(), "Emojis de l’organisation");
        assert!(app.exists(r#".emoji-picker [data-emoji=":shipit:"] .custom-emoji"#));
        app.type_into(r#"[data-field="emoji-search"]"#, "fusée").unwrap();
        assert!(app.exists(r#"[data-emoji="🚀"]"#));
        assert_eq!(app.attr(r#"[data-emoji="🚀"]"#, "aria-label").unwrap().as_deref(), Some("fusée"));
        assert!(!app.exists(r#"[data-emoji="😀"]"#), "only what it finds");
        app.click(r#"[data-emoji="🚀"]"#).unwrap();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("🚀"));

        app.click(r#"[data-action="emoji"]"#).unwrap();
        app.type_into(r#"[data-field="emoji-search"]"#, "zzzz").unwrap();
        assert_eq!(app.text(".emoji-none").unwrap(), "Aucun résultat pour « zzzz »");
        app.click(r#"[data-action="emoji"]"#).unwrap();
        app.click(r#"[data-action="emoji"]"#).unwrap();
        app.click(r#"[data-emoji=":shipit:"]"#).unwrap();
        assert_eq!(app.attr(FIELD, "value").unwrap().as_deref(), Some("🚀:shipit:"));
    }

    #[test]
    fn reacts_to_a_message_and_takes_the_reaction_back() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let message = r#"[data-message="m59"]"#;
        app.click(&format!("{message} [data-action=\"react\"]")).unwrap();
        assert_eq!(app.count(&format!("{message} .quick-reaction")), 8);
        assert_eq!(
            app.attr(&format!("{message} [data-react=\"🎉\"]"), "aria-label").unwrap().as_deref(),
            Some("Réagir avec 🎉")
        );
        app.click(&format!("{message} [data-react=\"🎉\"]")).unwrap();
        assert!(!app.exists(".quick-reaction"), "closed once chosen");
        assert!(app.wait_until(|app| app.exists(&format!("{message} .reaction[data-mine=\"true\"]"))), "shown");
        assert!(fake.chat.asked().contains(&"react a1 m59 🎉 true".to_owned()));
        assert_eq!(app.attr(&format!("{message} .reaction"), "aria-label").unwrap().as_deref(), Some("vous\u{a0}: 🎉"));

        // The person's own reaction, pressed again, is taken back.
        app.click(&format!("{message} .reaction[data-mine=\"true\"]")).unwrap();
        assert!(app.wait_until(|app| !app.exists(&format!("{message} .reaction[data-mine=\"true\"]"))), "gone");
        assert!(fake.chat.asked().contains(&"react a1 m59 🎉 false".to_owned()));
    }

    #[test]
    fn reacts_with_any_emoji() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let message = r#"[data-message="m59"]"#;
        app.click(&format!("{message} [data-action=\"react\"]")).unwrap();
        app.click(&format!("{message} [data-action=\"more-emoji\"]")).unwrap();
        assert!(app.exists(".reaction-picker .emoji-picker"));
        app.type_into(r#"[data-field="emoji-search"]"#, "fusée").unwrap();
        app.click(r#".reaction-picker [data-emoji="🚀"]"#).unwrap();
        assert!(!app.exists(".reaction-picker"), "closed once chosen");
        assert!(app.wait_until(|app| app.exists(&format!("{message} .reaction"))), "shown");
        assert!(fake.chat.asked().contains(&"react a1 m59 🚀 true".to_owned()));

        // A click beside the dialog closes it, nothing chosen.
        app.click(&format!("{message} [data-action=\"add-reaction\"]")).unwrap();
        assert!(app.exists(".reaction-picker"));
        app.click(".reaction-picker .dialog-header h2").unwrap();
        assert!(app.exists(".reaction-picker"), "a click in it keeps it open");
        let reacted = fake.chat.asked().len();
        app.click_at(5.0, 5.0);
        assert!(!app.exists(".reaction-picker"));
        assert_eq!(fake.chat.asked().len(), reacted, "nothing chosen");
    }

    #[test]
    fn offers_to_start_a_conversation_from_the_sidebar() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let app = on_timu(&fake);
        assert_eq!(
            app.attr(r#"[data-action="create-channel"]"#, "aria-label").unwrap().as_deref(),
            Some("Créer un canal")
        );
        assert_eq!(
            app.attr(r#"[data-action="new-direct"]"#, "aria-label").unwrap().as_deref(),
            Some("Nouvelle discussion")
        );
        assert_eq!(app.text(r#"[data-action="browse-channels"]"#).unwrap(), "Parcourir les canaux");
    }

    #[test]
    fn joins_a_public_channel() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="browse-channels"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#".browse-channels [data-join="e5"]"#)), "listed");
        assert_eq!(app.count(".browse-channels .dialog-row"), 2);
        app.type_into(r#"[data-field="channel-search"]"#, "SUPP").unwrap();
        assert_eq!(app.count(".browse-channels .dialog-row"), 1, "found by name, case ignored");
        app.click(r#"[data-join="e5"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".dialog")), "closed once joined");
        assert!(fake.chat.asked().contains(&"join e5".to_owned()));
        assert_eq!(app.attr(r#"[data-conversation="e5"]"#, "aria-current").unwrap().as_deref(), Some("page"), "opened");
        assert_eq!(app.text(".content-title").unwrap(), "support");
    }

    #[test]
    fn says_when_a_channel_could_not_be_joined() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="browse-channels"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-join="f6"]"#)));
        app.click(r#"[data-join="f6"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".dialog-error")));
        assert!(app.exists(".browse-channels"), "still open");
        app.click(r#"[data-action="close-dialog"]"#).unwrap();
        assert!(!app.exists(".dialog"));
    }

    #[test]
    fn creates_a_channel_with_colleagues() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="create-channel"]"#).unwrap();
        assert!(app.attr(r#"[data-action="create"]"#, "disabled").unwrap().is_some(), "a name first");
        assert_eq!(app.attr(r#"[data-visibility="private"]"#, "aria-checked").unwrap().as_deref(), Some("true"));
        app.type_into(r#"[data-field="channel-name"]"#, "projet-site").unwrap();
        app.type_into(r#"[data-field="channel-description"]"#, "Le nouveau site").unwrap();
        app.click(r#"[data-visibility="public"]"#).unwrap();
        app.type_into(r#"[data-field="member-search"]"#, "ines").unwrap();
        assert_eq!(app.count(".colleague"), 1, "found without the accent");
        app.click(r#"[data-colleague="u3"]"#).unwrap();
        assert!(app.exists(r#"[data-chosen="u3"]"#));
        app.click(r#"[data-action="create"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".dialog")), "closed once created");
        assert!(fake.chat.asked().contains(&r#"create "projet-site" "Le nouveau site" Public ["u3"]"#.to_owned()));
        assert_eq!(app.attr(r#"[data-conversation="n7"]"#, "aria-current").unwrap().as_deref(), Some("page"));
    }

    #[test]
    fn creates_a_private_channel_encrypted_and_a_public_one_not() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="create-channel"]"#).unwrap();
        app.type_into(r#"[data-field="channel-name"]"#, "secret").unwrap();
        app.click(r#"[data-action="encrypt-at-creation"]"#).unwrap();
        // Chosen, then made public: not encrypted, as its option no longer shows.
        app.click(r#"[data-visibility="public"]"#).unwrap();
        assert!(!app.exists(r#"[data-action="encrypt-at-creation"]"#));
        app.click(r#"[data-action="create"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".dialog")));
        assert!(fake.chat.asked().contains(&r#"create "secret" "" Public []"#.to_owned()));

        app.click(r#"[data-action="create-channel"]"#).unwrap();
        app.type_into(r#"[data-field="channel-name"]"#, "secret2").unwrap();
        app.click(r#"[data-action="encrypt-at-creation"]"#).unwrap();
        app.click(r#"[data-action="create"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".dialog")));
        assert!(fake.chat.asked().contains(&r#"create "secret2" "" Private [] encrypted"#.to_owned()));
    }

    #[test]
    fn opens_a_conversation_with_one_colleague_or_several() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="new-direct"]"#).unwrap();
        // Everyone but the person.
        assert_eq!(app.count(".colleague"), 2);
        assert!(!app.exists(r#"[data-colleague="u1"]"#));
        assert!(app.attr(r#"[data-action="open-direct"]"#, "disabled").unwrap().is_some());
        // Enter takes the first found.
        app.type_into(r#"[data-field="recipient-search"]"#, "hug").unwrap();
        app.press_enter();
        assert!(app.exists(r#"[data-chosen="u2"]"#));
        assert_eq!(app.text(r#"[data-action="open-direct"]"#).unwrap(), "Ouvrir la discussion");
        app.click(r#"[data-colleague="u3"]"#).unwrap();
        assert_eq!(app.text(r#"[data-action="open-direct"]"#).unwrap(), "Créer la discussion de groupe");
        app.click(r#"[data-remove="u3"]"#).unwrap();
        assert!(!app.exists(r#"[data-chosen="u3"]"#));
        // Enter in the empty field opens: the conversation with Hugo, found again.
        app.click(r#"[data-field="recipient-search"]"#).unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| !app.exists(".dialog")));
        assert!(fake.chat.asked().contains(&r#"direct ["u2"]"#.to_owned()));
        assert_eq!(app.attr(r#"[data-conversation="b2"]"#, "aria-current").unwrap().as_deref(), Some("page"));
        assert_eq!(app.count("[data-conversation]"), 3, "not listed twice");
    }

    const OTHER: &str = "https://autre.example.org";
    const NAMED: &str = "http://127.0.0.1:8601";
    const WITH_LOGO: &str = "http://127.0.0.1:8602";
    /// One transparent pixel.
    const LOGO: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

    #[test]
    fn calls_an_instance_by_the_name_and_logo_its_administrators_gave_it() {
        let fake = Arc::new(Fake {
            kept: true,
            others: vec![NAMED.into(), WITH_LOGO.into()],
            last: Some(KEPT.into()),
            ..Fake::default()
        });
        let mut app = open_with(&fake);
        assert!(app.wait_until(|app| app.count(".rail-instance") == 3), "all three in the rail");
        let named = format!("[data-instance=\"{NAMED}\"]");
        assert_eq!(app.attr(&named, "title").unwrap().as_deref(), Some("Mairie de Lyon · 127.0.0.1:8601"));
        assert_eq!(app.text(&format!("{named} .avatar")).unwrap(), "ML", "its name's initials, not its address");
        let with_logo = format!("[data-instance=\"{WITH_LOGO}\"]");
        let logo = format!("{with_logo} .instance-logo");
        assert!(app.wait_until(|app| app.exists(&logo)), "once fetched");
        assert_eq!(app.attr(&logo, "src").unwrap().as_deref(), Some(LOGO));
        assert!(!app.exists(&format!("{with_logo} .avatar")), "the logo in the avatar's place");
        assert_eq!(
            app.attr(&with_logo, "title").unwrap().as_deref(),
            Some("127.0.0.1:8602"),
            "its address without a name"
        );
    }

    #[test]
    fn opens_on_every_kept_server_the_last_one_shown() {
        let fake =
            Arc::new(Fake { kept: true, others: vec![OTHER.into()], last: Some(OTHER.into()), ..Fake::default() });
        let mut app = open_with(&fake);
        assert!(app.wait_until(|app| app.count(".rail-instance") == 2), "both in the rail");
        let current = |app: &Headless, origin: &str| {
            app.attr(&format!("[data-instance=\"{origin}\"]"), "aria-current").unwrap().as_deref() == Some("true")
        };
        assert!(current(&app, OTHER) && !current(&app, KEPT), "the last one shown");
        assert_eq!(
            app.attr(&format!("[data-instance=\"{OTHER}\"]"), "title").unwrap().as_deref(),
            Some("autre.example.org")
        );
        assert_eq!(app.text(&format!("[data-instance=\"{OTHER}\"] .avatar")).unwrap(), "AU");
        app.click(&format!("[data-instance=\"{KEPT}\"]")).unwrap();
        assert!(current(&app, KEPT) && !current(&app, OTHER));
        assert!(app.wait_until(|_| fake.asked().contains(&format!("activate {KEPT}"))), "opened there next time");
        assert!(app.wait_until(|app| app.count("[data-conversation]") == 3), "its Timu shown");
    }

    #[test]
    fn adds_a_server_or_goes_back() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="add-instance"]"#).unwrap();
        assert_eq!(app.text(".sign-in-title").unwrap(), "Ajouter une instance Amana");
        assert_eq!(app.attr(r#"[data-field="server"]"#, "value").unwrap().as_deref(), Some(""), "a new one");
        app.click(r#"[data-action="back"]"#).unwrap();
        assert!(app.wait_until(|app| app.count("[data-conversation]") == 3), "back on Timu");

        app.click(r#"[data-action="add-instance"]"#).unwrap();
        find(&mut app, "autre.example.org");
        fill(&mut app);
        app.click(r#"[data-action="sign-in"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".rail-instance") == 2), "added to the rail");
        assert_eq!(fake.accepted(), [OTHER]);
        assert_eq!(
            app.attr(&format!("[data-instance=\"{OTHER}\"]"), "aria-current").unwrap().as_deref(),
            Some("true"),
            "and shown"
        );
    }

    #[test]
    fn signs_out_of_the_server_shown_alone() {
        let fake =
            Arc::new(Fake { kept: true, others: vec![OTHER.into()], last: Some(OTHER.into()), ..Fake::default() });
        let mut app = open_with(&fake);
        assert!(app.wait_until(|app| app.count(".rail-instance") == 2));
        app.click(r#"[data-action="sign-out"]"#).unwrap();
        assert_eq!(app.count(".rail-instance"), 1, "the other stays");
        assert!(!app.exists(".sign-in"));
        assert_eq!(app.attr(&format!("[data-instance=\"{KEPT}\"]"), "aria-current").unwrap().as_deref(), Some("true"));
        assert!(app.wait_until(|_| fake.asked().contains(&format!("forget {OTHER}"))), "no longer kept");
    }

    #[test]
    fn asks_to_sign_in_again_to_a_server_whose_session_is_over() {
        let fake =
            Arc::new(Fake { kept: true, others: vec![OTHER.into()], last: Some(OTHER.into()), ..Fake::default() });
        *fake.elsewhere.open.lock().unwrap() = Some(ChatFailure::SessionOver);
        let mut app = open_with(&fake);
        assert!(app.wait_until(|app| app.exists(".sign-in")), "asked to sign in again");
        assert_eq!(app.attr(r#"[data-field="server"]"#, "value").unwrap().as_deref(), Some(OTHER));
        assert_eq!(app.text(".sign-in-error").unwrap(), "Votre session a pris fin. Reconnectez-vous.");
        assert!(app.exists(r#"[data-action="back"]"#), "the other server is still there");
    }

    #[test]
    fn shows_who_is_typing_in_the_conversation_open() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let typing = |typer: &str, active: bool, parent: Option<&str>| Event::Typing {
            conversation: "a1".into(),
            typer: typer.into(),
            active,
            parent: parent.map(Into::into),
        };
        fake.chat.tell(typing("u2", true, None));
        assert!(app.wait_until(|app| app.text(".typing").unwrap() == "Hugo Bernard est en train d’écrire…"));
        fake.chat.tell(typing("u3", true, None));
        assert!(
            app.wait_until(|app| app.text(".typing").unwrap() == "Hugo Bernard, Inès Morel sont en train d’écrire…")
        );
        fake.chat.tell(typing("u2", false, None));
        fake.chat.tell(typing("u3", false, None));
        assert!(app.wait_until(|app| app.text(".typing").unwrap().is_empty()), "stopped");
        // In a thread, or the person themselves: not shown here.
        fake.chat.tell(typing("u2", true, Some("m11")));
        fake.chat.tell(typing("u1", true, None));
        fake.chat.tell(Event::Conversation { conversation: "a1".into() });
        assert!(app.wait_until(|_| fake.chat.events.lock().unwrap().is_empty()));
        assert!(app.text(".typing").unwrap().is_empty());
    }

    #[test]
    fn tells_while_the_person_types_until_they_send() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.type_into(FIELD, "Je reg").unwrap();
        app.type_text("arde");
        let typed = || fake.chat.typed.lock().unwrap().clone();
        assert!(app.wait_until(|_| typed() == ["a1 true"]), "once, not at every key");
        app.press_enter();
        assert!(app.wait_until(|_| typed() == ["a1 true", "a1 false"]), "no longer once sent");
    }

    #[test]
    fn shows_a_channel_s_details_and_leaves_it() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="channel-details"]"#).unwrap();
        assert_eq!(app.text(".channel-details .dialog-header h2").unwrap(), "Détails du canal");
        assert_eq!(app.text(".channel-description").unwrap(), "Le produit, ses versions et ses clients");
        assert_eq!(app.count(".channel-details [data-member]"), 2);
        assert_eq!(app.text(r#"[data-member="u2"] .badge"#).unwrap(), "Gestionnaire");
        assert!(!app.exists(r#"[data-member="u1"] .badge"#));
        app.click(r#"[data-action="leave"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".dialog")), "closed once left");
        assert!(fake.chat.asked().contains(&"leave a1".to_owned()));
        assert!(!app.exists(r#"[data-conversation="a1"]"#), "no longer listed");
        assert_eq!(app.text(".content-title").unwrap(), "Timu");
    }

    #[test]
    fn sets_how_the_person_hears_a_conversation() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        app.click(r#"[data-action="hearing"]"#).unwrap();
        assert_eq!(app.text(".hearing .dialog-header h2").unwrap(), "Notifications de produit");
        assert_eq!(
            app.attr(r#"[data-level="Mentions"]"#, "aria-checked").unwrap().as_deref(),
            Some("true"),
            "a channel's own level"
        );
        assert_eq!(app.text(r#"[data-level="Mentions"] .choice-default"#).unwrap(), "· par défaut");
        app.click(r#"[data-level="None"]"#).unwrap();
        app.click(r#"[data-action="mute"]"#).unwrap();
        app.click(r#"[data-action="save-hearing"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".dialog")), "closed once saved");
        assert!(fake.chat.asked().contains(&"preferences a1 None true".to_owned()));
        assert!(app.exists(r#"[data-conversation="a1"].muted .muted-mark"#), "steps back in the list");
        assert!(!app.exists(r#"[data-conversation="b2"] .muted-mark"#));

        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(FIELD)));
        app.click(r#"[data-action="hearing"]"#).unwrap();
        assert_eq!(
            app.attr(r#"[data-level="All"]"#, "aria-checked").unwrap().as_deref(),
            Some("true"),
            "a direct one's own level"
        );
        assert_eq!(app.attr(r#"[data-action="mute"]"#, "aria-checked").unwrap().as_deref(), Some("false"));
    }

    #[test]
    fn tells_of_new_messages_while_the_app_is_not_in_front() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let notifier = fake.notifier.clone();
        fake.chat.tell_of("n0", Told::Mention, ("a1", Some("produit")), "m1", None);
        let mut app = on_timu(&fake);
        assert!(app.wait_until(|_| fake.chat.notifications_read()));
        fake.chat.tell_of("n1", Told::Mention, ("a1", Some("produit")), "m2", None);
        fake.chat.tell_of("n2", Told::Reply, ("a1", Some("produit")), "m3", Some("m1"));
        fake.chat.tell_of("n3", Told::Reply, ("b2", None), "m4", None);
        fake.chat.tell_of("n4", Told::Direct, ("b2", None), "m5", None);
        assert!(app.wait_until(|_| notifier.shown().len() == 3), "three at most");
        assert_eq!(
            notifier.shown(),
            [
                ("Hugo Bernard".to_owned(), "Le devis <signé>".to_owned()),
                (
                    "Hugo Bernard a répondu à votre message dans une discussion".to_owned(),
                    "Le devis <signé>".to_owned()
                ),
                ("Hugo Bernard a répondu dans un fil de #produit".to_owned(), "Le devis <signé>".to_owned()),
            ],
            "newest first, none of those there before"
        );

        *notifier.in_front.lock().unwrap() = true;
        let looked = notifier.looked();
        fake.chat.tell_of("n5", Told::Direct, ("b2", None), "m6", None);
        assert!(app.wait_until(|_| notifier.looked() > looked), "whether to show it asked");
        *notifier.in_front.lock().unwrap() = false;
        fake.chat.tell_of("n6", Told::Message, ("a1", Some("produit")), "m7", None);
        assert!(app.wait_until(|_| notifier.shown().len() == 4));
        assert_eq!(notifier.shown()[3].0, "Hugo Bernard dans #produit", "none while in front");
    }

    #[test]
    fn opens_the_message_a_notification_tells_of() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let notifier = fake.notifier.clone();
        let mut app = on_timu(&fake);
        assert!(app.wait_until(|_| fake.chat.notifications_read()));
        fake.chat.tell_of("n1", Told::Reply, ("a1", Some("produit")), "m60", Some("m5"));
        assert!(app.wait_until(|_| notifier.shown().len() == 1));
        notifier.open(0);
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m5"].search-match"#)), "its thread's first message");
        assert_eq!(app.attr(r#"[data-conversation="a1"]"#, "aria-current").unwrap().as_deref(), Some("page"));
        assert_eq!(*notifier.raised.lock().unwrap(), 1, "the window brought in front");
    }

    #[test]
    fn tells_of_another_instance_and_shows_it_once_opened() {
        let fake =
            Arc::new(Fake { kept: true, others: vec![OTHER.into()], last: Some(OTHER.into()), ..Fake::default() });
        let notifier = fake.notifier.clone();
        let mut app = open_with(&fake);
        assert!(app.wait_until(|_| fake.chat.notifications_read() && fake.elsewhere.notifications_read()));
        fake.chat.tell_of("n1", Told::Mention, ("a1", Some("produit")), "m5", None);
        assert!(app.wait_until(|_| notifier.shown().len() == 1), "from the instance not shown");
        notifier.open(0);
        let current = |app: &Headless, origin: &str| {
            app.attr(&format!("[data-instance=\"{origin}\"]"), "aria-current").unwrap().as_deref() == Some("true")
        };
        assert!(app.wait_until(|app| current(app, KEPT)), "its instance shown");
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m5"].search-match"#)));
    }

    #[test]
    fn lists_the_notifications_under_the_bell_and_opens_one() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        fake.chat.tell_of("n1", Told::Direct, ("b2", None), "m4", None);
        fake.chat.tell_of("n2", Told::Mention, ("a1", Some("produit")), "m5", None);
        let mut app = on_timu(&fake);
        let bell = r#"[data-action="notifications"]"#;
        assert!(app.wait_until(|app| app.text(&format!("{bell} .instance-badge")).ok().as_deref() == Some("2")));
        assert_eq!(app.attr(bell, "aria-label").unwrap().as_deref(), Some("Notifications, 2 nouvelles"));
        app.click(bell).unwrap();
        assert_eq!(app.text(".notifications-panel h2").unwrap(), "Notifications");
        assert!(!app.exists(&format!("{bell} .instance-badge")), "seen once looked at");
        assert_eq!(app.count(".notice.not-read"), 2);
        assert_eq!(
            app.text(r#"[data-notification="n2"] .notice-title"#).unwrap(),
            "Hugo Bernard vous a mentionné dans #produit",
            "newest first"
        );
        assert_eq!(app.text(r#"[data-notification="n2"] .notice-body"#).unwrap(), "Le devis <signé>");
        assert!(app.exists(r#"[data-notification="n2"] .notice-mark.mention"#));
        app.click(r#"[data-notification="n2"]"#).unwrap();
        assert!(!app.exists(".notifications-panel"), "closed");
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m5"].search-match"#)), "its message shown");
        assert!(app.wait_until(|_| fake.chat.asked().contains(&"read notifications n2".to_owned())));

        app.click(bell).unwrap();
        assert!(app.wait_until(|app| app.count(".notice.not-read") == 1), "read once opened");
        app.click(r#"[data-action="read-all"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".notice.not-read") == 0));
        assert!(fake.chat.asked().contains(&"read notifications".to_owned()));
        assert!(!app.exists(r#"[data-action="read-all"]"#), "nothing left to read");
        app.click(".panel-overlay").unwrap();
        assert!(!app.exists(".notifications-panel"), "closed by a click beside it");
    }

    #[test]
    fn says_when_nothing_was_told() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        assert!(app.wait_until(|_| fake.chat.notifications_read()));
        app.click(r#"[data-action="notifications"]"#).unwrap();
        assert_eq!(app.text(".notifications-panel .dialog-empty strong").unwrap(), "Rien de nouveau");
        assert_eq!(app.count(".notice"), 0);
    }

    #[test]
    fn offers_no_details_for_a_direct_conversation() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(FIELD)));
        assert!(!app.exists(r#"[data-action="channel-details"]"#));
    }

    #[test]
    fn says_why_the_person_cannot_write_in_a_channel() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.announcements.lock().unwrap() = true;
        let mut app = in_channel(&fake);
        assert!(!app.exists(FIELD), "no field");
        assert_eq!(
            app.text(".closed").unwrap(),
            "Seuls les gestionnaires publient ici. Répondez à une annonce dans son fil."
        );

        *fake.chat.announcements.lock().unwrap() = false;
        *fake.chat.archived.lock().unwrap() = true;
        fake.chat.tell(Event::Conversation { conversation: "a1".into() });
        assert!(
            app.wait_until(|app| app.text(".closed").ok().as_deref()
                == Some("Ce canal est archivé : on peut le lire, plus y écrire."))
        );
    }

    #[test]
    fn lets_an_administrator_post_in_an_announcement_channel() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.announcements.lock().unwrap() = true;
        *fake.chat.admin.lock().unwrap() = true;
        let app = in_channel(&fake);
        assert!(app.exists(FIELD) && !app.exists(".closed"));
    }

    #[test]
    fn shows_who_is_around_and_their_status() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        let dot = |id: &str| format!(r#"[data-conversation="{id}"] .presence-dot"#);
        assert!(app.wait_until(|app| app.exists(&dot("b2"))), "read");
        assert!(fake.chat.seen.lock().unwrap().to_owned() >= 1, "the person is said to be around");
        assert_eq!(app.attr(&dot("b2"), "data-presence").unwrap().as_deref(), Some("active"));
        assert_eq!(app.attr(&dot("b2"), "aria-label").unwrap().as_deref(), Some("Actif"));
        assert_eq!(app.text(r#"[data-conversation="b2"] .status-emoji"#).unwrap(), "🌴");
        assert_eq!(
            app.attr(r#"[data-conversation="b2"] .status-emoji"#, "title").unwrap().as_deref(),
            Some("En congé")
        );
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".content-subtitle .status-words")));
        assert_eq!(app.text(".content-subtitle .status-words").unwrap(), "En congé");
        assert_eq!(app.text(".me-status").unwrap(), "Définir un statut");
    }

    #[test]
    fn sets_the_person_s_status_and_appears_away() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="status"]"#).unwrap();
        app.click(r#"[data-preset="En réunion"]"#).unwrap();
        assert_eq!(app.attr(r#"[data-field="status-text"]"#, "value").unwrap().as_deref(), Some("En réunion"));
        app.click(r#"[data-clear-after="Never"]"#).unwrap();
        app.click(r#"[data-action="appear-away"]"#).unwrap();
        app.click(r#"[data-action="save-status"]"#).unwrap();
        assert!(app.wait_until(|app| !app.exists(".status-dialog")), "closed once saved");
        assert!(
            fake.chat.asked().contains(
                &r#"status Some(Status { emoji: "🗓\u{fe0f}", text: "En réunion", until_ms: None })"#.to_owned()
            )
        );
        assert!(fake.chat.asked().contains(&"away true".to_owned()));
        assert!(app.wait_until(|app| app.text(".me-status").unwrap() == "🗓️ En réunion"), "shown under her name");
        assert!(
            app.wait_until(|app| app.attr(".me .presence-dot", "data-presence").unwrap().as_deref() == Some("away"))
        );

        // Cleared.
        app.click(r#"[data-action="status"]"#).unwrap();
        app.click(r#"[data-action="clear-status"]"#).unwrap();
        assert!(app.wait_until(|app| app.text(".me-status").unwrap() == "Définir un statut"));
        assert!(fake.chat.asked().contains(&"status None".to_owned()));
    }

    #[test]
    fn opens_a_file_of_a_message() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let card = r#"[data-message="m60"] [data-file="f1"]"#;
        assert_eq!(app.attr(card, "aria-label").unwrap().as_deref(), Some("Ouvrir devis.pdf"));
        app.click(card).unwrap();
        assert!(app.wait_until(|_| !fake.opener.opened.lock().unwrap().is_empty()), "opened");
        assert_eq!(*fake.opener.kept.lock().unwrap(), [("devis.pdf".to_owned(), 4)]);
        assert_eq!(*fake.opener.opened.lock().unwrap(), [PathBuf::from("/downloads/devis.pdf")]);
        assert!(fake.chat.asked().contains(&"download a1 f1".to_owned()));
    }

    #[test]
    fn shows_an_image_in_its_message_and_says_when_a_file_does_not_come() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let mut sent = said("m61", "u2", NOON + 3 * DAY, "");
        let file = |id: &str, name: &str, content_type: &str| Attachment {
            id: id.into(),
            name: name.into(),
            content_type: content_type.into(),
            size: 100,
        };
        sent.attachments = vec![file("img1", "capture.png", "image/png"), file("broken", "notes.txt", "text/plain")];
        fake.chat.arrived.lock().unwrap().push(("a1".into(), sent));
        fake.chat.tell(Event::Message { conversation: "a1".into(), message: "m61".into(), parent: None });
        let image = r#"[data-file="img1"] img"#;
        assert!(app.wait_until(|app| app.exists(image)), "shown");
        assert_eq!(app.attr(image, "src").unwrap().as_deref(), Some(SHIPIT));
        app.click(r#"[data-file="broken"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-file="broken"] .file-detail.failed"#)));
        assert_eq!(app.text(r#"[data-file="broken"] .file-detail"#).unwrap(), "notes.txt n’a pas pu être ouvert.");
        assert!(fake.opener.opened.lock().unwrap().is_empty());
        app.click(r#"[data-file="img1"]"#).unwrap();
        assert!(app.wait_until(|_| fake.opener.opened.lock().unwrap().len() == 1), "an image opens too");
    }

    #[test]
    fn plays_a_voice_message_and_stops_it() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = in_channel(&fake);
        let mut sent = said("m61", "u2", NOON + 3 * DAY, "");
        let file = |id: &str| Attachment {
            id: id.into(),
            name: "Message vocal.ogg".into(),
            content_type: "audio/ogg".into(),
            size: 100,
        };
        sent.attachments = vec![file("voice1"), file("broken")];
        fake.chat.arrived.lock().unwrap().push(("a1".into(), sent));
        fake.chat.tell(Event::Message { conversation: "a1".into(), message: "m61".into(), parent: None });
        let player = r#"[data-voice="voice1"]"#;
        assert!(app.wait_until(|app| app.exists(player)));
        assert_eq!(app.attr(player, "aria-label").unwrap().as_deref(), Some("Écouter le message vocal"));
        app.click(player).unwrap();
        assert!(app.wait_until(|app| app.attr(player, "data-state").unwrap().as_deref() == Some("playing")), "playing");
        assert_eq!(*fake.speaker.played.lock().unwrap(), [9600], "the sound as recorded");
        assert_eq!(app.attr(player, "aria-label").unwrap().as_deref(), Some("Arrêter la lecture"));
        app.click(player).unwrap();
        assert_eq!(app.attr(player, "data-state").unwrap().as_deref(), Some("idle"));
        assert_eq!(*fake.speaker.stopped.lock().unwrap(), 1, "stopped");

        // Played to its end: ready to play again.
        app.click(player).unwrap();
        assert!(app.wait_until(|app| app.attr(player, "data-state").unwrap().as_deref() == Some("playing")));
        *fake.speaker.over.lock().unwrap() = true;
        assert!(app.wait_until(|app| app.attr(player, "data-state").unwrap().as_deref() == Some("idle")), "over");

        // One that does not come is a card, to open with another app.
        app.click(r#"[data-voice="broken"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"button.file-card[data-file="broken"]"#)));
    }

    #[test]
    fn finds_a_colleague_and_writes_to_them() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="search"]"#).unwrap();
        app.type_into(r#"[data-field="search"]"#, "@hug").unwrap();
        assert_eq!(app.count("[data-person]"), 1);
        app.press_enter();
        assert!(app.wait_until(|app| !app.exists(".search-dialog")), "closed");
        assert!(app.wait_until(
            |app| app.attr(r#"[data-conversation="b2"]"#, "aria-current").unwrap().as_deref() == Some("page")
        ));
    }

    #[test]
    fn opens_a_message_found_among_older_ones() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-action="search"]"#).unwrap();
        app.type_into(r#"[data-field="search"]"#, "Message 5").unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-hit="m5"]"#)), "found");
        // 59 to 50, then 5: newest first.
        assert_eq!(app.count("[data-hit]"), 11);
        assert_eq!(app.text(r#"[data-hit="m5"] .snippet mark"#).unwrap(), "Message 5");
        app.click(r#"[data-hit="m5"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m5"].search-match"#)), "read from the older ones");
        assert!(fake.chat.asked().contains(&"messages a1 m11".to_owned()));
        assert_eq!(app.count(".search-match"), 1);
        // Brought into view in the list of messages, between the header and the field, which do not scroll.
        let in_view = |app: &Headless| {
            let (_, header_y, _, header_height) = app.rect(".content-header").unwrap();
            let (_, field_y, _, _) = app.rect(".compose").unwrap();
            let (_, y, _, height) = app.rect(r#"[data-message="m5"]"#).unwrap();
            y >= header_y + header_height && y + height <= field_y
        };
        assert!(app.wait_until(in_view), "in view");
        // Another conversation chosen: no longer marked.
        app.click(r#"[data-conversation="c3"]"#).unwrap();
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        assert!(!app.exists(".search-match"));
    }

    #[test]
    fn counts_what_waits_on_the_instance_not_shown() {
        let fake =
            Arc::new(Fake { kept: true, others: vec![OTHER.into()], last: Some(KEPT.into()), ..Fake::default() });
        *fake.elsewhere.unread.lock().unwrap() = vec![Unread { conversation_id: "c3".into(), unread: 2, mentions: 1 }];
        let mut app = open_with(&fake);
        let badge = format!("[data-instance=\"{OTHER}\"] .instance-badge");
        assert!(app.wait_until(|app| app.exists(&badge)), "counted in the background");
        assert_eq!(app.text(&badge).unwrap(), "1");
        assert_eq!(app.attr(&badge, "aria-label").unwrap().as_deref(), Some("1 mention non lue"));
        assert!(!app.exists(&format!("[data-instance=\"{KEPT}\"] .instance-badge")), "not on the one shown");

        // Only unread messages, no mention: a dot.
        *fake.elsewhere.unread.lock().unwrap() = vec![Unread { conversation_id: "b2".into(), unread: 1, mentions: 0 }];
        fake.elsewhere.tell(Event::Read { conversation: None });
        let dot = format!("[data-instance=\"{OTHER}\"] .instance-dot");
        assert!(app.wait_until(|app| app.exists(&dot)));
    }

    /// On Timu, in the conversation with Hugo, encrypted; this computer verified unless said.
    fn in_sealed(fake: &Arc<Fake>) -> Headless {
        *fake.chat.sealed.lock().unwrap() = true;
        let mut app = on_timu(fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 4), "the conversation is read");
        app
    }

    fn verified() -> Encryption {
        Encryption { offered: true, computer: Standing::Verified }
    }

    #[test]
    fn shows_where_encryption_started_and_what_this_computer_cannot_read() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        let app = in_sealed(&fake);
        assert!(app.exists(".content-title .encrypted-mark"), "the conversation is marked encrypted");
        assert!(
            app.text(".encrypted-note").unwrap().starts_with("Hugo Bernard a activé le chiffrement de bout en bout."),
            "who turned it on is told"
        );
        // Between what came before and what came encrypted, the first of which starts a group.
        let order = app.texts(".messages > li");
        let note = order.iter().position(|it| it.contains("a activé le chiffrement")).unwrap();
        assert!(order[note - 1].contains("Avant le chiffrement") && order[note + 1].contains("Entre nous"));
        assert!(order[note + 1].contains("Hugo Bernard"), "its author shown again");
        assert_eq!(
            app.text(r#"[data-sealing="unreadable"]"#).unwrap().trim(),
            "Message chiffré, illisible sur cet ordinateur pour le moment. Vérifiez cet ordinateur depuis le cadenas."
        );
        assert_eq!(
            app.text(r#"[data-sealing="untrusted"]"#).unwrap(),
            "Cet ordinateur n’a pas pu vérifier l’appareil d’où vient ce message."
        );
        assert_eq!(app.count("[data-sealing]"), 2, "the message read from a verified device says nothing more");
        assert!(app.exists(FIELD), "this computer writes in it");
        assert!(!app.exists(r#"[data-action="encrypt"]"#), "encrypted already");
    }

    #[test]
    fn closes_the_field_of_an_encrypted_conversation_until_this_computer_is_verified() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = Encryption { offered: true, computer: Standing::Unverified };
        let app = in_sealed(&fake);
        assert!(!app.exists(FIELD));
        assert_eq!(
            app.text(r#"[data-closed="encryption"] p"#).unwrap(),
            "Cette conversation est chiffrée de bout en bout. Vérifiez cet ordinateur pour lire les nouveaux messages et y répondre."
        );
        assert_eq!(app.text(r#"[data-action="set-up-encryption"]"#).unwrap(), "Configurer le chiffrement");

        // Without an identity yet, it is the identity to create.
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = Encryption { offered: true, computer: Standing::NoIdentity };
        let app = in_sealed(&fake);
        assert!(app.text(r#"[data-closed="encryption"] p"#).unwrap().contains("Créez l’identité de chiffrement"));

        // Its device being registered still, or its standing not read: closed too.
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = Encryption { offered: true, computer: Standing::Unknown };
        let app = in_sealed(&fake);
        assert!(!app.exists(FIELD));
        assert!(
            app.text(r#"[data-closed="encryption"] p"#)
                .unwrap()
                .starts_with("Cette conversation est chiffrée de bout en bout. Impossible de savoir")
        );
    }

    #[test]
    fn encrypts_a_conversation_once_told_who_will_not_read_it() {
        // Not while Timu does not offer it.
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="hearing"]"#)));
        assert!(!app.exists(r#"[data-action="encrypt"]"#), "not offered by Timu");

        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50));
        assert!(!app.exists(r#"[data-action="encrypt"]"#), "a public channel is not encrypted");
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="encrypt"]"#)));
        // Asked for one conversation, it does not encrypt another a notification opens meanwhile.
        assert!(app.wait_until(|_| fake.chat.notifications_read()));
        app.click(r#"[data-action="encrypt"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".encrypt")));
        fake.chat.tell_of("n1", Told::Direct, ("c3", None), "m3", None);
        assert!(app.wait_until(|_| fake.notifier.shown().len() == 1));
        fake.notifier.open(0);
        assert!(app.wait_until(|app| {
            app.attr(r#"[data-conversation="c3"]"#, "aria-current").unwrap().as_deref() == Some("page")
        }));
        assert!(!app.exists(".encrypt"), "closed with its conversation");
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="encrypt"]"#)));
        assert!(!app.exists(".encrypt"), "not opened again by itself");
        app.click(r#"[data-action="encrypt"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-readiness="missing"]"#)), "who cannot read is told");
        assert_eq!(app.text(r#"[data-readiness="missing"] li"#).unwrap(), "Hugo Bernard n’a aucun appareil vérifié.");
        app.click(r#"[data-action="confirm-encrypt"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(".content-title .encrypted-mark")), "marked encrypted");
        assert!(fake.chat.asked().contains(&"encrypt b2".to_owned()));
        assert!(!app.exists(".encrypt"), "the dialog closed");
        assert!(app.wait_until(|app| app.exists(".encrypted-note")), "the conversation read again, with its note");
    }

    #[test]
    fn sends_once_the_changed_identity_of_a_member_is_accepted() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        let mut app = in_sealed(&fake);
        // One that did not go for another reason, which Timu may have kept: not sent again.
        *fake.chat.send.lock().unwrap() = Some(ChatFailure::Unavailable);
        app.type_into(FIELD, "Perdu en route").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(r#"[data-action="restore-draft"]"#)));
        *fake.chat.send.lock().unwrap() = None;
        *fake.chat.changed.lock().unwrap() = vec![hugo_as("K1")];
        app.type_into(FIELD, "Rien que pour toi").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(".identity-changed")), "the person is asked");
        assert!(
            app.text(".identity-changed p").unwrap().starts_with("L’identité de chiffrement de Hugo Bernard a changé.")
        );
        app.click(r#"[data-action="accept-identity"]"#).unwrap();
        assert!(
            app.wait_until(|app| !app.exists(".identity-changed") && app.count(".pending-message") == 1),
            "it went"
        );
        let asked = fake.chat.asked();
        let accepted = asked.iter().position(|it| it == "accept u2:K1").expect("accepted");
        assert!(asked[accepted + 1..].iter().any(|it| it.starts_with(r#"send b2 "Rien que pour toi""#)), "sent again");
        assert!(!asked[accepted + 1..].iter().any(|it| it.contains("Perdu en route")), "the other is not");
        assert_eq!(app.count(r#"[data-action="restore-draft"]"#), 1, "it waits to be taken back still");
    }

    fn hugo_as(master_key: &str) -> Changed {
        Changed { subject: "u2".into(), master_key: master_key.into() }
    }

    #[test]
    fn accepts_the_identity_told_of_not_one_found_since() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        let mut app = in_sealed(&fake);
        *fake.chat.changed.lock().unwrap() = vec![hugo_as("K1")];
        app.type_into(FIELD, "Un").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(".identity-changed")));
        // Hugo's changes again while the person reads the alert: the next message finds it.
        *fake.chat.changed.lock().unwrap() = vec![hugo_as("K2")];
        app.type_into(FIELD, "Deux").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.count(r#"[data-action="restore-draft"]"#) == 2));
        app.click(r#"[data-action="accept-identity"]"#).unwrap();
        // The one told of is asked, not pinned as Hugo's is another now: that one is told of in turn.
        assert!(app.wait_until(|_| fake.chat.asked().iter().any(|it| it == "accept u2:K1")));
        assert!(app.wait_until(|app| app.exists(".identity-changed") && !app.exists(".identity-changed [disabled]")));
        app.click(r#"[data-action="accept-identity"]"#).unwrap();
        assert!(app.wait_until(|_| fake.chat.asked().iter().any(|it| it == "accept u2:K2")));
        assert!(app.wait_until(|app| !app.exists(".identity-changed") && !app.exists(".pending-message")), "both went");
    }

    #[test]
    fn saves_a_change_held_back_once_the_identity_is_accepted() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        *fake.chat.sealed.lock().unwrap() = true;
        fake.chat.arrived.lock().unwrap().push(("b2".into(), {
            let mut mine = said("m7", "u1", NOON + DAY + 10 * MINUTE, "Brouillon");
            mine.encrypted = Some(serde_json::json!({"algorithm": "m.megolm.v1.aes-sha2"}));
            mine.sealing = Some(Sealing::Trusted);
            mine
        }));
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m7"]"#)));
        *fake.chat.changed.lock().unwrap() = vec![hugo_as("K1")];
        app.click(r#"[data-message="m7"] [data-action="edit"]"#).unwrap();
        app.type_into(r#"[data-field="edit"]"#, " final").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(".identity-changed")), "the person is asked");
        app.click(r#"[data-action="accept-identity"]"#).unwrap();
        assert!(
            app.wait_until(|_| fake.chat.asked().iter().filter(|it| it.starts_with("edit b2 m7")).count() == 2),
            "saved again by itself"
        );
        assert!(app.wait_until(|app| !app.exists(r#"[data-field="edit"]"#)), "the change done");
    }

    #[test]
    fn reads_in_place_what_keys_coming_later_open() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        let mut app = in_sealed(&fake);
        assert!(app.exists(r#"[data-message="s2"] [data-sealing="unreadable"]"#));
        let messages = |fake: &Fake| fake.chat.asked().iter().filter(|it| it.starts_with("messages b2")).count();
        let read = messages(&fake);
        *fake.chat.keys_given.lock().unwrap() = true;
        fake.hub.lock().unwrap().as_ref().unwrap().keys();
        assert!(
            app.wait_until(|app| app
                .text(r#"[data-message="s2"] .message-body"#)
                .is_ok_and(|it| it == "Enfin lisible"))
        );
        assert!(!app.exists(r#"[data-sealing="unreadable"]"#));
        assert_eq!(messages(&fake), read, "decrypted here, nothing asked of Timu");
    }

    #[test]
    fn leaves_a_change_typed_further_to_the_person() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = verified();
        *fake.chat.sealed.lock().unwrap() = true;
        fake.chat.arrived.lock().unwrap().push(("b2".into(), {
            let mut mine = said("m7", "u1", NOON + DAY + 10 * MINUTE, "Brouillon");
            mine.encrypted = Some(serde_json::json!({"algorithm": "m.megolm.v1.aes-sha2"}));
            mine.sealing = Some(Sealing::Trusted);
            mine
        }));
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m7"]"#)));
        *fake.chat.changed.lock().unwrap() = vec![hugo_as("K1")];
        app.click(r#"[data-message="m7"] [data-action="edit"]"#).unwrap();
        app.type_into(r#"[data-field="edit"]"#, " final").unwrap();
        app.press_enter();
        assert!(app.wait_until(|app| app.exists(".identity-changed")));
        // Typed in after it was held back, even back to the same text: saved when the person
        // says so, not by itself.
        app.type_into(r#"[data-field="edit"]"#, "x").unwrap();
        app.press_backspace();
        app.click(r#"[data-action="accept-identity"]"#).unwrap();
        assert!(app.wait_until(|_| fake.chat.asked().iter().any(|it| it == "accept u2:K1")));
        assert!(app.wait_until(|app| !app.exists(".identity-changed")));
        assert_eq!(fake.chat.asked().iter().filter(|it| it.starts_with("edit b2 m7")).count(), 1);
        assert!(app.exists(r#"[data-field="edit"]"#), "the change waits");
    }

    #[test]
    fn changes_nothing_encrypted_while_this_computer_s_standing_is_not_known() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        *fake.chat.encryption.lock().unwrap() = Encryption { offered: true, computer: Standing::Unknown };
        *fake.chat.sealed.lock().unwrap() = true;
        fake.chat.arrived.lock().unwrap().push(("b2".into(), {
            let mut mine = said("m7", "u1", NOON + DAY + 10 * MINUTE, "Brouillon");
            mine.encrypted = Some(serde_json::json!({"algorithm": "m.megolm.v1.aes-sha2"}));
            mine.sealing = Some(Sealing::Trusted);
            mine
        }));
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-message="m7"]"#)));
        app.click(r#"[data-message="m7"] [data-action="edit"]"#).unwrap();
        app.type_into(r#"[data-field="edit"]"#, " final").unwrap();
        app.press_enter();
        // Long enough for a change asked to reach Timu.
        let until = Instant::now() + Duration::from_millis(500);
        app.wait_until(|_| Instant::now() > until);
        assert!(fake.chat.asked().iter().all(|it| !it.starts_with("edit b2")), "nothing written");
        assert!(app.exists(r#"[data-field="edit"]"#), "the change waits");
    }
}
