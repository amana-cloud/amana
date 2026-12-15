//! What the app knows and does, without any interface: the Amana server it
//! talks to, the session, and its APIs. Nothing here depends on how it is
//! shown; calls block, and the app makes them off its interface's thread.

pub mod auth;
pub mod emoji;
pub mod events;
pub mod instance;
pub mod markup;
pub mod notifications;
pub mod server;
pub mod session;
pub mod timu;
pub mod voice;

// End-to-end encryption, shared with the mobile app (crates/client-crypto), with the HTTP client the
// rest of the app talks to the server with.
pub use amana_client_crypto::{device, http, identity, sealing};
