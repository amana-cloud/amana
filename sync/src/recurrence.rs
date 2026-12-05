//! The occurrences of calendar events, computed here for the apps (web and mobile) rather than in
//! each of them: the mail server hands a repeating event whole, from its first date only.
//!
//! Events are JSCalendar (RFC 8984) as JMAP for Calendars serves them: a start in wall-clock time,
//! a zone, a duration, and for a repeating one, its rules (RFC 5545 §3.3.10, as RFC 8984 §4.3.3 takes
//! them) and the occurrences changed or removed (overrides). An occurrence comes out as the apps show
//! it (the `CalendarEvent` of the web app's types): times as instants (whole days as dates), its own
//! title, place, participants and reminders once its override is applied.
//!
//! A port of the web app's calendar/recurrence.ts, jscalendar.ts and zone.ts (the reading side),
//! which it replaces; the comments there and here say the same.

use std::collections::{BTreeSet, HashSet};

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, Offset, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use serde_json::{Map, Value, json};

/// Past this many occurrences, a rule stops being expanded: a guard against endless ones.
const MAX_OCCURRENCES: usize = 5000;

pub(crate) const WEEKDAYS: [&str; 7] = ["su", "mo", "tu", "we", "th", "fr", "sa"];
/// Monday first, as the week is shown.
pub(crate) const WEEK: [&str; 7] = ["mo", "tu", "we", "th", "fr", "sa", "su"];

type Object = Map<String, Value>;

/// An event as its occurrences are computed: read from the server's JSCalendar (see `series_of`).
#[derive(Clone, Debug)]
pub struct Series {
    pub id: String,
    pub account_id: String,
    pub calendar_id: String,
    pub title: String,
    pub locations: Value,
    pub description: String,
    pub all_day: bool,
    /// Wall-clock time, YYYY-MM-DDTHH:mm:ss.
    pub start: String,
    /// None: floating, the same wall-clock time wherever it is seen.
    pub time_zone: Option<String>,
    /// ISO 8601 duration: P1D, PT1H30M…
    pub duration: String,
    pub rules: Vec<Object>,
    pub overrides: Object,
    pub alerts: Value,
    pub participants: Value,
    /// Address of who organizes it; None when it has no participants.
    pub organizer: Option<String>,
    /// Key of the person's participant, when someone else organizes it.
    pub me: Option<String>,
    /// Someone else organizes it: only they change it, the person at most answers.
    pub organized_elsewhere: bool,
    pub cancelled: bool,
}

// ---- Wall-clock times: plain calendar arithmetic, no zone in it.

/// A wall-clock time as JSCalendar writes it: YYYY-MM-DD, or with a time; a trailing Z is dropped.
pub fn wall(local: &str) -> Option<NaiveDateTime> {
    let local = local.trim().trim_end_matches('Z');
    if local.len() == 10 {
        return NaiveDate::parse_from_str(local, "%Y-%m-%d").ok().map(|d| d.and_time(NaiveTime::MIN));
    }
    NaiveDateTime::parse_from_str(local, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(local, "%Y-%m-%dT%H:%M"))
        .or_else(|_| NaiveDateTime::parse_from_str(local, "%Y-%m-%dT%H:%M:%S%.f"))
        .ok()
}

pub(crate) fn local(d: NaiveDateTime) -> String {
    d.format("%Y-%m-%dT%H:%M:%S").to_string()
}

fn days_in_month(year: i32, month0: u32) -> u32 {
    let (y, m) = if month0 == 11 { (year + 1, 1) } else { (year, month0 + 2) };
    NaiveDate::from_ymd_opt(y, m, 1).expect("a month").pred_opt().expect("a day").day()
}

fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_year(year: i32) -> u32 {
    if is_leap(year) { 366 } else { 365 }
}

/// 0 for Sunday, as JSCalendar's weekdays are listed in WEEKDAYS.
pub(crate) fn weekday_of(d: NaiveDateTime) -> usize {
    d.weekday().num_days_from_sunday() as usize
}

fn midnight(year: i32, month0: i64, day: u32) -> NaiveDateTime {
    // A month past December or before January rolls the year, as Date.UTC does.
    let months = year as i64 * 12 + month0;
    let (y, m) = (months.div_euclid(12) as i32, months.rem_euclid(12) as u32 + 1);
    NaiveDate::from_ymd_opt(y, m, day).expect("a valid day").and_time(NaiveTime::MIN)
}

fn day_of(d: NaiveDateTime) -> NaiveDateTime {
    d.date().and_time(NaiveTime::MIN)
}

/// Minutes and days of an ISO 8601 duration (weeks as 7 days).
pub fn parse_duration(duration: &str) -> (i64, i64) {
    let Some(rest) = duration.strip_prefix('P') else { return (0, 0) };
    let (date, time) = rest.split_once('T').unwrap_or((rest, ""));
    let mut days = 0;
    let mut minutes = 0;
    let mut number = String::new();
    for c in date.chars() {
        if c.is_ascii_digit() {
            number.push(c);
            continue;
        }
        let n: i64 = match number.parse() {
            Ok(n) => n,
            Err(_) => return (0, 0),
        };
        number.clear();
        match c {
            'W' => days += 7 * n,
            'D' => days += n,
            _ => return (0, 0),
        }
    }
    for c in time.chars() {
        if c.is_ascii_digit() {
            number.push(c);
            continue;
        }
        let n: i64 = match number.parse() {
            Ok(n) => n,
            Err(_) => return (0, 0),
        };
        number.clear();
        match c {
            'H' => minutes += 60 * n,
            'M' => minutes += n,
            'S' => {}
            _ => return (0, 0),
        }
    }
    if !number.is_empty() { (0, 0) } else { (days, minutes) }
}

/// Minutes of a signed ISO 8601 duration, "-PT15M" is -15; None when it is not one.
fn signed_minutes(duration: &str) -> Option<i64> {
    let (sign, rest) = match duration.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, duration.strip_prefix('+').unwrap_or(duration)),
    };
    if !rest.starts_with('P') || rest == "P" {
        return None;
    }
    let (days, minutes) = parse_duration(rest);
    if days == 0 && minutes == 0 && !rest.chars().skip(1).all(|c| c == '0' || "WDTHMS".contains(c)) {
        return None;
    }
    Some(sign * (days * 1440 + minutes))
}

pub(crate) fn add_duration(start: NaiveDateTime, duration: &str) -> NaiveDateTime {
    let (days, minutes) = parse_duration(duration);
    start + Duration::days(days) + Duration::minutes(minutes)
}

// ---- Zones.

