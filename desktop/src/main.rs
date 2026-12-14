//! Amana's desktop client.
//!
//! `--capture frame.png` saves a picture of the app, drawn without a window,
//! instead of opening it; `--dark` opens it in the dark theme; `--lang fr` or
//! `--lang en` in that language rather than the system's. `RUST_LOG=info`
//! tells what the app is doing.

mod app;

use std::path::PathBuf;
use std::sync::Arc;

use amana_desktop::core::emoji::Recent;
use amana_desktop::core::notifications::Seen;
use amana_desktop::ui::fonts;
use amana_desktop::ui::headless::Headless;
use amana_desktop::ui::theme::Theme;
use anyhow::{Context, Result, bail};
use dioxus::prelude::VirtualDom;
use dioxus_native::{Config, LogicalSize, WindowAttributes};

use app::i18n::Lang;
use app::{Account, Live, Offline, Start};

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();
    let (start, capture) = arguments(std::env::args().skip(1))?;
    if let Some(path) = capture {
        // A capture shows the app as it opens before anyone signs in.
        let account: Arc<dyn Account> = Arc::new(Offline);
        let vdom = VirtualDom::new(app::root).with_root_context(start).with_root_context(account);
        let mut window = Headless::new(vdom, 1200, 800, 2.0, fonts::system_and_shipped());
        // Opening asks for the kept session off the interface's thread.
        window.wait_until(|window| !window.exists(".starting"));
        return window.save_png(&path);
    }
    let config = Config::new().with_font_ctx(fonts::system_and_shipped()).with_window_attributes(
        WindowAttributes::default().with_title("Amana").with_surface_size(LogicalSize::new(1200.0, 800.0)),
    );
    let account: Arc<dyn Account> = Arc::new(Live::new(start.lang));
    // The emojis picked last, kept between launches: given by the window
    // alone, so that nothing else writes the person's.
    let recent = Recent::in_config_dir();
    // When the person last looked at each instance's notifications.
    let seen = Seen::in_config_dir();
    dioxus_native::launch_cfg(
        app::root,
        vec![
            Box::new(move || Box::new(start)),
            Box::new(move || Box::new(account.clone())),
            Box::new(move || Box::new(recent.clone())),
            Box::new(move || Box::new(seen.clone())),
        ],
        vec![Box::new(config)],
    );
    Ok(())
}

/// How to open, and where to save a capture instead, from the command line.
fn arguments(mut args: impl Iterator<Item = String>) -> Result<(Start, Option<PathBuf>)> {
    let mut start = Start { lang: Lang::system(), ..Start::default() };
    let mut capture = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--capture" => capture = Some(args.next().context("--capture needs a file")?.into()),
            "--dark" => start.theme = Theme::Dark,
            "--lang" => {
                let name = args.next().context("--lang needs a language: en or fr")?;
                start.lang = Lang::named(&name).with_context(|| format!("no language {name}: en or fr"))?;
            }
            _ => bail!("unknown argument {arg}"),
        }
    }
    Ok((start, capture))
}
