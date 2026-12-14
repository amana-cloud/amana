//! A dialog over the window, as the web client's: its title, a button to
//! close it, and what it holds; a click beside it closes it too.

use dioxus::prelude::*;

use super::i18n::Lang;
use super::icons::{Icon, Svg};

#[component]
pub fn Dialog(
    title: String,
    /// Names the dialog for tests and styles, besides `dialog`.
    class: String,
    on_close: EventHandler<()>,
    children: Element,
) -> Element {
    let t = use_context::<Lang>().texts();
    rsx! {
        div { class: "dialog-overlay", onclick: move |_| on_close.call(()),
            div {
                class: "dialog {class}",
                role: "dialog",
                "aria-label": "{title}",
                // A click in it stays in it.
                onclick: |event: MouseEvent| event.stop_propagation(),
                header { class: "dialog-header",
                    h2 { {title.clone()} }
                    button {
                        class: "icon-action",
                        "data-action": "close-dialog",
                        title: t.close,
                        "aria-label": t.close,
                        onclick: move |_| on_close.call(()),
                        Svg { icon: Icon::X }
                    }
                }
                {children}
            }
        }
    }
}
