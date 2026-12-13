//! The server the person last signed in to, kept between launches so that
//! the app opens on it. Not a secret: a file in the system's configuration
//! folder, unlike the session, which the system's secret store keeps.

use std::fs;
use std::path::PathBuf;

/// Where the last server is kept.
#[derive(Clone, Debug)]
pub struct LastServer {
    path: PathBuf,
}

impl LastServer {
    /// In the system's configuration folder, under Amana's; none when the
    /// system has no such folder.
    pub fn in_config_dir() -> Option<Self> {
        Some(Self::at(dirs::config_dir()?.join("Amana").join("server")))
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

#[cfg(test)]
mod tests {
    use super::LastServer;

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
