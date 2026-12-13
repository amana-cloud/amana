//! What one device needs of another's to open an encrypted channel with it, as the crypto SDK asks
//! for it (Matrix's `keys/query` and `keys/claim`): the keys each device published, and one of its
//! one-time keys, each handed out once.

use std::collections::{BTreeMap, BTreeSet};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::{ALGORITHM, Devices, failed, lock};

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

/// The keys the devices asked for published, by person and device. Cross-signing keys are not
/// kept yet: their maps stay empty. A device without a secret, registered before secrets existed,
/// can read no message sent to it: it is left out, here and wherever devices are looked up.
pub(crate) async fn query(State(devices): State<Devices>, Json(query): Json<Query>) -> Result<Json<Value>, StatusCode> {
    if query.device_keys.len() > MAX_PEOPLE || query.device_keys.values().any(|d| d.len() > MAX_DEVICES) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let people: Vec<&str> = query.device_keys.keys().map(String::as_str).collect();
    let published: Vec<(Uuid, Value)> = sqlx::query_as(
        "SELECT id, keys FROM device WHERE keys IS NOT NULL AND secret IS NOT NULL AND keys->>'user_id' = ANY($1)",
    )
    .bind(&people)
    .fetch_all(&devices.db)
    .await
    .map_err(failed)?;
    Ok(Json(json!({
        "device_keys": asked_for(&query.device_keys, published),
        "failures": {},
        "master_keys": {},
        "self_signing_keys": {},
        "user_signing_keys": {},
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
    /// None left: its fallback key, which stays, marked used so the device makes another.
    Fallback(K),
}

/// The key a device hands out: a one-time key while it has one, its fallback key after.
pub(crate) fn claimed<K>(one_time: Option<K>, fallback: Option<K>) -> Option<Claimed<K>> {
    one_time.map(Claimed::OneTime).or(fallback.map(Claimed::Fallback))
}

/// For each device asked for, one of its one-time keys, or its fallback key when it has none left.
/// Two claims at once never get the same one-time key.
pub(crate) async fn claim(State(devices): State<Devices>, Json(claim): Json<Claim>) -> Result<Json<Value>, StatusCode> {
    let asked: Vec<(&str, &str)> = claim
        .one_time_keys
        .iter()
        .flat_map(|(person, wanted)| {
            wanted
                .iter()
                .filter(|(_, algorithm)| *algorithm == ALGORITHM)
                .map(move |(device, _)| (person.as_str(), device.as_str()))
        })
        .collect();
    if claim.one_time_keys.len() > MAX_PEOPLE || asked.len() > MAX_PEOPLE * MAX_DEVICES / 10 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut handed = Map::new();
    let mut tx = devices.db.begin().await.map_err(failed)?;
    for (person, device) in asked.iter().copied().collect::<BTreeSet<_>>() {
        let Ok(id) = Uuid::parse_str(device) else { continue };
        // The device's owner, from the keys it published.
        let owner: Option<String> = sqlx::query_scalar(
            "SELECT subject FROM device WHERE id = $1 AND keys->>'user_id' = $2 AND secret IS NOT NULL",
        )
        .bind(id)
        .bind(person)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed)?;
        let Some(owner) = owner else { continue };
        // As a key upload does: one sent again cannot bring back a key handed out meanwhile.
        lock(&mut tx, &owner, id).await?;
        let one_time: Option<(String, Value)> = sqlx::query_as(
            "SELECT key_id, key FROM one_time_key WHERE subject = $1 AND device_id = $2
             ORDER BY key_id LIMIT 1 FOR UPDATE SKIP LOCKED",
        )
        .bind(&owner)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed)?;
        let fallback: Option<(String, Value)> = sqlx::query_as(
            "SELECT key_id, key FROM fallback_key WHERE subject = $1 AND device_id = $2 AND algorithm = $3 FOR UPDATE",
        )
        .bind(&owner)
        .bind(id)
        .bind(ALGORITHM)
        .fetch_optional(&mut *tx)
        .await
        .map_err(failed)?;
        let (key_id, key) = match claimed(one_time, fallback) {
            None => continue,
            Some(Claimed::OneTime((key_id, key))) => {
                sqlx::query("DELETE FROM one_time_key WHERE subject = $1 AND device_id = $2 AND key_id = $3")
                    .bind(&owner)
                    .bind(id)
                    .bind(&key_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(failed)?;
                sqlx::query("INSERT INTO claimed_one_time_key (subject, device_id, key_id) VALUES ($1, $2, $3)")
                    .bind(&owner)
                    .bind(id)
                    .bind(&key_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(failed)?;
                (key_id, key)
            }
            Some(Claimed::Fallback((key_id, key))) => {
                sqlx::query(
                    "UPDATE fallback_key SET used = true WHERE subject = $1 AND device_id = $2 AND algorithm = $3",
                )
                .bind(&owner)
                .bind(id)
                .bind(ALGORITHM)
                .execute(&mut *tx)
                .await
                .map_err(failed)?;
                (key_id, key)
            }
        };
        let theirs = handed.entry(person.to_owned()).or_insert_with(|| Value::Object(Map::new()));
        theirs[device] = json!({ key_id: key });
    }
    tx.commit().await.map_err(failed)?;
    Ok(Json(json!({ "one_time_keys": handed, "failures": {} })))
}

#[cfg(test)]
mod tests {
    use super::*;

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
