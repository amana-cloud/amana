//! The GPU and the text machinery every window draws with.

use std::sync::Arc;

use anyhow::{Context, Result};
use glyphon::{FontSystem, SwashCache};

use super::text;
use winit::event_loop::ActiveEventLoop;
use winit::window::Window;

/// Opened once, with the first window: the device, and the fonts known to
/// the system with the cache of their rasterized glyphs.
pub struct Gpu {
    pub instance: wgpu::Instance,
    pub adapter: wgpu::Adapter,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub font_system: FontSystem,
    pub swash_cache: SwashCache,
}

impl Gpu {
    /// Opens the GPU that can draw to `window`, and the surface to draw with.
    pub fn new(window: Arc<Window>, event_loop: &ActiveEventLoop) -> Result<(Self, wgpu::Surface<'static>)> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_with_display_handle(Box::new(
            event_loop.owned_display_handle(),
        )));
        let surface = instance.create_surface(window).context("creating the window surface")?;
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))
        .context("finding a GPU adapter")?;
        let info = adapter.get_info();
        log::info!("drawing with {} ({:?}, {:?})", info.name, info.device_type, info.backend);
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
            .context("opening the GPU device")?;
        let gpu =
            Self { instance, adapter, device, queue, font_system: text::font_system(), swash_cache: SwashCache::new() };
        Ok((gpu, surface))
    }

    /// A surface for another window, or to replace one the system lost.
    pub fn surface(&self, window: Arc<Window>) -> Result<wgpu::Surface<'static>> {
        self.instance.create_surface(window).context("creating the window surface")
    }
}
