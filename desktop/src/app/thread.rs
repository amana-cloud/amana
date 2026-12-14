//! A conversation's messages, laid out as the web client lays them out: a
//! line for each new day, and the messages one person sends within five
//! minutes of each other grouped under their name and avatar.

use amana_desktop::core::markup::plain;
use amana_desktop::core::timu::{AROUND, Conversation, EVERYONE, Message, Part, People, Sealing};
use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone};
use dioxus::prelude::*;

use super::attachments::MessageFiles;
use super::avatar::Avatar;
use super::composer::Quoted;
use super::dialog::Dialog;
use super::emoji_picker::EmojiPicker;
use super::i18n::{Date, Lang, Texts};
use super::icons::{Icon, Svg};
use super::markup::{Body, EmojiText};

/// How long after a person's message the next one they send stays in its group.
const GROUP_MS: i64 = 5 * 60_000;

/// The list of messages, as mounted: what scrolls to the message a search opened.
#[derive(Clone, Copy)]
pub struct ThreadScroller(pub Signal<Option<std::rc::Rc<MountedData>>>);

/// A message being changed in place: its text as written, and how saving it goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Editing {
    pub id: String,
    pub text: String,
    pub saving: bool,
    pub failed: bool,
}

/// A message whose deletion the person is asked to confirm, and how it goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Deleting {
    pub id: String,
    pub busy: bool,
    pub failed: bool,
}

/// What the person does to the messages shown, beyond answering them.
#[derive(Clone, Copy, PartialEq)]
pub struct Changes {
    /// Starts changing a message, or writes on (its id and text); stops with none.
    pub edit: EventHandler<Option<(String, String)>>,
    pub save: EventHandler<()>,
    /// Asks to delete a message; takes it back with none.
    pub ask_delete: EventHandler<Option<String>>,
    pub delete: EventHandler<String>,
    /// Puts an emoji on a message for the person (true), or takes theirs off.
    pub react: EventHandler<(String, String, bool)>,
    /// Offers the quick reactions on a message, or no longer with none.
    pub pick: EventHandler<Option<String>>,
    /// Opens every emoji to react to a message with, or closes them with none.
    pub more: EventHandler<Option<String>>,
}

/// The reactions offered at once, as on the web.
const QUICK: [&str; 8] = ["👍", "❤️", "😂", "🎉", "👀", "🙏", "✅", "🔥"];

/// Where a message stands among those around it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Row {
    /// The day it was sent, when it is the first of that day.
    pub day: Option<NaiveDate>,
    /// Whether it goes on the group of the message before it, without its
    /// author's name and avatar.
    pub grouped: bool,
}

/// Where each of `messages`, oldest first, stands, its days in `zone`.
pub fn rows<Z: TimeZone>(messages: &[Message], zone: &Z) -> Vec<Row> {
    let mut rows = Vec::with_capacity(messages.len());
    let mut previous: Option<(&Message, NaiveDate)> = None;
    for message in messages {
        let day = sent(message.created_at_ms, zone).date_naive();
        let row = match previous {
            Some((before, before_day)) if before_day == day => Row {
                day: None,
                grouped: before.author_subject == message.author_subject
                    && message.created_at_ms - before.created_at_ms < GROUP_MS,
            },
            _ => Row { day: Some(day), grouped: false },
        };
        rows.push(row);
        previous = Some((message, day));
    }
    rows
}

/// When a message was sent, in `zone`; the epoch for a time out of range.
fn sent<Z: TimeZone>(ms: i64, zone: &Z) -> DateTime<Z> {
    DateTime::from_timestamp_millis(ms).unwrap_or_default().with_timezone(zone)
}

fn date(day: NaiveDate) -> Date {
    Date { day: day.day(), month: day.month(), year: day.year() }
}

/// The line over a day's first message: today, or the date.
pub fn day_label(t: &Texts, day: NaiveDate, today: NaiveDate) -> String {
    if day == today { t.today.to_owned() } else { (t.long_date)(date(day)) }
}

