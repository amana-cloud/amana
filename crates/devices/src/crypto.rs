//! What one device needs of another's to open an encrypted channel with it, as the crypto SDK asks
//! for it (Matrix's `keys/query` and `keys/claim`): the keys each device published, and one of its
//! one-time keys, each handed out once.

use std::collections::{BTreeMap, BTreeSet};

use axum::extract::State;
use axum::http::StatusCode;
use axum::{Extension, Json};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::cross_signing::{self, Usage};
use crate::{ALGORITHM, Devices, Subject, enabled_among, failed, to_device, user_id};

/// The most people one request asks about, and the most devices of each.
const MAX_PEOPLE: usize = 1000;
const MAX_DEVICES: usize = 100;

/// Whose devices' keys are asked for: every device of a person when the list is empty.
#[derive(Deserialize)]
pub(crate) struct Query {
    device_keys: BTreeMap<String, Vec<String>>,
    /// The SDK sends how long it would wait for other servers; there are none.
    #[serde(default)]
    #[allow(dead_code)]
    timeout: Option<u64>,
}

/// The keys the devices asked for published, by person and device, and the people's cross-signing
/// keys: their master and self-signing keys to anyone, the user-signing key to its own account
/// only. Each with the signatures added since that whoever asks may see. A device without a secret,
/// registered before secrets existed, can read no message sent to it: it is left out, here and
/// wherever devices are looked up.
pub(crate) async fn query(
    State(devices): State<Devices>,
    Extension(Subject(subject)): Extension<Subject>,
    Json(query): Json<Query>,
) -> Result<Json<Value>, StatusCode> {
    if query.device_keys.len() > MAX_PEOPLE || query.device_keys.values().any(|d| d.len() > MAX_DEVICES) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let asking = user_id(&devices, &subject).await?;
    let people: Vec<&str> = query.device_keys.keys().map(String::as_str).collect();
    let found: Vec<(String, Uuid, Value)> = sqlx::query_as(
        "SELECT subject, id, keys FROM device WHERE keys IS NOT NULL AND secret IS NOT NULL AND keys->>'user_id' = ANY($1)",
    )
    .bind(&people)
    .fetch_all(&devices.db)
    .await
    .map_err(failed)?;
    let identities = cross_signing::keys_of(&devices.db, &people).await.map_err(failed)?;
    let owners = found.iter().map(|(subject, _, _)| subject).chain(identities.iter().map(|(subject, ..)| subject));
    let enabled = enabled_among(&devices, owners.map(String::as_str)).await?;
    let mut signatures = cross_signing::signatures_of(&devices.db, &people, &asking).await.map_err(failed)?;
    let mut signed = |user: &str, key: &str, value: Value| {
        let added = signatures.remove(&(user.to_owned(), key.to_owned())).unwrap_or_default();
        cross_signing::with_signatures(value, &added)
    };
    let published = found
        .into_iter()
        .filter(|(subject, _, _)| enabled.contains(subject))
        .map(|(_, id, keys)| {
            let user = keys["user_id"].as_str().unwrap_or_default().to_owned();
            (id, signed(&user, &id.to_string(), keys))
        })
        .collect();
    let mut by_usage: BTreeMap<Usage, Map<String, Value>> = BTreeMap::new();
    for (subject, user, usage, public, key) in identities {
        // The user-signing key tells whom the account verified: its own account's alone.
        if !enabled.contains(&subject) || (usage == Usage::UserSigning && user != asking) {
            continue;
        }
        let key = signed(&user, &public, key);
        by_usage.entry(usage).or_default().insert(user, key);
    }
    let mut keys_of = |usage| Value::Object(by_usage.remove(&usage).unwrap_or_default());
    Ok(Json(json!({
        "device_keys": asked_for(&query.device_keys, published),
        "failures": {},
        "master_keys": keys_of(Usage::Master),
        "self_signing_keys": keys_of(Usage::SelfSigning),
        "user_signing_keys": keys_of(Usage::UserSigning),
    })))
}

/// The published keys a query asked for, by person and device: all of a person's when it names
/// none of their devices. Every person asked for is there, with no device when they have none: the
/// asking device then forgets the ones it knew of them.
fn asked_for(asked: &BTreeMap<String, Vec<String>>, published: Vec<(Uuid, Value)>) -> Map<String, Value> {
    let mut found: Map<String, Value> =
        asked.keys().map(|person| (person.clone(), Value::Object(Map::new()))).collect();
    for (id, keys) in published {
        let Some(person) = keys["user_id"].as_str().map(str::to_owned) else { continue };
        let device = id.to_string();
        let wanted = asked.get(&person).is_some_and(|named| named.is_empty() || named.contains(&device));
        if wanted {
            let theirs = found.entry(person).or_insert_with(|| Value::Object(Map::new()));
            theirs[device] = keys;
        }
    }
    found
}

/// One key of each device asked for, by person and device, with the algorithm wanted.
#[derive(Deserialize)]
pub(crate) struct Claim {
    one_time_keys: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default)]
    #[allow(dead_code)]
    timeout: Option<u64>,
}

