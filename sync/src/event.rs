//! Events as the apps' forms change them, turned into JSCalendar (RFC 8984) for the mail server:
//! a new event, a series or one of its occurrences changed, an occurrence removed, an invitation
//! answered. The write side of recurrence.rs, a port of what the web app did itself.
//!
//! What a form sends (`Form`) is what the person typed: times as wall-clock times in the zone they
//! see, a repeat among the apps' choices or a custom rule, reminders in minutes before the start,
//! the people invited. What the form cannot show of an event made elsewhere (alerts by email,
//! participants' roles, answers given for one occurrence) is kept as it was.

use chrono::{NaiveDateTime, Timelike};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::recurrence::{
    Rule, WEEK, WEEKDAYS, address_of, email_of, iana_zone, instant_of, is_rule_date, local, nth_of, parse_duration,
    patched, reminder_of, wall, wall_at, weekday_of,
};

type Object = Map<String, Value>;

/// Someone invited, as the form names them.
#[derive(Clone, Debug, Deserialize)]
pub struct Contact {
    #[serde(default)]
    pub name: String,
    pub email: String,
}

/// A rule the form edits: every N days, weeks (on some days), months (on a date or a weekday), or
/// years; until when.
#[derive(Clone, Debug, Deserialize)]
pub struct CustomRule {
    pub frequency: String,
    pub interval: i64,
    #[serde(default)]
    pub weekdays: Vec<String>,
    pub monthly: String,
    pub end: RuleEnd,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RuleEnd {
    Never,
    Until { date: String },
    Count { count: i64 },
}

/// An event as a form sends it: its times as the person typed them, in the zone they see.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Form {
    pub title: String,
    pub all_day: bool,
    /// YYYY-MM-DDTHH:mm, or YYYY-MM-DD for a whole day; `end` is exclusive for days.
    pub start: String,
    pub end: String,
    /// IANA name, for timed events.
    #[serde(default)]
    pub time_zone: String,
    /// Kept in no zone: the same wall-clock time wherever it is seen.
    #[serde(default)]
    pub floating: bool,
    #[serde(default)]
    pub location: String,
    #[serde(default)]
    pub description: String,
    /// none, daily, weekdays, weekly, monthly, yearly, or custom (with `rule`; none keeps the rules).
    #[serde(default = "no_repeat")]
    pub repeat: String,
    #[serde(default)]
    pub rule: Option<CustomRule>,
    /// Minutes before the start (a whole day starts at midnight: -540 is 9:00 that day).
    #[serde(default)]
    pub reminders: Vec<i64>,
    /// Invited, the organizer (the person) aside.
    #[serde(default)]
    pub participants: Vec<Contact>,
}

fn no_repeat() -> String {
    "none".to_owned()
}

/// Minutes since the epoch of a wall-clock time ("YYYY-MM-DDTHH:mm" or "YYYY-MM-DD"), as if in UTC.
fn wall_minutes(local: &str) -> Option<i64> {
    wall(local).map(|t| t.and_utc().timestamp() / 60)
}

/// "PT1H30M", "P3D": the JSCalendar duration of whole minutes, or of whole days.
pub fn duration_of(minutes: i64, days: bool) -> String {
    if days {
        return format!("P{}D", (minutes as f64 / 1440.0).round() as i64);
    }
    let (h, m) = (minutes / 60, minutes % 60);
    let hours = if h != 0 { format!("{h}H") } else { String::new() };
    let rest = if m != 0 || h == 0 { format!("{m}M") } else { String::new() };
    format!("PT{hours}{rest}")
}

/// An event's timing as JSCalendar keeps it, from the form: its start, duration and zone.
pub struct Timing {
    pub all_day: bool,
    pub start: String,
    pub duration: String,
    pub time_zone: Option<String>,
}

pub fn timing_of(form: &Form) -> Option<Timing> {
    let minutes = wall_minutes(&form.end)? - wall_minutes(&form.start)?;
    if minutes < 0 {
        return None;
    }
    Some(if form.all_day {
        Timing {
            all_day: true,
            start: format!("{}T00:00:00", form.start.get(..10)?),
            duration: duration_of(minutes, true),
            time_zone: None,
        }
    } else {
        Timing {
            all_day: false,
            start: format!("{}:00", form.start.get(..16)?),
            duration: duration_of(minutes, false),
            time_zone: (!form.floating).then(|| form.time_zone.clone()),
        }
    })
}

