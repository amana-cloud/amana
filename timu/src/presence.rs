//! Who is around: active while one of their apps says so, away once it stops or when they choose to
//! appear away, and the status they set (an emoji and a few words, until a time). Read by everyone
//! of the organization, as Slack shows it next to each name.

use std::time::Duration;

use axum::extract::State;
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::error::Error;
use crate::{App, Person};

/// How long a person stays active after their app last said so: it says so every minute while
/// someone uses it.
pub(crate) const ACTIVE_FOR: Duration = Duration::from_secs(150);

#[derive(Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Status {
    emoji: String,
    text: String,
    /// When it clears by itself, in Unix milliseconds; never when none.
    until_ms: Option<i64>,
}

impl Status {
    /// An emoji of a few characters without spaces, and at most 100 characters of text, one of them given.
    fn valid(&self) -> bool {
        let emoji = self.emoji.trim();
        let text = self.text.trim();
        (!emoji.is_empty() || !text.is_empty())
            && emoji.len() <= 32
            && !emoji.chars().any(char::is_whitespace)
            && text.chars().count() <= 100
            && !text.chars().any(char::is_control)
    }
}

#[derive(Serialize)]
pub(crate) struct Presence {
    subject: String,
    active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<Status>,
    /// Whether they chose to appear away: told to the person alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    away: Option<bool>,
}

/// Whether someone is active now: their app said so lately, and they did not choose to appear away.
pub(crate) fn active(seen_at: Option<OffsetDateTime>, away: bool, now: OffsetDateTime) -> bool {
    !away && seen_at.is_some_and(|seen| now - seen < ACTIVE_FOR)
}

fn millis(at: OffsetDateTime) -> i64 {
    (at.unix_timestamp_nanos() / 1_000_000) as i64
}

fn instant(ms: i64) -> Result<OffsetDateTime, Error> {
    Ok(OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).map_err(|_| StatusCode::BAD_REQUEST)?)
}

/// The person's app says they are using it.
pub(crate) async fn seen(person: Person, State(state): State<App>) -> Result<StatusCode, Error> {
    sqlx::query(
        "INSERT INTO presence (subject, seen_at) VALUES ($1, now()) ON CONFLICT (subject) DO UPDATE SET seen_at = now()",
    )
    .bind(&person.id)
    .execute(&state.db)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// What is kept of a person's presence.
#[derive(sqlx::FromRow)]
struct Row {
    subject: String,
    seen_at: Option<OffsetDateTime>,
    away: bool,
    #[sqlx(rename = "status_emoji")]
    emoji: String,
    #[sqlx(rename = "status_text")]
    text: String,
    #[sqlx(rename = "status_until")]
    until: Option<OffsetDateTime>,
}

/// Everyone of the organization the person knows, and themselves: who is active, and their status.
pub(crate) async fn everyone(person: Person, State(state): State<App>) -> Result<Json<Vec<Presence>>, Error> {
    let mut subjects: Vec<&str> = person.colleagues.iter().map(|c| c.id.as_str()).collect();
    subjects.push(&person.id);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT subject, seen_at, away, status_emoji, status_text, status_until FROM presence WHERE subject = ANY($1)",
    )
    .bind(&subjects)
    .fetch_all(&state.db)
    .await?;
    let now = OffsetDateTime::now_utc();
    Ok(Json(
        rows.into_iter()
            .map(|Row { subject, seen_at, away, emoji, text, until }| Presence {
                away: (subject == person.id).then_some(away),
                subject,
                active: active(seen_at, away, now),
                // A status past its end is gone.
                status: (!(emoji.is_empty() && text.is_empty()) && until.is_none_or(|until| until > now))
                    .then(|| Status { emoji, text, until_ms: until.map(millis) }),
            })
            .collect(),
    ))
}

/// The person sets their status.
pub(crate) async fn set_status(
    person: Person,
    State(state): State<App>,
    Json(input): Json<Status>,
) -> Result<StatusCode, Error> {
    if !input.valid() {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let until = input.until_ms.map(instant).transpose()?;
    sqlx::query(
        "INSERT INTO presence (subject, status_emoji, status_text, status_until) VALUES ($1, $2, $3, $4)
         ON CONFLICT (subject) DO UPDATE SET status_emoji=$2, status_text=$3, status_until=$4",
    )
    .bind(&person.id)
    .bind(input.emoji.trim())
    .bind(input.text.trim())
    .bind(until)
    .execute(&state.db)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The person clears their status.
pub(crate) async fn clear_status(person: Person, State(state): State<App>) -> Result<StatusCode, Error> {
    sqlx::query("UPDATE presence SET status_emoji='', status_text='', status_until=NULL WHERE subject=$1")
        .bind(&person.id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Away {
    away: bool,
}

/// The person chooses to appear away, or not any more.
pub(crate) async fn set_away(
    person: Person,
    State(state): State<App>,
    Json(input): Json<Away>,
) -> Result<StatusCode, Error> {
    sqlx::query("INSERT INTO presence (subject, away) VALUES ($1, $2) ON CONFLICT (subject) DO UPDATE SET away=$2")
        .bind(&person.id)
        .bind(input.away)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn someone_is_active_while_their_app_says_so_and_they_do_not_appear_away() {
        let now = OffsetDateTime::now_utc();
        assert!(active(Some(now - Duration::from_secs(60)), false, now));
        assert!(!active(Some(now - Duration::from_secs(600)), false, now));
        assert!(!active(Some(now), true, now));
        assert!(!active(None, false, now));
    }

    #[test]
    fn a_status_has_an_emoji_or_a_few_words() {
        let status = |emoji: &str, text: &str| Status { emoji: emoji.into(), text: text.into(), until_ms: None };
        assert!(status("🌴", "En congé").valid() && status("🌴", "").valid() && status("", "Au calme").valid());
        assert!(!status("", " ").valid());
        assert!(!status("a b", "").valid());
        assert!(!status("🌴", &"x".repeat(101)).valid());
    }
}
