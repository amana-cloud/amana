//! What the app knows and does, without any interface: the Amana server it
//! talks to, the session, and its APIs. Nothing here depends on how it is
//! shown; calls block, and the app makes them off its interface's thread.

pub mod auth;
pub mod device;
pub mod emoji;
pub mod events;
pub mod http;
pub mod identity;
pub mod instance;
pub mod markup;
pub mod notifications;
pub mod sealing;
pub mod server;
pub mod session;
pub mod timu;
pub mod voice;