/// Windows zone names (Outlook and Exchange write them) for the zones most used, as CLDR maps
/// them (windowsZones.xml, "001" territory). Lower-cased.
const WINDOWS_ZONES: &[(&str, &str)] = &[
    ("dateline standard time", "Etc/GMT+12"),
    ("hawaiian standard time", "Pacific/Honolulu"),
    ("alaskan standard time", "America/Anchorage"),
    ("pacific standard time", "America/Los_Angeles"),
    ("us mountain standard time", "America/Phoenix"),
    ("mountain standard time", "America/Denver"),
    ("central america standard time", "America/Guatemala"),
    ("central standard time", "America/Chicago"),
    ("central standard time (mexico)", "America/Mexico_City"),
    ("canada central standard time", "America/Regina"),
    ("sa pacific standard time", "America/Bogota"),
    ("eastern standard time", "America/New_York"),
    ("us eastern standard time", "America/Indianapolis"),
    ("venezuela standard time", "America/Caracas"),
    ("atlantic standard time", "America/Halifax"),
    ("sa western standard time", "America/La_Paz"),
    ("pacific sa standard time", "America/Santiago"),
    ("newfoundland standard time", "America/St_Johns"),
    ("e. south america standard time", "America/Sao_Paulo"),
    ("argentina standard time", "America/Buenos_Aires"),
    ("sa eastern standard time", "America/Cayenne"),
    ("greenland standard time", "America/Godthab"),
    ("azores standard time", "Atlantic/Azores"),
    ("cape verde standard time", "Atlantic/Cape_Verde"),
    ("utc", "Etc/UTC"),
    ("coordinated universal time", "Etc/UTC"),
    ("gmt standard time", "Europe/London"),
    ("greenwich standard time", "Atlantic/Reykjavik"),
    ("morocco standard time", "Africa/Casablanca"),
    ("w. europe standard time", "Europe/Berlin"),
    ("central europe standard time", "Europe/Budapest"),
    ("romance standard time", "Europe/Paris"),
    ("central european standard time", "Europe/Warsaw"),
    ("w. central africa standard time", "Africa/Lagos"),
    ("gtb standard time", "Europe/Bucharest"),
    ("e. europe standard time", "Europe/Chisinau"),
    ("egypt standard time", "Africa/Cairo"),
    ("south africa standard time", "Africa/Johannesburg"),
    ("fle standard time", "Europe/Kiev"),
    ("israel standard time", "Asia/Jerusalem"),
    ("jordan standard time", "Asia/Amman"),
    ("middle east standard time", "Asia/Beirut"),
    ("turkey standard time", "Europe/Istanbul"),
    ("arab standard time", "Asia/Riyadh"),
    ("arabic standard time", "Asia/Baghdad"),
    ("russian standard time", "Europe/Moscow"),
    ("e. africa standard time", "Africa/Nairobi"),
    ("iran standard time", "Asia/Tehran"),
    ("arabian standard time", "Asia/Dubai"),
    ("afghanistan standard time", "Asia/Kabul"),
    ("pakistan standard time", "Asia/Karachi"),
    ("west asia standard time", "Asia/Tashkent"),
    ("india standard time", "Asia/Calcutta"),
    ("sri lanka standard time", "Asia/Colombo"),
    ("nepal standard time", "Asia/Katmandu"),
    ("central asia standard time", "Asia/Almaty"),
    ("bangladesh standard time", "Asia/Dhaka"),
    ("myanmar standard time", "Asia/Rangoon"),
    ("se asia standard time", "Asia/Bangkok"),
    ("china standard time", "Asia/Shanghai"),
    ("singapore standard time", "Asia/Singapore"),
    ("taipei standard time", "Asia/Taipei"),
    ("w. australia standard time", "Australia/Perth"),
    ("korea standard time", "Asia/Seoul"),
    ("tokyo standard time", "Asia/Tokyo"),
    ("cen. australia standard time", "Australia/Adelaide"),
    ("aus central standard time", "Australia/Darwin"),
    ("e. australia standard time", "Australia/Brisbane"),
    ("aus eastern standard time", "Australia/Sydney"),
    ("tasmania standard time", "Australia/Hobart"),
    ("west pacific standard time", "Pacific/Port_Moresby"),
    ("central pacific standard time", "Pacific/Guadalcanal"),
    ("new zealand standard time", "Pacific/Auckland"),
    ("fiji standard time", "Pacific/Fiji"),
    ("tonga standard time", "Pacific/Tongatapu"),
];

/// "Europe/Paris" → "Paris", "America/Argentina/Buenos_Aires" → "Buenos Aires".
fn city_of(zone: &str) -> String {
    zone.rsplit('/').next().unwrap_or(zone).replace('_', " ")
}

/// The IANA zone a zone name of another app means: an IANA name, an older one, a Windows name
/// ("Romance Standard Time", "(UTC+01:00) Brussels, Copenhagen…"), or a name with an IANA one in it
/// ("/example.org/Europe/Paris"). None when none is found: the event is then shown in the zone the
/// calendar shows, rather than not at all.
pub fn iana_zone(name: &str) -> Option<Tz> {
    if let Ok(zone) = name.parse::<Tz>() {
        return Some(zone);
    }
    let trimmed = name.trim();
    // "(UTC+01:00) Amsterdam, Berlin" and "Romance Standard Time (UTC+01:00)": the name without its offset.
    let lower = trimmed.to_lowercase();
    let stripped = if lower.starts_with("(utc") || lower.starts_with("(gmt") {
        lower.split_once(')').map_or(lower.as_str(), |(_, rest)| rest).trim().to_owned()
    } else if lower.ends_with(')') && (lower.contains("(utc") || lower.contains("(gmt")) {
        let at = lower.rfind('(').unwrap_or(lower.len());
        lower[..at].trim().to_owned()
    } else {
        lower.clone()
    };
    let windows = |key: &str| WINDOWS_ZONES.iter().find(|(name, _)| *name == key).map(|(_, iana)| *iana);
    // Outlook numbers the zones it exports ("Romance Standard Time 1").
    let unnumbered = stripped.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end();
    if let Some(zone) = windows(&stripped).or_else(|| windows(unnumbered)) {
        return zone.parse().ok();
    }
    let zones = chrono_tz::TZ_VARIANTS.iter().filter(|z| z.name().contains('/'));
    if let Some(zone) =
        zones.clone().filter(|z| stripped.contains(&z.name().to_lowercase())).max_by_key(|z| z.name().len())
    {
        return Some(*zone);
    }
    // Windows' own labels list cities ("Brussels, Copenhagen, Madrid, Paris"): the first a zone is named after.
    let words: String = stripped.chars().map(|c| if c.is_alphabetic() { c } else { ' ' }).collect();
    let words = format!(" {} ", words.split_whitespace().collect::<Vec<_>>().join(" "));
    zones
        .filter_map(|z| words.find(&format!(" {} ", city_of(z.name()).to_lowercase())).map(|at| (at, *z)))
        .min_by_key(|(at, _)| *at)
        .map(|(_, z)| z)
}

/// The IANA zone a zone an event defines means (RFC 8984 §4.7.2, as iCalendar's VTIMEZONE): the one
/// it names, else one at its standard offset (its summer time, if it has one, is not followed).
pub fn zone_of_definition(custom: &Value) -> Option<String> {
    if let Some(zone) = custom.get("tzId").and_then(Value::as_str).and_then(iana_zone) {
        return Some(zone.name().to_owned());
    }
    let offset = custom.get("standard")?.get(0)?.get("offsetTo")?.as_str()?;
    let bytes = offset.as_bytes();
    if bytes.len() < 5 || !(bytes[0] == b'+' || bytes[0] == b'-') {
        return None;
    }
    let hours: i32 = offset.get(1..3)?.parse().ok()?;
    let minutes = offset.get(3..).map(|m| m.trim_start_matches(':')).and_then(|m| m.get(0..2))?;
    if minutes != "00" {
        return None;
    }
    // Etc/GMT zones count the other way: Etc/GMT-1 is an hour ahead of UTC.
    Some(if hours == 0 {
        "Etc/UTC".to_owned()
    } else {
        format!("Etc/GMT{}{hours}", if bytes[0] == b'+' { '-' } else { '+' })
    })
}

/// The wall-clock time in `zone` at `instant`.
pub fn wall_at(instant: DateTime<Utc>, zone: Tz) -> NaiveDateTime {
    instant.with_timezone(&zone).naive_local()
}

/// The instant a wall-clock time names in `zone`. Across a clock change, as RFC 5545 §3.3.5 reads
/// it: a time the clocks go through twice is the first, one they skip is read with the offset
/// before the change (02:30 on a night the clocks go from 02:00 to 03:00 is 03:30).
pub fn instant_of(wall: NaiveDateTime, zone: Tz) -> DateTime<Utc> {
    match zone.from_local_datetime(&wall) {
        chrono::LocalResult::Single(t) => t.with_timezone(&Utc),
        chrono::LocalResult::Ambiguous(first, second) => first.min(second).with_timezone(&Utc),
        chrono::LocalResult::None => {
            let before = zone.offset_from_utc_datetime(&(wall - Duration::days(1))).fix().local_minus_utc();
            Utc.from_utc_datetime(&(wall - Duration::seconds(before as i64)))
        }
    }
}