/// When the last reply of a thread came: its time today, its date before.
fn last_reply<Z: TimeZone>(t: &Texts, ms: i64, zone: &Z, today: NaiveDate) -> String
where
    Z::Offset: std::fmt::Display,
{
    let when = sent(ms, zone);
    let day = when.date_naive();
    if day == today {
        (t.last_reply)(&when.format(t.time_format).to_string(), true)
    } else {
        (t.last_reply)(&(t.short_date)(date(day)), false)
    }
}

/// How much of a message's text a reply quotes, in characters.
const EXCERPT: usize = 160;

/// A message as a reply quotes it: the start of its text, or its first
/// file's name.
fn quoted(message: &Message, author: &str) -> Quoted {
    let excerpt: String = message.body.chars().take(EXCERPT).collect();
    let excerpt = if excerpt.is_empty() {
        message.attachments.first().map(|file| file.name.clone()).unwrap_or_default()
    } else {
        excerpt
    };
    Quoted { id: message.id.clone(), author: author.to_owned(), excerpt }
}

/// The messages of a conversation, oldest first; each can be answered.
#[component]
pub fn Messages(
    messages: Vec<Message>,
    conversation: Conversation,
    me: String,
    people: People,
    /// The person may delete anyone's message here.
    moderate: bool,
    editing: Option<Editing>,
    deleting: Option<Deleting>,
    /// The message offered the quick reactions, and the one offered every emoji.
    picking: Option<String>,
    reacting: Option<String>,
    /// The message a search opened, brought into view and marked.
    target: Option<String>,
    changes: Changes,
    on_reply: EventHandler<Quoted>,
    /// Older messages are yet to be read: where encryption was turned on may be among them.
    #[props(default)]
    older: bool,
) -> Element {
    let t = use_context::<Lang>().texts();
    let zone = Local;
    let today = chrono::Utc::now().with_timezone(&zone).date_naive();
    let mut rows = rows(&messages, &zone);
    // Where encryption was turned on: before the first message sent since, or after the last
    // one; not above the page while older messages, maybe after it too, are not read.
    let encrypted =
        conversation.encrypted_by.clone().zip(conversation.encrypted_at_ms).filter(|_| conversation.encrypted);
    let before = encrypted
        .as_ref()
        .map(|(_, at)| messages.iter().position(|it| it.created_at_ms >= *at).unwrap_or(messages.len()));
    let note = before.filter(|before| !(*before == 0 && older));
    // The first one sent encrypted starts a group, under the note.
    if let Some(row) = note.and_then(|before| rows.get_mut(before)) {
        row.grouped = false;
    }
    let said = encrypted
        .map(|(by, _)| if by == me { t.encrypted_by_you.to_owned() } else { (t.encrypted_by)(people.name(&by)) });
    rsx! {
        ol { class: "messages", "aria-label": t.history,
            for (index, (message, row)) in messages.iter().zip(rows).enumerate() {
                Fragment { key: "{message.id}",
                if note == Some(index) {
                    li { class: "encrypted-note", role: "note",
                        Svg { icon: Icon::LockKeyhole }
                        span { {said.clone()} }
                    }
                }
                MessageRow {
                    message: message.clone(),
                    row,
                    today,
                    conversation: conversation.clone(),
                    me: me.clone(),
                    people: people.clone(),
                    moderate,
                    editing: editing.clone().filter(|it| it.id == message.id),
                    deleting: deleting.clone().filter(|it| it.id == message.id),
                    picking: picking.as_deref() == Some(message.id.as_str()),
                    targeted: target.as_deref() == Some(message.id.as_str()),
                    changes,
                    on_reply,
                }
                }
            }
            if note == Some(messages.len()) {
                li { class: "encrypted-note", role: "note",
                    Svg { icon: Icon::LockKeyhole }
                    span { {said.clone()} }
                }
            }
        }
        if let Some(message) = reacting.and_then(|id| messages.iter().find(|message| message.id == id)) {
            Dialog { title: t.react, class: "reaction-picker", on_close: move |()| changes.more.call(None),
                    EmojiPicker {
                        on_pick: {
                            let id = message.id.clone();
                            let reactions = message.reactions.clone();
                            let me = me.clone();
                            move |emoji: String| {
                                let had = reactions.iter().any(|it| it.emoji == emoji && it.subjects.contains(&me));
                                changes.react.call((id.clone(), emoji, !had));
                                changes.more.call(None);
                            }
                        },
                    }
            }
        }
    }
}

