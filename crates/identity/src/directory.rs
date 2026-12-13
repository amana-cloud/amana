//! The identity provider as the rest of Amana sees it: the people and groups of the organization,
//! and the claims the web app's tokens must carry. issuerd (issuerd.rs) and Keycloak (keycloak.rs)
//! implement it; the rest of the sync knows only this.

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::http::Result;

/// A person of the organization, as Amana needs them.
#[derive(Debug, Clone)]
pub struct DirectoryUser {
    /// Stable id, also the `sub` of the user's tokens.
    pub id: String,
    pub username: String,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub enabled: bool,
    pub has_photo: bool,
    /// Groups the user is a direct member of.
    pub group_ids: Vec<String>,
    /// Colleagues who may open this user's mailbox, during an absence or after they leave.
    pub delegates: Vec<Delegation>,
    /// Set when the person left: their mailbox is purged after `purge_on`.
    pub departure: Option<Departure>,
}

/// A person who left: their access is cut, their mail kept until `purge_on` (YYYY-MM-DD), then
/// deleted with their account. A successor may open it meanwhile, as a delegate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Departure {
    pub purge_on: String,
    pub successor: Option<String>,
}

impl Departure {
    /// As the identity provider stores it, in a user attribute: `YYYY-MM-DD` or `YYYY-MM-DD|id`.
    pub fn encode(&self) -> String {
        match &self.successor {
            Some(successor) => format!("{}|{successor}", self.purge_on),
            None => self.purge_on.clone(),
        }
    }

    pub fn decode(value: &str) -> Option<Self> {
        let (purge_on, successor) = match value.split_once('|') {
            Some((date, id)) => (date, Some(id.to_owned()).filter(|id| !id.is_empty())),
            None => (value, None),
        };
        is_date(purge_on).then(|| Departure { purge_on: purge_on.to_owned(), successor })
    }

    /// The retention is over: the day after `purge_on`.
    pub fn due(&self, today: &str) -> bool {
        today > self.purge_on.as_str()
    }
}

/// A day of the calendar as YYYY-MM-DD: dates in that form compare as text, so one that is not a
/// real day (2026-02-31) would still sort, and be acted on, as if it were.
pub fn is_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let number = |range: std::ops::Range<usize>| {
        let part = &text[range];
        part.bytes().all(|b| b.is_ascii_digit()).then(|| part.parse::<u32>().ok()).flatten()
    };
    let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else { return false };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    year >= 1 && (1..=days).contains(&day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_audience_mapper_in_id_tokens_is_corrected_to_access_tokens_only() {
        let mapper = |id: &str| {
            serde_json::json!({ "id": "m1", "config": {
                "included.client.audience": "amana-web", "access.token.claim": "true", "id.token.claim": id,
            } })
        };
        let fixed = for_access_tokens_only(&mapper("true")).unwrap();
        assert_eq!(fixed["config"]["id.token.claim"], "false");
        assert_eq!(fixed["config"]["access.token.claim"], "true");
        assert_eq!(fixed["id"], "m1");
        assert_eq!(for_access_tokens_only(&mapper("false")), None);
    }

    #[test]
    fn a_date_is_a_real_day_of_the_calendar() {
        for valid in ["2026-01-31", "2026-04-30", "2028-02-29", "2000-02-29", "2026-12-31"] {
            assert!(is_date(valid), "{valid}");
        }
        for invalid in [
            "2026-02-31",
            "2026-02-29",
            "2100-02-29",
            "2026-04-31",
            "2026-13-01",
            "2026-00-10",
            "2026-01-00",
            "2026-1-01",
            "2026/01/01",
            "+026-01-01",
            "soon",
            "",
        ] {
            assert!(!is_date(invalid), "{invalid}");
        }
    }

    #[test]
    fn an_id_stays_one_path_segment() {
        assert_eq!(segment("4a364c53-9eb3-4c83-b7a3-ed2c689ef1a9").ok(), Some("4a364c53-9eb3-4c83-b7a3-ed2c689ef1a9"));
        for id in ["", "..", "u1/reset-password", "u1?x=1", "u1%2F"] {
            assert!(matches!(segment(id), Err(Refusal::NotFound)), "{id}");
        }
    }

    #[test]
    fn attributes_decode_to_delegations_and_a_departure() {
        let attributes: Attributes = [
            (DELEGATES_ATTRIBUTE.to_owned(), vec!["u2|2026-12-31".to_owned(), String::new()]),
            (DEPARTURE_ATTRIBUTE.to_owned(), vec!["2026-12-31|u2".to_owned()]),
        ]
        .into();
        let (delegates, departure) = decode_attributes(Some(&attributes));
        assert_eq!(delegates, [Delegation { to: "u2".into(), until: Some("2026-12-31".into()) }]);
        assert_eq!(departure, Some(Departure { purge_on: "2026-12-31".into(), successor: Some("u2".into()) }));
        assert_eq!(decode_attributes(None), (vec![], None));
    }

    #[test]
    fn a_departure_is_kept_as_a_date_and_a_successor_and_due_the_day_after() {
        let departure = Departure { purge_on: "2026-12-31".into(), successor: Some("u2".into()) };
        assert_eq!(Departure::decode(&departure.encode()), Some(departure.clone()));
        assert_eq!(Departure::decode("2026-12-31"), Some(Departure { successor: None, ..departure.clone() }));
        assert_eq!(Departure::decode("soon"), None);
        assert_eq!(Departure::decode("2026-02-31|u2"), None);
        assert!(!departure.due("2026-12-31"));
        assert!(departure.due("2027-01-01"));
    }
}

