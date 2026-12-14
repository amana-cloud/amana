//! The account's encryption identity, as the person sees it in the app: made
//! here the first time, its recovery key shown once and said kept before
//! anything is made; this computer verified with that key; or a new identity
//! made with the password when the key is lost. What the web client's devices
//! page offers, for this computer's device.

use std::sync::{Arc, Mutex};

use amana_desktop::core::device::Device;
use amana_desktop::core::identity::{self, Refusal, State};
use amana_desktop::core::session::Session;
use dioxus::prelude::*;
use matrix_sdk_crypto::secret_storage::SecretStorageKey;

use super::account::off_thread;
use super::dialog::Dialog;
use super::i18n::{Lang, Texts};
use super::icons::{Icon, Svg};

/// What the app asks of the account's identity. Every call blocks.
pub trait Identity: Send + Sync + 'static {
    /// The identity as it is now; none while this computer's device is not ready yet.
    fn state(&self) -> Result<Option<State>, Refusal>;
    fn create(&self, key: &SecretStorageKey) -> Result<State, Refusal>;
    fn recover(&self, typed: &str) -> Result<State, Refusal>;
    fn reset(&self, key: &SecretStorageKey, password: &str) -> Result<State, Refusal>;
    /// Finishes the identity this computer began, with the recovery key chosen then.
    fn resume(&self, typed: &str) -> Result<State, Refusal>;
}

/// This computer's device, once registered: what the identity is asked through.
pub type Slot = Arc<Mutex<Option<Arc<Device>>>>;

/// The identity through the session's device.
pub struct Live {
    session: Arc<Session>,
    device: Slot,
}

impl Live {
    pub fn new(session: Arc<Session>, device: Slot) -> Self {
        Self { session, device }
    }

    fn with<T>(&self, call: impl FnOnce(&Device, &str) -> Result<T, Refusal>) -> Result<Option<T>, Refusal> {
        let device = self.device.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let Some(device) = device else { return Ok(None) };
        let token = self.session.call(|token| Ok(token.to_owned()))?;
        call(&device, &token).map(Some)
    }

    fn ready<T>(&self, call: impl FnOnce(&Device, &str) -> Result<T, Refusal>) -> Result<T, Refusal> {
        self.with(call)?.ok_or(Refusal::Failed(amana_desktop::core::http::Error::Network("not ready".into())))
    }
}

impl Identity for Live {
    fn state(&self) -> Result<Option<State>, Refusal> {
        self.with(identity::state)
    }

    fn create(&self, key: &SecretStorageKey) -> Result<State, Refusal> {
        self.ready(|device, token| identity::create(device, token, key))
    }

    fn recover(&self, typed: &str) -> Result<State, Refusal> {
        self.ready(|device, token| identity::recover(device, token, typed))
    }

    fn reset(&self, key: &SecretStorageKey, password: &str) -> Result<State, Refusal> {
        self.ready(|device, token| identity::reset(device, token, key, password))
    }

    fn resume(&self, typed: &str) -> Result<State, Refusal> {
        self.ready(|device, token| identity::resume(device, token, typed))
    }
}

/// The identity, shared with the interface: two are the same when they are the same one.
#[derive(Clone)]
pub struct Shared(pub Arc<dyn Identity>);

impl PartialEq for Shared {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// What the person is told of a refusal.
fn said(t: &Texts, refusal: &Refusal) -> &'static str {
    match refusal {
        Refusal::OtherKey => t.identity_other_key,
        Refusal::NotAKey => t.identity_not_a_key,
        Refusal::StorageElsewhere => t.identity_storage_elsewhere,
        Refusal::NotStored => t.identity_incomplete,
        Refusal::WrongPassword => t.identity_password_wrong,
        Refusal::NoPassword => t.identity_password_unavailable,
        Refusal::TooMany => t.identity_too_many,
        Refusal::Elsewhere | Refusal::Failed(_) => t.identity_failed,
    }
}

/// Where the person is in the dialog.
#[derive(Clone, PartialEq)]
enum Step {
    /// Reading the identity.
    Reading,
    /// This computer's device is not registered yet.
    NotReady,
    /// The identity could not be read.
    Unavailable,
    Shown(State),
}

