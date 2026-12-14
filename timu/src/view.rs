//! A message as the API shows it. The database gives the messages of a page as they are kept, then
//! what goes with them, read for the whole page at once: their threads, reactions, files, and the
//! messages they quote. `assemble` puts them together.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::Value;
use sqlx::{FromRow, PgConnection};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::attachments::Attachment;

/// The columns of `message` a [`Row`] is read from.
pub(crate) const COLUMNS: &str =
    "id, conversation_id, author_subject, body, parent_id, reply_to_id, created_at, edited_at, deleted_at, encrypted";

/// How many characters of the message it quotes a reply shows.
const EXCERPT: usize = 160;
/// How many characters of its message a notification shows.
const PREVIEW: usize = 200;
/// A search result shows this many characters of the message, starting a little before what was found.
const SNIPPET: usize = 240;
const SNIPPET_BEFORE: usize = 45;

/// A message as it is kept.
#[derive(Clone, FromRow)]
pub(crate) struct Row {
    id: Uuid,
    conversation_id: Uuid,
    author_subject: String,
    body: Vec<u8>,
    parent_id: Option<Uuid>,
    reply_to_id: Option<Uuid>,
    created_at: OffsetDateTime,
    edited_at: Option<OffsetDateTime>,
    deleted_at: Option<OffsetDateTime>,
    /// Its body is an encrypted event.
    encrypted: bool,
}

impl Row {
    /// Its text, empty when it is encrypted: Timu cannot read it.
    fn text(&self) -> String {
        if self.encrypted { String::new() } else { text(&self.body) }
    }

    /// Its encrypted event, which its members' apps read, when it is one.
    fn sealed(&self) -> Option<Value> {
        self.encrypted.then(|| serde_json::from_slice(&self.body).ok()).flatten()
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Message {
    id: Uuid,
    conversation_id: Uuid,
    author_subject: String,
    body: String,
    /// The message as its sender's device encrypted it, in an encrypted conversation: its text,
    /// and the names, types and keys of its files, are in there.
    #[serde(skip_serializing_if = "Option::is_none")]
    encrypted: Option<Value>,
    parent_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quote: Option<Quote>,
    created_at_ms: i64,
    /// When its author last changed it, if they did.
    #[serde(skip_serializing_if = "Option::is_none")]
    edited_at_ms: Option<i64>,
    /// Deleted: kept, emptied, while a thread answers it.
    deleted: bool,
    /// Of a message with a thread: how many replies, and when the last one came.
    reply_count: i64,
    last_reply_at_ms: Option<i64>,
    /// In the order the emojis were first put.
    reactions: Vec<Reaction>,
    /// In the order they were sent.
    attachments: Vec<Attachment>,
}

/// The message a reply quotes, enough to show above it.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Quote {
    id: Uuid,
    author_subject: String,
    excerpt: String,
    /// The quoted message, encrypted: the app shows the start of it, decrypted with when it was sent.
    #[serde(skip_serializing_if = "Option::is_none")]
    encrypted: Option<Value>,
    created_at_ms: i64,
    /// The quoted message was deleted since: nothing of it shows.
    deleted: bool,
}

/// An emoji put on a message, and who put it, in the order they did.
#[derive(Debug, PartialEq, Serialize)]
pub(crate) struct Reaction {
    emoji: String,
    subjects: Vec<String>,
}

/// What goes with the messages of a page.
#[derive(Default)]
struct Related {
    /// For each message with replies: how many, and when the last one came.
    threads: Vec<(Uuid, i64, OffsetDateTime)>,
    /// The messages the page quotes.
    quoted: Vec<Row>,
    /// The files of the page's messages and of the messages they quote, `(message, file)`, in the order they were sent.
    files: Vec<(Uuid, Attachment)>,
    /// `(message, emoji, subject)`, in the order they were put.
    reactions: Vec<(Uuid, String, String)>,
}

/// The messages of these rows as the API shows them, in the same order.
pub(crate) async fn show(db: &mut PgConnection, rows: Vec<Row>) -> Result<Vec<Message>, sqlx::Error> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
    let quoted_ids: Vec<Uuid> = rows.iter().filter_map(|row| row.reply_to_id).collect();
    let threads = sqlx::query_as(
        "SELECT parent_id, count(*), max(created_at) FROM message
         WHERE parent_id = ANY($1) AND deleted_at IS NULL GROUP BY parent_id",
    )
    .bind(&ids)
    .fetch_all(&mut *db)
    .await?;
    let quoted = sqlx::query_as(&format!("SELECT {COLUMNS} FROM message WHERE id = ANY($1)"))
        .bind(&quoted_ids)
        .fetch_all(&mut *db)
        .await?;
    let files: Vec<(Uuid, Uuid, String, String, i64)> = sqlx::query_as(
        "SELECT message_id, id, name, content_type, size FROM attachment WHERE message_id = ANY($1) ORDER BY id",
    )
    .bind([ids.as_slice(), quoted_ids.as_slice()].concat())
    .fetch_all(&mut *db)
    .await?;
    let reactions = sqlx::query_as(
        "SELECT message_id, emoji, subject FROM reaction WHERE message_id = ANY($1) ORDER BY created_at",
    )
    .bind(&ids)
    .fetch_all(&mut *db)
    .await?;
    let files = files
        .into_iter()
        .map(|(message, id, name, content_type, size)| (message, Attachment { id, name, content_type, size }))
        .collect();
    Ok(assemble(rows, Related { threads, quoted, files, reactions }))
}

