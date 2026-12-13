//! The app: signing in, then Timu, the chat, for now the only one.

mod account;
mod chat;
pub mod i18n;
mod icons;
mod sign_in;
mod timu;

use std::sync::Arc;

use amana_desktop::ui::theme::{self, Theme};
use dioxus::prelude::*;

pub use account::{Account, Live, Offline};
use account::{Failure, Signed, off_thread};
use i18n::{Lang, Texts};
use icons::{Icon, Svg};
use sign_in::SignIn;
use timu::TimuView;

/// How the app opens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Start {
    pub theme: Theme,
    pub lang: Lang,
}

/// What the app shows.
#[derive(Clone)]
enum Screen {
    /// Renewing the session kept from an earlier launch.
    Starting,
    SignIn(Option<Failure>),
    Signed(Signed),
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
    let mut theme = use_signal(|| start.theme);
    let css = use_hook(theme::stylesheet);
    let mut screen = use_signal(|| Screen::Starting);

    use_hook(move || {
        spawn(async move {
            let resumed = off_thread(move || account.resume()).await;
            screen.set(match resumed {
                Ok(Some(signed)) => Screen::Signed(signed),
                Ok(None) => Screen::SignIn(None),
                Err(failure) => Screen::SignIn(Some(failure)),
            });
        })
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

    rsx! {
        style { {css} }
        match screen() {
            Screen::Starting => rsx! {
                div { class: "app starting", "data-theme": theme().name(), lang: lang_tag(lang), "aria-busy": "true",
                    p { class: "starting-text", {t.starting} }
                }
            },
            Screen::SignIn(failure) => rsx! {
                div { class: "app", "data-theme": theme().name(), lang: lang_tag(lang),
                    SignIn { failure, on_signed: move |signed| screen.set(Screen::Signed(signed)) }
                }
            },
            Screen::Signed(signed) => rsx! {
                div { class: "app", "data-theme": theme().name(), lang: lang_tag(lang),
                    nav { class: "rail", "aria-label": t.applications,
                        button {
                            class: "rail-button",
                            "data-app": "timu",
                            title: t.timu,
                            "aria-label": t.timu,
                            "aria-current": "page",
                            Svg { icon: Icon::MessagesSquare }
                        }
                        div { class: "rail-spacer" }
                        {theme_button}
                        button {
                            class: "rail-button",
                            "data-action": "sign-out",
                            title: "{t.sign_out_of} {host(&signed.origin)}",
                            "aria-label": t.sign_out,
                            onclick: move |_| {
                                // Off the interface's thread: the secret store and the server may be slow.
                                let signed = signed.clone();
                                std::thread::spawn(move || signed.sign_out());
                                screen.set(Screen::SignIn(None));
                            },
                            Svg { icon: Icon::LogOut }
                        }
                    }
                    TimuView {
                        key: "{signed.origin}",
                        chat: chat::Shared(signed.chat.clone()),
                        on_session_over: move |()| screen.set(Screen::SignIn(Some(Failure::SessionOver))),
                    }
                }
            },
        }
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
    use std::time::Duration;

    use amana_desktop::ui::fonts;
    use amana_desktop::ui::headless::Headless;
    use dioxus::prelude::VirtualDom;

    use amana_desktop::core::timu::{Attachment, Conversation, Kind, Message, Page};

    use super::account::{Account, Failure, Found, Signed};
    use super::chat::{Chat, ChatFailure, Opened};
    use super::i18n::Lang;

    /// A Timu without a server: Camille, a channel with Hugo of 60 messages, and a direct
    /// conversation with him, empty.
    #[derive(Default)]
    struct FakeChat {
        open: Mutex<Option<ChatFailure>>,
        /// How asking for older messages fails, if it does.
        older: Mutex<Option<ChatFailure>>,
        asked: Mutex<Vec<String>>,
    }

    impl FakeChat {
        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl Chat for FakeChat {
        fn open(&self) -> Result<Opened, ChatFailure> {
            self.asked.lock().unwrap().push("open".into());
            if let Some(failure) = *self.open.lock().unwrap() {
                return Err(failure);
            }
            let conversation = |id: &str, kind, name: Option<&str>| Conversation {
                id: id.into(),
                kind,
                name: name.map(Into::into),
                members: vec!["u1".into(), "u2".into()],
            };
            Ok(Opened {
                me: "u1".into(),
                people: [("u1", "Camille Laurent"), ("u2", "Hugo Bernard")]
                    .map(|(id, name)| (id.to_owned(), name.to_owned()))
                    .into_iter()
                    .collect(),
                conversations: vec![
                    conversation("a1", Kind::Channel, Some("produit")),
                    conversation("b2", Kind::Direct, None),
                ],
            })
        }

        fn messages(&self, conversation: &str, before: Option<&str>) -> Result<Page, ChatFailure> {
            self.asked.lock().unwrap().push(format!("messages {conversation} {}", before.unwrap_or("-")));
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
                id: format!("m{n}"),
                author_subject: if n % 2 == 0 { "u1" } else { "u2" }.into(),
                body: if n == 60 { String::new() } else { format!("Message {n}") },
                created_at_ms: n,
                reply_count: 0,
                reactions: vec![],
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
            };
            Ok(match before {
                None => Page { messages: (11..=60).map(message).collect(), older: true },
                Some(_) => Page { messages: (1..=10).map(message).collect(), older: false },
            })
        }
    }
    use super::{Start, root};

    /// An account without a server, answering as told.
    struct Fake {
        last: Option<String>,
        kept: bool,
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
    }

    impl Default for Fake {
        fn default() -> Self {
            Self {
                last: None,
                kept: false,
                found: Ok(true),
                sign_in: Ok(()),
                password: Ok(()),
                delay: Duration::ZERO,
                asked: Mutex::default(),
                accepted: Mutex::default(),
                chat: Arc::default(),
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

        fn resume(&self) -> Result<Option<Signed>, Failure> {
            Ok(self.kept.then(|| Signed::without_session("https://kept.example.org", self.chat.clone())))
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
        let start = Start { lang, ..Start::default() };
        let vdom = VirtualDom::new(root).with_root_context(start).with_root_context(account);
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

    /// Signed in, Timu's conversations listed.
    fn on_timu(fake: &Arc<Fake>) -> Headless {
        let mut app = open_with(fake);
        assert!(app.wait_until(|app| app.count(".conversation") == 2), "the conversations are listed");
        app
    }

    #[test]
    fn lists_the_conversations_and_opens_one() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        assert_eq!(app.text(r#"[data-conversation="a1"]"#).unwrap(), "# produit");
        assert_eq!(app.text(r#"[data-conversation="b2"]"#).unwrap(), "Hugo Bernard");
        assert_eq!(app.text(".content-note").unwrap(), "Choisissez une conversation.");

        app.click(r#"[data-conversation="a1"]"#).unwrap();
        assert!(app.wait_until(|app| app.count(".message") == 50), "the newest page");
        assert_eq!(app.text(".content-title").unwrap(), "# produit");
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
        assert_eq!(app.text(r#"[data-message="m60"] .message-attachment"#).unwrap(), "devis.pdf");
    }

    #[test]
    fn says_when_a_conversation_has_no_message() {
        let fake = Arc::new(Fake { kept: true, ..Fake::default() });
        let mut app = on_timu(&fake);
        app.click(r#"[data-conversation="b2"]"#).unwrap();
        assert!(
            app.wait_until(|app| app.text(".content-note").ok().as_deref() == Some("Aucun message pour l’instant."))
        );
        assert_eq!(app.text(".content-title").unwrap(), "Hugo Bernard");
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
        assert!(app.wait_until(|app| app.count(".conversation") == 2));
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
        assert_eq!(app.count(".rail [data-app]"), 1);
        assert_eq!(app.attr(r#"[data-app="timu"]"#, "aria-current").unwrap().as_deref(), Some("page"));
        assert_eq!(app.attr(r#"[data-app="timu"]"#, "aria-label").unwrap().as_deref(), Some("Timu"));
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
        // The content fills the rest, inside its 8 px margin.
        assert_eq!((content_x, content_y), (56.0 + 248.0 + 8.0, 8.0));
        assert_eq!((content_width, content_height), (1200.0 - content_x - 8.0, 800.0 - 16.0));
    }
}