#[component]
pub fn EncryptionDialog(identity: Shared, on_close: EventHandler<()>) -> Element {
    let t = use_context::<Lang>().texts();
    let mut step = use_signal(|| Step::Reading);
    // The recovery key shown, for a new identity or one made anew.
    let mut key = use_signal(|| None::<SecretStorageKey>);
    let mut resetting = use_signal(|| false);
    // The new recovery key of a reset, said kept: nothing is replaced before.
    let mut kept = use_signal(|| false);
    let mut typed = use_signal(String::new);
    let mut password = use_signal(String::new);
    let mut busy = use_signal(|| false);
    let mut refusal = use_signal(|| None::<&'static str>);
    let read = use_callback({
        let identity = identity.clone();
        move |()| {
            let identity = identity.clone();
            spawn(async move {
                step.set(match off_thread(move || identity.0.state()).await {
                    Ok(Some(state)) => Step::Shown(state),
                    Ok(None) => Step::NotReady,
                    Err(_) => Step::Unavailable,
                });
            });
        }
    });
    use_hook(move || read.call(()));
    // Runs one of the identity's calls, the dialog waiting on it; done, shows the identity anew.
    let run = use_callback(move |call: Arc<dyn Fn() -> Result<State, Refusal> + Send + Sync>| {
        busy.set(true);
        refusal.set(None);
        spawn(async move {
            match off_thread(move || call()).await {
                Ok(state) => {
                    key.set(None);
                    resetting.set(false);
                    kept.set(false);
                    password.set(String::new());
                    typed.set(String::new());
                    step.set(Step::Shown(state));
                }
                Err(error) => refusal.set(Some(said(t, &error))),
            }
            busy.set(false);
        });
    });
    let shown_key = key().map(|key| key.to_base58());
    rsx! {
        Dialog { title: t.identity_heading, class: "encryption", on_close,
            div { class: "dialog-body",
                match step() {
                    Step::Reading => rsx! { p { class: "dialog-note", role: "status", {t.loading} } },
                    Step::NotReady => rsx! { p { class: "dialog-note", {t.identity_not_ready} } },
                    Step::Unavailable => rsx! { p { class: "dialog-note", {t.identity_unavailable} } },
                    Step::Shown(state) if state.published && state.signed && state.stored => rsx! {
                        p { "data-state": "ready", {t.identity_ready} }
                    },
                    // Begun here with a recovery key: only that key finishes it, typed again.
                    Step::Shown(state) if state.started && (state.ours || !state.published) && !resetting() => rsx! {
                        p { {t.identity_resume} }
                        label { class: "field-label", r#for: "recovery-key", {t.identity_recovery_key_label} }
                        div { class: "field-with-mark",
                            Svg { icon: Icon::LockKeyhole }
                            input {
                                id: "recovery-key",
                                "data-field": "recovery-key",
                                value: "{typed}",
                                oninput: move |event: FormEvent| typed.set(event.value()),
                            }
                        }
                        button {
                            class: "small-button primary",
                            "data-action": "identity-resume",
                            disabled: busy() || typed().trim().is_empty(),
                            onclick: {
                                let identity = identity.clone();
                                move |_| {
                                    let (identity, typed) = (identity.clone(), typed());
                                    run.call(Arc::new(move || identity.0.resume(&typed)));
                                }
                            },
                            {if busy() { t.identity_creating } else { t.identity_finish }}
                        }
                        if state.published {
                            button {
                                class: "link-button",
                                "data-action": "identity-lost-key",
                                onclick: move |_| {
                                    refusal.set(None);
                                    resetting.set(true);
                                    key.set(Some(identity::new_key()));
                                },
                                {t.identity_lost_key}
                            }
                        }
                    },
                    // None yet: made here, once its recovery key is said kept.
                    Step::Shown(state) if !state.published => rsx! {
                        p { {t.identity_none} }
                        if let Some(shown) = shown_key.clone() {
                            p { {t.identity_recovery_key} }
                            code { class: "recovery-key", "data-recovery-key": "{shown}", "{shown}" }
                            button {
                                class: "small-button primary",
                                "data-action": "identity-kept",
                                disabled: busy(),
                                onclick: {
                                    let identity = identity.clone();
                                    move |_| {
                                        let (identity, chosen) = (identity.clone(), key().expect("a key shown"));
                                        run.call(Arc::new(move || identity.0.create(&chosen)));
                                    }
                                },
                                {if busy() { t.identity_creating } else { t.identity_kept }}
                            }
                        } else {
                            button {
                                class: "small-button primary",
                                "data-action": "identity-create",
                                onclick: move |_| key.set(Some(identity::new_key())),
                                {t.identity_create}
                            }
                        }
                    },
                    // This computer is not part of it yet: verified with the recovery key, or a new one made.
                    Step::Shown(state) => rsx! {
                        h3 { {t.identity_verify_heading} }
                        p { {t.identity_verify_explained} }
                        if !resetting() {
                            if state.stored {
                                label { class: "field-label", r#for: "recovery-key", {t.identity_recovery_key_label} }
                                div { class: "field-with-mark",
                                    Svg { icon: Icon::LockKeyhole }
                                    input {
                                        id: "recovery-key",
                                        "data-field": "recovery-key",
                                        value: "{typed}",
                                        oninput: move |event: FormEvent| typed.set(event.value()),
                                    }
                                }
                                button {
                                    class: "small-button primary",
                                    "data-action": "identity-verify",
                                    disabled: busy() || typed().trim().is_empty(),
                                    onclick: {
                                        let identity = identity.clone();
                                        move |_| {
                                            let (identity, typed) = (identity.clone(), typed());
                                            run.call(Arc::new(move || identity.0.recover(&typed)));
                                        }
                                    },
                                    {if busy() { t.identity_verifying } else { t.identity_verify }}
                                }
                            } else {
                                p { {t.identity_incomplete} }
                            }
                            button {
                                class: "link-button",
                                "data-action": "identity-lost-key",
                                onclick: move |_| {
                                    refusal.set(None);
                                    resetting.set(true);
                                    key.set(Some(identity::new_key()));
                                },
                                {t.identity_lost_key}
                            }
                        } else {
                            p { {t.identity_reset_warning} }
                            if let Some(shown) = shown_key.clone() {
                                p { {t.identity_recovery_key} }
                                code { class: "recovery-key", "data-recovery-key": "{shown}", "{shown}" }
                                button {
                                    class: "small-button",
                                    "data-action": "identity-reset-kept",
                                    "aria-pressed": if kept() { "true" } else { "false" },
                                    disabled: kept(),
                                    onclick: move |_| kept.set(true),
                                    {if kept() { t.identity_said_kept } else { t.identity_kept }}
                                }
                            }
                            label { class: "field-label", r#for: "identity-password", {t.identity_password} }
                            div { class: "field-with-mark",
                                Svg { icon: Icon::LockKeyhole }
                                input {
                                    id: "identity-password",
                                    r#type: "password",
                                    "data-field": "password",
                                    value: "{password}",
                                    oninput: move |event: FormEvent| password.set(event.value()),
                                }
                            }
                            div { class: "dialog-footer",
                                button {
                                    class: "small-button",
                                    "data-action": "identity-reset-cancel",
                                    // Sent, it goes on: nothing left to cancel.
                                    disabled: busy(),
                                    onclick: move |_| {
                                        resetting.set(false);
                                        kept.set(false);
                                        key.set(None);
                                        refusal.set(None);
                                    },
                                    {t.cancel}
                                }
                                button {
                                    class: "small-button primary",
                                    "data-action": "identity-reset",
                                    // The new key said kept first: it is the only way back once done.
                                    disabled: busy() || !kept() || password().is_empty(),
                                    onclick: {
                                        let identity = identity.clone();
                                        move |_| {
                                            let (identity, chosen, password) = (identity.clone(), key().expect("a key shown"), password());
                                            run.call(Arc::new(move || identity.0.reset(&chosen, &password)));
                                        }
                                    },
                                    {if busy() { t.identity_resetting } else { t.identity_reset }}
                                }
                            }
                        }
                    },
                }
                if let Some(said) = refusal() {
                    p { class: "dialog-error", role: "alert", {said} }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use amana_desktop::core::identity::{Refusal, State};
    use amana_desktop::ui::fonts;
    use amana_desktop::ui::headless::Headless;
    use dioxus::prelude::*;
    use matrix_sdk_crypto::secret_storage::SecretStorageKey;

    use super::{EncryptionDialog, Identity, Shared};
    use crate::app::i18n::Lang;

    /// An identity without a server: the recovery key chosen, and this computer's part in it.
    #[derive(Default)]
    struct Fake {
        state: Mutex<State>,
        key: Mutex<Option<String>>,
    }

    impl Identity for Fake {
        fn state(&self) -> Result<Option<State>, Refusal> {
            Ok(Some(self.state.lock().unwrap().clone()))
        }

        fn create(&self, key: &SecretStorageKey) -> Result<State, Refusal> {
            *self.key.lock().unwrap() = Some(key.to_base58());
            let made = State { published: true, ours: true, signed: true, stored: true, started: false };
            *self.state.lock().unwrap() = made.clone();
            Ok(made)
        }

        fn recover(&self, typed: &str) -> Result<State, Refusal> {
            if self.key.lock().unwrap().as_deref() != Some(typed) {
                return Err(Refusal::OtherKey);
            }
            let mut state = self.state.lock().unwrap();
            (state.ours, state.signed) = (true, true);
            Ok(state.clone())
        }

        fn reset(&self, _: &SecretStorageKey, _: &str) -> Result<State, Refusal> {
            Err(Refusal::WrongPassword)
        }

        fn resume(&self, typed: &str) -> Result<State, Refusal> {
            self.recover(typed)
        }
    }

    fn root() -> Element {
        let identity = use_context::<Shared>();
        let css = use_hook(amana_desktop::ui::theme::stylesheet);
        rsx! {
            style { {css} }
            div { class: "app", "data-theme": "light", lang: "fr",
                EncryptionDialog { identity, on_close: |()| {} }
            }
        }
    }

    fn open(fake: &Arc<Fake>) -> Headless {
        let shared = Shared(fake.clone());
        let vdom = VirtualDom::new(root).with_root_context(Lang::Fr).with_root_context(shared);
        Headless::new(vdom, 900, 700, 1.0, fonts::shipped_only())
    }

    #[test]
    fn makes_the_identity_once_its_recovery_key_is_said_kept_and_another_computer_verifies_with_it() {
        let fake = Arc::new(Fake::default());
        let mut app = open(&fake);
        assert!(app.wait_until(|app| app.exists(r#"[data-action="identity-create"]"#)));
        app.click(r#"[data-action="identity-create"]"#).unwrap();
        let shown = app.attr("[data-recovery-key]", "data-recovery-key").unwrap().expect("a key shown");
        assert!(fake.key.lock().unwrap().is_none(), "nothing made before the key is said kept");
        app.click(r#"[data-action="identity-kept"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists(r#"[data-state="ready"]"#)), "made");
        assert_eq!(fake.key.lock().unwrap().as_deref(), Some(shown.as_str()));

        // Another computer of the account: verified with that key alone.
        *fake.state.lock().unwrap() = State { published: true, stored: true, ..State::default() };
        let mut other = open(&fake);
        assert!(other.wait_until(|app| app.exists(r#"[data-field="recovery-key"]"#)));
        other.type_into(r#"[data-field="recovery-key"]"#, "EsT2 nope").unwrap();
        other.click(r#"[data-action="identity-verify"]"#).unwrap();
        assert!(other.wait_until(|app| app.exists("[role=alert]")));
        assert_eq!(other.text("[role=alert]").unwrap(), "Ce n’est pas la clé de récupération de votre compte.");
        // Typed again, in the dialog opened again.
        let mut again = open(&fake);
        assert!(again.wait_until(|app| app.exists(r#"[data-field="recovery-key"]"#)));
        again.type_into(r#"[data-field="recovery-key"]"#, &shown).unwrap();
        again.click(r#"[data-action="identity-verify"]"#).unwrap();
        assert!(again.wait_until(|app| app.exists(r#"[data-state="ready"]"#)), "verified");
    }

    /// The dialog as a computer not verified yet shows it, in a picture: `cargo test -- --ignored
    /// encryption_dialog_picture`, written to `AMANA_PICTURE` or the system's temporary folder.
    #[test]
    #[ignore = "writes a picture"]
    fn encryption_dialog_picture() {
        let fake = Arc::new(Fake {
            state: Mutex::new(State { published: true, stored: true, ..State::default() }),
            ..Fake::default()
        });
        let mut app = open(&fake);
        assert!(app.wait_until(|app| app.exists(r#"[data-field="recovery-key"]"#)));
        let path =
            std::env::var_os("AMANA_PICTURE").map_or_else(|| std::env::temp_dir().join("encryption.png"), Into::into);
        app.save_png(&path).unwrap();
    }

    #[test]
    fn makes_a_new_identity_with_the_password_its_new_key_shown_the_password_checked() {
        let fake = Arc::new(Fake {
            state: Mutex::new(State { published: true, stored: true, ..State::default() }),
            ..Fake::default()
        });
        let mut app = open(&fake);
        assert!(app.wait_until(|app| app.exists(r#"[data-action="identity-lost-key"]"#)));
        app.click(r#"[data-action="identity-lost-key"]"#).unwrap();
        assert!(app.exists("[data-recovery-key]"), "the new key shown");
        app.type_into(r#"[data-field="password"]"#, "wrong").unwrap();
        // Not before the new key is said kept.
        assert_eq!(app.attr(r#"[data-action="identity-reset"]"#, "disabled").unwrap().as_deref(), Some("true"));
        app.click(r#"[data-action="identity-reset-kept"]"#).unwrap();
        app.click(r#"[data-action="identity-reset"]"#).unwrap();
        assert!(app.wait_until(|app| app.exists("[role=alert]")));
        assert_eq!(app.text("[role=alert]").unwrap(), "Ce n’est pas le mot de passe de votre compte.");
    }
}
