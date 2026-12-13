//! The app: Timu, the chat, for now the only one.

pub mod i18n;
mod icons;

use amana_desktop::ui::theme::{self, Theme};
use dioxus::prelude::*;

use i18n::{Lang, Texts};
use icons::{Icon, Svg};

/// How the app opens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Start {
    pub theme: Theme,
    pub lang: Lang,
}

/// The root component; it opens as the `Start` in its context says.
pub fn root() -> Element {
    let start = try_consume_context::<Start>().unwrap_or_default();
    // The screens below take the language from here.
    let lang = use_context_provider(|| start.lang);
    let t = lang.texts();
    let mut theme = use_signal(|| start.theme);
    let css = use_hook(theme::stylesheet);

    rsx! {
        style { {css} }
        div { class: "app", "data-theme": theme().name(), lang: lang_tag(lang),
            nav { class: "rail", "aria-label": t.applications,
                button {
                    class: "rail-button",
                    "data-app": "timu",
                    title: t.timu,
                    "aria-label": t.timu,
                    "aria-current": "page",
                    Svg { icon: Icon::MessagesSquare }
                }
                div { class: "rail-spacer" }
                button {
                    class: "rail-button",
                    "data-action": "theme",
                    title: theme_label(t, theme()),
                    "aria-label": theme_label(t, theme()),
                    onclick: move |_| theme.set(theme().other()),
                    Svg { icon: if theme() == Theme::Dark { Icon::Sun } else { Icon::Moon } }
                }
            }
            aside { class: "sidebar",
                h2 { class: "sidebar-title", {t.timu} }
            }
            main { class: "content",
                header { class: "content-header",
                    h1 { class: "content-title", {t.timu} }
                }
                div { class: "content-body" }
            }
        }
    }
}

/// What the theme button does: switch to the other theme.
fn theme_label(t: &Texts, theme: Theme) -> &'static str {
    match theme {
        Theme::Light => t.dark_theme,
        Theme::Dark => t.light_theme,
    }
}

/// The language's tag, for the `lang` attribute.
fn lang_tag(lang: Lang) -> &'static str {
    match lang {
        Lang::En => "en",
        Lang::Fr => "fr",
    }
}

#[cfg(test)]
mod tests {
    use amana_desktop::ui::fonts;
    use amana_desktop::ui::headless::Headless;
    use dioxus::prelude::VirtualDom;

    use super::i18n::Lang;
    use super::{Start, root};

    fn open_in(lang: Lang) -> Headless {
        let vdom = VirtualDom::new(root).with_root_context(Start { lang, ..Start::default() });
        Headless::new(vdom, 1200, 800, 1.0, fonts::shipped_only())
    }

    fn open() -> Headless {
        open_in(Lang::Fr)
    }

    #[test]
    fn opens_on_timu() {
        let app = open();
        assert_eq!(app.count(".rail [data-app]"), 1);
        assert_eq!(app.attr(r#"[data-app="timu"]"#, "aria-current").unwrap().as_deref(), Some("page"));
        assert_eq!(app.attr(r#"[data-app="timu"]"#, "aria-label").unwrap().as_deref(), Some("Timu"));
        assert_eq!(app.text(".content-title").unwrap(), "Timu");
    }

    #[test]
    fn switches_theme_and_back() {
        let mut app = open();
        assert_eq!(app.attr(".app", "data-theme").unwrap().as_deref(), Some("light"));
        app.click(r#"[data-action="theme"]"#).unwrap();
        assert_eq!(app.attr(".app", "data-theme").unwrap().as_deref(), Some("dark"));
        assert_eq!(app.attr(r#"[data-action="theme"]"#, "aria-label").unwrap().as_deref(), Some("Thème clair"));
        app.click(r#"[data-action="theme"]"#).unwrap();
        assert_eq!(app.attr(".app", "data-theme").unwrap().as_deref(), Some("light"));
    }

    #[test]
    fn speaks_the_language_it_opens_in() {
        let english = open_in(Lang::En);
        assert_eq!(english.attr(".app", "lang").unwrap().as_deref(), Some("en"));
        assert_eq!(english.attr(r#"[data-action="theme"]"#, "aria-label").unwrap().as_deref(), Some("Dark theme"));
        let french = open_in(Lang::Fr);
        assert_eq!(french.attr(".app", "lang").unwrap().as_deref(), Some("fr"));
        assert_eq!(french.attr(r#"[data-action="theme"]"#, "aria-label").unwrap().as_deref(), Some("Thème sombre"));
    }

    #[test]
    fn lays_out_rail_sidebar_and_content_side_by_side() {
        let app = open();
        let (rail_x, _, rail_width, rail_height) = app.rect(".rail").unwrap();
        let (sidebar_x, _, sidebar_width, _) = app.rect(".sidebar").unwrap();
        let (content_x, content_y, content_width, content_height) = app.rect(".content").unwrap();
        assert_eq!((rail_x, rail_width, rail_height), (0.0, 56.0, 800.0));
        assert_eq!((sidebar_x, sidebar_width), (56.0, 248.0));
        // The content fills the rest, inside its 8 px margin.
        assert_eq!((content_x, content_y), (56.0 + 248.0 + 8.0, 8.0));
        assert_eq!((content_width, content_height), (1200.0 - content_x - 8.0, 800.0 - 16.0));
    }
}