/// The user attribute a departure is kept in.
pub const DEPARTURE_ATTRIBUTE: &str = "amana_departure";

/// Access to a person's mailbox, given to a colleague (`to`, a user id) until a day included, or
/// with no end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delegation {
    pub to: String,
    /// YYYY-MM-DD.
    pub until: Option<String>,
}

impl Delegation {
    /// As the identity provider stores it, in a user attribute: `id` or `id|YYYY-MM-DD`.
    pub fn encode(&self) -> String {
        match &self.until {
            Some(until) => format!("{}|{until}", self.to),
            None => self.to.clone(),
        }
    }

    pub fn decode(value: &str) -> Option<Self> {
        let (to, until) = match value.split_once('|') {
            Some((to, until)) => (to, Some(until.to_owned())),
            None => (value, None),
        };
        (!to.is_empty()).then(|| Delegation { to: to.to_owned(), until })
    }

    /// Still running on `today` (YYYY-MM-DD): dates in that form compare as text.
    pub fn active(&self, today: &str) -> bool {
        self.until.as_deref().is_none_or(|until| until >= today)
    }
}

/// The user attribute delegations are kept in.
pub const DELEGATES_ATTRIBUTE: &str = "amana_delegates";

/// A user's attributes, as the identity provider keeps them: each a list of values.
pub type Attributes = HashMap<String, Vec<String>>;

/// The delegations and departure kept in a user's attributes; a value that does not decode is
/// left out.
pub fn decode_attributes(attributes: Option<&Attributes>) -> (Vec<Delegation>, Option<Departure>) {
    let values = |name: &str| attributes.and_then(|a| a.get(name)).map(Vec::as_slice).unwrap_or_default();
    let delegates = values(DELEGATES_ATTRIBUTE).iter().filter_map(|v| Delegation::decode(v)).collect();
    let departure = values(DEPARTURE_ATTRIBUTE).first().and_then(|v| Departure::decode(v));
    (delegates, departure)
}

/// An id as one path segment of the provider's admin API: anything that could leave it is refused
/// before a request is made.
pub fn segment(id: &str) -> Change<&str> {
    let valid = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if valid { Ok(id) } else { Err(Refusal::NotFound) }
}

/// The mail server's own scopes, which the apps' tokens carry: mail (JMAP mail, IMAP, SMTP
/// submission, Sieve), calendars and contacts. The mail server refuses a token without one of
/// them, so a token that leaves them out, or is narrowed down by an exchange, opens no more than
/// they allow.
pub const MAIL_SCOPES: [&str; 3] = [
    "urn:ietf:params:oauth:scope:mail",
    "urn:ietf:params:oauth:scope:calendars",
    "urn:ietf:params:oauth:scope:contacts",
];

/// One of `MAIL_SCOPES` as a client scope of the realm: named in the token's `scope` claim, where
/// the mail server reads it.
/// An audience mapper that also puts its audience in ID tokens, corrected to access tokens only:
/// an ID token naming another audience is refused by the client it is issued to. None when it
/// needs no correction.
pub fn for_access_tokens_only(mapper: &Value) -> Option<Value> {
    let config = &mapper["config"];
    let wrong = |key: &str| config[key] == "true";
    if !wrong("id.token.claim") && !wrong("userinfo.token.claim") {
        return None;
    }
    let mut fixed = mapper.clone();
    fixed["config"]["id.token.claim"] = json!("false");
    fixed["config"]["userinfo.token.claim"] = json!("false");
    Some(fixed)
}

