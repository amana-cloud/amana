//! The identity provider as the rest of Amana sees it: the people and groups of the organization,
//! and the claims the web app's tokens must carry. issuerd implements it (issuerd.rs); another
//! provider, such as Keycloak, would implement the same trait and leave the rest unchanged.

use crate::http::Result;

/// A person of the organization, as Amana needs them.
#[derive(Debug, Clone)]
pub struct DirectoryUser {
    /// Stable id, also the `sub` of the user's tokens.
    pub id: String,
    pub username: String,
    pub first_name: Option<String>,
    pub last_name: Option<String>,
    pub enabled: bool,
    /// Groups the user is a direct member of.
    pub group_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct DirectoryGroup {
    pub id: String,
    pub name: String,
}

pub struct Directory {
    pub users: Vec<DirectoryUser>,
    pub groups: Vec<DirectoryGroup>,
}

pub trait DirectoryProvider: Send {
    /// Every user and group of the organization.
    fn directory(&mut self) -> Result<Directory>;

    /// Makes the tokens issued to `client_id` carry the realm roles (`realm_access.roles`) and the
    /// user's groups by name (`groups`). Returns what it added, nothing when all was there.
    fn ensure_token_claims(&mut self, client_id: &str) -> Result<Vec<String>>;
}
