//! The calendar's occurrences, computed here for the apps (recurrence.rs): they ask for a period
//! and get the occurrences to show, repeating events unfolded, in the zone they show.
//!
//!   GET /api/calendar/occurrences?from=…&to=…&zone=…[&calendars=…]   the occurrences overlapping [from, to)
//!   GET /api/calendar/search?text=…&zone=…[&calendars=…]               the events matching, each at its first occurrence
//!
//! `from` and `to` are instants (RFC 3339); `zone` the IANA zone the app shows, where floating
//! times are placed; `calendars` the calendars to read, as `account/id` separated by commas (the
//! visible ones when left out). The mail server is read with the person's own token, through the
//! relay: this service has no rights of its own on anyone's calendar.
//!
//! The mail server matches a repeating event by its first occurrence only: those begun before the
//! period are read too. They are kept, per person and account, while the server says they did not
//! change (CalendarEvent/changes): a period after another reads only what is new.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::Request;
use axum::http::{HeaderMap, Method};
use axum::response::Response;
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use chrono_tz::Tz;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::api::response;
use crate::recurrence::{DefaultAlerts, address_of, occurrence_at, occurrences, repeats, series_of};
use crate::relay::Relay;

const CORE: &str = "urn:ietf:params:jmap:core";
const CALENDARS: &str = "urn:ietf:params:jmap:calendars";
/// Ids a query answers with at once: more are asked for page by page.
const PAGE: usize = 1000;
/// Events asked for in one CalendarEvent/get.
const GET_CHUNK: usize = 500;
/// The longest period asked for at once: a year and some, what a view shows at most.
const MAX_PERIOD_DAYS: i64 = 400;

/// What the apps ask for, by path.
pub fn route(path: &str) -> Option<&'static str> {
    match path.trim_end_matches('/') {
        "/api/calendar/occurrences" => Some("occurrences"),
        "/api/calendar/search" => Some("search"),
        _ => None,
    }
}

/// Of one person's account, the events begun before the periods read: the repeating ones (their
/// occurrences may reach any later period), None for the others (no later period shows them).
#[derive(Default)]
struct Earlier {
    state: Option<String>,
    events: HashMap<String, Option<Value>>,
}

#[derive(Clone)]
pub struct Calendar {
    relay: Relay,
    /// By person (the session's username) and account.
    earlier: Arc<Mutex<HashMap<(String, String), Earlier>>>,
}

/// A calendar the person can see, with what its events need of it.
struct Shown {
    account: String,
    id: String,
    defaults: DefaultAlerts,
}

type Failure = (u16, Value);

fn failed(message: &str) -> Failure {
    (502, json!({ "error": message }))
}

fn invalid(message: &str) -> Failure {
    (400, json!({ "error": message }))
}

impl Calendar {
    pub fn new(relay: Relay) -> Self {
        Self { relay, earlier: Arc::default() }
    }

