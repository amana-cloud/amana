//! Unicode's emojis, named in the app's language, as the web client's picker
//! offers them (emojibase-data, `script/emoji.py`), and those the person
//! picked last, kept between launches.

use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;

use serde::Deserialize;

use super::timu::fold;

/// An emoji: itself, its name, and the words it is found by.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Emoji(pub String, pub String, pub Vec<String>);

impl Emoji {
    pub fn unicode(&self) -> &str {
        &self.0
    }

    pub fn label(&self) -> &str {
        &self.1
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct Group {
    pub name: String,
    pub emojis: Vec<Emoji>,
}

#[derive(Deserialize)]
struct Data {
    groups: Vec<Group>,
}

/// The language the emojis are named in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    English,
    French,
}

/// Every emoji, by group, named in `language`; read once.
pub fn groups(language: Language) -> &'static [Group] {
    static ENGLISH: OnceLock<Vec<Group>> = OnceLock::new();
    static FRENCH: OnceLock<Vec<Group>> = OnceLock::new();
    let (cell, json) = match language {
        Language::English => (&ENGLISH, include_str!("../../assets/emoji/en.json")),
        Language::French => (&FRENCH, include_str!("../../assets/emoji/fr.json")),
    };
    cell.get_or_init(|| serde_json::from_str::<Data>(json).expect("the emoji data is valid").groups)
}

/// The emojis whose name holds `query`, or one of whose words starts with
/// it, case and accents ignored.
pub fn find(language: Language, query: &str) -> Vec<&'static Emoji> {
    let words = fold(query.trim());
    if words.is_empty() {
        return vec![];
    }
    groups(language)
        .iter()
        .flat_map(|group| &group.emojis)
        .filter(|emoji| fold(emoji.label()).contains(&words) || emoji.2.iter().any(|tag| fold(tag).starts_with(&words)))
        .collect()
}

/// The name of `unicode` in `language`, itself when it has none.
pub fn label(language: Language, unicode: &str) -> String {
    groups(language)
        .iter()
        .flat_map(|group| &group.emojis)
        .find(|emoji| emoji.unicode() == unicode)
        .map_or_else(|| unicode.to_owned(), |emoji| emoji.label().to_owned())
}

/// How many emojis are kept as picked last.
const RECENT: usize = 24;

/// The emojis the person picked last, most recent first, kept in the
/// system's configuration folder; none kept when there is no such folder.
#[derive(Clone, Debug)]
pub struct Recent {
    path: Option<PathBuf>,
}

impl Recent {
    pub fn in_config_dir() -> Self {
        Self { path: dirs::config_dir().map(|dir| dir.join("Amana").join("recent-emoji")) }
    }

    pub fn at(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    /// Kept nowhere, as in tests.
    pub fn nowhere() -> Self {
        Self { path: None }
    }

    pub fn get(&self) -> Vec<String> {
        let Some(path) = &self.path else { return vec![] };
        let kept = fs::read_to_string(path).unwrap_or_default();
        kept.lines().filter(|line| !line.is_empty()).take(RECENT).map(str::to_owned).collect()
    }

    /// Puts `emoji` first.
    pub fn remember(&self, emoji: &str) {
        let Some(path) = &self.path else { return };
        let mut all = vec![emoji.to_owned()];
        all.extend(self.get().into_iter().filter(|kept| kept != emoji));
        all.truncate(RECENT);
        let written =
            path.parent().map_or(Ok(()), fs::create_dir_all).and_then(|()| fs::write(path, all.join("\n") + "\n"));
        if let Err(error) = written {
            // Nothing is remembered, nothing else changes.
            log::warn!("could not keep the recent emojis in {}: {error}", path.display());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Language, Recent, find, groups, label};

    #[test]
    fn offers_every_emoji_by_group_without_the_skin_tones() {
        let french = groups(Language::French);
        assert_eq!(french.len(), 9);
        assert_eq!(french[0].name, "smileys et émotion");
        assert_eq!(french[0].emojis[0].unicode(), "😀");
        assert_eq!(groups(Language::English)[0].name, "smileys & emotion");
        assert!(french.iter().all(|group| !group.emojis.iter().any(|emoji| emoji.unicode() == "🏻")));
    }

    #[test]
    fn finds_an_emoji_by_its_name_or_its_words_in_the_language() {
        let found: Vec<&str> = find(Language::French, "Fusée").iter().map(|emoji| emoji.unicode()).collect();
        assert!(found.contains(&"🚀"), "{found:?}");
        assert!(find(Language::English, "rocket").iter().any(|emoji| emoji.unicode() == "🚀"));
        assert!(find(Language::French, "  ").is_empty());
        assert_eq!(label(Language::French, "🚀"), "fusée");
        assert_eq!(label(Language::French, ":shipit:"), ":shipit:");
    }

    #[test]
    fn keeps_the_emojis_picked_last_most_recent_first() {
        let folder = std::env::temp_dir().join(format!("amana-recent-emoji-{}", std::process::id()));
        let recent = Recent::at(folder.join("nested").join("recent-emoji"));
        assert!(recent.get().is_empty());
        for emoji in ["🚀", "👍", "🚀"] {
            recent.remember(emoji);
        }
        assert_eq!(recent.get(), ["🚀", "👍"]);
        for n in 0..30 {
            recent.remember(&format!(":e{n}:"));
        }
        assert_eq!(recent.get().len(), 24);
        assert_eq!(recent.get()[0], ":e29:");
        assert!(Recent::nowhere().get().is_empty());
        let _ = std::fs::remove_dir_all(folder);
    }
}
