//! Who is around, as the web client shows it: a dot on people's avatars, the
//! emoji of their status beside their names, and the person's own status,
//! set in a dialog as Slack sets it.

use std::collections::HashMap;

use amana_desktop::core::timu::{MAX_STATUS, Presence, Status};
use chrono::{Datelike, Duration, Local, TimeZone};
use dioxus::prelude::*;

use super::dialog::Dialog;
use super::i18n::{Lang, Texts};

/// Everyone's presence as last read, by subject. Given by the Timu screen
/// to what it shows.
#[derive(Clone, Copy, PartialEq)]
pub struct PresenceMap(pub Signal<HashMap<String, Presence>>);

fn presence_of(subject: &str) -> Option<Presence> {
    try_use_context::<PresenceMap>().and_then(|PresenceMap(all)| all.read().get(subject).cloned())
}

/// A dot over the corner of what it holds, an avatar: green while
/// `subject` is around, hollow otherwise; nothing for someone Timu does not know.
#[component]
pub fn WithPresence(subject: String, children: Element) -> Element {
    let t = use_context::<Lang>().texts();
    let Some(presence) = presence_of(&subject) else { return children };
    let said = if presence.active { t.active } else { t.away };
    rsx! {
        span { class: "with-presence",
            {children}
            i {
                class: if presence.active { "presence-dot active" } else { "presence-dot" },
                "data-presence": if presence.active { "active" } else { "away" },
                role: "img",
                title: said,
                "aria-label": said,
            }
        }
    }
}

/// The emoji of someone's status beside their name, its words as its title;
/// with `words`, the words too.
#[component]
pub fn StatusEmoji(subject: String, words: bool) -> Element {
    let Some(status) = presence_of(&subject).and_then(|presence| presence.status) else { return rsx! {} };
    rsx! {
        span { class: "status-emoji", title: "{status.text}",
            span { class: "status-glyph", {status.emoji.clone()} }
            if words && !status.text.is_empty() {
                small { class: "status-words", {status.text.clone()} }
            }
        }
    }
}

/// When a status is cleared.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ClearAfter {
    /// When it was set to be.
    Keep,
    Never,
    Minutes(u32),
    Today,
    Week,
}

/// The end of today, and of this week (Sunday), in the person's time zone.
fn end_of(week: bool) -> i64 {
    let now = Local::now();
    let days = if week { (7 - now.weekday().num_days_from_sunday()) % 7 } else { 0 };
    let day = now.date_naive() + Duration::days(i64::from(days));
    let end = day.and_hms_opt(23, 59, 59).expect("a time of day");
    Local.from_local_datetime(&end).earliest().map_or(now.timestamp_millis(), |end| end.timestamp_millis())
}

impl ClearAfter {
    fn until(self, current: Option<i64>) -> Option<i64> {
        match self {
            Self::Keep => current,
            Self::Never => None,
            Self::Minutes(n) => Some(Local::now().timestamp_millis() + i64::from(n) * 60_000),
            Self::Today => Some(end_of(false)),
            Self::Week => Some(end_of(true)),
        }
    }

    fn label(self, t: &Texts) -> String {
        match self {
            Self::Keep => String::new(),
            Self::Never => t.status_never.to_owned(),
            Self::Minutes(n) => (t.status_minutes)(n),
            Self::Today => t.status_today.to_owned(),
            Self::Week => t.status_this_week.to_owned(),
        }
    }
}

/// What the status dialog asks for once saved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusChange {
    /// The status to set; none clears it.
    pub status: Option<Status>,
    /// Appearing away, when it changed.
    pub away: Option<bool>,
}

