//! Amana's desktop client.
//!
//! `AMANA_DESKTOP_CAPTURE=frame.png` saves the first frame shown as a PNG
//! picture and quits; `RUST_LOG=info` tells what the app is doing.

mod app;
mod core;
mod ui;

use anyhow::{Context, Result};
use winit::event_loop::EventLoop;

fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();
    let capture = std::env::var_os("AMANA_DESKTOP_CAPTURE").map(Into::into);
    let event_loop = EventLoop::new().context("starting the event loop")?;
    let mut app = app::App::new(capture);
    event_loop.run_app(&mut app).context("running the event loop")?;
    app.finish()
}