/// A key handed out for a device.
#[derive(Debug, PartialEq)]
pub(crate) enum Claimed<K> {
    /// One of its one-time keys, never handed out again.
    OneTime(K),
    /// None left: its fallback key, which stays, marked used: the device's sync says so, and the SDK
    /// then makes another.
    Fallback(K),
}

/// The key a device hands out: a one-time key while it has one, its fallback key after.
pub(crate) fn claimed<K>(one_time: Option<K>, fallback: Option<K>) -> Option<Claimed<K>> {
    one_time.map(Claimed::OneTime).or(fallback.map(Claimed::Fallback))
}

/// The devices a claim asks a key of, each once by its ID, for the algorithm the devices publish;
/// `None` past `MAX_PEOPLE` people, `MAX_DEVICES` devices of one, or ten thousand devices in all.
pub(crate) fn asked(claim: &BTreeMap<String, BTreeMap<String, String>>) -> Option<BTreeSet<(&str, Uuid)>> {
    if claim.len() > MAX_PEOPLE || claim.values().any(|wanted| wanted.len() > MAX_DEVICES) {
        return None;
    }
    let asked: BTreeSet<(&str, Uuid)> = claim
        .iter()
        .flat_map(|(person, wanted)| {
            wanted
                .iter()
                .filter(|(_, algorithm)| *algorithm == ALGORITHM)
                .filter_map(move |(device, _)| Some((person.as_str(), Uuid::parse_str(device).ok()?)))
        })
        .collect();
    (asked.len() <= MAX_PEOPLE * MAX_DEVICES / 10).then_some(asked)
}

/// The devices asked for that an enabled person owns, as `(owner, device, crypto user ID)`, in the
/// order every sending locks devices: by owner, then device.
pub(crate) fn claim_order<'a>(
    asked: &BTreeSet<(&'a str, Uuid)>,
    owners: &'a [(Uuid, String, String)],
    enabled: &BTreeSet<String>,
) -> Vec<(&'a str, Uuid, &'a str)> {
    let owner_of: BTreeMap<(&str, Uuid), &str> =
        owners.iter().map(|(id, user_id, subject)| ((user_id.as_str(), *id), subject.as_str())).collect();
    let mut targets: Vec<(&str, Uuid, &str)> = asked
        .iter()
        .filter_map(|&(person, id)| {
            let owner = *owner_of.get(&(person, id))?;
            enabled.contains(owner).then_some((owner, id, person))
        })
        .collect();
    targets.sort();
    targets
}