pub fn mail_scope(name: &str) -> Value {
    json!({
        "name": name,
        "protocol": "openid-connect",
        "attributes": { "include.in.token.scope": "true", "display.on.consent.screen": "true" },
    })
}

#[derive(Debug, Clone)]
pub struct DirectoryGroup {
    pub id: String,
    pub name: String,
}

pub struct Directory {
    pub users: Vec<DirectoryUser>,
    pub groups: Vec<DirectoryGroup>,
}

pub trait DirectoryProvider: DirectoryAdmin + Send {
    /// Every user and group of the organization.
    fn directory(&mut self) -> Result<Directory>;

    /// Makes the tokens issued to `client_id` carry the realm roles (`realm_access.roles`) and the
    /// user's groups by name (`groups`). Returns what it added, nothing when all was there.
    fn ensure_token_claims(&mut self, client_id: &str) -> Result<Vec<String>>;

    /// Makes the mail server's scopes (`MAIL_SCOPES`) client scopes of the realm, given to
    /// `client_id` by default. Returns those it gave now, nothing when all were there.
    fn ensure_mail_scopes(&mut self, client_id: &str) -> Result<Vec<String>>;

    /// Makes the access tokens issued to `client_id` name `audience` too, so that what accepts
    /// tokens issued to `audience` accepts them. Returns what it added, nothing when it was there.
    fn ensure_audience(&mut self, client_id: &str, audience: &str) -> Result<Vec<String>>;

    /// Whether `client_id` may sign people in with their password (the password grant). issuerd
    /// takes it from every client; Keycloak from a client with direct access grants on.
    fn takes_passwords(&mut self, client_id: &str) -> Result<bool> {
        let _ = client_id;
        Ok(true)
    }

    /// Makes the provider keep Amana's user attributes (delegates, departure), for one that only
    /// keeps those it is told of. Returns those it was told of now.
    fn ensure_user_attributes(&mut self) -> Result<Vec<String>> {
        Ok(Vec::new())
    }
}

/// A person to add to the organization.
pub struct NewUser {
    pub username: String,
    pub email: String,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    /// Set as temporary: the person picks their own at first sign-in.
    pub password: String,
}

/// Why the provider turned a change down.
#[derive(Debug)]
pub enum Refusal {
    /// No user or group with that id.
    NotFound,
    /// Clashes with what exists, such as a username already taken.
    Conflict,
    /// Breaks one of the provider's rules (a password policy, for one), in its own words.
    Invalid(String),
    /// The provider could not be reached or failed.
    Failed(crate::http::Error),
}

impl From<crate::http::Error> for Refusal {
    fn from(error: crate::http::Error) -> Self {
        Refusal::Failed(error)
    }
}

pub type Change<T = ()> = std::result::Result<T, Refusal>;

/// Changes an admin makes to the organization, through Amana's backend.
pub trait DirectoryAdmin {
    /// Adds an enabled user; returns their id.
    fn create_user(&mut self, user: &NewUser) -> Change<String>;
    /// Display names and photo visible to signed-in colleagues.
    fn profile(&mut self, user_id: &str) -> Change<serde_json::Value>;
    /// Whether the user may sign in now, read from the provider for them alone.
    fn enabled(&mut self, user_id: &str) -> Change<bool>;
    fn set_profile(&mut self, user_id: &str, first: &str, last: &str, photo: Option<&str>) -> Change;
    /// Signing in is refused to a disabled user; their mail and data stay.
    fn set_enabled(&mut self, user_id: &str, enabled: bool) -> Change;
    /// Replaces the password with a temporary one, to change at next sign-in.
    fn reset_password(&mut self, user_id: &str, password: &str) -> Change;
    fn set_member(&mut self, group_id: &str, user_id: &str, member: bool) -> Change;
    /// Replaces who may open a user's mailbox.
    fn set_delegates(&mut self, user_id: &str, delegates: &[Delegation]) -> Change;
    /// Records a person's departure, or clears it.
    fn set_departure(&mut self, user_id: &str, departure: Option<&Departure>) -> Change;
    /// Removes a person for good: only once their retention is over.
    fn delete_user(&mut self, user_id: &str) -> Change;
    /// Adds a top-level group; returns its id.
    fn create_group(&mut self, name: &str) -> Change<String>;
    /// Removes the group and its memberships.
    fn delete_group(&mut self, group_id: &str) -> Change;
}
