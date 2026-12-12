//! Timu's tables, brought up to date at startup from `timu/migrations`, each migration once, in
//! order. `_sqlx_migrations` records which ran; instances starting together take turns.

use sqlx::PgPool;
use sqlx::migrate::{Migrate, MigrateError, Migrator};

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

/// The key the former psql setup script locked with, so that it and the adoption take turns.
const SETUP_LOCK: i64 = 18267501;

pub(crate) async fn run(db: &PgPool) -> Result<(), MigrateError> {
    adopt(db).await?;
    MIGRATOR.run(db).await
}

/// A database the former psql setup script made has Timu's tables but no record of its
/// migrations: those it has are recorded once, without running them again.
async fn adopt(db: &PgPool) -> Result<(), MigrateError> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(SETUP_LOCK).execute(&mut *tx).await?;
    let (recorded, made): (bool, bool) =
        sqlx::query_as("SELECT to_regclass('_sqlx_migrations') IS NOT NULL, to_regclass('conversation') IS NOT NULL")
            .fetch_one(&mut *tx)
            .await?;
    if recorded || !made {
        return Ok(());
    }
    tx.ensure_migrations_table().await?;
    for migration in MIGRATOR.iter() {
        let Some(check) = PRESENT.iter().find(|(version, _)| *version == migration.version).map(|(_, check)| check)
        else {
            break;
        };
        let present: bool = sqlx::query_scalar(check).fetch_one(&mut *tx).await?;
        if !present {
            break;
        }
        sqlx::query(
            "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
             VALUES ($1, $2, TRUE, $3, -1)",
        )
        .bind(migration.version)
        .bind(&*migration.description)
        .bind(&*migration.checksum)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// How the former setup script told that a migration had run: what it leaves in the schema.
const PRESENT: [(i64, &str); 10] = [
    (1, "SELECT to_regclass('conversation') IS NOT NULL"),
    (
        2,
        "SELECT EXISTS (SELECT FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'conversation' AND column_name = 'visibility')",
    ),
    (3, "SELECT to_regclass('notification') IS NOT NULL"),
    (4, "SELECT to_regclass('reaction') IS NOT NULL"),
    (5, "SELECT to_regclass('attachment') IS NOT NULL"),
    (6, "SELECT to_regclass('active_call') IS NOT NULL"),
    (7, "SELECT to_regclass('call_invitation') IS NOT NULL"),
    (
        8,
        "SELECT EXISTS (SELECT FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'message' AND column_name = 'reply_to_id')",
    ),
    (
        9,
        "SELECT NOT EXISTS (SELECT FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
         WHERE t.tgname = 'conversation_member_starts_read' AND c.relnamespace = current_schema()::regnamespace)",
    ),
    (
        10,
        "SELECT EXISTS (SELECT FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'call_invitation' AND column_name = 'expires_at'
           AND column_default IS NULL)",
    ),
];

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use sqlx::postgres::PgConnectOptions;

    use super::*;

    /// A schema of its own in the test database, so that it runs beside the API test.
    async fn schema(name: &str) -> PgPool {
        let url = std::env::var("TIMU_TEST_DATABASE_URL").unwrap();
        let admin = PgPool::connect(&url).await.unwrap();
        sqlx::raw_sql(&format!("DROP SCHEMA IF EXISTS {name} CASCADE; CREATE SCHEMA {name};"))
            .execute(&admin)
            .await
            .unwrap();
        let options = PgConnectOptions::from_str(&url).unwrap().options([("search_path", name)]);
        PgPool::connect_with(options).await.unwrap()
    }

    async fn recorded(db: &PgPool) -> Vec<i64> {
        sqlx::query_scalar("SELECT version FROM _sqlx_migrations WHERE success ORDER BY version")
            .fetch_all(db)
            .await
            .unwrap()
    }

    #[tokio::test]
    #[ignore = "requires a disposable TIMU_TEST_DATABASE_URL"]
    async fn a_database_made_by_the_former_script_is_taken_over_without_running_anything_again() {
        let all: Vec<i64> = MIGRATOR.iter().map(|m| m.version).collect();
        assert_eq!(PRESENT.map(|(version, _)| version), all[..10], "the former script knew these, in this order");
        for done in [8, 10] {
            let db = schema(&format!("adopt_{done}")).await;
            // What the former script left: the first migrations, run as plain SQL.
            for migration in MIGRATOR.iter().take(done) {
                sqlx::raw_sql(&migration.sql).execute(&db).await.unwrap();
            }
            sqlx::query("INSERT INTO conversation (kind) VALUES ('direct')").execute(&db).await.unwrap();
            // The device table the former script also made, and a table of another branch pointing to it.
            sqlx::raw_sql(
                "CREATE TABLE device (subject text, id uuid, PRIMARY KEY (subject, id));
                 CREATE TABLE one_time_key (subject text, device_id uuid, FOREIGN KEY (subject, device_id) REFERENCES device);",
            )
            .execute(&db)
            .await
            .unwrap();
            run(&db).await.unwrap();
            assert_eq!(recorded(&db).await, all);
            let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM conversation").fetch_one(&db).await.unwrap();
            assert_eq!(kept, 1, "nothing ran again");
            let triggers: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                 WHERE NOT t.tgisinternal AND c.relnamespace = current_schema()::regnamespace",
            )
            .fetch_one(&db)
            .await
            .unwrap();
            assert_eq!(triggers, 0);
            let device: Option<String> =
                sqlx::query_scalar("SELECT to_regclass('device')::text").fetch_one(&db).await.unwrap();
            assert_eq!(device, None);
        }
        // A new database gets everything, and a second start has nothing to do.
        let db = schema("adopt_new").await;
        run(&db).await.unwrap();
        run(&db).await.unwrap();
        assert_eq!(recorded(&db).await, all);
    }
}