/// For each device asked for, one of its one-time keys, or its fallback key when it has none left.
/// Two claims at once never get the same one-time key. A disabled person's devices hand out none.
pub(crate) async fn claim(State(devices): State<Devices>, Json(claim): Json<Claim>) -> Result<Json<Value>, StatusCode> {
    let asked = asked(&claim.one_time_keys).ok_or(StatusCode::BAD_REQUEST)?;
    let ids: Vec<Uuid> = asked.iter().map(|(_, id)| *id).collect();
    // The devices' owners, from the keys they published.
    let owners: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT id, keys->>'user_id', subject FROM device WHERE id = ANY($1) AND keys IS NOT NULL AND secret IS NOT NULL",
    )
    .bind(&ids)
    .fetch_all(&devices.db)
    .await
    .map_err(failed)?;
    let enabled = enabled_among(&devices, owners.iter().map(|(_, _, subject)| subject.as_str())).await?;
    let targets = claim_order(&asked, &owners, &enabled);
    let mut handed = Map::new();
    let mut tx = devices.db.begin().await.map_err(failed)?;
    // Shared locks on their devices, taken in one statement and in the order every sending locks
    // devices: a key upload, which locks its device for update, cannot bring back a key handed out
    // meanwhile.
    let subjects: Vec<&str> = targets.iter().map(|(subject, _, _)| *subject).collect();
    let target_ids: Vec<Uuid> = targets.iter().map(|(_, id, _)| *id).collect();
    sqlx::query(
        "SELECT 1 FROM device JOIN unnest($1::text[], $2::uuid[]) AS m(s, d) ON device.subject = m.s AND device.id = m.d
         ORDER BY device.subject, device.id FOR SHARE OF device",
    )
    .bind(&subjects)
    .bind(&target_ids)
    .execute(&mut *tx)
    .await
    .map_err(failed)?;
    for (owner, id, person) in targets {
        let one_time: Option<(String, Value)> = sqlx::query_as(
            "SELECT key_id, key FROM one_time_key WHERE subject = $1 AND device_id = $2
             ORDER BY key_id LIMIT 1 FOR UPDATE SKIP LOCKED",
        )
        .bind(owner)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed)?;
        let fallback: Option<(String, Value)> = sqlx::query_as(
            "SELECT key_id, key FROM fallback_key WHERE subject = $1 AND device_id = $2 AND algorithm = $3 FOR UPDATE",
        )
        .bind(owner)
        .bind(id)
        .bind(ALGORITHM)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed)?;
        let (key_id, key) = match claimed(one_time, fallback) {
            None => continue,
            Some(Claimed::OneTime((key_id, key))) => {
                sqlx::query("DELETE FROM one_time_key WHERE subject = $1 AND device_id = $2 AND key_id = $3")
                    .bind(owner)
                    .bind(id)
                    .bind(&key_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(failed)?;
                sqlx::query("INSERT INTO claimed_one_time_key (subject, device_id, key_id) VALUES ($1, $2, $3)")
                    .bind(owner)
                    .bind(id)
                    .bind(&key_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(failed)?;
                // The device hears it at once, and publishes more keys before they run out.
                to_device::wake_device(&mut tx, owner, id).await.map_err(failed)?;
                (key_id, key)
            }
            Some(Claimed::Fallback((key_id, key))) => {
                let first_use = sqlx::query(
                    "UPDATE fallback_key SET used = true WHERE subject = $1 AND device_id = $2 AND algorithm = $3
                     AND NOT used",
                )
                .bind(owner)
                .bind(id)
                .bind(ALGORITHM)
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
                // Used for the first time: the device makes another.
                if first_use.rows_affected() > 0 {
                    to_device::wake_device(&mut tx, owner, id).await.map_err(failed)?;
                }
                (key_id, key)
            }
        };
        let theirs = handed.entry(person.to_owned()).or_insert_with(|| Value::Object(Map::new()));
        theirs[id.to_string()] = json!({ key_id: key });
    }
    tx.commit().await.map_err(failed)?;
    Ok(Json(json!({ "one_time_keys": handed, "failures": {} })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claim_asks_each_device_once_within_its_bounds() {
        let id = Uuid::from_u128(0xabc);
        let spellings = BTreeMap::from([
            (id.to_string(), ALGORITHM.to_owned()),
            (id.to_string().to_uppercase(), ALGORITHM.to_owned()),
            (id.simple().to_string(), ALGORITHM.to_owned()),
            ("not a device".to_owned(), ALGORITHM.to_owned()),
            (Uuid::from_u128(1).to_string(), "curve25519".to_owned()),
        ]);
        let claim = BTreeMap::from([("@alice:x".to_owned(), spellings)]);
        assert_eq!(asked(&claim), Some(BTreeSet::from([("@alice:x", id)])));
        let many: BTreeMap<String, String> =
            (0..=MAX_DEVICES as u128).map(|n| (Uuid::from_u128(n).to_string(), ALGORITHM.to_owned())).collect();
        assert_eq!(asked(&BTreeMap::from([("@alice:x".to_owned(), many)])), None, "too many devices of one person");
    }

    #[test]
    fn a_claim_goes_through_enabled_owners_devices_in_the_order_sendings_lock_them() {
        let (a, b, c) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        // Crypto user IDs sort the other way from their subjects.
        let owners = vec![
            (a, "@a:x".to_owned(), "zoe".to_owned()),
            (b, "@b:x".to_owned(), "amy".to_owned()),
            (c, "@c:x".to_owned(), "off".to_owned()),
        ];
        let asked = BTreeSet::from([("@a:x", a), ("@b:x", b), ("@c:x", c), ("@b:x", a)]);
        let enabled = BTreeSet::from(["zoe".to_owned(), "amy".to_owned()]);
        assert_eq!(claim_order(&asked, &owners, &enabled), [("amy", b, "@b:x"), ("zoe", a, "@a:x")]);
    }

    #[test]
    fn a_one_time_key_goes_first_then_the_fallback() {
        assert_eq!(claimed(Some("otk"), Some("fallback")), Some(Claimed::OneTime("otk")));
        assert_eq!(claimed(None, Some("fallback")), Some(Claimed::Fallback("fallback")));
        assert_eq!(claimed::<&str>(None, None), None);
    }

    #[test]
    fn a_query_gets_the_devices_it_names_or_all_of_a_person() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        let c = Uuid::from_u128(3);
        let published = vec![
            (a, json!({ "user_id": "@alice:x", "device_id": a.to_string() })),
            (b, json!({ "user_id": "@alice:x", "device_id": b.to_string() })),
            (c, json!({ "user_id": "@bob:x", "device_id": c.to_string() })),
        ];
        let asked = BTreeMap::from([
            ("@alice:x".to_owned(), vec![b.to_string()]),
            ("@bob:x".to_owned(), vec![]),
            ("@carol:x".to_owned(), vec![]),
        ]);
        let found = asked_for(&asked, published);
        assert_eq!(found["@carol:x"], json!({}), "a person without a device");
        assert_eq!(found["@alice:x"].as_object().unwrap().keys().collect::<Vec<_>>(), [&b.to_string()]);
        assert_eq!(found["@bob:x"].as_object().unwrap().keys().collect::<Vec<_>>(), [&c.to_string()]);
    }
}