fn assemble(rows: Vec<Row>, related: Related) -> Vec<Message> {
    let threads: HashMap<Uuid, (i64, OffsetDateTime)> =
        related.threads.into_iter().map(|(id, count, last)| (id, (count, last))).collect();
    let quoted: HashMap<Uuid, Row> = related.quoted.into_iter().map(|row| (row.id, row)).collect();
    let mut files: HashMap<Uuid, Vec<Attachment>> = HashMap::new();
    for (message, file) in related.files {
        files.entry(message).or_default().push(file);
    }
    let mut reactions: HashMap<Uuid, Vec<(String, String)>> = HashMap::new();
    for (message, emoji, subject) in related.reactions {
        reactions.entry(message).or_default().push((emoji, subject));
    }
    rows.into_iter()
        .map(|row| {
            // Only a message of the same conversation is quoted.
            let quote =
                row.reply_to_id.and_then(|id| quoted.get(&id)).filter(|q| q.conversation_id == row.conversation_id);
            let quote = quote.map(|q| Quote {
                id: q.id,
                author_subject: q.author_subject.clone(),
                // An encrypted file's name is in its message: the app shows it.
                excerpt: if q.encrypted {
                    String::new()
                } else {
                    excerpt(&q.text(), files.get(&q.id).and_then(|f| f.first()).map(|f| f.name.as_str()))
                },
                encrypted: q.sealed(),
                created_at_ms: millis(q.created_at),
                deleted: q.deleted_at.is_some(),
            });
            let thread = threads.get(&row.id);
            Message {
                id: row.id,
                conversation_id: row.conversation_id,
                body: row.text(),
                encrypted: row.sealed(),
                author_subject: row.author_subject,
                parent_id: row.parent_id,
                quote,
                created_at_ms: millis(row.created_at),
                edited_at_ms: row.edited_at.map(millis),
                deleted: row.deleted_at.is_some(),
                reply_count: thread.map_or(0, |(count, _)| *count),
                last_reply_at_ms: thread.map(|(_, last)| millis(*last)),
                reactions: group_reactions(reactions.remove(&row.id).unwrap_or_default()),
                attachments: files.get(&row.id).cloned().unwrap_or_default(),
            }
        })
        .collect()
}

/// What a reply shows of the message it quotes: the start of its text, or the name of its first
/// file when it has no text.
fn excerpt(body: &str, first_file: Option<&str>) -> String {
    if body.is_empty() { first_file.unwrap_or_default().to_owned() } else { body.chars().take(EXCERPT).collect() }
}

/// The reactions to a message, from `(emoji, subject)` in the order they were put: each emoji
/// where it was first put, with the people who put it in the order they did.
fn group_reactions(put: Vec<(String, String)>) -> Vec<Reaction> {
    let mut grouped: Vec<Reaction> = Vec::new();
    for (emoji, subject) in put {
        match grouped.iter_mut().find(|reaction| reaction.emoji == emoji) {
            Some(reaction) => reaction.subjects.push(subject),
            None => grouped.push(Reaction { emoji, subjects: vec![subject] }),
        }
    }
    grouped
}