/// The apps' repeat choices, as rules.
fn rules_of(repeat: &str) -> Vec<Value> {
    let rule = |frequency: &str| json!({ "@type": "RecurrenceRule", "frequency": frequency });
    match repeat {
        "daily" | "weekly" | "monthly" | "yearly" => vec![rule(repeat)],
        "weekdays" => {
            let mut r = rule("weekly");
            r["byDay"] = json!(["mo", "tu", "we", "th", "fr"].map(|day| json!({ "@type": "NDay", "day": day })));
            vec![r]
        }
        _ => vec![],
    }
}

/// The rule a custom one is, for the first occurrence's day.
fn rule_of(custom: &CustomRule, base: NaiveDateTime) -> Value {
    let mut rule = json!({ "@type": "RecurrenceRule", "frequency": custom.frequency });
    if custom.interval > 1 {
        rule["interval"] = json!(custom.interval);
    }
    if custom.frequency == "weekly" && !custom.weekdays.is_empty() {
        let days: Vec<Value> = WEEK
            .iter()
            .filter(|d| custom.weekdays.iter().any(|w| w == *d))
            .map(|day| json!({ "@type": "NDay", "day": day }))
            .collect();
        rule["byDay"] = Value::Array(days);
    }
    if custom.frequency == "monthly" && custom.monthly != "date" {
        let nth = if custom.monthly == "last" { -1 } else { nth_of(base).0 };
        rule["byDay"] = json!([{ "@type": "NDay", "day": WEEKDAYS[weekday_of(base)], "nthOfPeriod": nth }]);
    }
    match &custom.end {
        RuleEnd::Count { count } => rule["count"] = json!((*count).max(1)),
        // The last day included, to its end, in the event's wall-clock time.
        RuleEnd::Until { date } => rule["until"] = json!(format!("{}T23:59:59", date.get(..10).unwrap_or(date))),
        RuleEnd::Never => {}
    }
    rule
}

/// The rules an event made or changed gets; None keeps those it has (a custom rule the form cannot say).
pub fn rules_for(form: &Form, timing: &Timing) -> Option<Vec<Value>> {
    if form.repeat != "custom" {
        return Some(rules_of(&form.repeat));
    }
    let base = wall(&timing.start)?;
    form.rule.as_ref().map(|r| vec![rule_of(r, base)])
}

/// JSCalendar locations from the one the form names.
fn locations_of(location: &str) -> Value {
    if location.trim().is_empty() { Value::Null } else { json!({ "l": { "@type": "Location", "name": location } }) }
}

/// JSCalendar alerts from reminders in minutes before the start; null for none.
fn alerts_of(reminders: &[i64]) -> Value {
    if reminders.is_empty() {
        return Value::Null;
    }
    // Whole days as days (RFC 8984: a day is a calendar day, 23 or 25 hours across a clock change), the rest in time.
    let offset = |before: i64| {
        let minutes = before.abs();
        let (days, rest) = (minutes / 1440, minutes % 1440);
        let time = if rest != 0 || days == 0 { duration_of(rest, false)[1..].to_owned() } else { String::new() };
        let day = if days != 0 { format!("{days}D") } else { String::new() };
        format!("{}P{day}{time}", if before > 0 { "-" } else { "" })
    };
    let alerts: Object = reminders
        .iter()
        .enumerate()
        .map(|(i, before)| {
            let alert = json!({
                "@type": "Alert",
                "trigger": { "@type": "OffsetTrigger", "offset": offset(*before), "relativeTo": "start" },
                "action": "display",
            });
            (format!("r{}", i + 1), alert)
        })
        .collect();
    Value::Object(alerts)
}

