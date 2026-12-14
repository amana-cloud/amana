//! Files on the person's computer: choosing them with the system's picker,
//! and keeping those received in the downloads folder, opened with the
//! system's app for them. Tests replace both.

use std::path::{Path, PathBuf};

/// What chooses files to attach.
pub trait Picker: Send + Sync + 'static {
    /// The files the person chose, none if they cancelled. Blocks.
    fn pick(&self, title: &str) -> Vec<PathBuf>;
}

/// The system's file picker: the XDG desktop portal on Linux, the native
/// dialog on macOS and Windows.
pub struct SystemPicker;

impl Picker for SystemPicker {
    fn pick(&self, title: &str) -> Vec<PathBuf> {
        rfd::FileDialog::new().set_title(title).pick_files().unwrap_or_default()
    }
}

/// What keeps the files the person opens, and opens them.
pub trait Opener: Send + Sync + 'static {
    /// Writes `bytes` as `name` where the person keeps what they download,
    /// beside any file of that name. Blocks.
    fn keep(&self, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf>;
    /// Opens the file with the system's app for it.
    fn open(&self, path: &Path);
}

/// The system's downloads folder, and its apps.
pub struct SystemOpener;

impl Opener for SystemOpener {
    fn keep(&self, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
        let folder =
            dirs::download_dir().or_else(dirs::home_dir).ok_or_else(|| std::io::Error::other("no downloads folder"))?;
        std::fs::create_dir_all(&folder)?;
        let path = free_name(&folder, name);
        std::fs::write(&path, bytes)?;
        Ok(path)
    }

    fn open(&self, path: &Path) {
        let opened = if cfg!(target_os = "macos") {
            std::process::Command::new("open").arg(path).spawn()
        } else if cfg!(target_os = "windows") {
            std::process::Command::new("cmd").args(["/C", "start", ""]).arg(path).spawn()
        } else {
            std::process::Command::new("xdg-open").arg(path).spawn()
        };
        if let Err(error) = opened {
            log::warn!("opening {}: {error}", path.display());
        }
    }
}

/// Where `name` goes in `folder` without taking another file's place:
/// "devis.pdf", then "devis (1).pdf", "devis (2).pdf"… A name that would
/// leave the folder keeps its last part alone.
pub fn free_name(folder: &Path, name: &str) -> PathBuf {
    let name = Path::new(name).file_name().map_or_else(|| "file".into(), |name| name.to_string_lossy().into_owned());
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem.to_owned(), format!(".{extension}")),
        _ => (name.clone(), String::new()),
    };
    let mut path = folder.join(&name);
    let mut n = 1;
    while path.exists() {
        path = folder.join(format!("{stem} ({n}){extension}"));
        n += 1;
    }
    path
}

#[cfg(test)]
mod tests {
    use super::free_name;

    #[test]
    fn keeps_a_file_beside_one_of_the_same_name() {
        let folder = std::env::temp_dir().join(format!("amana-free-name-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(free_name(&folder, "devis.pdf"), folder.join("devis.pdf"));
        std::fs::write(folder.join("devis.pdf"), b"").unwrap();
        std::fs::write(folder.join("devis (1).pdf"), b"").unwrap();
        assert_eq!(free_name(&folder, "devis.pdf"), folder.join("devis (2).pdf"));
        assert_eq!(free_name(&folder, "../../etc/passwd"), folder.join("passwd"), "stays in the folder");
        assert_eq!(free_name(&folder, ".bashrc"), folder.join(".bashrc"));
        let _ = std::fs::remove_dir_all(folder);
    }
}
