//! The calendar's occurrences, computed here for the apps (recurrence.rs): they ask for a period
//! and get the occurrences to show, repeating events unfolded, in the zone they show.
//!
//!   GET /api/calendar/occurrences?from=…&to=…&zone=…[&calendars=…]   the occurrences overlapping [from, to)
//!   GET /api/calendar/search?text=…&zone=…[&calendars=…]               the events matching, each at its first occurrence
//!   POST /api/calendar/events { calendar: "account/id", event }          a new event, the person its organizer
//!   PATCH /api/calendar/events/{account}/{id} { event, occurrence?, scope?, calendar? }   changed: the series, or one occurrence
//!   DELETE /api/calendar/events/{account}/{id}[?occurrence=…&scope=occurrence]          removed: the series, or one occurrence
//!   POST /api/calendar/events/{account}/{id}/answer { status, occurrence?, scope? }     the person's answer to an invitation
//!
//! `event` is what the apps' forms send (event.rs). Changes go to the mail server with scheduling
//! messages: those invited are told, and an answer reaches the organizer.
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
use http_body_util::{BodyExt, Limited};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::api::response;
use crate::event::{
    Contact, Form, SeriesTiming, answered, event_of, occurrence_changed, overrides_after, rescheduled, rules_for,
    timing_of,
};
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
/// What a form sends: an event, its notes and the people invited.
const MAX_BODY: usize = 256 * 1024;

/// What the apps ask for, by path.
pub enum Route {
    Occurrences,
    Search,
    /// POST: a new event.
    Events,
    /// PATCH: the event (or one occurrence) changed; DELETE: removed.
    Event {
        account: String,
        id: String,
    },
    /// POST: the person's answer to an invitation.
    Answer {
        account: String,
        id: String,
    },
}