/// The person's status, cleared after a while or not, and appearing away.
#[component]
pub fn StatusDialog(
    current: Option<Presence>,
    failed: bool,
    busy: bool,
    on_save: EventHandler<StatusChange>,
    on_close: EventHandler<()>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let status = current.as_ref().and_then(|presence| presence.status.clone());
    let was_away = current.as_ref().is_some_and(|presence| presence.away);
    let mut emoji = use_signal({
        let status = status.clone();
        move || status.map(|it| it.emoji).unwrap_or_default()
    });
    let mut text = use_signal({
        let status = status.clone();
        move || status.map(|it| it.text).unwrap_or_default()
    });
    let until = status.as_ref().and_then(|it| it.until_ms);
    let mut clear_after = use_signal(move || if until.is_some() { ClearAfter::Keep } else { ClearAfter::Never });
    let mut away = use_signal(move || was_away);
    let save = move |_| {
        let (emoji, text) = (emoji().trim().to_owned(), text().trim().chars().take(MAX_STATUS).collect::<String>());
        let status = (!emoji.is_empty() || !text.is_empty()).then(|| Status {
            emoji,
            text,
            until_ms: clear_after().until(until),
        });
        on_save.call(StatusChange { status, away: (away() != was_away).then_some(away()) });
    };
    let mut choices = vec![
        ClearAfter::Never,
        ClearAfter::Minutes(30),
        ClearAfter::Minutes(60),
        ClearAfter::Minutes(240),
        ClearAfter::Today,
        ClearAfter::Week,
    ];
    if until.is_some() {
        choices.insert(0, ClearAfter::Keep);
    }
    let kept = until
        .and_then(|ms| Local.timestamp_millis_opt(ms).single())
        .map(|at| at.format(t.date_time_format).to_string());
    rsx! {
        Dialog { title: t.set_status, class: "status-dialog", on_close,
            div { class: "dialog-body",
                div { class: "status-fields",
                    input {
                        class: "status-emoji-field",
                        "data-field": "status-emoji",
                        "aria-label": t.status_emoji,
                        value: "{emoji}",
                        oninput: move |event| emoji.set(event.value().chars().filter(|c| !c.is_whitespace()).take(16).collect()),
                    }
                    input {
                        class: "status-text-field",
                        "data-field": "status-text",
                        "aria-label": t.status_text,
                        placeholder: t.status_text,
                        value: "{text}",
                        oninput: move |event| text.set(event.value()),
                    }
                }
                ul { class: "dialog-list",
                    for (preset_emoji, preset_text) in t.status_presets {
                        li { key: "{preset_text}",
                            button {
                                class: "dialog-row status-preset",
                                "data-preset": preset_text,
                                onclick: move |_| {
                                    emoji.set(preset_emoji.to_owned());
                                    text.set(preset_text.to_owned());
                                },
                                span { class: "status-preset-emoji", {preset_emoji} }
                                {preset_text}
                            }
                        }
                    }
                }
                div { class: "field-label", {t.status_clear_after} }
                div { class: "clear-after", role: "radiogroup", "aria-label": t.status_clear_after,
                    for choice in choices {
                        button {
                            key: "{choice:?}",
                            class: "chip-choice",
                            role: "radio",
                            "data-clear-after": "{choice:?}",
                            "aria-checked": if clear_after() == choice { "true" } else { "false" },
                            onclick: move |_| clear_after.set(choice),
                            if choice == ClearAfter::Keep {
                                {kept.clone().unwrap_or_default()}
                            } else {
                                {choice.label(t)}
                            }
                        }
                    }
                }
                button {
                    class: "toggle",
                    role: "switch",
                    "data-action": "appear-away",
                    "aria-checked": if away() { "true" } else { "false" },
                    onclick: move |_| away.set(!away()),
                    span { class: "toggle-mark" }
                    span { class: "dialog-row-text",
                        strong { {t.appear_away} }
                        small { {t.appear_away_hint} }
                    }
                }
                if failed {
                    p { class: "dialog-error", role: "alert", {t.channel_failed} }
                }
            }
            footer { class: "dialog-footer",
                if status.is_some() {
                    button {
                        class: "small-button",
                        "data-action": "clear-status",
                        disabled: busy,
                        onclick: move |_| on_save.call(StatusChange { status: None, away: None }),
                        {t.status_clear}
                    }
                }
                span { class: "grow" }
                button { class: "small-button", "data-action": "cancel", onclick: move |_| on_close.call(()), {t.cancel} }
                button { class: "small-button primary", "data-action": "save-status", disabled: busy, onclick: save, {t.save} }
            }
        }
    }
}
