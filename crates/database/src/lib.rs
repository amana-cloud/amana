//! Amana's own database, shared by the parts of the sync service that keep something: the account
//! devices, and the sign-in sessions. Its tables have one history of migrations, whichever part
//! they belong to, so that sqlx brings them up to date in one go.

pub use sqlx::PgPool;

/// How long a request waits for a connection: a database that does not answer fails it soon.
const ACQUIRE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// The connections to the database, made as they are needed.
pub fn pool(url: &str) -> Result<PgPool, sqlx::Error> {
    sqlx::postgres::PgPoolOptions::new().acquire_timeout(ACQUIRE_TIMEOUT).connect_lazy(url)
}

/// Brings the tables up to date: each migration once, in order, whatever ran before.
pub async fn migrate(db: &PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    sqlx::migrate!("./migrations").run(db).await
}
