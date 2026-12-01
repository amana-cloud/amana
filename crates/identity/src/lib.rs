//! Amana's identity provider, for every service of Amana that needs it: who the people and groups
//! are (`directory`, implemented for issuerd and Keycloak), checking the tokens people sign in with
//! (`auth`), and the settings naming both (`config`).

pub mod auth;
pub mod config;
pub mod directory;
pub mod http;
pub mod issuerd;
pub mod keycloak;
