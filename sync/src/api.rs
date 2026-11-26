//! Amana's backend API, for the web app. Admin routes check the person's access token and the admin
//! role, then act with this service's own rights on the identity provider: a person's token never
//! reaches the provider's admin API. Mail is not served here: the web app reads it from the mail
//! server itself, so this service never sees a message.
//!
//!   GET /api/health            no token needed
//!   GET /api/admin/directory   the organization's people and groups (admin role)

use std::io::Read;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tiny_http::{Header, Method, Request, Response, Server};

use crate::auth::{Rejection, Verifier};
use crate::config::ApiConfig;
use crate::directory::{Directory, DirectoryProvider};
use crate::http::Result;
use crate::plan::mailbox_name;

pub struct Api {
    verifier: Verifier,
    directory: Box<dyn DirectoryProvider>,
    /// Realm role that administers the organization.
    admin_role: String,
    /// Mail domain: a group's shared mailbox is `name@domain`.
    domain: String,
}

impl Api {
    pub fn new(config: &ApiConfig, verifier: Verifier, directory: Box<dyn DirectoryProvider>, domain: String) -> Self {
        Self { verifier, directory, admin_role: config.admin_role.clone(), domain }
    }

    /// Serves in the background, one request at a time.
    pub fn listen(mut self, listen: &str) -> Result<()> {
        let server = Server::http(listen).map_err(|e| format!("API on {listen}: {e}"))?;
        println!("sync: API on http://{listen}");
        thread::spawn(move || {
            for request in server.incoming_requests() {
                self.answer(request);
            }
        });
        Ok(())
    }

    fn answer(&mut self, mut request: Request) {
        // No route takes a body: whatever came is read and dropped.
        let _ = std::io::copy(&mut request.as_reader().take(1 << 20), &mut std::io::sink());
        let authorization =
            request.headers().iter().find(|h| h.field.equiv("authorization")).map(|h| h.value.as_str().to_owned());
        let path = request.url().split('?').next().unwrap_or_default().to_owned();
        let (status, body) = self.respond(request.method(), &path, authorization.as_deref(), now());
        let mut response = Response::from_data(body.to_string()).with_status_code(status);
        for (name, value) in [("content-type", "application/json"), ("cache-control", "no-store")] {
            response.add_header(Header::from_bytes(name, value).expect("valid header"));
        }
        if status == 401 {
            response.add_header(Header::from_bytes("www-authenticate", "Bearer").expect("valid header"));
        }
        if let Err(error) = request.respond(response) {
            eprintln!("api: {error}");
        }
    }

    fn respond(&mut self, method: &Method, path: &str, authorization: Option<&str>, now: u64) -> (u16, Value) {
        match path {
            "/api/health" => only_get(method).unwrap_or_else(|| (200, json!({ "status": "ok" }))),
            "/api/admin/directory" => only_get(method).unwrap_or_else(|| {
                if let Err(denied) = self.admin(authorization, now) {
                    return denied;
                }
                match self.directory.directory() {
                    Ok(directory) => (200, listing(&directory, &self.domain)),
                    Err(error) => {
                        eprintln!("api: directory: {error}");
                        (502, json!({ "error": "the identity provider did not answer" }))
                    }
                }
            }),
            _ => (404, json!({ "error": "no such route" })),
        }
    }