/// The alerts of an event whose reminders the form set, over those it had: the alerts the form
/// cannot show (at a fixed time, by email…) are kept as they are, and so are those of a reminder
/// kept (their key, what another app put on them); new reminders are added.
pub fn alerts_for(reminders: &[i64], previous: &Value) -> Value {
    let mut out = Object::new();
    let mut left: Vec<i64> = vec![];
    for r in reminders {
        if !left.contains(r) {
            left.push(*r);
        }
    }
    let previous = previous.as_object();
    for (key, alert) in previous.into_iter().flatten() {
        match reminder_of(alert) {
            None => {
                out.insert(key.clone(), alert.clone());
            }
            Some(before) => {
                if let Some(at) = left.iter().position(|r| *r == before) {
                    out.insert(key.clone(), alert.clone());
                    left.remove(at);
                }
            }
        }
    }
    let mut n = 0;
    for alert in alerts_of(&left).as_object().into_iter().flatten().map(|(_, a)| a) {
        let key = loop {
            n += 1;
            let key = format!("r{n}");
            if !out.contains_key(&key) && !previous.is_some_and(|p| p.contains_key(&key)) {
                break key;
            }
        };
        out.insert(key, alert.clone());
    }
    if out.is_empty() { Value::Null } else { Value::Object(out) }
}

/// JSCalendar participants of an event the person organizes: them, then those invited. Those
/// already invited are kept as they were (their key, answer, roles, kind, comment, delegation…),
/// only their answer asked again when the event moved; new ones are asked for one. None invited:
/// no participants.
pub fn participants_for(invited: &[Contact], organizer: &Contact, previous: &Value, moved: bool) -> (Value, Value) {
    if invited.is_empty() {
        return (Value::Null, Value::Null);
    }
    let address = |email: &str| format!("mailto:{email}");
    let kept: Vec<(&String, &Value)> = previous.as_object().map(|p| p.iter().collect()).unwrap_or_default();
    let find = |email: &str| kept.iter().find(|(_, p)| email_of(p) == email).map(|(k, p)| ((*k).clone(), (*p).clone()));
    let mut taken: Vec<String> = kept.iter().map(|(k, _)| (*k).clone()).collect();
    let mut n = 0;
    let mut fresh_key = || loop {
        n += 1;
        let key = format!("p{n}");
        if !taken.contains(&key) {
            taken.push(key.clone());
            break key;
        }
    };
    let own = address_of(Some(&organizer.email));
    let mut participants = Object::new();
    let (key, self_) = find(&own).map_or(("organizer".to_owned(), None), |(k, p)| (k, Some(p)));
    let mut me = json!({ "participationStatus": "accepted" });
    if let Some(Value::Object(before)) = &self_ {
        for (k, v) in before {
            me[k] = v.clone();
        }
    }
    let field = |name: &str| self_.as_ref().and_then(|p| p.get(name)).cloned();
    me["@type"] = json!("Participant");
    me["name"] = field("name").filter(|n| n.as_str().is_some_and(|n| !n.is_empty())).unwrap_or(json!(organizer.name));
    me["calendarAddress"] = field("calendarAddress").filter(|v| !v.is_null()).unwrap_or(json!(address(&own)));
    me["sendTo"] = field("sendTo").filter(|v| !v.is_null()).unwrap_or(json!({ "imip": address(&own) }));
    let mut roles = json!({ "attendee": true });
    if let Some(Value::Object(before)) = field("roles") {
        for (k, v) in before {
            roles[k] = v;
        }
    }
    roles["owner"] = json!(true);
    me["roles"] = roles;
    participants.insert(key, me);
    for contact in invited {
        let email = address_of(Some(&contact.email));
        if email == own || email.is_empty() {
            continue;
        }
        let name = if contact.name.is_empty() { email.clone() } else { contact.name.clone() };
        let (key, p) = match find(&email) {
            Some((key, mut before)) => {
                if before.get("name").and_then(Value::as_str).is_none_or(str::is_empty) {
                    before["name"] = json!(name);
                }
                if moved {
                    before["participationStatus"] = json!("needs-action");
                    before["expectReply"] = json!(true);
                }
                (key, before)
            }
            None => (
                fresh_key(),
                json!({
                    "@type": "Participant",
                    "name": name,
                    "calendarAddress": address(&email),
                    "sendTo": { "imip": address(&email) },
                    "roles": { "attendee": true },
                    "participationStatus": "needs-action",
                    "expectReply": true,
                }),
            ),
        };
        participants.insert(key, p);
    }
    (Value::Object(participants), json!({ "imip": address(&own) }))
}

