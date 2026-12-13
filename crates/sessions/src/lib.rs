//! Signing in through Amana's backend (a backend for frontend): the identity provider's tokens
//! stay here, every app holds an opaque session token it sends as a bearer token.

pub mod provider;
pub mod routes;
pub mod rules;
pub mod seal;
pub mod service;
pub mod store;
