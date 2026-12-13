//! When a person is not to be disturbed: paused until a time, and every week between two hours of
//! some days. Kept here so that each of their devices follows it; notifications are still kept,
//! the apps only keep them silent meanwhile.

use axum::extract::State;
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use crate::error::Error;
use crate::{App, Person};

/// Every week, from one hour to another (past midnight when it ends earlier), on these days
/// (0 is Sunday), in the person's time zone.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Schedule {
    from: String,
    to: String,
    days: Vec<u8>,
    zone: String,
}

impl Schedule {
    /// Hours as HH:MM, days of the week at most once each, and a time zone's name.
    fn valid(&self) -> bool {
        let hour = |at: &str| {
            at.len() == 5
                && at.as_bytes()[2] == b':'
                && at[..2].parse::<u8>().is_ok_and(|h| h < 24)
                && at[3..].parse::<u8>().is_ok_and(|m| m < 60)
        };
        let mut days = self.days.clone();
        days.sort_unstable();
        days.dedup();
        hour(&self.from)
            && hour(&self.to)
            && self.from != self.to
            && !self.days.is_empty()
            && days.len() == self.days.len()
            && self.days.iter().all(|d| *d < 7)
            && !self.zone.is_empty()
            && self.zone.len() <= 64
            && self.zone.chars().all(|c| c.is_ascii_alphanumeric() || "/_+-".contains(c))
    }
}

#[derive(Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct DoNotDisturb {
    /// Paused until then, in Unix milliseconds.
    paused_until_ms: Option<i64>,
    schedule: Option<Schedule>,
}

pub(crate) async fn read(person: Person, State(state): State<App>) -> Result<Json<DoNotDisturb>, Error> {
    let found: Option<(Option<OffsetDateTime>, Option<sqlx::types::Json<Schedule>>)> =
        sqlx::query_as("SELECT paused_until, schedule FROM do_not_disturb WHERE subject=$1")
            .bind(&person.id)
            .fetch_optional(&state.db)
            .await?;
    let Some((paused_until, schedule)) = found else { return Ok(Json(DoNotDisturb::default())) };
    Ok(Json(DoNotDisturb {
        // A pause that ended is no pause.
        paused_until_ms: paused_until
            .filter(|until| *until > OffsetDateTime::now_utc())
            .map(|until| (until.unix_timestamp_nanos() / 1_000_000) as i64),
        schedule: schedule.map(|json| json.0),
    }))
}

pub(crate) async fn write(
    person: Person,
    State(state): State<App>,
    Json(input): Json<DoNotDisturb>,
) -> Result<StatusCode, Error> {
    if input.schedule.as_ref().is_some_and(|schedule| !schedule.valid()) {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let paused_until = match input.paused_until_ms {
        None => None,
        Some(ms) => Some(
            OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
                .map_err(|_| StatusCode::BAD_REQUEST)?,
        ),
    };
    sqlx::query(
        "INSERT INTO do_not_disturb (subject, paused_until, schedule) VALUES ($1, $2, $3)
         ON CONFLICT (subject) DO UPDATE SET paused_until=$2, schedule=$3",
    )
    .bind(&person.id)
    .bind(paused_until)
    .bind(input.schedule.map(sqlx::types::Json))
    .execute(&state.db)
    .await?;
    crate::events::publish(&state.db, crate::events::Event::read(&person.id, None)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn schedule(from: &str, to: &str, days: &[u8], zone: &str) -> Schedule {
        Schedule { from: from.into(), to: to.into(), days: days.to_vec(), zone: zone.into() }
    }

    #[test]
    fn a_schedule_has_two_hours_some_days_and_a_time_zone() {
        assert!(schedule("22:00", "08:00", &[1, 2, 3, 4, 5], "Europe/Paris").valid());
        assert!(!schedule("25:00", "08:00", &[1], "Europe/Paris").valid());
        assert!(!schedule("22:00", "22:00", &[1], "Europe/Paris").valid());
        assert!(!schedule("22:00", "08:00", &[], "Europe/Paris").valid());
        assert!(!schedule("22:00", "08:00", &[1, 1], "Europe/Paris").valid());
        assert!(!schedule("22:00", "08:00", &[7], "Europe/Paris").valid());
        assert!(!schedule("22:00", "08:00", &[1], "Europe/Paris; DROP").valid());
    }
}
