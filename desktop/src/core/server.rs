//! The server the person last signed in to, kept between launches so that
//! the app opens on it. Not a secret: a file in the system's configuration
//! folder, unlike the session, which the system's secret store keeps.

use std::fs;
use std::path::PathBuf;

/// The app's folder in the system's configuration folder: `amana` on Linux,
/// as its folders are named there, `Amana` on macOS and Windows, as theirs
/// are. None when the system has no such folder.
pub fn config_dir() -> Option<PathBuf> {
    let name = if cfg!(target_os = "linux") { "amana" } else { "Amana" };
    Some(dirs::config_dir()?.join(name))
}

#[cfg(test)]
#[test]
fn names_the_app_s_folder_as_the_system_does() {
    let name = config_dir().and_then(|dir| dir.file_name().map(|name| name.to_string_lossy().into_owned()));
    assert_eq!(name.as_deref(), Some(if cfg!(target_os = "linux") { "amana" } else { "Amana" }));
}

/// Where the last server is kept.
#[derive(Clone, Debug)]
pub struct LastServer {
    path: PathBuf,
}

impl LastServer {
    /// In the app's configuration folder; none when the system has none.
    pub fn in_config_dir() -> Option<Self> {
        Some(Self::at(config_dir()?.join("server")))
    }

    pub fn at(path: PathBuf) -> Self {
        Self { path }
    }

    /// The server's origin, as kept.
    pub fn get(&self) -> Option<String> {
        let origin = fs::read_to_string(&self.path).ok()?;
        let origin = origin.trim();
        (!origin.is_empty()).then(|| origin.to_owned())
    }

    pub fn set(&self, origin: &str) {
        let written = self
            .path
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| fs::write(&self.path, format!("{origin}\n")));
        if let Err(error) = written {
            // The app still works; it only asks for the server again next launch.
            log::warn!("could not keep the server in {}: {error}", self.path.display());
        }
    }
}

/// The servers the person signed in to, in the order they added them, kept
/// between launches as the last one is: their sessions are in the system's
/// secret store, by server.
#[derive(Clone, Debug)]
pub struct Servers {
    path: PathBuf,
}

impl Servers {
    pub fn in_config_dir() -> Option<Self> {
        Some(Self::at(config_dir()?.join("servers")))
    }

    pub fn at(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn all(&self) -> Vec<String> {
        let kept = fs::read_to_string(&self.path).unwrap_or_default();
        let mut all: Vec<String> = Vec::new();
        for origin in kept.lines().map(str::trim).filter(|line| !line.is_empty()) {
            if !all.iter().any(|it| it == origin) {
                all.push(origin.to_owned());
            }
        }
        all
    }

    /// Adds `origin` after the others, once.
    pub fn add(&self, origin: &str) {
        let mut all = self.all();
        if !all.iter().any(|it| it == origin) {
            all.push(origin.to_owned());
            self.write(&all);
        }
    }

    pub fn remove(&self, origin: &str) {
        let mut all = self.all();
        all.retain(|it| it != origin);
        self.write(&all);
    }

    /// Puts `now` where `before` was: the server moved to its public address.
    pub fn replace(&self, before: &str, now: &str) {
        let all: Vec<String> =
            self.all().into_iter().map(|it| if it == before { now.to_owned() } else { it }).collect();
        self.write(&all);
    }

    fn write(&self, all: &[String]) {
        let text: String = all.iter().map(|origin| format!("{origin}\n")).collect();
        let written = self.path.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::write(&self.path, text));
        if let Err(error) = written {
            log::warn!("could not keep the servers in {}: {error}", self.path.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{LastServer, Servers};

    #[test]
    fn keeps_the_servers_in_the_order_they_were_added() {
        let folder = std::env::temp_dir().join(format!("amana-servers-{}", std::process::id()));
        let servers = Servers::at(folder.join("nested").join("servers"));
        assert!(servers.all().is_empty());
        servers.add("https://a.example.org");
        servers.add("https://b.example.org");
        servers.add("https://a.example.org");
        assert_eq!(servers.all(), ["https://a.example.org", "https://b.example.org"]);
        servers.replace("https://a.example.org", "https://amana.example.org");
        assert_eq!(
            Servers::at(folder.join("nested").join("servers")).all(),
            ["https://amana.example.org", "https://b.example.org"]
        );
        servers.remove("https://amana.example.org");
        assert_eq!(servers.all(), ["https://b.example.org"]);
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn keeps_the_server_between_launches() {
        let folder = std::env::temp_dir().join(format!("amana-last-server-{}", std::process::id()));
        let kept = LastServer::at(folder.join("nested").join("server"));
        assert_eq!(kept.get(), None);
        kept.set("https://amana.example.org");
        assert_eq!(
            LastServer::at(folder.join("nested").join("server")).get().as_deref(),
            Some("https://amana.example.org")
        );
        let _ = std::fs::remove_dir_all(folder);
    }
}