/// An event as JSCalendar keeps it, from the form: what a new event is made of, or what a change
/// of a whole series replaces (its other properties are kept by the server).
pub fn event_of(
    form: &Form,
    timing: &Timing,
    organizer: &Contact,
    previous: &Value,
    moved: bool,
    previous_alerts: &Value,
) -> Object {
    let (participants, reply_to) = participants_for(&form.participants, organizer, previous, moved);
    let mut e = json!({
        "title": form.title,
        "description": form.description,
        "locations": locations_of(&form.location),
        "alerts": alerts_for(&form.reminders, previous_alerts),
        // The calendar's own default alerts would come on top of the person's choice.
        "useDefaultAlerts": false,
        "start": timing.start,
        "duration": timing.duration,
        "timeZone": timing.time_zone,
        "showWithoutTime": timing.all_day,
        "participants": participants,
        "replyTo": reply_to,
    });
    if let Some(rules) = rules_for(form, timing) {
        e["recurrenceRules"] = Value::Array(rules);
    }
    e.as_object().cloned().expect("an object")
}

/// A rule as compared: without the values a server may add or drop that change nothing (RFC 8984 defaults).
fn rule_key(rule: &Value) -> String {
    let defaults = [
        ("interval", json!(1)),
        ("rscale", json!("gregorian")),
        ("skip", json!("omit")),
        ("firstDayOfWeek", json!("mo")),
    ];
    let mut kept: Vec<(String, Value)> = rule
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, v)| *k != "@type" && !v.is_null() && !defaults.iter().any(|(dk, dv)| dk == k && dv == *v))
        .map(|(k, v)| {
            if k == "byDay" {
                let days: Vec<Value> = v
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|d| json!({ "day": d.get("day"), "nthOfPeriod": d.get("nthOfPeriod").filter(|n| !n.is_null()) }))
                    .collect();
                (k.clone(), Value::Array(days))
            } else {
                (k.clone(), v.clone())
            }
        })
        .collect();
    kept.sort_by(|a, b| a.0.cmp(&b.0));
    serde_json::to_string(&kept).unwrap_or_default()
}

fn same_rules(a: &[Value], b: &[Value]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| rule_key(x) == rule_key(y))
}

fn minutes_of(duration: &str) -> i64 {
    let (days, minutes) = parse_duration(duration);
    days * 1440 + minutes
}

/// When a series is and how it repeats: what its overrides are keyed by.
pub struct SeriesTiming {
    pub start: String,
    pub duration: String,
    pub rules: Vec<Value>,
    pub time_zone: Option<String>,
}

/// Whether a change moves an event (its start, length, zone or rules): those invited are asked
/// again, as a new time needs a new answer (RFC 5546 §2.1.4).
pub fn rescheduled(before: &SeriesTiming, after: &SeriesTiming) -> bool {
    let zone = |name: &Option<String>| name.as_ref().map(|n| iana_zone(n).map_or(n.clone(), |z| z.name().to_owned()));
    wall(&before.start) != wall(&after.start)
        || minutes_of(&before.duration) != minutes_of(&after.duration)
        || zone(&before.time_zone) != zone(&after.time_zone)
        || !same_rules(&before.rules, &after.rules)
}

/// An occurrence added to a series (iCalendar's RDATE): an override saying at most when, and for how long.
fn added(o: &Value) -> bool {
    o.as_object().is_some_and(|o| {
        !o.get("excluded").and_then(Value::as_bool).unwrap_or(false)
            && o.keys().all(|k| k == "start" || k == "duration")
    })
}

