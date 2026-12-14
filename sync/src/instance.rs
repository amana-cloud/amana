//! The instance's settings, as its administrators give them in the administration: its name, what
//! the apps call this server in place of its address, and its logo. Kept in Amana's database, in
//! the single row of `settings`; without one, there are none.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use amana_database::PgPool;

/// The longest name, in characters: what a list of servers has room for.
pub const MAX_NAME: usize = 64;
/// The longest logo address, in bytes.
pub const MAX_LOGO_URL: usize = 2048;

/// The instance's settings, none of them required.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub name: Option<String>,
    pub logo_url: Option<String>,
}

/// The settings as given, checked: each trimmed, an empty one taken as none. Refused with why.
pub fn checked(given: Settings) -> Result<Settings, &'static str> {
    Ok(Settings {
        name: name(given.name.as_deref().unwrap_or_default())?,
        logo_url: logo_url(given.logo_url.as_deref().unwrap_or_default())?,
    })
}

/// The name as given, trimmed; none for an empty one, which takes the name away. Refused when too
/// long, or with characters that do not show.
pub fn name(given: &str) -> Result<Option<String>, &'static str> {
    let name = given.trim();
    if name.is_empty() {
        return Ok(None);
    }
    if name.chars().count() > MAX_NAME {
        return Err("the name is too long");
    }
    if name.chars().any(char::is_control) {
        return Err("the name holds characters that do not show");
    }
    Ok(Some(name.to_owned()))
}

/// The logo's address as given, trimmed; none for an empty one. An HTTPS address alone, which an
/// app served over HTTPS may show.
pub fn logo_url(given: &str) -> Result<Option<String>, &'static str> {
    let address = given.trim();
    if address.is_empty() {
        return Ok(None);
    }
    if address.len() > MAX_LOGO_URL {
        return Err("the logo's address is too long");
    }
    let uri: axum::http::Uri = address.parse().map_err(|_| "the logo's address is not one")?;
    let host = uri.host().is_some_and(|host| !host.is_empty());
    if uri.scheme_str() != Some("https") || !host {
        return Err("the logo's address must be an https one");
    }
    Ok(Some(address.to_owned()))
}

/// The settings kept: the single row, if any.
pub async fn read(db: &PgPool) -> Result<Settings, sqlx::Error> {
    let row: Option<(Option<String>, Option<String>)> =
        sqlx::query_as("SELECT name, logo_url FROM settings LIMIT 1").fetch_optional(db).await?;
    Ok(row.map(|(name, logo_url)| Settings { name, logo_url }).unwrap_or_default())
}

/// Keeps the settings in the single row: made the first time, as no other change of the settings
/// runs meanwhile. One set to none is taken away, the row kept.
pub async fn write(db: &PgPool, settings: &Settings) -> Result<(), sqlx::Error> {
    let mut tx = db.begin().await?;
    // One change of the settings at a time: two first ones would each make a row.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('settings'))").execute(&mut *tx).await?;
    let changed = sqlx::query("UPDATE settings SET name = $1, logo_url = $2")
        .bind(&settings.name)
        .bind(&settings.logo_url)
        .execute(&mut *tx)
        .await?;
    if changed.rows_affected() == 0 {
        sqlx::query("INSERT INTO settings (name, logo_url) VALUES ($1, $2)")
            .bind(&settings.name)
            .bind(&settings.logo_url)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await
}

/// What `/api/instance` says, the settings given added.
pub fn described(mut instance: Value, settings: Settings) -> Value {
    if let Some(name) = settings.name {
        instance["name"] = json!(name);
    }
    if let Some(logo_url) = settings.logo_url {
        instance["logoUrl"] = json!(logo_url);
    }
    instance
}

#[cfg(test)]
mod tests {
    use super::{MAX_NAME, Settings, logo_url, name, read, write};

    #[test]
    fn takes_a_name_trimmed_and_an_empty_one_as_none() {
        assert_eq!(name("  Alpacode  "), Ok(Some("Alpacode".into())));
        assert_eq!(name("Mairie de Saint-Étienne"), Ok(Some("Mairie de Saint-Étienne".into())));
        assert_eq!(name("   "), Ok(None));
        assert_eq!(name(""), Ok(None));
    }

    #[test]
    fn refuses_a_name_too_long_or_that_does_not_show() {
        assert!(name(&"é".repeat(MAX_NAME)).is_ok(), "counted in characters, not bytes");
        assert!(name(&"a".repeat(MAX_NAME + 1)).is_err());
        assert!(name("Alpa\ncode").is_err());
        assert!(name("Alpa\u{7}code").is_err());
    }

    #[test]
    fn takes_a_logo_at_an_https_address_alone() {
        let logo = "https://alpacode.io/logo.svg";
        assert_eq!(logo_url(&format!(" {logo} ")), Ok(Some(logo.into())));
        assert_eq!(logo_url(""), Ok(None));
        for refused in
            ["http://alpacode.io/logo.svg", "javascript:alert(1)", "logo.svg", "https://", "data:image/png;base64,AA"]
        {
            assert!(logo_url(refused).is_err(), "{refused}");
        }
        assert!(logo_url(&format!("https://alpacode.io/{}", "a".repeat(2048))).is_err());
    }

    #[test]
    #[ignore = "requires AMANA_DATABASE_URL, a disposable database"]
    fn keeps_one_row_of_settings_however_many_change_them_at_once() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        runtime.block_on(async {
            // A database of its own: the API's tests change the settings meanwhile.
            let url = std::env::var("AMANA_DATABASE_URL").unwrap();
            let admin = amana_database::pool(&url).unwrap();
            let own = format!("settings_{}", std::process::id());
            sqlx::query(&format!("DROP DATABASE IF EXISTS {own}")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {own}")).execute(&admin).await.unwrap();
            admin.close().await;
            let db = amana_database::pool(&format!("{}/{own}", &url[..url.rfind('/').unwrap()])).unwrap();
            amana_database::migrate(&db).await.unwrap();
            assert_eq!(read(&db).await.unwrap(), Settings::default());
            // Ten first ones at once: one row, the last one kept.
            let names: Vec<String> = (0..10).map(|n| format!("Instance {n}")).collect();
            let tasks: Vec<_> = names
                .iter()
                .map(|name| {
                    let (db, settings) = (db.clone(), Settings { name: Some(name.clone()), logo_url: None });
                    tokio::spawn(async move { write(&db, &settings).await })
                })
                .collect();
            for task in tasks {
                task.await.unwrap().unwrap();
            }
            let count = "SELECT count(*) FROM settings";
            assert_eq!(sqlx::query_scalar::<_, i64>(count).fetch_one(&db).await.unwrap(), 1);
            assert!(read(&db).await.unwrap().name.is_some_and(|kept| names.contains(&kept)));
            // Taken away, the row stays, without them.
            write(&db, &Settings::default()).await.unwrap();
            assert_eq!(read(&db).await.unwrap(), Settings::default());
            assert_eq!(sqlx::query_scalar::<_, i64>(count).fetch_one(&db).await.unwrap(), 1);
        });
    }
}