    /// Lets through a valid token carrying the admin role.
    fn admin(&self, authorization: Option<&str>, now: u64) -> std::result::Result<(), (u16, Value)> {
        let token = authorization
            .and_then(|value| value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer ")))
            .ok_or((401, json!({ "error": "a bearer token is required" })))?;
        let claims = self.verifier.verify(token.trim(), now).map_err(|rejection| match rejection {
            Rejection::Invalid(reason) => (401, json!({ "error": format!("token refused: {reason}") })),
            Rejection::Unavailable(error) => {
                eprintln!("api: signing keys: {error}");
                (503, json!({ "error": "the identity provider's keys could not be read" }))
            }
        })?;
        if !claims.roles.iter().any(|role| role == &self.admin_role) {
            return Err((403, json!({ "error": format!("the {} role is required", self.admin_role) })));
        }
        Ok(())
    }
}

fn only_get(method: &Method) -> Option<(u16, Value)> {
    (*method != Method::Get).then(|| (405, json!({ "error": "only GET is allowed" })))
}

/// People and groups as the admin console shows them: sorted, groups with their address.
fn listing(directory: &Directory, domain: &str) -> Value {
    let group_name = |id: &str| directory.groups.iter().find(|g| g.id == id).map(|g| g.name.clone());
    let mut users: Vec<_> = directory.users.iter().collect();
    users.sort_by(|a, b| a.username.cmp(&b.username));
    let mut groups: Vec<_> = directory.groups.iter().collect();
    groups.sort_by(|a, b| a.name.cmp(&b.name));
    json!({
        "users": users.iter().map(|u| {
            let mut names: Vec<_> = u.group_ids.iter().filter_map(|id| group_name(id)).collect();
            names.sort();
            json!({
                "id": u.id,
                "username": u.username,
                "firstName": u.first_name,
                "lastName": u.last_name,
                "enabled": u.enabled,
                "groups": names,
            })
        }).collect::<Vec<_>>(),
        "groups": groups.iter().map(|g| json!({
            "id": g.id,
            "name": g.name,
            "address": mailbox_name(&g.name).map(|local| format!("{local}@{domain}")),
            "members": directory.users.iter().filter(|u| u.group_ids.contains(&g.id)).count(),
        })).collect::<Vec<_>>(),
    })
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::testing::Signer;
    use crate::directory::{DirectoryGroup, DirectoryUser};

    const ISSUER: &str = "http://issuerd.localhost:8080/realms/amana";
    const NOW: u64 = 1_795_612_489;

    struct Fake(Option<Directory>);

    impl DirectoryProvider for Fake {
        fn directory(&mut self) -> Result<Directory> {
            match &self.0 {
                Some(d) => Ok(Directory { users: d.users.clone(), groups: d.groups.clone() }),
                None => Err("down".into()),
            }
        }
        fn ensure_token_claims(&mut self, _: &str) -> Result<Vec<String>> {
            Ok(vec![])
        }
    }

    fn user(id: &str, username: &str, groups: &[&str]) -> DirectoryUser {
        DirectoryUser {
            id: id.into(),
            username: username.into(),
            first_name: None,
            last_name: None,
            enabled: true,
            group_ids: groups.iter().map(|g| (*g).into()).collect(),
        }
    }

    fn directory() -> Directory {
        Directory {
            users: vec![user("u2", "moi", &["g1"]), user("u1", "camille", &["g2", "g1"])],
            groups: vec![
                DirectoryGroup { id: "g2".into(), name: "support".into() },
                DirectoryGroup { id: "g1".into(), name: "direction".into() },
            ],
        }
    }

    fn api(signer: &Signer, directory: Option<Directory>) -> Api {
        let config = ApiConfig { listen: String::new(), admin_role: "amana-admin".into() };
        Api::new(&config, signer.verifier(ISSUER, "amana-web"), Box::new(Fake(directory)), "amana.test".into())
    }

    fn bearer(signer: &Signer, roles: &[&str]) -> String {
        let payload = json!({
            "iss": ISSUER, "aud": "amana-web", "exp": NOW + 300, "sub": "u2", "realm_access": { "roles": roles }
        });
        format!("Bearer {}", signer.token(&payload))
    }

    #[test]
    fn an_admin_reads_the_directory() {
        let signer = Signer::new();
        let (status, body) = api(&signer, Some(directory())).respond(
            &Method::Get,
            "/api/admin/directory",
            Some(&bearer(&signer, &["amana-admin"])),
            NOW,
        );
        assert_eq!(status, 200);
        assert_eq!(body["users"][0]["username"], "camille");
        assert_eq!(body["users"][0]["groups"], json!(["direction", "support"]));
        assert_eq!(
            body["groups"][0],
            json!({ "id": "g1", "name": "direction", "address": "direction@amana.test", "members": 2 })
        );
    }

    #[test]
    fn others_are_turned_away() {
        let signer = Signer::new();
        let mut api = api(&signer, Some(directory()));
        let path = "/api/admin/directory";
        let forged = bearer(&Signer::new(), &["amana-admin"]);
        assert_eq!(api.respond(&Method::Get, path, None, NOW).0, 401);
        assert_eq!(api.respond(&Method::Get, path, Some("Basic YWRtaW46eA=="), NOW).0, 401);
        assert_eq!(api.respond(&Method::Get, path, Some(&forged), NOW).0, 401);
        assert_eq!(api.respond(&Method::Get, path, Some(&bearer(&signer, &[])), NOW).0, 403);
        assert_eq!(api.respond(&Method::Post, path, Some(&bearer(&signer, &["amana-admin"])), NOW).0, 405);
    }

    #[test]
    fn a_provider_failure_is_a_bad_gateway() {
        let signer = Signer::new();
        let token = bearer(&signer, &["amana-admin"]);
        assert_eq!(api(&signer, None).respond(&Method::Get, "/api/admin/directory", Some(&token), NOW).0, 502);
    }

    #[test]
    fn health_needs_no_token_and_unknown_routes_are_not_found() {
        let signer = Signer::new();
        let mut api = api(&signer, None);
        assert_eq!(api.respond(&Method::Get, "/api/health", None, NOW), (200, json!({ "status": "ok" })));
        assert_eq!(api.respond(&Method::Get, "/api/elsewhere", None, NOW).0, 404);
    }
}
