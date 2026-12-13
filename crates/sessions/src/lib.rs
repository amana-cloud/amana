//! Signing in through Amana's backend (a backend for frontend): the identity provider's tokens
//! stay here, the web app holds a session cookie and the native apps an opaque session token.

pub mod provider;
pub mod routes;
pub mod rules;
pub mod seal;
pub mod service;
pub mod store;
