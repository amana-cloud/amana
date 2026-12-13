//! The app's words, in each language it speaks: English and French, as the
//! web and mobile apps. The system's language chooses, English otherwise.

/// A language the app speaks.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Lang {
    #[default]
    En,
    Fr,
}

impl Lang {
    /// The language of a locale such as `fr-FR`, `fr_CA.UTF-8` or `en`:
    /// French for French, English for any other.
    pub fn of_locale(locale: &str) -> Self {
        let primary = locale.split(['-', '_', '.', '@']).next().unwrap_or_default();
        if primary.eq_ignore_ascii_case("fr") { Self::Fr } else { Self::En }
    }

    /// The system's language, as the person set it.
    pub fn system() -> Self {
        sys_locale::get_locale().map_or_else(Self::default, |locale| Self::of_locale(&locale))
    }

    /// The language named on the command line: `en` or `fr`.
    pub fn named(name: &str) -> Option<Self> {
        match name {
            "en" => Some(Self::En),
            "fr" => Some(Self::Fr),
            _ => None,
        }
    }

    pub fn texts(self) -> &'static Texts {
        match self {
            Self::En => &EN,
            Self::Fr => &FR,
        }
    }
}

/// Every text the app shows, in one language.
pub struct Texts {
    /// The rail of the apps, as assistive technologies name it.
    pub applications: &'static str,
    pub timu: &'static str,
    /// The theme button, by what it switches to.
    pub dark_theme: &'static str,
    pub light_theme: &'static str,
}

static EN: Texts =
    Texts { applications: "Applications", timu: "Timu", dark_theme: "Dark theme", light_theme: "Light theme" };

static FR: Texts =
    Texts { applications: "Applications", timu: "Timu", dark_theme: "Thème sombre", light_theme: "Thème clair" };

#[cfg(test)]
mod tests {
    use super::Lang;

    #[test]
    fn speaks_french_to_french_locales_and_english_to_the_others() {
        for locale in ["fr", "fr-FR", "fr_CA.UTF-8", "FR-be", "fr@euro"] {
            assert_eq!(Lang::of_locale(locale), Lang::Fr, "{locale}");
        }
        for locale in ["en-US", "de-DE", "", "C", "POSIX", "frr"] {
            assert_eq!(Lang::of_locale(locale), Lang::En, "{locale}");
        }
    }

    #[test]
    fn takes_a_language_by_name() {
        assert_eq!(Lang::named("fr"), Some(Lang::Fr));
        assert_eq!(Lang::named("en"), Some(Lang::En));
        assert_eq!(Lang::named("de"), None);
    }
}
