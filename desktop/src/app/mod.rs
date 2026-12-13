//! The app: Timu, the chat, for now the only one.

mod icons;

use amana_desktop::ui::theme::{self, Theme};
use dioxus::prelude::*;

use icons::{Icon, Svg};

/// How the app opens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Start {
    pub theme: Theme,
}

/// The root component; it opens as the `Start` in its context says.
pub fn root() -> Element {
    let start = try_consume_context::<Start>().unwrap_or_default();
    let mut theme = use_signal(|| start.theme);
    let css = use_hook(theme::stylesheet);

    rsx! {
        style { {css} }
        div { class: "app", "data-theme": theme().name(),
            nav { class: "rail", "aria-label": "Applications",
                button {
                    class: "rail-button",
                    "data-app": "timu",
                    title: "Timu",
                    "aria-label": "Timu",
                    "aria-current": "page",
                    Svg { icon: Icon::MessagesSquare }
                }
                div { class: "rail-spacer" }
                button {
                    class: "rail-button",
                    "data-action": "theme",
                    title: theme_label(theme()),
                    "aria-label": theme_label(theme()),
                    onclick: move |_| theme.set(theme().other()),
                    Svg { icon: if theme() == Theme::Dark { Icon::Sun } else { Icon::Moon } }
                }
            }
            aside { class: "sidebar",
                h2 { class: "sidebar-title", "Timu" }
            }
            main { class: "content",
                header { class: "content-header",
                    h1 { class: "content-title", "Timu" }
                }
                div { class: "content-body" }
            }
        }
    }
}

/// What the theme button does: switch to the other theme.
fn theme_label(theme: Theme) -> &'static str {
    match theme {
        Theme::Light => "Thème sombre",
        Theme::Dark => "Thème clair",
    }
}

#[cfg(test)]
mod tests {
    use amana_desktop::ui::fonts;
    use amana_desktop::ui::headless::Headless;
    use dioxus::prelude::VirtualDom;

    use super::root;

    fn open() -> Headless {
        Headless::new(VirtualDom::new(root), 1200, 800, 1.0, fonts::shipped_only())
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
