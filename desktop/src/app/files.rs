//! Choosing files on the person's computer: the system's file picker, which
//! tests replace.

use std::path::PathBuf;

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
