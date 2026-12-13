//! The app: its window and what happens to it.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{Context, Result};
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::WindowEvent;
use winit::event_loop::ActiveEventLoop;
use winit::window::{Window, WindowId};

use amana_desktop::ui::color::Rgb;
use amana_desktop::ui::gpu::Gpu;
use amana_desktop::ui::renderer::{Frame, Renderer};

/// The page's background in the light theme, `--bgColor-inset`, until the
/// theme comes from the web client's tokens.
const BACKGROUND: Rgb = Rgb(0xf3, 0xf4, 0xf6);

pub struct App {
    gpu: Option<Gpu>,
    renderer: Option<Renderer>,
    /// Where to save the first frame shown, after which the app quits.
    capture: Option<PathBuf>,
    /// What stopped the app, told once the event loop has ended.
    failure: Option<anyhow::Error>,
}

impl App {
    pub fn new(capture: Option<PathBuf>) -> Self {
        Self { gpu: None, renderer: None, capture, failure: None }
    }

    /// The outcome, once the event loop has returned.
    pub fn finish(self) -> Result<()> {
        self.failure.map_or(Ok(()), Err)
    }

    fn open(&mut self, event_loop: &ActiveEventLoop) -> Result<()> {
        let attributes =
            Window::default_attributes().with_title("Amana").with_inner_size(LogicalSize::new(1200.0, 800.0));
        let window = Arc::new(event_loop.create_window(attributes).context("opening the window")?);
        let (gpu, surface) = Gpu::new(window.clone(), event_loop)?;
        let renderer = Renderer::new(&gpu, window.clone(), surface);
        self.gpu = Some(gpu);
        self.renderer = Some(renderer);
        window.request_redraw();
        Ok(())
    }

    fn handle(&mut self, event_loop: &ActiveEventLoop, event: WindowEvent) -> Result<()> {
        let (Some(gpu), Some(renderer)) = (self.gpu.as_mut(), self.renderer.as_mut()) else {
            return Ok(());
        };
        match event {
            WindowEvent::CloseRequested => event_loop.exit(),
            // A new scale factor comes with the size it gives the window.
            WindowEvent::Resized(size) => {
                renderer.resize(gpu, size);
                renderer.window().request_redraw();
            }
            WindowEvent::RedrawRequested => {
                let frame = Frame { background: BACKGROUND };
                let shown = renderer.render(gpu, &frame, self.capture.as_deref())?;
                if shown && let Some(path) = self.capture.take() {
                    log::info!("saved the frame to {}", path.display());
                    event_loop.exit();
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn fail(&mut self, event_loop: &ActiveEventLoop, error: anyhow::Error) {
        log::error!("{error:#}");
        self.failure.get_or_insert(error);
        event_loop.exit();
    }
}

impl ApplicationHandler for App {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.renderer.is_none()
            && let Err(error) = self.open(event_loop)
        {
            self.fail(event_loop, error);
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        if let Err(error) = self.handle(event_loop, event) {
            self.fail(event_loop, error);
        }
    }
}
