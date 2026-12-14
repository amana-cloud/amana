//! The system's notifications, and the window they bring back: what tells
//! the person of a message while they look elsewhere. Tests replace it.

use std::sync::Arc;

use dioxus_native::winit::window::Window;

/// What shows notifications, and knows whether the person looks at the app.
pub trait Notifier: Send + Sync + 'static {
    /// The app's window is in front, where the person sees what comes.
    fn in_front(&self) -> bool;
    /// Shows a notification; `on_click` runs, on a thread of its own, if
    /// the person opens it.
    fn show(&self, title: &str, body: &str, open: &str, on_click: Box<dyn FnOnce() + Send>);
    /// Brings the app's window in front.
    fn raise(&self);
}

/// The system's notifications, for the app's window.
pub struct SystemNotifier {
    /// None without a window, as when the app is drawn for a capture.
    window: Option<Arc<dyn Window>>,
}

impl SystemNotifier {
    pub fn new(window: Option<Arc<dyn Window>>) -> Self {
        Self { window }
    }
}

impl Notifier for SystemNotifier {
    fn in_front(&self) -> bool {
        self.window.as_ref().is_some_and(|window| window.has_focus())
    }

    fn show(&self, title: &str, body: &str, open: &str, on_click: Box<dyn FnOnce() + Send>) {
        let mut notification = notify_rust::Notification::new();
        notification.appname("Amana").summary(title).body(&shown_body(body)).action("default", open);
        // Off the interface's thread: the notification server may be slow,
        // and waiting for a click lasts as long as the notification.
        std::thread::spawn(move || {
            #[cfg(all(unix, not(target_os = "macos")))]
            match notification.show() {
                Ok(handle) => handle.wait_for_action(|action| {
                    if action == "default" {
                        on_click();
                    }
                }),
                Err(error) => log::warn!("showing a notification: {error}"),
            }
            // Elsewhere, the system brings the app in front when its
            // notification is clicked.
            #[cfg(not(all(unix, not(target_os = "macos"))))]
            {
                drop(on_click);
                if let Err(error) = notification.show() {
                    log::warn!("showing a notification: {error}");
                }
            }
        });
    }

    fn raise(&self) {
        if let Some(window) = &self.window {
            window.set_minimized(false);
            window.focus_window();
        }
    }
}

/// A notification's text as the system shows it: on Linux, notification
/// servers read markup in it, so what the message says is escaped.
fn shown_body(body: &str) -> String {
    if cfg!(all(unix, not(target_os = "macos"))) {
        body.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    } else {
        body.to_owned()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(all(unix, not(target_os = "macos")))]
    fn shows_a_message_s_markup_as_written() {
        assert_eq!(super::shown_body("<b>1 & 2</b>"), "&lt;b&gt;1 &amp; 2&lt;/b&gt;");
    }
}