#[component]
fn MessageRow(
    message: Message,
    row: Row,
    today: NaiveDate,
    conversation: Conversation,
    me: String,
    people: People,
    moderate: bool,
    /// This message, being changed.
    editing: Option<Editing>,
    /// This message, its deletion asked.
    deleting: Option<Deleting>,
    /// Offered the quick reactions.
    picking: bool,
    /// The message a search opened.
    targeted: bool,
    changes: Changes,
    on_reply: EventHandler<Quoted>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let zone = Local;
    let own = message.author_subject == me;
    // Brought into view once found by a search.
    let mut mounted = use_signal(|| None::<std::rc::Rc<MountedData>>);
    let scroller = try_use_context::<ThreadScroller>();
    use_effect(use_reactive!(|targeted| {
        let (true, Some(row), Some(ThreadScroller(list))) = (targeted, mounted(), scroller) else { return };
        let Some(list) = list() else { return };
        spawn(async move {
            // Blitz scrolls the window alone into view: the list of messages scrolls itself, the
            // message a third down from its top.
            // Measured once laid out: just mounted, it has no size yet.
            let mut at = None;
            for _ in 0..20 {
                match row.get_client_rect().await {
                    Ok(rect) if rect.size.height > 0.0 => {
                        at = Some(rect);
                        break;
                    }
                    Ok(_) => {
                        super::account::off_thread(|| std::thread::sleep(std::time::Duration::from_millis(25))).await
                    }
                    Err(_) => return,
                }
            }
            let (Some(at), Ok(view), Ok(scrolled)) = (at, list.get_client_rect().await, list.get_scroll_offset().await)
            else {
                return;
            };
            let y = scrolled.y + at.origin.y - view.origin.y - view.size.height / 3.0;
            // The list is anchored at its bottom: above it, offsets are negative. Blitz keeps them in range.
            let _ =
                list.scroll(dioxus::html::geometry::PixelsVector2D::new(scrolled.x, y), ScrollBehavior::Instant).await;
        });
    }));
    let mine = |emoji: &str| message.reactions.iter().any(|it| it.emoji == emoji && it.subjects.contains(&me));
    let edited = message.edited_at_ms.filter(|_| !message.deleted).map(|ms| {
        let when = sent(ms, &zone).format(t.date_time_format).to_string();
        (t.edited_at)(&when)
    });
    let when = sent(message.created_at_ms, &zone);
    let clock = when.format(t.time_format).to_string();
    let full = when.format(t.date_time_format).to_string();
    let author = people.name(&message.author_subject).to_owned();
    // Named, or everyone with them, by someone else.
    let parts = people.split_mentions(&message.body, &conversation);
    let for_me = message.author_subject != me
        && parts.iter().any(|part| {
            matches!(part, Part::Mention { subject, .. } if *subject == me || subject == EVERYONE || subject == AROUND)
        });
    rsx! {
        li {
            class: match (row.grouped, targeted) {
                (_, true) => "message-row first-of-group search-match",
                (true, false) => "message-row",
                (false, false) => "message-row first-of-group",
            },
            "data-message": "{message.id}",
            onmounted: move |event| mounted.set(Some(event.data())),
            if let Some(day) = row.day {
                div { class: "day",
                    span { class: "day-label", {day_label(t, day, today)} }
                }
            }
            div { class: if for_me { "message for-me" } else { "message" },
                // Shown on hover, as on the web; none on a deleted message.
                div {
                    class: if picking { "message-actions picking" } else { "message-actions" },
                    role: "toolbar",
                    "aria-label": t.message_actions,
                    hidden: message.deleted,
                    if picking && !message.deleted {
                        for emoji in QUICK {
                            button {
                                key: "{emoji}",
                                class: "quick-reaction",
                                "data-react": emoji,
                                "aria-label": (t.react_with)(emoji),
                                "aria-pressed": if mine(emoji) { "true" } else { "false" },
                                onclick: {
                                    let (id, active) = (message.id.clone(), !mine(emoji));
                                    move |_| changes.react.call((id.clone(), emoji.to_owned(), active))
                                },
                                {emoji}
                            }
                        }
                        button {
                            class: "icon-action",
                            "data-action": "more-emoji",
                            title: t.more_emoji,
                            "aria-label": t.more_emoji,
                            onclick: {
                                let id = message.id.clone();
                                move |_| changes.more.call(Some(id.clone()))
                            },
                            Svg { icon: Icon::Plus }
                        }
                    }
                    if !message.deleted {
                        button {
                            class: "icon-action",
                            "data-action": "react",
                            title: t.react,
                            "aria-label": t.react,
                            "aria-expanded": if picking { "true" } else { "false" },
                            onclick: {
                                let id = message.id.clone();
                                move |_| changes.pick.call(if picking { None } else { Some(id.clone()) })
                            },
                            Svg { icon: Icon::SmilePlus }
                        }
                    }
                    if own && !message.deleted {
                        button {
                            class: "icon-action",
                            "data-action": "edit",
                            title: t.edit,
                            "aria-label": t.edit,
                            onclick: {
                                let (id, body) = (message.id.clone(), message.body.clone());
                                move |_| changes.edit.call(Some((id.clone(), body.clone())))
                            },
                            Svg { icon: Icon::Pencil }
                        }
                    }
                    if (own || moderate) && !message.deleted {
                        button {
                            class: "icon-action",
                            "data-action": "delete",
                            title: t.delete,
                            "aria-label": t.delete,
                            onclick: {
                                let id = message.id.clone();
                                move |_| changes.ask_delete.call(Some(id.clone()))
                            },
                            Svg { icon: Icon::Trash }
                        }
                    }
                    if !message.deleted {
                    button {
                        class: "labelled-action",
                        "data-action": "reply",
                        title: t.reply,
                        "aria-label": (t.reply_to)(&author),
                        onclick: {
                            let quote = quoted(&message, &author);
                            move |_| on_reply.call(quote.clone())
                        },
                        Svg { icon: Icon::Reply }
                        span { {t.reply} }
                    }
                    }
                }
                div { class: "gutter",
                    if row.grouped {
                        span { class: "gutter-time", title: "{full}", {clock.clone()} }
                    } else {
                        Avatar { name: author.clone(), seed: people.username(&message.author_subject).to_owned(), size: 36 }
                    }
                }
                div { class: "message-main",
                    if !row.grouped {
                        div { class: "message-meta",
                            strong { class: "message-author", {author.clone()} }
                            span { class: "message-time", title: "{full}", {clock} }
                            if let Some(when) = &edited {
                                span { class: "edited", title: "{when}", {t.edited} }
                            }
                        }
                    }
                    if let Some(quote) = message.quote.as_ref().filter(|_| !message.deleted) {
                        blockquote { class: "quote",
                            strong { {(t.in_reply_to)(people.name(&quote.author_subject))} }
                            span { class: "quote-excerpt",
                                if quote.deleted {
                                    em { {t.deleted_quote} }
                                } else if quote.excerpt.is_empty() {
                                    {t.attachments}
                                } else {
                                    {plain(&quote.excerpt)}
                                }
                            }
                        }
                    }
                    if message.deleted {
                        p { class: "message-body deleted", {t.deleted} }
                    } else if message.sealing == Some(Sealing::Unreadable) {
                        p { class: "message-body deleted", "data-sealing": "unreadable",
                            Svg { icon: Icon::LockKeyhole }
                            " "
                            {t.unreadable}
                        }
                    } else if let Some(editing) = editing {
                        Editor { editing, changes }
                    } else if !message.body.is_empty() {
                        Body { body: message.body.clone(), conversation: conversation.clone(), me: me.clone(), people: people.clone() }
                        if let Some(when) = edited.as_ref().filter(|_| row.grouped) {
                            span { class: "edited", title: "{when}", {t.edited} }
                        }
                    }
                    if message.sealing == Some(Sealing::Untrusted) && !message.deleted {
                        p { class: "untrusted", "data-sealing": "untrusted", {t.untrusted_device} }
                    }
                    if let Some(deleting) = deleting {
                        div { class: "confirm", role: "alert",
                            span { class: "grow",
                                if deleting.failed { {t.delete_failed} } else { {t.delete_message} }
                            }
                            button {
                                class: "small-button",
                                "data-action": "cancel-delete",
                                onclick: move |_| changes.ask_delete.call(None),
                                {t.cancel}
                            }
                            button {
                                class: "small-button danger",
                                "data-action": "confirm-delete",
                                disabled: deleting.busy,
                                onclick: {
                                    let id = deleting.id.clone();
                                    move |_| changes.delete.call(id.clone())
                                },
                                {t.delete}
                            }
                        }
                    }
                    if !message.attachments.is_empty() {
                        MessageFiles { conversation: conversation.id.clone(), files: message.attachments.clone() }
                    }
                    if !message.reactions.is_empty() {
                        div { class: "reactions",
                            for reaction in message.reactions.iter() {
                                {
                                    let names: Vec<&str> = reaction
                                        .subjects
                                        .iter()
                                        .map(|subject| if *subject == me { t.you } else { people.name(subject) })
                                        .collect();
                                    let said = (t.reacted_by)(&names, &reaction.emoji);
                                    let is_mine = reaction.subjects.contains(&me);
                                    rsx! {
                                        button {
                                            key: "{reaction.emoji}",
                                            class: "reaction",
                                            "data-mine": is_mine,
                                            "aria-pressed": if is_mine { "true" } else { "false" },
                                            title: "{said}",
                                            "aria-label": "{said}",
                                            onclick: {
                                                let (id, emoji) = (message.id.clone(), reaction.emoji.clone());
                                                move |_| changes.react.call((id.clone(), emoji.clone(), !is_mine))
                                            },
                                            span { "aria-hidden": "true", EmojiText { emoji: reaction.emoji.clone() } }
                                            span { "aria-hidden": "true", {reaction.subjects.len().to_string()} }
                                        }
                                    }
                                }
                            }
                            button {
                                class: "reaction reaction-add",
                                "data-action": "add-reaction",
                                title: t.react,
                                "aria-label": t.react,
                                onclick: {
                                    let id = message.id.clone();
                                    move |_| changes.more.call(Some(id.clone()))
                                },
                                Svg { icon: Icon::SmilePlus }
                            }
                        }
                    }
                    // Opening the thread comes later.
                    if message.reply_count > 0 {
                        div { class: "thread-summary",
                            Svg { icon: Icon::MessageSquareText }
                            strong { {(t.reply_count)(message.reply_count)} }
                            if let Some(ms) = message.last_reply_at_ms {
                                span { {last_reply(t, ms, &zone, today)} }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// A message's text, changed in place: Enter saves, Shift + Enter goes to a
/// new line, Escape stops.
#[component]
fn Editor(editing: Editing, changes: Changes) -> Element {
    let t = use_context::<Lang>().texts();
    let Editing { id, text, saving, failed } = editing;
    let lines = text.lines().count().clamp(2, 8);
    // A textarea starts with its content, as in HTML: Blitz reads `value` on
    // changes only. The text as it was when editing started, kept as is.
    let initial = use_hook(|| text.clone());
    rsx! {
        div { class: "editing",
            textarea {
                class: "edit-input",
                "data-field": "edit",
                "aria-label": t.edit,
                rows: "{lines}",
                value: "{text}",
                oninput: {
                    let id = id.clone();
                    move |event: FormEvent| changes.edit.call(Some((id.clone(), event.value())))
                },
                onkeydown: move |event: KeyboardEvent| match event.key() {
                    Key::Named(NamedKey::Escape) => {
                        event.prevent_default();
                        changes.edit.call(None);
                    }
                    Key::Named(NamedKey::Enter)
                        if !event.modifiers().contains(Modifiers::SHIFT) && !event.is_composing() =>
                    {
                        event.prevent_default();
                        changes.save.call(());
                    }
                    _ => {}
                },
                {initial}
            }
            div { class: "editing-actions",
                span { class: "grow", {t.edit_hint} }
                button {
                    class: "small-button",
                    "data-action": "cancel-edit",
                    onclick: move |event| {
                        event.prevent_default();
                        changes.edit.call(None)
                    },
                    {t.cancel}
                }
                button {
                    class: "small-button primary",
                    "data-action": "save-edit",
                    disabled: saving,
                    onclick: move |event| {
                        event.prevent_default();
                        changes.save.call(())
                    },
                    {t.save}
                }
            }
            if failed {
                p { class: "edit-failed", role: "alert", {t.edit_failed} }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use amana_desktop::core::timu::Message;
    use chrono::{FixedOffset, NaiveDate};

    use super::{Row, day_label, rows};
    use crate::app::i18n::Lang;

    /// 2026-12-01 08:00 UTC.
    const MORNING: i64 = 1_796_112_000_000;
    const MINUTE: i64 = 60_000;

    fn message(author: &str, at: i64) -> Message {
        Message {
            id: format!("{author}{at}"),
            author_subject: author.into(),
            body: String::new(),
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

    #[test]
    fn groups_one_persons_messages_within_five_minutes_on_a_day() {
        let paris = FixedOffset::east_opt(3600).unwrap();
        let messages = [
            message("u1", MORNING),
            message("u1", MORNING + 4 * MINUTE),
            // Five minutes after the one before: a group of its own.
            message("u1", MORNING + 9 * MINUTE),
            message("u2", MORNING + 10 * MINUTE),
            message("u1", MORNING + 11 * MINUTE),
            // 23:58 then 00:01 in Paris: a new day breaks the group.
            message("u1", MORNING + (14 * 60 + 58) * MINUTE),
            message("u1", MORNING + (15 * 60 + 1) * MINUTE),
        ];
        let day = |d| Some(NaiveDate::from_ymd_opt(2026, 12, d).unwrap());
        let row = |day, grouped| Row { day, grouped };
        assert_eq!(
            rows(&messages, &paris),
            [
                row(day(1), false),
                row(None, true),
                row(None, false),
                row(None, false),
                row(None, false),
                row(None, false),
                row(day(2), false),
            ]
        );
    }

    #[test]
    fn names_today_and_dates_the_other_days() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
        let fr = Lang::Fr.texts();
        assert_eq!(day_label(fr, today, today), "Aujourd’hui");
        assert_eq!(day_label(fr, NaiveDate::from_ymd_opt(2026, 12, 1).unwrap(), today), "1 décembre 2026");
        assert_eq!(day_label(Lang::En.texts(), NaiveDate::from_ymd_opt(2025, 3, 9).unwrap(), today), "March 9, 2025");
    }
}