pub fn route(path: &str) -> Option<Route> {
    let segments: Vec<&str> = path.trim_end_matches('/').split('/').skip(1).collect();
    let segment = |s: &str| decode(s).filter(|s| !s.is_empty() && !s.contains('/'));
    match segments.as_slice() {
        ["api", "calendar", "occurrences"] => Some(Route::Occurrences),
        ["api", "calendar", "search"] => Some(Route::Search),
        ["api", "calendar", "events"] => Some(Route::Events),
        ["api", "calendar", "events", account, id] => {
            Some(Route::Event { account: segment(account)?, id: segment(id)? })
        }
        ["api", "calendar", "events", account, id, "answer"] => {
            Some(Route::Answer { account: segment(account)?, id: segment(id)? })
        }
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

    pub async fn answer(&self, route: Route, request: Request, peer: SocketAddr) -> Response {
        let (parts, body) = request.into_parts();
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
        let allowed: &[Method] = match &route {
            Route::Occurrences | Route::Search => &[Method::GET],
            Route::Events | Route::Answer { .. } => &[Method::POST],
            Route::Event { .. } => &[Method::PATCH, Method::DELETE],
        };
        if !allowed.contains(&parts.method) {
            return response((405, json!({ "error": "method not allowed" })));
        }
        let body: Value = if parts.method == Method::POST || parts.method == Method::PATCH {
            match Limited::new(body, MAX_BODY).collect().await {
                Ok(bytes) => match serde_json::from_slice(&bytes.to_bytes()) {
                    Ok(json) => json,
                    Err(e) => return response(invalid(&format!("the request body is not valid JSON: {e}"))),
                },
                Err(_) => return response((413, json!({ "error": "the request body is too large" }))),
            }
        } else {
            Value::Null
        };
        let headers = &parts.headers;
        let reply = match route {
            Route::Occurrences => self.occurrences(headers, peer, &query).await,
            Route::Search => self.search(headers, peer, &query).await,
            Route::Events => self.create(headers, peer, body).await,
            Route::Event { account, id } if parts.method == Method::PATCH => {
                self.change(headers, peer, &account, &id, body).await
            }
            Route::Event { account, id } => self.remove(headers, peer, &account, &id, &query).await,
            Route::Answer { account, id } => self.respond(headers, peer, &account, &id, body).await,
        };
        response(reply.unwrap_or_else(|failure| failure))
    }

    /// JMAP method calls, answered in order.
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
                    // A delegated mailbox can advertise calendars even when none are shared.
                    let call_id = r.get(2).and_then(Value::as_str).unwrap_or("");
                    if call_id.starts_with("shared-calendar-")
                        && matches!(kind, "accountNotSupportedByMethod" | "forbidden")
                    {
                        return Ok(json!({ "list": [] }));
                    }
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
                let id = if Some(account) == own.as_ref() {
                    "primary-calendar".to_owned()
                } else {
                    format!("shared-calendar-{i}")
                };
                json!(["Calendar/get", {
                    "accountId": account,
                    "properties": ["id", "isVisible", "defaultAlertsWithTime", "defaultAlertsWithoutTime"],
                }, id])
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

impl Calendar {
    /// The person's addresses as a participant, the default one first, in their own calendar account.
    async fn identities(&self, headers: &HeaderMap, peer: SocketAddr) -> Result<Vec<Contact>, Failure> {
        let (status, session) =
            self.relay.call(Method::GET, "/jmap/session", headers, peer, None).await.map_err(|e| {
                eprintln!("calendar: {e}");
                failed("the mail server did not answer")
            })?;
        if status == 401 || status == 403 {
            return Err((status, json!({ "error": "the session was refused" })));
        }
        let Some(own) = session.get("primaryAccounts").and_then(|p| p.get(CALENDARS)).and_then(Value::as_str) else {
            return Ok(vec![]);
        };
        let answer =
            self.jmap(headers, peer, vec![json!(["ParticipantIdentity/get", { "accountId": own }, "p"])]).await?;
        let mut list: Vec<(bool, Contact)> = answer[0]["list"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| {
                let email = address_of(p.get("calendarAddress").and_then(Value::as_str));
                let name = p.get("name").and_then(Value::as_str).unwrap_or("").to_owned();
                (p.get("isDefault").and_then(Value::as_bool).unwrap_or(false), Contact { name, email })
            })
            .filter(|(_, c)| !c.email.is_empty())
            .collect();
        list.sort_by_key(|(default, _)| !*default);
        Ok(list.into_iter().map(|(_, c)| c).collect())
    }

    /// An event as the server has it now, whole: a change keeps what the apps do not show.
    async fn current(&self, headers: &HeaderMap, peer: SocketAddr, account: &str, id: &str) -> Result<Value, Failure> {
        let answer = self
            .jmap(headers, peer, vec![json!(["CalendarEvent/get", { "accountId": account, "ids": [id] }, "g"])])
            .await?;
        answer[0]["list"].get(0).cloned().ok_or_else(|| (404, json!({ "error": "no such event" })))
    }

    /// A change sent to the mail server; with scheduling messages, those invited (or the organizer) are told.
    async fn set(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        account: &str,
        change: Value,
        scheduling: bool,
    ) -> Result<Value, Failure> {
        let mut args = json!({ "accountId": account });
        if scheduling {
            args["sendSchedulingMessages"] = json!(true);
        }
        for (k, v) in change.as_object().expect("a change") {
            args[k] = v.clone();
        }
        let answer = self.jmap(headers, peer, vec![json!(["CalendarEvent/set", args, "s"])]).await?;
        let result = answer.into_iter().next().unwrap_or(Value::Null);
        for refused in ["notCreated", "notUpdated", "notDestroyed"] {
            if let Some((_, why)) = result.get(refused).and_then(Value::as_object).and_then(|m| m.iter().next()) {
                let kind = why.get("type").and_then(Value::as_str).unwrap_or("refused");
                let description = why.get("description").and_then(Value::as_str).unwrap_or("");
                let status = if kind == "notFound" {
                    404
                } else if kind == "forbidden" {
                    403
                } else {
                    409
                };
                return Err((
                    status,
                    json!({ "error": "the mail server refused the change", "type": kind, "description": description }),
                ));
            }
        }
        Ok(result)
    }

    async fn create(&self, headers: &HeaderMap, peer: SocketAddr, body: Value) -> Result<(u16, Value), Failure> {
        let (account, calendar) = calendar_of(&body).ok_or_else(|| invalid("calendar must be \"account/id\""))?;
        let form = form_of(&body)?;
        let timing = timing_of(&form).ok_or_else(|| invalid("the event must end after it starts"))?;
        let organizer = self.identities(headers, peer).await?.into_iter().next();
        if organizer.is_none() && !form.participants.is_empty() {
            return Err((409, json!({ "error": "no address to invite from" })));
        }
        let organizer = organizer.unwrap_or(Contact { name: String::new(), email: String::new() });
        let mut e = event_of(&form, &timing, &organizer, &Value::Null, false, &Value::Null);
        e.insert("@type".into(), json!("Event"));
        e.insert("calendarIds".into(), json!({ calendar: true }));
        let result = self.set(headers, peer, &account, json!({ "create": { "e": e } }), true).await?;
        let id = result["created"]["e"]["id"].clone();
        Ok((201, json!({ "accountId": account, "id": id })))
    }

    async fn change(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        account: &str,
        id: &str,
        body: Value,
    ) -> Result<(u16, Value), Failure> {
        let form = form_of(&body)?;
        let timing = timing_of(&form).ok_or_else(|| invalid("the event must end after it starts"))?;
        let (current, identities) =
            tokio::try_join!(self.current(headers, peer, account, id), self.identities(headers, peer))?;
        let mine: Vec<String> = identities.iter().map(|c| c.email.clone()).collect();
        let series = series_of(&current, account, "", &mine, &DefaultAlerts::default());
        // Changed by its organizer only: anyone else's change would make the person its organizer.
        if series.organized_elsewhere {
            return Err((403, json!({ "error": "the event is organized by someone else" })));
        }
        let own_alerts = |e: &Value| {
            if e.get("useDefaultAlerts").and_then(Value::as_bool).unwrap_or(false) {
                Value::Null
            } else {
                e.get("alerts").cloned().unwrap_or(Value::Null)
            }
        };
        if let Some(occurrence) = occurrence_of(&body)? {
            let mut overrides =
                current.get("recurrenceOverrides").and_then(Value::as_object).cloned().unwrap_or_default();
            let changed = occurrence_changed(
                overrides.get(&occurrence).and_then(Value::as_object),
                &form,
                &timing,
                series.time_zone.as_deref(),
                &own_alerts(&current),
            );
            overrides.insert(occurrence, Value::Object(changed));
            let update = json!({ "update": { id: { "recurrenceOverrides": overrides } } });
            self.set(headers, peer, account, update, true).await?;
            return Ok((204, Value::Null));
        }
        let organizer = identities.into_iter().next().unwrap_or(Contact { name: String::new(), email: String::new() });
        if organizer.email.is_empty() && !form.participants.is_empty() {
            return Err((409, json!({ "error": "no address to invite from" })));
        }
        let before = SeriesTiming {
            start: series.start.clone(),
            duration: series.duration.clone(),
            rules: series.rules.iter().cloned().map(Value::Object).collect(),
            time_zone: current.get("timeZone").and_then(Value::as_str).map(str::to_owned),
        };
        let rules = rules_for(&form, &timing).unwrap_or_else(|| before.rules.clone());
        let after = SeriesTiming {
            start: timing.start.clone(),
            duration: timing.duration.clone(),
            rules,
            time_zone: timing.time_zone.clone(),
        };
        let moved = rescheduled(&before, &after);
        let previous = current.get("participants").cloned().unwrap_or(Value::Null);
        let mut patch = event_of(&form, &timing, &organizer, &previous, moved, &own_alerts(&current));
        if let Some(calendar) = body.get("calendar").and_then(Value::as_str) {
            let (in_account, calendar) =
                calendar.split_once('/').ok_or_else(|| invalid("calendar must be \"account/id\""))?;
            if in_account != account {
                return Err(invalid("an event moves only between calendars of the same account"));
            }
            patch.insert("calendarIds".into(), json!({ calendar: true }));
        }
        // Its rules under the name the apps write them: not both.
        if current.get("recurrenceRule").is_some_and(|r| !r.is_null()) && patch.contains_key("recurrenceRules") {
            patch.insert("recurrenceRule".into(), Value::Null);
        }
        // A new version for those invited (RFC 5546 §2.1.4), whether or not the server counts it itself.
        if moved && !patch["participants"].is_null() {
            patch.insert("sequence".into(), json!(current.get("sequence").and_then(Value::as_i64).unwrap_or(0) + 1));
        }
        if let Some(overrides) = current.get("recurrenceOverrides").and_then(Value::as_object) {
            let kept = overrides_after(overrides, &before, &after);
            patch.insert("recurrenceOverrides".into(), if kept.is_empty() { Value::Null } else { Value::Object(kept) });
        }
        self.set(headers, peer, account, json!({ "update": { id: patch } }), true).await?;
        Ok((204, Value::Null))
    }

    async fn remove(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        account: &str,
        id: &str,
        query: &HashMap<String, String>,
    ) -> Result<(u16, Value), Failure> {
        let occurrence = match (query.get("occurrence"), query.get("scope").map(String::as_str)) {
            (Some(o), Some("occurrence")) if crate::recurrence::wall(o).is_some() => Some(o.clone()),
            (Some(_), Some("occurrence")) => return Err(invalid("occurrence must be a wall-clock time")),
            _ => None,
        };
        if let Some(occurrence) = occurrence {
            let current = self.current(headers, peer, account, id).await?;
            let mut overrides =
                current.get("recurrenceOverrides").and_then(Value::as_object).cloned().unwrap_or_default();
            overrides.insert(occurrence, json!({ "excluded": true }));
            self.set(headers, peer, account, json!({ "update": { id: { "recurrenceOverrides": overrides } } }), true)
                .await?;
        } else {
            self.set(headers, peer, account, json!({ "destroy": [id] }), true).await?;
        }
        Ok((204, Value::Null))
    }

    async fn respond(
        &self,
        headers: &HeaderMap,
        peer: SocketAddr,
        account: &str,
        id: &str,
        body: Value,
    ) -> Result<(u16, Value), Failure> {
        let status = body.get("status").and_then(Value::as_str).unwrap_or("");
        if !["accepted", "tentative", "declined", "needs-action"].contains(&status) {
            return Err(invalid("status must be accepted, tentative, declined or needs-action"));
        }
        let (current, identities) =
            tokio::try_join!(self.current(headers, peer, account, id), self.identities(headers, peer))?;
        let mine: Vec<String> = identities.into_iter().map(|c| c.email).collect();
        let series = series_of(&current, account, "", &mine, &DefaultAlerts::default());
        let Some(me) = series.me else {
            return Err((409, json!({ "error": "the person is not invited to this event" })));
        };
        let Some(occurrence) = occurrence_of(&body)? else {
            let update = json!({ "update": { id: { format!("participants/{me}/participationStatus"): status } } });
            self.set(headers, peer, account, update, true).await?;
            return Ok((204, Value::Null));
        };
        let mut overrides = current.get("recurrenceOverrides").and_then(Value::as_object).cloned().unwrap_or_default();
        let existing = overrides.get(&occurrence).and_then(Value::as_object).cloned();
        if existing.is_none() {
            // The mail server refuses an attendee adding an occurrence with scheduling messages (it reads
            // it as changing the series' dates), not changing one: added as it stands, quietly, then answered.
            let now = series.participants.get(&me).and_then(|p| p.get("participationStatus")).and_then(Value::as_str);
            let mut added = overrides.clone();
            added.insert(
                occurrence.clone(),
                Value::Object(answered(&Default::default(), &me, now.unwrap_or("needs-action"))),
            );
            self.set(headers, peer, account, json!({ "update": { id: { "recurrenceOverrides": added } } }), false)
                .await?;
        }
        overrides.insert(occurrence, Value::Object(answered(&existing.unwrap_or_default(), &me, status)));
        self.set(headers, peer, account, json!({ "update": { id: { "recurrenceOverrides": overrides } } }), true)
            .await?;
        Ok((204, Value::Null))
    }
}

/// The calendar a body names, as "account/id".
fn calendar_of(body: &Value) -> Option<(String, String)> {
    let (account, id) = body.get("calendar")?.as_str()?.split_once('/')?;
    (!account.is_empty() && !id.is_empty()).then(|| (account.to_owned(), id.to_owned()))
}

fn form_of(body: &Value) -> Result<Form, Failure> {
    let event = body.get("event").cloned().ok_or_else(|| invalid("event is required"))?;
    serde_json::from_value(event).map_err(|e| invalid(&format!("invalid event: {e}")))
}

/// The occurrence a change or an answer is for alone: given, with the scope "occurrence".
fn occurrence_of(body: &Value) -> Result<Option<String>, Failure> {
    let occurrence = body.get("occurrence").and_then(Value::as_str);
    match (occurrence, body.get("scope").and_then(Value::as_str)) {
        (Some(o), Some("occurrence")) if crate::recurrence::wall(o).is_some() => Ok(Some(o.to_owned())),
        (Some(_), Some("occurrence")) => Err(invalid("occurrence must be a wall-clock time")),
        _ => Ok(None),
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
