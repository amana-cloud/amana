//! A conversation's messages, laid out as the web client lays them out: a
//! line for each new day, and the messages one person sends within five
//! minutes of each other grouped under their name and avatar.

use amana_desktop::core::timu::{Message, Part, People};
use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone};
use dioxus::prelude::*;

use super::avatar::Avatar;
use super::composer::Quoted;
use super::i18n::{Date, Lang, Texts};
use super::icons::{Icon, Svg};

/// How long after a person's message the next one they send stays in its group.
const GROUP_MS: i64 = 5 * 60_000;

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
pub fn Messages(messages: Vec<Message>, me: String, people: People, on_reply: EventHandler<Quoted>) -> Element {
    let t = use_context::<Lang>().texts();
    let zone = Local;
    let today = chrono::Utc::now().with_timezone(&zone).date_naive();
    let rows = rows(&messages, &zone);
    rsx! {
        ol { class: "messages", "aria-label": t.history,
            for (message, row) in messages.iter().zip(rows) {
                MessageRow {
                    key: "{message.id}",
                    message: message.clone(),
                    row,
                    today,
                    me: me.clone(),
                    people: people.clone(),
                    on_reply,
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
    me: String,
    people: People,
    on_reply: EventHandler<Quoted>,
) -> Element {
    let t = use_context::<Lang>().texts();
    let zone = Local;
    let when = sent(message.created_at_ms, &zone);
    let clock = when.format(t.time_format).to_string();
    let full = when.format(t.date_time_format).to_string();
    let author = people.name(&message.author_subject).to_owned();
    let parts = people.split_mentions(&message.body);
    let for_me = message.author_subject != me
        && parts.iter().any(|part| matches!(part, Part::Mention { subject, .. } if *subject == me));
    rsx! {
        li {
            class: if row.grouped { "message-row" } else { "message-row first-of-group" },
            "data-message": "{message.id}",
            if let Some(day) = row.day {
                div { class: "day",
                    span { class: "day-label", {day_label(t, day, today)} }
                }
            }
            div { class: if for_me { "message for-me" } else { "message" },
                // Shown on hover, as on the web.
                div { class: "message-actions", role: "toolbar", "aria-label": t.message_actions,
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
                        }
                    }
                    if let Some(quote) = &message.quote {
                        blockquote { class: "quote",
                            strong { {(t.in_reply_to)(people.name(&quote.author_subject))} }
                            span { class: "quote-excerpt",
                                if quote.excerpt.is_empty() { {t.attachments} } else { {quote.excerpt.clone()} }
                            }
                        }
                    }
                    if !message.body.is_empty() {
                        p { class: "message-body",
                            for part in parts.iter() {
                                match part {
                                    Part::Text(text) => rsx! { "{text}" },
                                    Part::Mention { subject, text } => rsx! {
                                        span {
                                            class: if *subject == me { "mention mention-me" } else { "mention" },
                                            title: people.name(subject).to_owned(),
                                            "{text}"
                                        }
                                    },
                                }
                            }
                        }
                    }
                    // Named only for now: opening them comes later.
                    if !message.attachments.is_empty() {
                        ul { class: "message-files", "aria-label": t.attachments,
                            for file in message.attachments.iter() {
                                li { key: "{file.id}", class: "file-card",
                                    Svg { icon: Icon::FileText }
                                    span { class: "file-text",
                                        span { class: "file-name", {file.name.clone()} }
                                        span { class: "file-detail", {(t.file_size)(file.size)} }
                                    }
                                }
                            }
                        }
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
                                    rsx! {
                                        span {
                                            key: "{reaction.emoji}",
                                            class: "reaction",
                                            "data-mine": reaction.subjects.contains(&me),
                                            title: "{said}",
                                            "aria-label": "{said}",
                                            span { "aria-hidden": "true", {reaction.emoji.clone()} }
                                            span { "aria-hidden": "true", {reaction.subjects.len().to_string()} }
                                        }
                                    }
                                }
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