/// A series' overrides once its timing changed. Moved, they move along (the 10:00 meeting moved to
/// 11:00: an occurrence renamed or removed is the 11:00 one); those of dates the rules no longer give
/// are dropped, never left to show beside the occurrences that replace them.
pub fn overrides_after(overrides: &Object, before: &SeriesTiming, after: &SeriesTiming) -> Object {
    if after.rules.is_empty() {
        return Object::new();
    }
    let (Some(old), Some(base)) = (wall(&before.start), wall(&after.start)) else { return overrides.clone() };
    let shift = base - old;
    if shift.is_zero() && same_rules(&before.rules, &after.rules) && before.duration == after.duration {
        return overrides.clone();
    }
    let rules: Vec<Rule> = after.rules.iter().filter_map(|r| r.as_object().and_then(Rule::read)).collect();
    let moved = |at: &str| wall(at).map(|t| local(t + shift));
    let mut kept = Object::new();
    for (id, o) in overrides {
        let Some(key) = moved(id) else { continue };
        let mut next = o.clone();
        if let Some(start) = o.get("start").and_then(Value::as_str).and_then(moved) {
            next["start"] = json!(start);
        }
        // The length the series had is the series' own: it follows the new one.
        if o.get("duration").and_then(Value::as_str) == Some(before.duration.as_str())
            && let Some(n) = next.as_object_mut()
        {
            n.remove("duration");
        }
        let at = wall(&key).expect("a wall-clock time");
        if added(&next) || is_rule_date(&rules, base, at) {
            kept.insert(key, next);
        }
    }
    kept
}

/// One occurrence changed: an override of its series. Its start is the series' wall-clock time, so
/// a time typed in another zone is moved to the series' first.
fn override_of(form: &Form, timing: &Timing, series_zone: Option<&str>) -> Object {
    let mut start = timing.start.clone();
    if !form.all_day
        && let Some(series) = series_zone.and_then(iana_zone)
        && Some(series.name()) != Some(form.time_zone.as_str())
        && let (Some(typed), Some(zone)) = (wall(&form.start), iana_zone(&form.time_zone))
    {
        let there = wall_at(instant_of(typed, zone), series);
        start = local(there.with_second(0).expect("a time"));
    }
    json!({
        "start": start,
        "duration": timing.duration,
        "title": form.title,
        "description": form.description,
        "locations": locations_of(&form.location),
        "alerts": alerts_of(&form.reminders),
    })
    .as_object()
    .cloned()
    .expect("an object")
}

