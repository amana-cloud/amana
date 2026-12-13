//! The look: the web client's design tokens, read from its own files, then
//! the desktop app's stylesheet built on them. One source for both apps.

/// The web client's tokens: raw values, what they mean, then per component.
const BASE: &str = include_str!("../../../client/src/styles/base.css");
const FUNCTIONAL: &str = include_str!("../../../client/src/styles/functional.css");
const COMPONENTS: &str = include_str!("../../../client/src/styles/components.css");
/// The desktop app's own stylesheet, which uses the tokens only.
const APP: &str = include_str!("../../assets/app.css");

/// The web switches to dark with `data-theme="dark"` on `<html>`, which the
/// app does not own: its root element carries the attribute instead.
const WEB_DARK: &str = r#":root[data-theme="dark"]"#;
const APP_DARK: &str = r#"[data-theme="dark"]"#;
/// And the web declares its tokens on `<html>`. They are declared on the
/// app's root element again, where the dark rules are: a token built on
/// others (a button's colour on the accent) is computed where it is declared,
/// with the values there, then inherited as it is. `<html>` keeps them, for
/// the rules on the document itself.
const WEB_ROOT: &str = ":root {";
const APP_ROOT: &str = ":root, [data-theme] {";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Theme {
    #[default]
    Light,
    Dark,
}

impl Theme {
    /// The value of the root element's `data-theme`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }

    pub fn other(self) -> Self {
        match self {
            Self::Light => Self::Dark,
            Self::Dark => Self::Light,
        }
    }
}

/// Every rule the app needs, tokens first.
pub fn stylesheet() -> String {
    [BASE, FUNCTIONAL, COMPONENTS]
        .map(|tokens| tokens.replace(WEB_DARK, APP_DARK).replace(WEB_ROOT, APP_ROOT))
        .join("\n")
        + "\n"
        + APP
}

#[cfg(test)]
mod tests {
    use super::{APP, APP_DARK, COMPONENTS, FUNCTIONAL, WEB_DARK, stylesheet};

    #[test]
    fn declares_every_token_where_the_theme_is() {
        // Declared on :root alone, a token built on others keeps the light values.
        let css = stylesheet();
        assert_eq!(css.matches(":root {").count(), 0, "a rule on :root alone");
        assert!(css.matches(":root, [data-theme] {").count() >= 4);
    }

    #[test]
    fn moves_every_dark_rule_to_the_app_s_root() {
        let css = stylesheet();
        assert!(!css.contains(WEB_DARK));
        let web_rules = FUNCTIONAL.matches(WEB_DARK).count() + COMPONENTS.matches(WEB_DARK).count();
        assert!(web_rules > 0, "the web's token files have dark rules");
        // Besides the app's own dark rules.
        assert_eq!(css.matches(APP_DARK).count(), web_rules + APP.matches(APP_DARK).count());
    }

    #[test]
    fn takes_plain_css_from_the_web() {
        // The token files must stay plain CSS: Tailwind's directives live
        // in global.css, which the desktop app does not read.
        let css = stylesheet();
        for directive in ["@apply", "@theme", "@import", "@custom-variant", "@layer"] {
            assert!(!css.contains(directive), "{directive} in the stylesheet");
        }
        assert!(css.contains("--bgColor-default"));
        assert!(css.contains("--sidebar-bgColor"));
    }

    #[test]
    fn uses_only_tokens_that_exist() {
        // CSS drops a declaration whose variable is not defined, silently.
        let css = stylesheet();
        let used = APP.split("var(--").skip(1).map(|rest| rest.split([')', ',', ' ']).next().unwrap_or_default());
        for token in used {
            assert!(css.contains(&format!("--{token}:")), "--{token} is not defined");
        }
    }
}
