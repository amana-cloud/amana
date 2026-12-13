//! Draws one window's frames onto its surface.

use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, anyhow};
use glyphon::{Cache, Resolution, TextArea, TextAtlas, TextRenderer, Viewport};
use winit::dpi::PhysicalSize;
use winit::window::Window;

use super::capture::Readback;
use super::color::Rgb;
use super::gpu::Gpu;

/// What a frame shows.
pub struct Frame {
    pub background: Rgb,
}

pub struct Renderer {
    // The surface draws into the window: it goes first, fields drop in order.
    surface: wgpu::Surface<'static>,
    window: Arc<Window>,
    config: wgpu::SurfaceConfiguration,
    viewport: Viewport,
    atlas: TextAtlas,
    text: TextRenderer,
}

impl Renderer {
    pub fn new(gpu: &Gpu, window: Arc<Window>, surface: wgpu::Surface<'static>) -> Self {
        let size = window.inner_size();
        let caps = surface.get_capabilities(&gpu.adapter);
        // An sRGB surface blends in linear light, as text and shadows need.
        let format = caps.formats.iter().copied().find(wgpu::TextureFormat::is_srgb).unwrap_or(caps.formats[0]);
        let config = wgpu::SurfaceConfiguration {
            // Copying the frame out is how it is captured.
            usage: if caps.usages.contains(wgpu::TextureUsages::COPY_SRC) {
                wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC
            } else {
                wgpu::TextureUsages::RENDER_ATTACHMENT
            },
            format,
            width: size.width.max(1),
            height: size.height.max(1),
            // Mailbox shows the newest frame at the next refresh without
            // queueing older ones; Fifo is there everywhere.
            present_mode: if caps.present_modes.contains(&wgpu::PresentMode::Mailbox) {
                wgpu::PresentMode::Mailbox
            } else {
                wgpu::PresentMode::Fifo
            },
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            desired_maximum_frame_latency: 1,
            color_space: wgpu::SurfaceColorSpace::Auto,
        };
        surface.configure(&gpu.device, &config);

        let cache = Cache::new(&gpu.device);
        let viewport = Viewport::new(&gpu.device, &cache);
        let mut atlas = TextAtlas::new(&gpu.device, &gpu.queue, &cache, format);
        let text = TextRenderer::new(&mut atlas, &gpu.device, wgpu::MultisampleState::default(), None);
        Self { surface, window, config, viewport, atlas, text }
    }

    pub fn window(&self) -> &Arc<Window> {
        &self.window
    }

    pub fn resize(&mut self, gpu: &Gpu, size: PhysicalSize<u32>) {
        self.config.width = size.width.max(1);
        self.config.height = size.height.max(1);
        self.surface.configure(&gpu.device, &self.config);
    }

    /// Draws `frame`, and saves it to `capture` as a PNG when given. Returns
    /// whether it was shown: the surface may not be ready, in which case a
    /// redraw has been asked for.
    pub fn render(&mut self, gpu: &mut Gpu, frame: &Frame, capture: Option<&Path>) -> Result<bool> {
        let (width, height) = (self.config.width, self.config.height);
        self.viewport.update(&gpu.queue, Resolution { width, height });
        let areas: Vec<TextArea> = Vec::new();
        self.text
            .prepare(
                &gpu.device,
                &gpu.queue,
                &mut gpu.font_system,
                &mut self.atlas,
                &self.viewport,
                areas,
                &mut gpu.swash_cache,
            )
            .context("preparing text")?;

        let Some(surface_texture) = self.acquire(gpu) else {
            return Ok(false);
        };
        let view = surface_texture.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let mut encoder = gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let [r, g, b] = frame.background.to_gpu(self.config.format.is_srgb());
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("frame"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color { r, g, b, a: 1.0 }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            self.text.render(&self.atlas, &self.viewport, &mut pass).context("drawing text")?;
        }
        let readback = match capture {
            Some(_) => Some(self.copy_out(gpu, &mut encoder, &surface_texture.texture)?),
            None => None,
        };
        gpu.queue.submit(Some(encoder.finish()));
        if let (Some(path), Some((buffer, row_bytes))) = (capture, readback) {
            self.save(gpu, &buffer, row_bytes, path)?;
        }
        self.window.pre_present_notify();
        gpu.queue.present(surface_texture);
        self.atlas.trim();
        Ok(true)
    }

    /// The frame's texture to draw into, when the surface has one to give.
    fn acquire(&mut self, gpu: &Gpu) -> Option<wgpu::SurfaceTexture> {
        match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(texture) => Some(texture),
            wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => {
                self.window.request_redraw();
                None
            }
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Suboptimal(_) => {
                self.surface.configure(&gpu.device, &self.config);
                self.window.request_redraw();
                None
            }
            wgpu::CurrentSurfaceTexture::Lost => {
                match gpu.surface(self.window.clone()) {
                    Ok(surface) => {
                        self.surface = surface;
                        self.surface.configure(&gpu.device, &self.config);
                    }
                    Err(error) => log::error!("{error:#}"),
                }
                self.window.request_redraw();
                None
            }
            wgpu::CurrentSurfaceTexture::Validation => {
                log::error!("the surface refused the frame");
                None
            }
        }
    }

    /// Queues a copy of the frame into a buffer the CPU can read, its rows
    /// padded as the GPU requires.
    fn copy_out(
        &self,
        gpu: &Gpu,
        encoder: &mut wgpu::CommandEncoder,
        texture: &wgpu::Texture,
    ) -> Result<(wgpu::Buffer, u32)> {
        if !self.config.usage.contains(wgpu::TextureUsages::COPY_SRC) {
            return Err(anyhow!("this surface cannot be copied out: no capture"));
        }
        let (width, height) = (self.config.width, self.config.height);
        let row_bytes = (width * 4).div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("capture"),
            size: u64::from(row_bytes) * u64::from(height),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        encoder.copy_texture_to_buffer(
            texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row_bytes), rows_per_image: None },
            },
            wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
        );
        Ok((buffer, row_bytes))
    }

    fn save(&self, gpu: &Gpu, buffer: &wgpu::Buffer, row_bytes: u32, path: &Path) -> Result<()> {
        let slice = buffer.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        gpu.device.poll(wgpu::PollType::wait_indefinitely()).context("reading the frame back")?;
        let data = slice.get_mapped_range().map_err(|error| anyhow!("reading the frame back: {error:?}"))?;
        let frame = Readback {
            data: &data,
            row_bytes: row_bytes as usize,
            width: self.config.width,
            height: self.config.height,
            bgra: matches!(self.config.format, wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb),
        };
        let written = frame.write_png(path);
        drop(data);
        buffer.unmap();
        written
    }
}