/// What a notification shows of its message: the start of its text.
pub(crate) fn preview(body: &[u8]) -> String {
    text(body).chars().take(PREVIEW).collect()
}

/// What a search result shows of its message: the text around the first place the search is
/// found, whatever the case.
pub(crate) fn snippet(body: &[u8], search: &str) -> String {
    let body = text(body);
    let lowered = body.to_lowercase();
    let found = lowered.find(&search.to_lowercase()).map_or(0, |at| lowered[..at].chars().count());
    body.chars().skip(found.saturating_sub(SNIPPET_BEFORE)).take(SNIPPET).collect()
}

/// A message's body, kept as UTF-8 bytes.
fn text(body: &[u8]) -> String {
    String::from_utf8_lossy(body).into_owned()
}

/// Milliseconds since the Unix epoch, rounded down.
fn millis(at: OffsetDateTime) -> i64 {
    at.unix_timestamp_nanos().div_euclid(1_000_000) as i64
}

/// A time as the API gives it: milliseconds since the Unix epoch. For `serialize_with`.
pub(crate) fn as_millis<S: serde::Serializer>(at: &OffsetDateTime, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_i64(millis(*at))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }

    fn at(ms: i64) -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000 + 999).unwrap()
    }

    fn row(n: u128, conversation: u128, body: &str) -> Row {
        Row {
            id: id(n),
            conversation_id: id(conversation),
            author_subject: format!("author-{n}"),
            body: body.as_bytes().to_vec(),
            parent_id: None,
            reply_to_id: None,
            created_at: at(1_700_000_000_000 + n as i64),
            edited_at: None,
            deleted_at: None,
            encrypted: false,
        }
    }

    fn file(n: u128, name: &str) -> Attachment {
        Attachment { id: id(n), name: name.into(), content_type: "image/png".into(), size: 3 }
    }

    #[test]
    fn a_quote_shows_the_start_of_the_text_or_else_the_first_file() {
        let long = "é".repeat(200);
        assert_eq!(excerpt(&long, None).chars().count(), 160);
        assert_eq!(excerpt("Bonjour", Some("photo.png")), "Bonjour");
        assert_eq!(excerpt("", Some("photo.png")), "photo.png");
        assert_eq!(excerpt("", None), "");
    }

    #[test]
    fn reactions_keep_the_order_they_were_put_in() {
        let put = [("👍", "lea"), ("❤️", "paul"), ("👍", "alice")].map(|(e, s)| (e.to_owned(), s.to_owned()));
        assert_eq!(
            group_reactions(put.to_vec()),
            [
                Reaction { emoji: "👍".into(), subjects: vec!["lea".into(), "alice".into()] },
                Reaction { emoji: "❤️".into(), subjects: vec!["paul".into()] },
            ]
        );
    }

    #[test]
    fn a_notification_shows_the_start_of_its_message() {
        assert_eq!(preview("é".repeat(300).as_bytes()).chars().count(), 200);
        assert_eq!(preview(b"Salut"), "Salut");
    }

    #[test]
    fn a_search_result_shows_the_text_around_what_was_found() {
        let body = format!("{}Rendez-vous{}", "a".repeat(100), "b".repeat(300));
        let shown = snippet(body.as_bytes(), "RENDEZ");
        assert!(shown.starts_with(&format!("{}Rendez-vous", "a".repeat(45))), "{shown}");
        assert_eq!(shown.chars().count(), 240);
        assert_eq!(snippet("Où est Léa ?".as_bytes(), "léa"), "Où est Léa ?");
    }

    #[test]
    fn a_time_is_shown_in_whole_milliseconds() {
        assert_eq!(millis(at(1_700_000_000_123)), 1_700_000_000_123);
        assert_eq!(millis(OffsetDateTime::from_unix_timestamp_nanos(-1).unwrap()), -1);
    }

    #[test]
    fn a_page_is_put_together_with_what_goes_with_each_message() {
        let quoted = row(1, 9, "");
        let elsewhere = row(2, 8, "Ailleurs");
        let mut reply = row(3, 9, "Oui");
        reply.reply_to_id = Some(quoted.id);
        let mut stray = row(4, 9, "Non");
        stray.reply_to_id = Some(elsewhere.id);
        let related = Related {
            threads: vec![(id(3), 2, at(1_700_000_000_500))],
            quoted: vec![quoted.clone(), elsewhere],
            files: vec![(id(1), file(11, "plan.pdf")), (id(3), file(12, "a.png")), (id(3), file(13, "b.png"))],
            reactions: vec![(id(3), "👍".into(), "lea".into())],
        };
        let shown = assemble(vec![reply, stray, quoted], related);

        assert_eq!(shown.iter().map(|m| m.id).collect::<Vec<_>>(), [id(3), id(4), id(1)]);
        let (reply, stray, quoted) = (&shown[0], &shown[1], &shown[2]);
        assert_eq!(
            reply.quote,
            Some(Quote {
                id: id(1),
                author_subject: "author-1".into(),
                excerpt: "plan.pdf".into(),
                encrypted: None,
                created_at_ms: 1_700_000_000_001,
                deleted: false
            })
        );
        assert_eq!((reply.reply_count, reply.last_reply_at_ms), (2, Some(1_700_000_000_500)));
        assert_eq!(reply.attachments, [file(12, "a.png"), file(13, "b.png")]);
        assert_eq!(reply.reactions, [Reaction { emoji: "👍".into(), subjects: vec!["lea".into()] }]);
        assert_eq!(reply.created_at_ms, 1_700_000_000_003);
        // A message of another conversation is not quoted.
        assert_eq!(stray.quote, None);
        assert_eq!((stray.reply_count, stray.last_reply_at_ms), (0, None));
        assert!(stray.reactions.is_empty() && stray.attachments.is_empty());
        assert_eq!(quoted.attachments, [file(11, "plan.pdf")]);
        assert!(reply.edited_at_ms.is_none() && !reply.deleted);
    }

    #[test]
    fn an_edited_message_says_when_and_a_deleted_one_is_quoted_as_such() {
        let mut gone = row(1, 9, "");
        gone.deleted_at = Some(at(1_700_000_000_100));
        let mut changed = row(2, 9, "Corrigé");
        changed.reply_to_id = Some(gone.id);
        changed.edited_at = Some(at(1_700_000_000_200));
        let related = Related { quoted: vec![gone.clone()], ..Related::default() };
        let shown = assemble(vec![changed, gone], related);
        assert_eq!(shown[0].edited_at_ms, Some(1_700_000_000_200));
        assert_eq!(shown[0].quote.as_ref().map(|q| (q.deleted, q.excerpt.as_str())), Some((true, "")));
        assert!(shown[1].deleted);
    }

    #[test]
    fn an_encrypted_message_shows_its_event_and_no_text_and_so_does_its_quote() {
        let event = serde_json::json!({"algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "c", "session_id": "s"});
        let sealed = Row { encrypted: true, body: serde_json::to_vec(&event).unwrap(), ..row(1, 9, "") };
        let reply = Row { reply_to_id: Some(id(1)), ..row(2, 9, "Oui") };
        let file = Attachment {
            id: id(50),
            name: "encrypted".into(),
            content_type: "application/octet-stream".into(),
            size: 3,
        };
        let related = Related { quoted: vec![sealed.clone()], files: vec![(id(1), file)], ..Related::default() };
        let shown = assemble(vec![sealed, reply], related);
        assert_eq!((shown[0].body.as_str(), shown[0].encrypted.as_ref()), ("", Some(&event)));
        let quote = shown[1].quote.as_ref().unwrap();
        assert_eq!((quote.excerpt.as_str(), quote.encrypted.as_ref()), ("", Some(&event)));
        // Deleted, it is emptied: nothing left to read.
        let deleted = Row { encrypted: true, body: Vec::new(), deleted_at: Some(at(1)), ..row(3, 9, "") };
        assert_eq!(assemble(vec![deleted], Related::default())[0].encrypted, None);
    }
}