    pub async fn answer(&self, which: &str, request: Request, peer: SocketAddr) -> Response {
        let (parts, _) = request.into_parts();
        if parts.method != Method::GET {
            return response((405, json!({ "error": "method not allowed" })));
        }
        let query: HashMap<String, String> = parts
            .uri
            .query()
            .map(|q| {
                q.split('&')
                    .filter_map(|pair| {
                        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                        Some((decode(key)?, decode(value)?))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let reply = match which {
            "occurrences" => self.occurrences(&parts.headers, peer, &query).await,
            _ => self.search(&parts.headers, peer, &query).await,
        };
        response(reply.unwrap_or_else(|failure| failure))
    }

    /// JMAP method calls, answered in order; a call the server refused (an error answer) fails them all.
    async fn jmap(&self, headers: &HeaderMap, peer: SocketAddr, calls: Vec<Value>) -> Result<Vec<Value>, Failure> {
        let body = json!({ "using": [CORE, CALENDARS], "methodCalls": calls });
        let (status, answer) =
            self.relay.call(Method::POST, "/jmap/", headers, peer, Some(&body)).await.map_err(|e| {
                eprintln!("calendar: {e}");
                failed("the mail server did not answer")
            })?;
        if status == 401 || status == 403 {
            return Err((status, json!({ "error": "the session was refused" })));
        }
        if status != 200 {
            return Err(failed("the mail server refused the request"));
        }
        let responses = answer.get("methodResponses").and_then(Value::as_array).cloned().unwrap_or_default();
        responses
            .into_iter()
            .map(|r| {
                let name = r.get(0).and_then(Value::as_str).unwrap_or("");
                let args = r.get(1).cloned().unwrap_or(Value::Null);
                if name == "error" {
                    let kind = args.get("type").and_then(Value::as_str).unwrap_or("error");
                    Err(failed(&format!("the mail server refused a call ({kind})")))
                } else {
                    Ok(args)
                }
            })
            .collect()
    }

    /// The person's calendars (those asked for, or the visible ones), their addresses as a
    /// participant, and who they are (what the kept events are filed under).
    async fn calendars(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        asked: Option<&str>,
    ) -> Result<(String, Vec<Shown>, Vec<String>), Failure> {
        let (status, session) =
            self.relay.call(Method::GET, "/jmap/session", headers, peer, None).await.map_err(|e| {
                eprintln!("calendar: {e}");
                failed("the mail server did not answer")
            })?;
        if status == 401 || status == 403 {
            return Err((status, json!({ "error": "the session was refused" })));
        }
        if status != 200 {
            return Err(failed("the mail server refused the session"));
        }
        let username = session.get("username").and_then(Value::as_str).unwrap_or("").to_owned();
        let own =
            session.get("primaryAccounts").and_then(|p| p.get(CALENDARS)).and_then(Value::as_str).map(str::to_owned);
        let accounts: Vec<String> = session
            .get("accounts")
            .and_then(Value::as_object)
            .map(|all| {
                all.iter()
                    .filter(|(_, a)| a.get("accountCapabilities").and_then(|c| c.get(CALENDARS)).is_some())
                    .map(|(id, _)| id.clone())
                    .collect()
            })
            .unwrap_or_default();
        if accounts.is_empty() {
            return Ok((username, vec![], vec![]));
        }
        let mut calls: Vec<Value> = accounts
            .iter()
            .enumerate()
            .map(|(i, account)| {
                json!(["Calendar/get", {
                    "accountId": account,
                    "properties": ["id", "isVisible", "defaultAlertsWithTime", "defaultAlertsWithoutTime"],
                }, format!("c{i}")])
            })
            .collect();
        if let Some(own) = &own {
            calls.push(json!(["ParticipantIdentity/get", { "accountId": own }, "p"]));
        }
        let answers = self.jmap(headers, peer, calls).await?;
        let wanted: Option<Vec<(&str, &str)>> =
            asked.map(|list| list.split(',').filter_map(|c| c.split_once('/')).collect());
        let mut shown = vec![];
        for (account, answer) in accounts.iter().zip(&answers) {
            for c in answer.get("list").and_then(Value::as_array).into_iter().flatten() {
                let id = c.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let included = match &wanted {
                    Some(list) => list.iter().any(|(a, i)| *a == account && *i == id),
                    None => c.get("isVisible").and_then(Value::as_bool).unwrap_or(true),
                };
                if included {
                    shown.push(Shown {
                        account: account.clone(),
                        id,
                        defaults: DefaultAlerts {
                            with_time: c.get("defaultAlertsWithTime").cloned().unwrap_or(Value::Null),
                            without_time: c.get("defaultAlertsWithoutTime").cloned().unwrap_or(Value::Null),
                        },
                    });
                }
            }
        }
        let mine = if own.is_some() {
            answers
                .last()
                .and_then(|a| a.get("list"))
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .map(|p| address_of(p.get("calendarAddress").and_then(Value::as_str)))
                        .filter(|a| !a.is_empty())
                        .collect()
                })
                .unwrap_or_default()
        } else {
            vec![]
        };
        Ok((username, shown, mine))
    }

    /// Every id a query matches, page after page.
    async fn query_all(&self, headers: &HeaderMap, peer: SocketAddr, args: Value) -> Result<Vec<String>, Failure> {
        let mut ids: Vec<String> = vec![];
        loop {
            let mut page = args.clone();
            page["position"] = json!(ids.len());
            page["limit"] = json!(PAGE);
            page["calculateTotal"] = json!(true);
            let answer = self.jmap(headers, peer, vec![json!(["CalendarEvent/query", page, "q"])]).await?;
            let found: Vec<String> = answer[0]["ids"]
                .as_array()
                .map(|l| l.iter().filter_map(|i| i.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            let total = answer[0]["total"].as_u64().unwrap_or(0) as usize;
            let done = found.is_empty();
            ids.extend(found);
            if done || ids.len() >= total {
                return Ok(ids);
            }
        }
    }

    /// Events by id, as many requests as the server's limits need; with the account's state then.
    async fn get(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        account: &str,
        ids: &[String],
    ) -> Result<(Vec<Value>, Option<String>), Failure> {
        let mut events = vec![];
        let mut state = None;
        for chunk in ids.chunks(GET_CHUNK) {
            let answer = self
                .jmap(headers, peer, vec![json!(["CalendarEvent/get", { "accountId": account, "ids": chunk }, "g"])])
                .await?;
            state = answer[0]["state"].as_str().map(str::to_owned).or(state);
            events.extend(answer[0]["list"].as_array().cloned().unwrap_or_default());
        }
        Ok((events, state))
    }

    /// Forgets the kept events changed or gone since they were read; all of an account whose
    /// changes the server cannot tell.
    async fn forget_changed(&self, headers: &HeaderMap, peer: SocketAddr, username: &str, accounts: &[&String]) {
        let known: Vec<(String, String)> = {
            let earlier = self.earlier.lock().await;
            accounts
                .iter()
                .filter_map(|a| {
                    earlier
                        .get(&(username.to_owned(), (*a).clone()))
                        .and_then(|e| e.state.clone())
                        .map(|s| ((*a).clone(), s))
                })
                .collect()
        };
        if known.is_empty() {
            return;
        }
        let calls = known
            .iter()
            .map(|(account, state)| json!(["CalendarEvent/changes", { "accountId": account, "sinceState": state }, account]))
            .collect();
        let answers = self.jmap(headers, peer, calls).await.ok();
        let mut earlier = self.earlier.lock().await;
        for (i, (account, _)) in known.iter().enumerate() {
            let key = (username.to_owned(), account.clone());
            let changes = answers.as_ref().and_then(|a| a.get(i));
            let new_state = changes.and_then(|c| c["newState"].as_str());
            let more = changes.and_then(|c| c["hasMoreChanges"].as_bool()).unwrap_or(true);
            let (Some(new_state), false) = (new_state, more) else {
                earlier.remove(&key);
                continue;
            };
            if let Some(kept) = earlier.get_mut(&key) {
                for list in ["updated", "destroyed"] {
                    for id in changes.and_then(|c| c[list].as_array()).into_iter().flatten().filter_map(Value::as_str) {
                        kept.events.remove(id);
                    }
                }
                kept.state = Some(new_state.to_owned());
            }
        }
    }

    async fn occurrences(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        query: &HashMap<String, String>,
    ) -> Result<(u16, Value), Failure> {
        let instant = |key: &str| {
            query
                .get(key)
                .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
                .map(|t| t.with_timezone(&Utc))
                .ok_or_else(|| invalid(&format!("{key} must be an instant (RFC 3339)")))
        };
        let (from, to) = (instant("from")?, instant("to")?);
        if to <= from || to - from > Duration::days(MAX_PERIOD_DAYS) {
            return Err(invalid("the period must end after it starts, within a year"));
        }
        let zone = zone_of(query)?;
        let (username, shown, mine) = self.calendars(headers, peer, query.get("calendars").map(String::as_str)).await?;
        if shown.is_empty() {
            return Ok((200, json!({ "events": [] })));
        }
        let mut accounts: Vec<&String> = shown.iter().map(|c| &c.account).collect();
        accounts.dedup();
        self.forget_changed(headers, peer, &username, &accounts).await;

        // The events of the period, a day wider for whole days and floating times.
        let utc = |t: DateTime<Utc>| t.to_rfc3339_opts(SecondsFormat::Secs, true);
        let after = utc(from - Duration::days(1));
        let before = utc(to + Duration::days(1));
        let mut events: Vec<Value> = vec![];
        for calendar in &shown {
            let filter = |extra: Value| {
                let mut f = json!({ "inCalendar": calendar.id });
                for (k, v) in extra.as_object().expect("a filter") {
                    f[k] = v.clone();
                }
                json!({ "accountId": calendar.account, "filter": f, "timeZone": zone.name() })
            };
            let in_period = self.query_all(headers, peer, filter(json!({ "after": after, "before": before }))).await?;
            let begun_before = self.query_all(headers, peer, filter(json!({ "before": after }))).await?;
            let key = (username.clone(), calendar.account.clone());
            // Those of the period, and those begun before not read yet.
            let unknown: Vec<String> = {
                let earlier = self.earlier.lock().await;
                let kept = earlier.get(&key);
                begun_before.iter().filter(|id| !kept.is_some_and(|k| k.events.contains_key(*id))).cloned().collect()
            };
            let mut wanted = in_period.clone();
            wanted.extend(unknown.iter().cloned());
            wanted.sort();
            wanted.dedup();
            let (read, state) = self.get(headers, peer, &calendar.account, &wanted).await?;
            let by_id: HashMap<String, Value> =
                read.into_iter().filter_map(|e| Some((e["id"].as_str()?.to_owned(), e))).collect();
            let mut earlier = self.earlier.lock().await;
            let kept = earlier.entry(key).or_default();
            if kept.state.is_none() {
                kept.state = state;
            }
            for id in &unknown {
                if let Some(e) = by_id.get(id) {
                    kept.events.insert(id.clone(), repeats(e).then(|| e.clone()));
                }
            }
            let mut series = vec![];
            for id in &in_period {
                if let Some(e) = by_id.get(id) {
                    series.push(e.clone());
                }
            }
            for id in &begun_before {
                if in_period.contains(id) {
                    continue;
                }
                if let Some(Some(e)) = kept.events.get(id) {
                    series.push(e.clone());
                }
            }
            drop(earlier);
            for e in series {
                let s = series_of(&e, &calendar.account, &calendar.id, &mine, &calendar.defaults);
                match occurrences(&s, from, to, zone) {
                    Some(list) => events.extend(list),
                    None => eprintln!("calendar: event {} left out: it could not be read", s.id),
                }
            }
        }
        events.sort_by(|a, b| a["start"].as_str().cmp(&b["start"].as_str()));
        Ok((200, json!({ "events": events })))
    }

    async fn search(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        query: &HashMap<String, String>,
    ) -> Result<(u16, Value), Failure> {
        let text =
            query.get("text").map(|t| t.trim()).filter(|t| !t.is_empty()).ok_or_else(|| invalid("text is required"))?;
        let zone = zone_of(query)?;
        let (_, shown, mine) = self.calendars(headers, peer, query.get("calendars").map(String::as_str)).await?;
        let mut events = vec![];
        for calendar in &shown {
            let args = json!({ "accountId": calendar.account, "filter": { "inCalendar": calendar.id, "text": text } });
            let ids = self.query_all(headers, peer, args).await?;
            let (read, _) = self.get(headers, peer, &calendar.account, &ids).await?;
            for e in read {
                let s = series_of(&e, &calendar.account, &calendar.id, &mine, &calendar.defaults);
                if let Some(first) = occurrence_at(&s, None, zone) {
                    events.push(first);
                }
            }
        }
        events.sort_by(|a, b| a["start"].as_str().cmp(&b["start"].as_str()));
        Ok((200, json!({ "events": events })))
    }
}

/// The zone the app shows: where floating times are placed.
fn zone_of(query: &HashMap<String, String>) -> Result<Tz, Failure> {
    query.get("zone").map_or(Ok(Tz::UTC), |z| z.parse::<Tz>().map_err(|_| invalid("zone must be an IANA zone")))
}

/// A query string's part, percent-decoded ("+" is a space).
fn decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 2;
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8(out).ok()
}