/// An instant as the apps read it: ISO 8601 in UTC, to the millisecond.
fn iso(instant: DateTime<Utc>) -> String {
    instant.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

// ---- Rules.

/// A rule's values, as read: one the app cannot read is left out with its event (`occurrences`).
pub(crate) struct Rule {
    frequency: Frequency,
    interval: i64,
    first_day_of_week: usize,
    by_day: Vec<(usize, Option<i64>)>,
    by_month_day: Option<Vec<i64>>,
    by_month: Option<Vec<u32>>,
    by_year_day: Option<Vec<i64>>,
    by_week_no: Option<Vec<i64>>,
    by_hour: Option<Vec<i64>>,
    by_minute: Option<Vec<i64>>,
    by_second: Option<Vec<i64>>,
    by_set_position: Option<Vec<i64>>,
    count: Option<usize>,
    until: Option<NaiveDateTime>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Frequency {
    Yearly,
    Monthly,
    Weekly,
    Daily,
    Hourly,
    Minutely,
    Secondly,
}

impl Frequency {
    /// Shorter than a day: its periods are hours, minutes or seconds.
    fn finer_than_day(self) -> bool {
        matches!(self, Frequency::Hourly | Frequency::Minutely | Frequency::Secondly)
    }
}

fn numbers(rule: &Object, key: &str) -> Option<Vec<i64>> {
    let list: Vec<i64> = rule.get(key)?.as_array()?.iter().filter_map(Value::as_i64).collect();
    (!list.is_empty()).then_some(list)
}

fn weekday_index(day: &str) -> Option<usize> {
    WEEKDAYS.iter().position(|d| *d == day)
}

impl Rule {
    pub(crate) fn read(rule: &Object) -> Option<Rule> {
        let frequency = match rule.get("frequency")?.as_str()? {
            "yearly" => Frequency::Yearly,
            "monthly" => Frequency::Monthly,
            "weekly" => Frequency::Weekly,
            "daily" => Frequency::Daily,
            "hourly" => Frequency::Hourly,
            "minutely" => Frequency::Minutely,
            "secondly" => Frequency::Secondly,
            _ => return None,
        };
        let by_day = rule
            .get("byDay")
            .and_then(Value::as_array)
            .map(|days| {
                days.iter()
                    .filter_map(|d| {
                        let day = weekday_index(d.get("day")?.as_str()?)?;
                        Some((day, d.get("nthOfPeriod").and_then(Value::as_i64).filter(|n| *n != 0)))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let by_month = rule.get("byMonth").and_then(Value::as_array).map(|months| {
            months
                .iter()
                .filter_map(|m| {
                    // "3", or "3L" for a leap month (none in the Gregorian calendar).
                    let text = m.as_str().map(str::to_owned).or_else(|| m.as_i64().map(|n| n.to_string()))?;
                    text.trim_end_matches('L').parse().ok()
                })
                .collect::<Vec<u32>>()
        });
        Some(Rule {
            frequency,
            interval: rule.get("interval").and_then(Value::as_i64).unwrap_or(1).max(1),
            first_day_of_week: rule.get("firstDayOfWeek").and_then(Value::as_str).and_then(weekday_index).unwrap_or(1),
            by_day,
            by_month_day: numbers(rule, "byMonthDay"),
            by_month: by_month.filter(|m| !m.is_empty()),
            by_year_day: numbers(rule, "byYearDay"),
            by_week_no: if frequency == Frequency::Yearly { numbers(rule, "byWeekNo") } else { None },
            by_hour: numbers(rule, "byHour"),
            by_minute: numbers(rule, "byMinute"),
            by_second: numbers(rule, "bySecond"),
            by_set_position: numbers(rule, "bySetPosition"),
            count: rule.get("count").and_then(Value::as_u64).map(|n| n as usize),
            until: rule.get("until").and_then(Value::as_str).and_then(wall),
        })
    }
}

/// RFC 5545 §3.3.10: week 1 is the first with at least four days of the year, weeks starting on `week_start`.
fn first_week(year: i32, week_start: usize) -> NaiveDateTime {
    let january1 = midnight(year, 0, 1);
    let into = (weekday_of(january1) + 7 - week_start) % 7;
    january1 + Duration::days(if into <= 3 { -(into as i64) } else { 7 - into as i64 })
}

/// A day's week number, and how many weeks its year has.
fn week_of_year(day: NaiveDateTime, week_start: usize) -> (i64, i64) {
    let mut year = day.year();
    if day < first_week(year, week_start) {
        year -= 1;
    } else if day >= first_week(year + 1, week_start) {
        year += 1;
    }
    let start = first_week(year, week_start);
    let weeks = (first_week(year + 1, week_start) - start).num_days() / 7;
    ((day - start).num_days().div_euclid(7) + 1, weeks)
}

/// Whether `n` (from the start when positive, from the end when negative) names `index` (1-based) of `size`.
fn names(n: i64, index: i64, size: i64) -> bool {
    if n > 0 { n == index } else { size + 1 + n == index }
}

/// The first period worth going through for occurrences from `from` on: a rule without a count
/// needs none of its earlier ones, so a daily series begun years ago is not cut short by
/// MAX_OCCURRENCES before reaching the days shown. A year early, for events that last long (two
/// days for a rule of hours or minutes, whose occurrences are short).
fn first_period(rule: &Rule, base: NaiveDateTime, from: Option<NaiveDateTime>) -> i64 {
    let Some(from) = from else { return 0 };
    if rule.count.is_some() {
        return 0;
    }
    let since = from - Duration::days(if rule.frequency.finer_than_day() { 2 } else { 400 });
    if since <= base {
        return 0;
    }
    let elapsed = since - base;
    let days = elapsed.num_days();
    let months = (since.year() - base.year()) as i64 * 12 + since.month() as i64 - base.month() as i64 - 1;
    let periods = match rule.frequency {
        Frequency::Yearly => months.div_euclid(12),
        Frequency::Monthly => months,
        Frequency::Weekly => days.div_euclid(7) - 1,
        Frequency::Daily => days,
        Frequency::Hourly => elapsed.num_hours() - 1,
        Frequency::Minutely => elapsed.num_minutes() - 1,
        Frequency::Secondly => elapsed.num_seconds() - 1,
    };
    if periods > 0 { periods.div_euclid(rule.interval) * rule.interval } else { 0 }
}

/// The wall-clock starts a rule gives, from the series' start (or about `from`), until `end`
/// (exclusive). The series' start is always the first occurrence, counted in `count`, even when the
/// rule would not give it.
///
/// Each period of the frequency gives its candidates: the BY parts finer than the frequency expand
/// it (the days of a month, the hours of a day), those as coarse or coarser limit it (the months of a
/// year); bySetPosition then picks among a period's candidates.
pub(crate) fn starts(
    rule: &Rule,
    base: NaiveDateTime,
    end: NaiveDateTime,
    from: Option<NaiveDateTime>,
) -> Vec<NaiveDateTime> {
    let frequency = rule.frequency;
    let week_start = rule.first_day_of_week;
    let mut months = rule.by_month.clone();
    let mut month_days = rule.by_month_day.clone();
    // An nth weekday (the 2nd Tuesday) only means one in a month or a year; elsewhere, every one.
    let nths = matches!(frequency, Frequency::Monthly | Frequency::Yearly);
    let mut weekdays: Vec<usize> =
        rule.by_day.iter().filter(|(_, n)| !(nths && n.is_some())).map(|(d, _)| *d).collect();
    let nth_days: Vec<(usize, i64)> =
        if nths { rule.by_day.iter().filter_map(|(d, n)| n.map(|n| (*d, n))).collect() } else { vec![] };
    // Without a day named, the series' own: its date (of its month), its weekday.
    if rule.by_day.is_empty() && month_days.is_none() && rule.by_year_day.is_none() && rule.by_week_no.is_none() {
        match frequency {
            Frequency::Yearly => {
                months.get_or_insert_with(|| vec![base.month()]);
                month_days = Some(vec![base.day() as i64]);
            }
            Frequency::Monthly => month_days = Some(vec![base.day() as i64]),
            Frequency::Weekly => weekdays = vec![weekday_of(base)],
            _ => {}
        }
    }
    // The nth weekday of the month when months are named, of the year otherwise.
    let of_month = frequency == Frequency::Monthly || months.is_some();

    let day_picked = |d: NaiveDateTime| -> bool {
        let date = d.day() as i64;
        let month0 = d.month0();
        let year = d.year();
        if let Some(months) = &months
            && !months.contains(&(month0 + 1))
        {
            return false;
        }
        if let Some(weeks) = &rule.by_week_no {
            let (week, count) = week_of_year(d, week_start);
            if !weeks.iter().any(|n| names(*n, week, count)) {
                return false;
            }
        }
        if let Some(days) = &rule.by_year_day
            && !days.iter().any(|n| names(*n, d.ordinal() as i64, days_in_year(year) as i64))
        {
            return false;
        }
        if let Some(days) = &month_days
            && !days.iter().any(|n| names(*n, date, days_in_month(year, month0) as i64))
        {
            return false;
        }
        if !weekdays.is_empty() || !nth_days.is_empty() {
            let weekday = weekday_of(d);
            if weekdays.contains(&weekday) {
                return true;
            }
            let (index, size) = if of_month {
                (date - 1, days_in_month(year, month0) as i64)
            } else {
                (d.ordinal() as i64 - 1, days_in_year(year) as i64)
            };
            let first = index.div_euclid(7) + 1;
            let last = -((size - 1 - index).div_euclid(7) + 1);
            return nth_days.iter().any(|(day, n)| *day == weekday && (*n == first || *n == last));
        }
        true
    };

    let (bh, bm, bs) = (base.hour() as i64, base.minute() as i64, base.second() as i64);
    let product = |h: &[i64], m: &[i64], s: &[i64]| -> Vec<i64> {
        let mut all: Vec<i64> = h
            .iter()
            .flat_map(|hour| {
                m.iter().flat_map(move |minute| s.iter().map(move |second| (hour * 60 + minute) * 60 + second))
            })
            .collect();
        all.sort_unstable();
        all
    };
    let hours = rule.by_hour.clone();
    let minutes = rule.by_minute.clone();
    let seconds = rule.by_second.clone();
    // The times of a day, for a period of a day or longer, in seconds.
    let times = product(
        hours.as_deref().unwrap_or(&[bh]),
        minutes.as_deref().unwrap_or(&[bm]),
        seconds.as_deref().unwrap_or(&[bs]),
    );

    let day0 = day_of(base);
    let period_start = |period: i64| -> NaiveDateTime {
        let (y, m) = (base.year(), base.month0() as i64);
        match frequency {
            Frequency::Yearly => midnight(y + period as i32, 0, 1),
            Frequency::Monthly => midnight(y, m + period, 1),
            Frequency::Weekly => {
                day0 + Duration::days(-(((weekday_of(base) + 7 - week_start) % 7) as i64) + 7 * period)
            }
            Frequency::Daily => day0 + Duration::days(period),
            Frequency::Hourly => day0 + Duration::hours(bh + period),
            Frequency::Minutely => day0 + Duration::minutes(bh * 60 + bm + period),
            Frequency::Secondly => day0 + Duration::seconds((bh * 60 + bm) * 60 + bs + period),
        }
    };

    // A period's candidates, in order.
    let candidates = |start: NaiveDateTime| -> Vec<NaiveDateTime> {
        if frequency.finer_than_day() {
            if !day_picked(day_of(start)) {
                return vec![];
            }
            if let Some(h) = &hours
                && !h.contains(&(start.hour() as i64))
            {
                return vec![];
            }
            if frequency == Frequency::Hourly {
                return product(&[0], minutes.as_deref().unwrap_or(&[bm]), seconds.as_deref().unwrap_or(&[bs]))
                    .into_iter()
                    .map(|t| start + Duration::seconds(t))
                    .collect();
            }
            if let Some(m) = &minutes
                && !m.contains(&(start.minute() as i64))
            {
                return vec![];
            }
            if frequency == Frequency::Minutely {
                let mut s = seconds.clone().unwrap_or(vec![bs]);
                s.sort_unstable();
                return s.into_iter().map(|s| start + Duration::seconds(s)).collect();
            }
            return match &seconds {
                Some(s) if !s.contains(&(start.second() as i64)) => vec![],
                _ => vec![start],
            };
        }
        let days: Vec<NaiveDateTime> = match frequency {
            Frequency::Daily => vec![start],
            Frequency::Weekly => (0..7).map(|i| start + Duration::days(i)).collect(),
            _ => {
                let year = start.year();
                // The months a year is limited to, unless days are numbered in the year or by week.
                let spanned: Vec<u32> = if frequency == Frequency::Monthly {
                    vec![start.month0()]
                } else if let (Some(months), None, None) = (&months, &rule.by_year_day, &rule.by_week_no) {
                    months.iter().filter(|m| (1..=12).contains(*m)).map(|m| m - 1).collect()
                } else {
                    (0..12).collect()
                };
                spanned
                    .into_iter()
                    .flat_map(|month0| (1..=days_in_month(year, month0)).map(move |d| midnight(year, month0 as i64, d)))
                    .collect()
            }
        };
        days.into_iter()
            .filter(|d| day_picked(*d))
            .flat_map(|day| times.iter().map(move |t| day + Duration::seconds(*t)))
            .collect()
    };

    // RFC 5545 BYSETPOS: of a period's candidates, those at these positions (from the end when negative).
    let picked = |all: Vec<NaiveDateTime>| -> Vec<NaiveDateTime> {
        let Some(positions) = &rule.by_set_position else { return all };
        let len = all.len() as i64;
        let chosen: BTreeSet<NaiveDateTime> = positions
            .iter()
            .filter_map(|p| {
                let index = if *p > 0 { p - 1 } else { len + p };
                (0..len).contains(&index).then(|| all[index as usize])
            })
            .collect();
        chosen.into_iter().collect()
    };

    let mut out = vec![];
    if base >= end {
        return out;
    }
    out.push(base);
    let mut count = 1;
    let mut period = first_period(rule, base, from);
    while count < MAX_OCCURRENCES {
        let start = period_start(period);
        // A rule that gives nothing for a while (30 February…) still ends with the periods.
        if start >= end || rule.until.is_some_and(|until| start > until) {
            return out;
        }
        for occurrence in picked(candidates(start)) {
            if occurrence <= base {
                continue;
            }
            if rule.until.is_some_and(|until| occurrence > until) || rule.count.is_some_and(|c| count >= c) {
                return out;
            }
            if occurrence >= end {
                return out;
            }
            count += 1;
            out.push(occurrence);
        }
        period += rule.interval;
    }
    out
}

/// An occurrence added to a series, as iCalendar's RDATE becomes in JSCalendar: an override saying
/// at most when, and for how long. One the app changed says more (its title…): that of a rule date.
fn added(override_: &Object) -> bool {
    !excluded(override_) && override_.keys().all(|k| k == "start" || k == "duration")
}

fn excluded(override_: &Object) -> bool {
    override_.get("excluded").and_then(Value::as_bool).unwrap_or(false)
}

/// Whether one of the rules gives this wall-clock start (the series' own start always counts).
pub(crate) fn is_rule_date(rules: &[Rule], base: NaiveDateTime, at: NaiveDateTime) -> bool {
    if at == base {
        return true;
    }
    let end = at + Duration::seconds(1);
    rules.iter().any(|rule| starts(rule, base, end, Some(at)).contains(&at))
}

// ---- What an occurrence shows.

/// An address without its "mailto:", lower-cased: how participants are told apart.
pub fn address_of(uri: Option<&str>) -> String {
    let uri = uri.unwrap_or("").trim();
    let bare = if uri.len() >= 7 && uri[..7].eq_ignore_ascii_case("mailto:") { &uri[7..] } else { uri };
    bare.trim().to_lowercase()
}

pub(crate) fn email_of(p: &Value) -> String {
    let field = |key: &str| p.get(key).and_then(Value::as_str);
    let send_to = p.get("sendTo").and_then(|s| s.get("imip")).and_then(Value::as_str);
    address_of(field("calendarAddress").or(send_to).or(field("email")))
}

fn text(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or("").to_owned()
}

/// Of an alert, the reminder it is in minutes before the start: one shown, offset from the start; None for others.
pub(crate) fn reminder_of(alert: &Value) -> Option<i64> {
    if alert.get("action").and_then(Value::as_str).unwrap_or("display") != "display" {
        return None;
    }
    let trigger = alert.get("trigger")?;
    if trigger.get("@type").and_then(Value::as_str) != Some("OffsetTrigger")
        || trigger.get("relativeTo").and_then(Value::as_str).unwrap_or("start") != "start"
    {
        return None;
    }
    signed_minutes(trigger.get("offset")?.as_str()?).map(|m| -m)
}

/// Reminders in minutes before the start, from JSCalendar alerts: shown, offset from the start.
/// Others (at a fixed time, from the end, by email) are not the apps', and left out.
fn reminders_of(alerts: &Value) -> Vec<i64> {
    let mut minutes: Vec<i64> =
        alerts.as_object().map(|a| a.values().filter_map(reminder_of).collect()).unwrap_or_default();
    minutes.sort_unstable();
    minutes.dedup();
    minutes
}

/// A property of a series as an override changes it (RFC 8984 §1.4.9, PatchObject): replaced
/// whole ("alerts"), or in part by paths ("alerts/r1/trigger"), as servers store it.
pub fn patched(base: &Value, override_: &Object, property: &str) -> Value {
    let mut value = override_.get(property).unwrap_or(base).clone();
    let prefix = format!("{property}/");
    for (path, change) in override_ {
        let Some(rest) = path.strip_prefix(&prefix) else { continue };
        let keys: Vec<String> = rest.split('/').map(|k| k.replace("~1", "/").replace("~0", "~")).collect();
        if !value.is_object() {
            value = Value::Object(Map::new());
        }
        let mut target = value.as_object_mut().expect("an object");
        for key in &keys[..keys.len() - 1] {
            if !target.get(key).is_some_and(Value::is_object) {
                target.insert(key.clone(), Value::Object(Map::new()));
            }
            target = target.get_mut(key).and_then(Value::as_object_mut).expect("an object");
        }
        let last = keys.last().expect("a key");
        if change.is_null() {
            target.remove(last);
        } else {
            target.insert(last.clone(), change.clone());
        }
    }
    value
}

/// The names of JSCalendar locations, as one line.
fn location_of(locations: &Value) -> String {
    locations
        .as_object()
        .map(|l| {
            l.values()
                .filter_map(|l| l.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default()
}

/// Participants as the apps show them: the organizer first, then by name.
fn participant_list(participants: &Value, organizer: Option<&str>) -> Value {
    let mut list: Vec<(bool, String, Value)> = participants
        .as_object()
        .map(|all| {
            all.iter()
                .map(|(key, p)| {
                    let email = email_of(p);
                    let name = p.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(&email).to_owned();
                    let owner = p.get("roles").and_then(|r| r.get("owner")).and_then(Value::as_bool).unwrap_or(false);
                    let is_organizer = organizer == Some(email.as_str()) || owner;
                    let status = p.get("participationStatus").and_then(Value::as_str).unwrap_or("needs-action");
                    let shown = json!({ "key": key, "name": name, "email": email, "status": status, "organizer": is_organizer });
                    (is_organizer, name.to_lowercase(), shown)
                })
                .collect()
        })
        .unwrap_or_default();
    list.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    Value::Array(list.into_iter().map(|(_, _, p)| p).collect())
}

/// Of an event's participants, the person's key, when someone else organizes it.
fn me_of(participants: &Value, organizer: Option<&str>, mine: &[String]) -> Option<String> {
    let organizer = organizer?;
    if mine.iter().any(|m| m == organizer) {
        return None;
    }
    participants.as_object()?.iter().find(|(_, p)| mine.contains(&email_of(p))).map(|(k, _)| k.clone())
}

/// Whether someone else organizes an event: its organizer, or a participant owning it, is none of
/// the person's addresses. An event without either is the person's own.
fn organized_elsewhere(participants: &Value, organizer: Option<&str>, mine: &[String]) -> bool {
    if let Some(organizer) = organizer {
        return !mine.iter().any(|m| m == organizer);
    }
    participants.as_object().is_some_and(|all| {
        all.values().any(|p| {
            p.get("roles").and_then(|r| r.get("owner")).and_then(Value::as_bool).unwrap_or(false)
                && !mine.contains(&email_of(p))
        })
    })
}

/// Which of the apps' choices rules are, "custom" when none (kept as they are when the event changes).
fn repeat_of(rules: &[Object], base: NaiveDateTime) -> &'static str {
    if rules.is_empty() {
        return "none";
    }
    if rules.len() > 1 {
        return "custom";
    }
    let rule = &rules[0];
    let allowed = ["@type", "frequency", "byDay", "interval", "firstDayOfWeek", "rscale", "skip"];
    if rule.keys().any(|k| !allowed.contains(&k.as_str())) {
        return "custom";
    }
    if rule.get("interval").and_then(Value::as_i64).unwrap_or(1) != 1 {
        return "custom";
    }
    let frequency = rule.get("frequency").and_then(Value::as_str).unwrap_or("");
    let by_day = rule.get("byDay").and_then(Value::as_array);
    let mut days: Vec<&str> = by_day
        .map(|d| {
            d.iter()
                .map(|d| {
                    if d.get("nthOfPeriod").is_some_and(|n| !n.is_null()) {
                        ""
                    } else {
                        d.get("day").and_then(Value::as_str).unwrap_or("")
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    days.sort_unstable();
    let days = days.join(",");
    if frequency == "weekly" && days == "fr,mo,th,tu,we" {
        return "weekdays";
    }
    if by_day.is_some_and(|d| !d.is_empty()) && !(frequency == "weekly" && days == WEEKDAYS[weekday_of(base)]) {
        return "custom";
    }
    match frequency {
        "daily" => "daily",
        "weekly" => "weekly",
        "monthly" => "monthly",
        "yearly" => "yearly",
        _ => "custom",
    }
}

/// Which week of its month a day is in (1–5), and whether it is that weekday's last.
pub(crate) fn nth_of(day: NaiveDateTime) -> (i64, bool) {
    let date = day.day();
    (date.div_ceil(7) as i64, date + 7 > days_in_month(day.year(), day.month0()))
}

/// Rules as the web app's form edits them; null when the form cannot say them (kept as they are).
fn custom_of(rules: &[Object], base: NaiveDateTime) -> Value {
    custom(rules, base).unwrap_or(Value::Null)
}

fn custom(rules: &[Object], base: NaiveDateTime) -> Option<Value> {
    if rules.len() != 1 {
        return None;
    }
    let rule = &rules[0];
    let known =
        ["@type", "frequency", "interval", "byDay", "byMonthDay", "count", "until", "firstDayOfWeek", "rscale", "skip"];
    if rule.keys().any(|k| !known.contains(&k.as_str())) {
        return None;
    }
    let field = |key: &str| rule.get(key).and_then(Value::as_str);
    if field("rscale").is_some_and(|r| r != "gregorian") || field("skip").is_some_and(|s| s != "omit") {
        return None;
    }
    let frequency = field("frequency")?;
    if !["daily", "weekly", "monthly", "yearly"].contains(&frequency) {
        return None;
    }
    let by_day: Vec<&Value> =
        rule.get("byDay").and_then(Value::as_array).map(|d| d.iter().collect()).unwrap_or_default();
    let by_month_day: Vec<i64> = rule
        .get("byMonthDay")
        .and_then(Value::as_array)
        .map(|d| d.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    let nth = |d: &Value| d.get("nthOfPeriod").and_then(Value::as_i64);
    let day = |d: &Value| d.get("day").and_then(Value::as_str).unwrap_or("").to_owned();
    let weekday = WEEKDAYS[weekday_of(base)];
    let mut weekdays: Vec<String> = vec![weekday.to_owned()];
    let mut monthly = "date";
    match frequency {
        "weekly" => {
            if !by_month_day.is_empty() || by_day.iter().any(|d| nth(d).is_some()) {
                return None;
            }
            if !by_day.is_empty() {
                weekdays =
                    WEEK.iter().filter(|w| by_day.iter().any(|d| day(d) == **w)).map(|w| (*w).to_owned()).collect();
            }
        }
        "monthly" => {
            if !by_month_day.is_empty() && !(by_month_day.len() == 1 && by_month_day[0] == base.day() as i64) {
                return None;
            }
            if !by_day.is_empty() {
                if !by_month_day.is_empty() || by_day.len() != 1 || day(by_day[0]) != weekday {
                    return None;
                }
                let (n, last) = nth_of(base);
                match nth(by_day[0]) {
                    Some(k) if k == n => monthly = "nth",
                    Some(-1) if last => monthly = "last",
                    _ => return None,
                }
            }
        }
        _ => {
            if !by_day.is_empty() || !by_month_day.is_empty() {
                return None;
            }
        }
    }
    let end = if let Some(count) = rule.get("count").and_then(Value::as_i64) {
        json!({ "kind": "count", "count": count })
    } else if let Some(until) = field("until") {
        json!({ "kind": "until", "date": until.get(..10).unwrap_or(until) })
    } else {
        json!({ "kind": "never" })
    };
    Some(json!({
        "frequency": frequency,
        "interval": rule.get("interval").and_then(Value::as_i64).unwrap_or(1).max(1),
        "weekdays": weekdays,
        "monthly": monthly,
        "end": end,
    }))
}

// ---- Events and their occurrences.

/// A calendar's own alerts (JMAP for Calendars), given to the events that use them (useDefaultAlerts).
#[derive(Clone, Debug, Default)]
pub struct DefaultAlerts {
    pub with_time: Value,
    pub without_time: Value,
}

/// An event's rules, under either name it may have them: Stalwart keeps an event read from
/// iCalendar (a CalDAV app's, an invitation's) with its one rule as `recurrenceRule`.
fn rules_of_event(e: &Value) -> Vec<Object> {
    if let Some(rules) = e.get("recurrenceRules").and_then(Value::as_array) {
        return rules.iter().filter_map(|r| r.as_object().cloned()).collect();
    }
    e.get("recurrenceRule").and_then(Value::as_object).map(|r| vec![r.clone()]).unwrap_or_default()
}

/// Whether an event repeats: one begun before a period can only reach it then.
pub fn repeats(e: &Value) -> bool {
    !rules_of_event(e).is_empty()
}

/// An event as its occurrences are computed, in this calendar; the person's addresses tell theirs
/// apart. One using its calendar's default alerts is reminded by those.
pub fn series_of(e: &Value, account_id: &str, calendar_id: &str, mine: &[String], defaults: &DefaultAlerts) -> Series {
    let participants = e.get("participants").cloned().filter(|p| p.is_object()).unwrap_or(Value::Null);
    let organizer = if participants.is_null() {
        None
    } else {
        let address = e
            .get("organizerCalendarAddress")
            .and_then(Value::as_str)
            .or_else(|| e.get("replyTo").and_then(|r| r.get("imip")).and_then(Value::as_str));
        Some(address_of(address)).filter(|a| !a.is_empty())
    };
    let all_day = e.get("showWithoutTime").and_then(Value::as_bool).unwrap_or(false);
    // A zone the event defines itself (iCalendar's VTIMEZONE, Outlook's own names): read from it.
    let zone_name = e.get("timeZone").and_then(Value::as_str);
    let time_zone = zone_name.map(|name| {
        e.get("timeZones").and_then(|z| z.get(name)).and_then(zone_of_definition).unwrap_or_else(|| name.to_owned())
    });
    let alerts = if e.get("useDefaultAlerts").and_then(Value::as_bool).unwrap_or(false) {
        if all_day { defaults.without_time.clone() } else { defaults.with_time.clone() }
    } else {
        e.get("alerts").cloned().unwrap_or(Value::Null)
    };
    Series {
        id: text(e.get("id")),
        account_id: account_id.to_owned(),
        calendar_id: calendar_id.to_owned(),
        title: text(e.get("title")),
        locations: e.get("locations").cloned().unwrap_or(Value::Null),
        description: text(e.get("description")),
        all_day,
        start: text(e.get("start")),
        time_zone,
        duration: e.get("duration").and_then(Value::as_str).unwrap_or("PT0S").to_owned(),
        rules: rules_of_event(e),
        overrides: e.get("recurrenceOverrides").and_then(Value::as_object).cloned().unwrap_or_default(),
        alerts,
        me: me_of(&participants, organizer.as_deref(), mine),
        organized_elsewhere: organized_elsewhere(&participants, organizer.as_deref(), mine),
        participants,
        organizer,
        cancelled: e.get("status").and_then(Value::as_str) == Some("cancelled"),
    }
}

/// The occurrences of an event overlapping [from, to) (instants). A floating event is placed in
/// `floating_zone`; whole days are kept as dates. None when the event cannot be read (a start, or a
/// rule, no app could make sense of): left out, never the others with it.
pub fn occurrences(series: &Series, from: DateTime<Utc>, to: DateTime<Utc>, floating_zone: Tz) -> Option<Vec<Value>> {
    // A zone no app knows by that name is shown in the calendar's.
    let zone = series.time_zone.as_deref().and_then(iana_zone).unwrap_or(floating_zone);
    let base = wall(&series.start)?;
    let rules: Vec<Rule> = series.rules.iter().map(Rule::read).collect::<Option<_>>()?;
    // The period in the event's wall-clock time, a day wider: zones and whole days sort themselves out below.
    let end = to.naive_utc() + Duration::hours(14) + Duration::days(1);

    let mut ids: Vec<NaiveDateTime> = vec![];
    let mut seen = HashSet::new();
    let mut add = |at: NaiveDateTime, ids: &mut Vec<NaiveDateTime>| {
        if seen.insert(at) {
            ids.push(at);
        }
    };
    if rules.is_empty() {
        add(base, &mut ids);
    }
    let since = wall_at(from, zone);
    for rule in &rules {
        for start in starts(rule, base, end, Some(since)) {
            add(start, &mut ids);
        }
    }
    let rule_dates: HashSet<NaiveDateTime> = ids.iter().copied().collect();
    // Those moved, by where they are now; and those added (RFC 8984 §4.3.5: an override of no rule's
    // date). An override left behind by a change of the series is neither: it is not shown twice.
    if !rules.is_empty() {
        for (id, override_) in &series.overrides {
            let Some(at) = wall(id) else { continue };
            let Some(override_) = override_.as_object() else { continue };
            let moved = override_.get("start").and_then(Value::as_str).and_then(wall);
            if rule_dates.contains(&at) || !(at < end || moved.is_some_and(|m| m < end)) {
                continue;
            }
            if added(override_) || is_rule_date(&rules, base, at) {
                add(at, &mut ids);
            }
        }
    }

    let repeat = repeat_of(&series.rules, base);
    let rule = if rules.is_empty() { Value::Null } else { custom_of(&series.rules, base) };
    // Start and end as the apps keep them: dates for whole days, instants otherwise.
    let times = |start: NaiveDateTime, duration: &str| -> (String, String) {
        let finish = add_duration(start, duration);
        if series.all_day {
            (start.format("%Y-%m-%d").to_string(), finish.format("%Y-%m-%d").to_string())
        } else {
            let minute = |t: NaiveDateTime| t.with_second(0).expect("a time").with_nanosecond(0).expect("a time");
            (iso(instant_of(minute(start), zone)), iso(instant_of(minute(finish), zone)))
        }
    };
    let organizer = series.organizer.as_deref();
    let first = if rules.is_empty() {
        Value::Null
    } else {
        let (start, end) = times(base, &series.duration);
        json!({
            "start": start,
            "end": end,
            "title": series.title,
            "location": location_of(&series.locations),
            "description": series.description,
            "reminders": reminders_of(&series.alerts),
            "participants": participant_list(&series.participants, organizer),
        })
    };

    let mut list = vec![];
    let none = Map::new();
    for at in ids {
        let id = local(at);
        let override_ = if rules.is_empty() { None } else { series.overrides.get(&id).and_then(Value::as_object) };
        if override_.is_some_and(excluded) {
            continue;
        }
        let o = override_.unwrap_or(&none);
        let has = override_.is_some();
        let start_at = o.get("start").and_then(Value::as_str).and_then(wall).unwrap_or(at);
        let duration = o.get("duration").and_then(Value::as_str).unwrap_or(&series.duration);
        let (start, end) = times(start_at, duration);
        let pick = |property: &str, base: &Value| if has { patched(base, o, property) } else { base.clone() };
        let event = json!({
            "id": series.id,
            "accountId": series.account_id,
            "calendarId": series.calendar_id,
            "occurrence": if rules.is_empty() { Value::Null } else { Value::String(id.clone()) },
            "title": o.get("title").and_then(Value::as_str).unwrap_or(&series.title),
            "location": location_of(&pick("locations", &series.locations)),
            "description": o.get("description").and_then(Value::as_str).unwrap_or(&series.description),
            "participants": participant_list(&pick("participants", &series.participants), organizer),
            "me": series.me,
            "organizedElsewhere": series.organized_elsewhere,
            "cancelled": series.cancelled || o.get("status").and_then(Value::as_str) == Some("cancelled"),
            "reminders": reminders_of(&pick("alerts", &series.alerts)),
            "repeat": repeat,
            "rule": rule,
            "seriesZone": series.time_zone.as_ref().map(|_| zone.name()),
            "series": first,
            "allDay": series.all_day,
            "start": start,
            "end": end,
        });
        // Whole days a day wider: they are the same everywhere, the period is not.
        let (start_at, end_at) = if series.all_day {
            let day = |d: &str| wall(d).map(|d| Utc.from_utc_datetime(&d));
            (day(&start)? - Duration::days(1), day(&end)? + Duration::days(1))
        } else {
            let instant = |t: &str| DateTime::parse_from_rfc3339(t).ok().map(|t| t.with_timezone(&Utc));
            (instant(&start)?, instant(&end)?)
        };
        if start_at < to && end_at > from {
            list.push(event);
        }
    }
    Some(list)
}

/// An event's first occurrence, or the one keyed `occurrence`: what a search finds, and what an
/// invitation is about. None when it is not there (removed).
pub fn occurrence_at(series: &Series, occurrence: Option<&str>, floating_zone: Tz) -> Option<Value> {
    let at = occurrence.unwrap_or(&series.start);
    let moved = occurrence
        .and_then(|id| series.overrides.get(id))
        .and_then(|o| o.get("start"))
        .and_then(Value::as_str)
        .unwrap_or(at);
    // Around its date, or the date it was moved to, wide enough for any zone.
    let days: Vec<NaiveDateTime> = [at, moved].iter().filter_map(|d| wall(d.get(..10).unwrap_or(d))).collect();
    let from = Utc.from_utc_datetime(days.iter().min()?) - Duration::days(2);
    let to = Utc.from_utc_datetime(days.iter().max()?) + Duration::days(3);
    let list = occurrences(series, from, to, floating_zone)?;
    match occurrence {
        None => list
            .iter()
            .find(|e| {
                e["occurrence"].is_null() || e["occurrence"].as_str() == wall(&series.start).map(local).as_deref()
            })
            .or(list.first())
            .cloned(),
        Some(id) => list.into_iter().find(|e| e["occurrence"].as_str() == Some(id)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wall-clock starts (YYYY-MM-DDTHH:mm, in UTC) of an event at `start` with these rules, over [from, to).
    fn starts_of(rules: Value, start: &str, from: &str, to: &str) -> Vec<String> {
        let event =
            json!({ "id": "e", "start": start, "timeZone": "UTC", "duration": "PT1H", "recurrenceRules": rules });
        let series = series_of(&event, "a", "c", &[], &DefaultAlerts::default());
        let at = |t: &str| Utc.from_utc_datetime(&wall(t).unwrap());
        let mut list: Vec<String> = occurrences(&series, at(from), at(to), Tz::UTC)
            .unwrap()
            .iter()
            .map(|e| e["start"].as_str().unwrap()[..16].to_owned())
            .collect();
        list.sort();
        list
    }

    fn days(list: &[&str]) -> Value {
        Value::Array(list.iter().map(|d| json!({ "@type": "NDay", "day": d })).collect())
    }

    #[test]
    fn the_last_weekday_of_every_month() {
        let rule =
            json!([{ "frequency": "monthly", "byDay": days(&["mo", "tu", "we", "th", "fr"]), "bySetPosition": [-1] }]);
        assert_eq!(
            starts_of(rule, "2026-01-30T10:00:00", "2026-01-01T00:00", "2026-07-01T00:00"),
            [
                "2026-01-30T10:00",
                "2026-02-27T10:00",
                "2026-03-31T10:00",
                "2026-04-30T10:00",
                "2026-05-29T10:00",
                "2026-06-30T10:00"
            ]
        );
    }

    #[test]
    fn every_friday_the_13th() {
        let rule = json!([{ "frequency": "monthly", "byDay": days(&["fr"]), "byMonthDay": [13] }]);
        assert_eq!(
            starts_of(rule, "2026-02-13T10:00:00", "2026-01-01T00:00", "2027-12-31T00:00"),
            ["2026-02-13T10:00", "2026-03-13T10:00", "2026-11-13T10:00", "2027-08-13T10:00"]
        );
    }

    #[test]
    fn every_quarter_a_monthly_rule_limited_to_four_months() {
        let rule = json!([{ "frequency": "monthly", "byMonth": ["1", "4", "7", "10"] }]);
        assert_eq!(
            starts_of(rule, "2026-01-15T10:00:00", "2026-01-01T00:00", "2027-01-01T00:00"),
            ["2026-01-15T10:00", "2026-04-15T10:00", "2026-07-15T10:00", "2026-10-15T10:00"]
        );
    }

    #[test]
    fn a_yearly_rule_on_a_weekday_of_the_year() {
        let rule = json!([{ "frequency": "yearly", "byDay": [{ "@type": "NDay", "day": "mo", "nthOfPeriod": 20 }] }]);
        assert_eq!(
            starts_of(rule, "2026-05-18T10:00:00", "2026-01-01T00:00", "2029-01-01T00:00"),
            ["2026-05-18T10:00", "2027-05-17T10:00", "2028-05-15T10:00"]
        );
    }

    #[test]
    fn every_two_hours() {
        let rule = json!([{ "frequency": "hourly", "interval": 2 }]);
        assert_eq!(
            starts_of(rule, "2026-01-13T10:00:00", "2026-01-13T00:00", "2026-01-13T17:00"),
            ["2026-01-13T10:00", "2026-01-13T12:00", "2026-01-13T14:00", "2026-01-13T16:00"]
        );
    }

    #[test]
    fn a_start_the_rule_would_not_give_is_the_first_of_its_count() {
        // Mondays, twice, from a Tuesday: that Tuesday, then one Monday.
        let rule = json!([{ "frequency": "weekly", "byDay": days(&["mo"]), "count": 2 }]);
        assert_eq!(
            starts_of(rule, "2026-01-13T10:00:00", "2026-01-01T00:00", "2026-03-01T00:00"),
            ["2026-01-13T10:00", "2026-01-19T10:00"]
        );
    }

    #[test]
    fn weeks_start_on_the_day_the_rule_says() {
        // RFC 5545's own example: every other week on Tuesday and Sunday, four times, weeks from Sunday.
        let rule = json!([{ "frequency": "weekly", "interval": 2, "count": 4, "byDay": days(&["tu", "su"]), "firstDayOfWeek": "su" }]);
        assert_eq!(
            starts_of(rule, "1997-08-05T09:00:00", "1997-08-01T00:00", "1997-10-01T00:00"),
            ["1997-08-05T09:00", "1997-08-17T09:00", "1997-08-19T09:00", "1997-08-31T09:00"]
        );
    }

    #[test]
    fn a_29_february_comes_back_in_leap_years_a_31st_in_long_months() {
        assert_eq!(
            starts_of(
                json!([{ "frequency": "yearly" }]),
                "2024-02-29T10:00:00",
                "2024-01-01T00:00",
                "2029-01-01T00:00"
            ),
            ["2024-02-29T10:00", "2028-02-29T10:00"]
        );
        assert_eq!(
            starts_of(
                json!([{ "frequency": "monthly" }]),
                "2026-01-31T10:00:00",
                "2026-01-01T00:00",
                "2026-06-01T00:00"
            ),
            ["2026-01-31T10:00", "2026-03-31T10:00", "2026-05-31T10:00"]
        );
    }

    #[test]
    fn an_event_read_from_icalendar_its_one_rule_under_its_own_name_repeats_too() {
        let event = json!({ "id": "e", "start": "2026-01-05T10:00:00", "timeZone": "UTC", "duration": "PT1H", "recurrenceRule": { "frequency": "weekly", "count": 3 } });
        let series = series_of(&event, "a", "c", &[], &DefaultAlerts::default());
        let at = |t: &str| Utc.from_utc_datetime(&wall(t).unwrap());
        let mut list: Vec<String> = occurrences(&series, at("2026-01-01T00:00"), at("2026-03-01T00:00"), Tz::UTC)
            .unwrap()
            .iter()
            .map(|e| e["start"].as_str().unwrap()[..10].to_owned())
            .collect();
        list.sort();
        assert_eq!(list, ["2026-01-05", "2026-01-12", "2026-01-19"]);
    }

    #[test]
    fn a_weekly_meeting_keeps_its_hour_across_a_clock_change_and_its_overrides() {
        // 10:00 in Paris every Monday: 09:00 UTC in winter, 08:00 UTC in summer.
        let event = json!({
            "id": "e", "title": "Point", "start": "2026-03-16T10:00:00", "timeZone": "Europe/Paris", "duration": "PT1H",
            "recurrenceRules": [{ "@type": "RecurrenceRule", "frequency": "weekly" }],
            "recurrenceOverrides": {
                "2026-03-23T10:00:00": { "excluded": true },
                "2026-04-06T10:00:00": { "start": "2026-04-07T14:00:00", "title": "Point (mardi)" }
            },
            "locations": { "l": { "@type": "Location", "name": "Salle 2" } }
        });
        let series = series_of(&event, "a", "c", &[], &DefaultAlerts::default());
        let at = |t: &str| Utc.from_utc_datetime(&wall(t).unwrap());
        let list = occurrences(&series, at("2026-03-15T00:00"), at("2026-04-12T00:00"), Tz::UTC).unwrap();
        let mut shown: Vec<(String, String)> = list
            .iter()
            .map(|e| (e["start"].as_str().unwrap().to_owned(), e["title"].as_str().unwrap().to_owned()))
            .collect();
        shown.sort();
        assert_eq!(
            shown,
            [
                ("2026-03-16T09:00:00.000Z".to_owned(), "Point".to_owned()),
                ("2026-03-30T08:00:00.000Z".to_owned(), "Point".to_owned()),
                ("2026-04-07T12:00:00.000Z".to_owned(), "Point (mardi)".to_owned()),
            ]
        );
        assert_eq!(list[0]["location"], "Salle 2");
        assert_eq!(list[0]["repeat"], "weekly");
        assert_eq!(list[0]["seriesZone"], "Europe/Paris");
    }

    #[test]
    fn an_invitation_shows_who_organizes_and_which_participant_is_the_person() {
        let event = json!({
            "id": "e", "title": "Revue", "start": "2026-12-10T15:00:00", "timeZone": "Europe/Paris", "duration": "PT30M",
            "organizerCalendarAddress": "mailto:Hugo@amana.test",
            "participants": {
                "p1": { "name": "Hugo Bernard", "calendarAddress": "mailto:hugo@amana.test", "roles": { "owner": true }, "participationStatus": "accepted" },
                "p2": { "name": "Camille Laurent", "calendarAddress": "mailto:camille@amana.test", "participationStatus": "needs-action" }
            },
            "alerts": { "a": { "@type": "Alert", "trigger": { "@type": "OffsetTrigger", "offset": "-PT15M" } } }
        });
        let series = series_of(&event, "a", "c", &["camille@amana.test".to_owned()], &DefaultAlerts::default());
        let at = |t: &str| Utc.from_utc_datetime(&wall(t).unwrap());
        let list = occurrences(&series, at("2026-12-07T00:00"), at("2026-12-14T00:00"), Tz::UTC).unwrap();
        let e = &list[0];
        assert_eq!(e["me"], "p2");
        assert_eq!(e["organizedElsewhere"], true);
        assert_eq!(e["occurrence"], Value::Null);
        assert_eq!(e["reminders"], json!([15]));
        assert_eq!(e["participants"][0]["email"], "hugo@amana.test");
        assert_eq!(e["participants"][0]["organizer"], true);
        assert_eq!(e["participants"][1]["status"], "needs-action");
        assert_eq!(e["start"], "2026-12-10T14:00:00.000Z");
        assert_eq!(e["end"], "2026-12-10T14:30:00.000Z");
    }

    #[test]
    fn whole_days_stay_dates_and_floating_times_follow_the_zone_shown() {
        let day = json!({ "id": "d", "start": "2026-12-24T00:00:00", "showWithoutTime": true, "duration": "P2D" });
        let series = series_of(&day, "a", "c", &[], &DefaultAlerts::default());
        let at = |t: &str| Utc.from_utc_datetime(&wall(t).unwrap());
        let list = occurrences(&series, at("2026-12-21T00:00"), at("2026-12-28T00:00"), Tz::UTC).unwrap();
        assert_eq!((list[0]["start"].as_str(), list[0]["end"].as_str()), (Some("2026-12-24"), Some("2026-12-26")));
        let floating = json!({ "id": "f", "start": "2026-12-24T09:00:00", "duration": "PT1H" });
        let series = series_of(&floating, "a", "c", &[], &DefaultAlerts::default());
        let list =
            occurrences(&series, at("2026-12-21T00:00"), at("2026-12-28T00:00"), chrono_tz::Asia::Tokyo).unwrap();
        assert_eq!(list[0]["start"], "2026-12-24T00:00:00.000Z");
        assert_eq!(list[0]["seriesZone"], Value::Null);
    }

    #[test]
    fn a_skipped_hour_is_read_with_the_offset_before_and_a_repeated_one_is_the_first() {
        let paris = chrono_tz::Europe::Paris;
        // 29 March 2026: 02:00 → 03:00. 02:30 does not exist: read at +01:00, so 01:30 UTC.
        assert_eq!(iso(instant_of(wall("2026-03-29T02:30").unwrap(), paris)), "2026-03-29T01:30:00.000Z");
        // 25 October 2026: 03:00 → 02:00. 02:30 happens twice: the first, at +02:00.
        assert_eq!(iso(instant_of(wall("2026-10-25T02:30").unwrap(), paris)), "2026-10-25T00:30:00.000Z");
    }

    #[test]
    fn zones_named_the_windows_way_or_defined_by_the_event() {
        assert_eq!(iana_zone("Romance Standard Time").map(|z| z.name()), Some("Europe/Paris"));
        assert_eq!(
            iana_zone("(UTC+01:00) Brussels, Copenhagen, Madrid, Paris").map(|z| z.name()),
            Some("Europe/Brussels")
        );
        assert_eq!(iana_zone("/example.org/Europe/Paris").map(|z| z.name()), Some("Europe/Paris"));
        assert_eq!(zone_of_definition(&json!({ "standard": [{ "offsetTo": "+0100" }] })).as_deref(), Some("Etc/GMT-1"));
    }

    #[test]
    fn overrides_patch_by_paths_and_custom_rules_read_back_for_the_form() {
        let base = json!({ "p1": { "participationStatus": "needs-action", "name": "Léa" } });
        let mut o = Map::new();
        o.insert("participants/p1/participationStatus".into(), json!("accepted"));
        assert_eq!(
            patched(&base, &o, "participants"),
            json!({ "p1": { "participationStatus": "accepted", "name": "Léa" } })
        );
        let rules = vec![
            json!({ "frequency": "monthly", "byDay": [{ "day": "tu", "nthOfPeriod": 2 }], "count": 5 })
                .as_object()
                .unwrap()
                .clone(),
        ];
        let base = wall("2026-12-08T10:00:00").unwrap();
        assert_eq!(
            custom_of(&rules, base),
            json!({ "frequency": "monthly", "interval": 1, "weekdays": ["tu"], "monthly": "nth", "end": { "kind": "count", "count": 5 } })
        );
        assert_eq!(repeat_of(&rules, base), "custom");
    }
}