/// An occurrence changed from the form, over what its override says already: what the form shows
/// is replaced (whole, its paths with it), the rest kept (answers given for it, its being called off).
pub fn occurrence_changed(
    existing: Option<&Object>,
    form: &Form,
    timing: &Timing,
    series_zone: Option<&str>,
    series_alerts: &Value,
) -> Object {
    let none = Object::new();
    let existing = existing.unwrap_or(&none);
    let mut changed = override_of(form, timing, series_zone);
    changed.insert("alerts".into(), alerts_for(&form.reminders, &patched(series_alerts, existing, "alerts")));
    let replaced = |key: &str| changed.contains_key(key) || changed.keys().any(|p| key.starts_with(&format!("{p}/")));
    let mut out: Object = existing
        .iter()
        .filter(|(k, _)| *k != "excluded" && !replaced(k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    out.extend(changed);
    out
}

/// An occurrence's override once the person answered for it alone: their answer on top of what it
/// changes already (its own participants whole, or by paths).
pub fn answered(o: &Object, me: &str, status: &str) -> Object {
    let mut next = o.clone();
    next.remove("excluded");
    match next.get_mut("participants").and_then(|p| p.get_mut(me)) {
        Some(p) if p.is_object() => p["participationStatus"] = json!(status),
        _ => {
            next.insert(format!("participants/{me}/participationStatus"), json!(status));
        }
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    fn form(start: &str, end: &str) -> Form {
        serde_json::from_value(json!({
            "title": "Point", "allDay": false, "start": start, "end": end, "timeZone": "Europe/Paris",
            "repeat": "weekly", "reminders": [30],
        }))
        .unwrap()
    }

    #[test]
    fn a_new_event_from_the_form() {
        let f = form("2026-12-07T10:00", "2026-12-07T11:30");
        let timing = timing_of(&f).unwrap();
        let e = event_of(
            &f,
            &timing,
            &Contact { name: "Moi".into(), email: "moi@amana.test".into() },
            &Value::Null,
            false,
            &Value::Null,
        );
        assert_eq!(e["start"], "2026-12-07T10:00:00");
        assert_eq!(e["duration"], "PT1H30M");
        assert_eq!(e["timeZone"], "Europe/Paris");
        assert_eq!(e["recurrenceRules"][0]["frequency"], "weekly");
        assert_eq!(e["alerts"]["r1"]["trigger"]["offset"], "-PT30M");
        assert_eq!(e["participants"], Value::Null);
        let day: Form = serde_json::from_value(
            json!({ "title": "Congés", "allDay": true, "start": "2026-12-24", "end": "2026-12-27" }),
        )
        .unwrap();
        let t = timing_of(&day).unwrap();
        assert_eq!((t.start.as_str(), t.duration.as_str(), t.time_zone), ("2026-12-24T00:00:00", "P3D", None));
    }

    #[test]
    fn reminders_changed_in_the_form_keep_the_alerts_the_form_cannot_show() {
        let offset = |o: &str| json!({ "@type": "OffsetTrigger", "offset": o, "relativeTo": "start" });
        let previous = json!({
            "fixed": { "@type": "Alert", "trigger": { "@type": "AbsoluteTrigger", "when": "2030-01-01T08:00:00Z" } },
            "mail": { "@type": "Alert", "trigger": offset("-PT1H"), "action": "email" },
            "kept": { "@type": "Alert", "trigger": offset("-PT10M"), "action": "display", "acknowledged": "2029-12-31T00:00:00Z" },
            "gone": { "@type": "Alert", "trigger": offset("-PT30M"), "action": "display" },
        });
        let alerts = alerts_for(&[10, 60], &previous);
        let mut keys: Vec<&String> = alerts.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["fixed", "kept", "mail", "r1"]);
        assert_eq!(alerts["kept"]["acknowledged"], "2029-12-31T00:00:00Z");
        assert_eq!(alerts["r1"]["trigger"]["offset"], "-PT1H");
        assert_eq!(alerts["r1"]["action"], "display");
        assert_eq!(alerts_of(&[1440, -540])["r2"]["trigger"]["offset"], "PT9H");
        assert_eq!(alerts_of(&[1440])["r1"]["trigger"]["offset"], "-P1D");
    }

    #[test]
    fn an_event_changed_keeps_its_participants_roles_kind_comment_and_delegation() {
        let previous = json!({
            "o": { "@type": "Participant", "name": "Moi", "calendarAddress": "mailto:moi@amana.test", "roles": { "owner": true, "chair": true }, "participationStatus": "accepted" },
            "room": { "@type": "Participant", "name": "Salle Jaune", "calendarAddress": "mailto:salle-jaune@amana.test", "kind": "location", "roles": { "attendee": true }, "participationStatus": "accepted" },
            "lea": { "@type": "Participant", "name": "Léa Martin", "calendarAddress": "mailto:lea@studio-martin.example", "roles": { "optional": true }, "participationStatus": "delegated", "delegatedTo": { "mailto:hugo@studio-martin.example": true }, "participationComment": "Hugo viendra à ma place" },
        });
        let invited = [
            Contact { name: "Salle Jaune".into(), email: "salle-jaune@amana.test".into() },
            Contact { name: "Léa Martin".into(), email: "lea@studio-martin.example".into() },
            Contact { name: "Nina".into(), email: "nina@example.org".into() },
        ];
        let (p, reply_to) = participants_for(
            &invited,
            &Contact { name: "Moi".into(), email: "moi@amana.test".into() },
            &previous,
            false,
        );
        assert_eq!(p["o"]["roles"], json!({ "attendee": true, "owner": true, "chair": true }));
        assert_eq!(p["room"]["kind"], "location");
        assert_eq!(p["lea"]["roles"], json!({ "optional": true }));
        assert_eq!(p["lea"]["participationStatus"], "delegated");
        assert_eq!(p["lea"]["delegatedTo"], json!({ "mailto:hugo@studio-martin.example": true }));
        assert_eq!(p["lea"]["participationComment"], "Hugo viendra à ma place");
        assert_eq!(p["p1"]["participationStatus"], "needs-action");
        assert_eq!(reply_to, json!({ "imip": "mailto:moi@amana.test" }));
        // Moved: everyone invited is asked again.
        let (p, _) = participants_for(
            &invited,
            &Contact { name: "Moi".into(), email: "moi@amana.test".into() },
            &previous,
            true,
        );
        assert_eq!(p["room"]["participationStatus"], "needs-action");
    }

    #[test]
    fn a_series_moved_an_hour_takes_its_overrides_along_and_drops_those_no_rule_gives() {
        let weekly = vec![json!({ "@type": "RecurrenceRule", "frequency": "weekly" })];
        let before = SeriesTiming {
            start: "2026-11-02T10:00:00".into(),
            duration: "PT1H".into(),
            rules: weekly.clone(),
            time_zone: Some("Europe/Paris".into()),
        };
        let after = SeriesTiming {
            start: "2026-11-02T11:00:00".into(),
            duration: "PT1H".into(),
            rules: weekly.clone(),
            time_zone: Some("Europe/Paris".into()),
        };
        let overrides = json!({
            "2026-11-09T10:00:00": { "title": "Renommé", "duration": "PT1H" },
            "2026-11-16T10:00:00": { "excluded": true },
        });
        let kept = overrides_after(overrides.as_object().unwrap(), &before, &after);
        assert_eq!(kept["2026-11-09T11:00:00"], json!({ "title": "Renommé" }));
        assert_eq!(kept["2026-11-16T11:00:00"], json!({ "excluded": true }));
        assert!(rescheduled(&before, &after));
        let daily = SeriesTiming { rules: vec![json!({ "frequency": "monthly" })], ..after };
        assert!(overrides_after(overrides.as_object().unwrap(), &before, &daily).is_empty());
        let same = SeriesTiming {
            rules: vec![json!({ "@type": "RecurrenceRule", "frequency": "weekly", "interval": 1 })],
            ..before
        };
        let first = SeriesTiming {
            start: "2026-11-02T10:00:00".into(),
            duration: "PT1H".into(),
            rules: weekly,
            time_zone: Some("Europe/Paris".into()),
        };
        assert!(!rescheduled(&first, &same));
    }

    #[test]
    fn one_occurrence_changed_keeps_the_answers_given_for_it() {
        let existing = json!({ "participants/c/participationStatus": "accepted", "excluded": true, "title": "Ancien" });
        let f = form("2026-12-08T15:00", "2026-12-08T16:00");
        let timing = timing_of(&f).unwrap();
        let o = occurrence_changed(existing.as_object(), &f, &timing, Some("Europe/Paris"), &Value::Null);
        assert_eq!(o["participants/c/participationStatus"], "accepted");
        assert_eq!(o["title"], "Point");
        assert_eq!(o["start"], "2026-12-08T15:00:00");
        assert!(!o.contains_key("excluded"));
        // Typed in London, kept in the series' Paris time.
        let mut london = f.clone();
        london.time_zone = "Europe/London".into();
        let o = occurrence_changed(None, &london, &timing_of(&london).unwrap(), Some("Europe/Paris"), &Value::Null);
        assert_eq!(o["start"], "2026-12-08T16:00:00");
    }

    #[test]
    fn a_custom_rule_from_the_form() {
        let custom: CustomRule = serde_json::from_value(json!({ "frequency": "monthly", "interval": 2, "weekdays": [], "monthly": "nth", "end": { "kind": "until", "date": "2027-06-30" } })).unwrap();
        let rule = rule_of(&custom, wall("2026-12-08T10:00:00").unwrap());
        assert_eq!(
            rule,
            json!({ "@type": "RecurrenceRule", "frequency": "monthly", "interval": 2, "byDay": [{ "@type": "NDay", "day": "tu", "nthOfPeriod": 2 }], "until": "2027-06-30T23:59:59" })
        );
    }

    #[test]
    fn an_answer_for_one_occurrence() {
        let o = answered(&Map::new(), "c", "declined");
        assert_eq!(Value::Object(o), json!({ "participants/c/participationStatus": "declined" }));
        let whole = json!({ "participants": { "c": { "name": "Camille", "participationStatus": "needs-action" } }, "excluded": true });
        let o = answered(whole.as_object().unwrap(), "c", "accepted");
        assert_eq!(o["participants"]["c"]["participationStatus"], "accepted");
        assert!(!o.contains_key("excluded"));
    }
}
