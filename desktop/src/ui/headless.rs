//! The app without a window: built, styled, laid out and painted on the CPU,
//! clicked at the elements tests name. Tests check what the app shows and
//! does through it; `--capture` saves a picture of it.

use std::io::BufWriter;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use anyrender::ImageRenderer;
use anyrender_vello_cpu::VelloCpuImageRenderer;
use atomic_refcell::AtomicRefCell;
use blitz_dom::{BaseDocument, Document, DocumentConfig, FontContext, NodeId};
use blitz_traits::events::{
    BlitzDataTransfer, BlitzDragEvent, BlitzImeEvent, BlitzKeyEvent, BlitzPointerEvent, BlitzPointerId, KeyState,
    MouseEventButton, MouseEventButtons, PointerCoords, PointerDetails, UiEvent, UiEventData,
};
use blitz_traits::net::{NetHandler, NetProvider, Request};
use blitz_traits::shell::{ColorScheme, Viewport};
use blitz_traits::time::Timestamp;
use dioxus::prelude::VirtualDom;
use dioxus_native_dom::DioxusDocument;
use keyboard_types::{Code, Key, Location, Modifiers, NamedKey};

/// Images given as `data:` addresses, read as the window reads them with
/// Dioxus Native's `data-uri`; nothing else is fetched.
struct DataUris;

impl NetProvider for DataUris {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        use base64::Engine;
        let url = request.url.as_str().to_owned();
        let decoded = url
            .strip_prefix("data:")
            .and_then(|rest| rest.split_once(";base64,"))
            .and_then(|(_, data)| base64::engine::general_purpose::STANDARD.decode(data).ok());
        match decoded {
            Some(bytes) => handler.bytes(url, bytes.into()),
            None => handler.error(url, "not a data: address in base64".into()),
        }
    }
}

pub struct Headless {
    doc: DioxusDocument,
    width: u32,
    height: u32,
    /// The time of the last event, a second after the one before: two clicks
    /// are never taken for a double click, and transitions have ended.
    now: Timestamp,
}

impl Headless {
    /// The app in a window of `width` by `height` logical pixels, drawn at
    /// `scale` physical pixels each.
    pub fn new(app: VirtualDom, width: u32, height: u32, scale: f32, fonts: FontContext) -> Self {
        let (width, height) = ((width as f32 * scale) as u32, (height as f32 * scale) as u32);
        let mut doc = DioxusDocument::new(
            app,
            DocumentConfig {
                viewport: Some(Viewport::new(width, height, scale, ColorScheme::Light)),
                font_ctx: Some(fonts),
                net_provider: Some(Arc::new(DataUris)),
                ..Default::default()
            },
        );
        doc.initial_build();
        let mut headless = Self { doc, width, height, now: Timestamp::ZERO };
        headless.settle();
        headless
    }

    /// Runs what changed state asked for, then styles and lays out again.
    fn settle(&mut self) {
        // The app may react to its own changes: let it, a bounded number of times.
        for _ in 0..16 {
            if !self.doc.poll(None) {
                break;
            }
        }
        self.doc.inner_mut().resolve_frame(self.now);
    }

    fn send(&mut self, data: UiEventData) {
        self.now = Timestamp::from_duration(self.now.since_origin() + std::time::Duration::from_secs(1));
        self.doc.handle_ui_event(UiEvent::new(data, self.now));
    }

    fn with<T>(&self, f: impl FnOnce(&BaseDocument) -> T) -> T {
        f(&self.doc.inner())
    }

    fn find(&self, selector: &str) -> Result<NodeId> {
        self.with(|doc| doc.query_selector(selector))
            .map_err(|error| anyhow!("{selector}: {error:?}"))?
            .ok_or_else(|| anyhow!("nothing matches {selector}"))
    }

    pub fn exists(&self, selector: &str) -> bool {
        self.find(selector).is_ok()
    }

    pub fn count(&self, selector: &str) -> usize {
        self.with(|doc| doc.query_selector_all(selector).map(|nodes| nodes.len()).unwrap_or(0))
    }

    /// The text of the first element `selector` matches.
    pub fn text(&self, selector: &str) -> Result<String> {
        let node = self.find(selector)?;
        Ok(self.with(|doc| doc.get_node(node).map(|node| node.text_content()).unwrap_or_default()))
    }

    /// The text of every element `selector` matches, in the document's order.
    pub fn texts(&self, selector: &str) -> Vec<String> {
        self.with(|doc| {
            let nodes = doc.query_selector_all(selector).unwrap_or_default();
            nodes.iter().filter_map(|&node| doc.get_node(node).map(|node| node.text_content())).collect()
        })
    }

    pub fn attr(&self, selector: &str, name: &str) -> Result<Option<String>> {
        let node = self.find(selector)?;
        Ok(self.with(|doc| {
            doc.get_node(node)
                .and_then(|node| node.element_data()?.attr(blitz_dom::LocalName::from(name)).map(str::to_owned))
        }))
    }

    /// Where the element is, in logical pixels: left, top, width, height.
    pub fn rect(&self, selector: &str) -> Result<(f64, f64, f64, f64)> {
        let node = self.find(selector)?;
        let rect =
            self.with(|doc| doc.get_client_bounding_rect(node)).ok_or_else(|| anyhow!("{selector} has no box"))?;
        Ok((rect.x, rect.y, rect.width, rect.height))
    }

    /// Presses and releases the main mouse button over the element's middle,
    /// as a person would: the event goes through hit testing to whatever is
    /// drawn there.
    pub fn click(&mut self, selector: &str) -> Result<()> {
        let (x, y, width, height) = self.rect(selector)?;
        self.click_at((x + width / 2.0) as f32, (y + height / 2.0) as f32);
        Ok(())
    }

    /// Presses and releases the main mouse button at `x`, `y` in the window,
    /// on whatever is drawn there.
    pub fn click_at(&mut self, x: f32, y: f32) {
        for (pressed, event) in [(true, UiEventData::PointerDown as fn(_) -> _), (false, UiEventData::PointerUp)] {
            self.send(event(pointer(x, y, pressed)));
        }
        self.settle();
    }

    /// Drags the files at `paths` from another app over the element's middle,
    /// and drops them there.
    pub fn drop_files(&mut self, selector: &str, paths: &[std::path::PathBuf]) -> Result<()> {
        let (x, y, width, height) = self.rect(selector)?;
        let (x, y) = ((x + width / 2.0) as f32, (y + height / 2.0) as f32);
        let coords = PointerCoords { page_x: x, page_y: y, screen_x: x, screen_y: y, client_x: x, client_y: y };
        let mut data = BlitzDataTransfer::new();
        for path in paths {
            data.add_file(path.clone());
        }
        // One drag, its data shared: the drop does what the last `dragover` accepted.
        let drag = BlitzDragEvent::new(coords, data);
        self.send(UiEventData::DragOver(drag.clone()));
        self.settle();
        self.send(UiEventData::Drop(drag));
        self.settle();
        Ok(())
    }

    /// Types `text` in the field `selector` names, after clicking it, as an
    /// input method would commit it.
    pub fn type_into(&mut self, selector: &str, text: &str) -> Result<()> {
        self.click(selector)?;
        self.type_text(text);
        Ok(())
    }

    /// Types `text` in the focused field, where its caret is: a second click
    /// soon after the first would select a word.
    pub fn type_text(&mut self, text: &str) {
        self.send(UiEventData::Ime(BlitzImeEvent::Commit(text.to_owned())));
        self.settle();
    }

    /// Presses and releases Enter in the focused element.
    pub fn press_enter(&mut self) {
        self.press_enter_with(Modifiers::empty());
    }

    /// Presses and releases Shift + Enter in the focused element.
    pub fn press_shift_enter(&mut self) {
        self.press_enter_with(Modifiers::SHIFT);
    }

    /// Presses and releases Escape in the focused element.
    pub fn press_escape(&mut self) {
        self.press(NamedKey::Escape, Code::Escape, Modifiers::empty());
    }

    /// Presses and releases Backspace in the focused element.
    pub fn press_backspace(&mut self) {
        self.press(NamedKey::Backspace, Code::Backspace, Modifiers::empty());
    }

    fn press_enter_with(&mut self, modifiers: Modifiers) {
        self.press(NamedKey::Enter, Code::Enter, modifiers);
    }

    fn press(&mut self, key: NamedKey, code: Code, modifiers: Modifiers) {
        for state in [KeyState::Pressed, KeyState::Released] {
            let event = BlitzKeyEvent {
                key: Key::Named(key),
                code,
                modifiers,
                location: Location::Standard,
                is_auto_repeating: false,
                is_composing: false,
                state,
                text: None,
            };
            self.send(if state.is_pressed() { UiEventData::KeyDown(event) } else { UiEventData::KeyUp(event) });
        }
        self.settle();
    }

    /// Lets the app run until `done` says so, for two seconds at most: work
    /// it does on other threads wakes it up when it ends. Whether it ended.
    pub fn wait_until(&mut self, done: impl Fn(&Self) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(2);
        while !done(self) {
            if Instant::now() > deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
            self.settle();
        }
        true
    }

    /// The app painted: RGBA, alpha premultiplied, row after row.
    pub fn paint(&mut self) -> Vec<u8> {
        let (width, height) = (self.width, self.height);
        let mut renderer = VelloCpuImageRenderer::new(width, height);
        let mut pixels = Vec::new();
        let mut doc = self.doc.inner_mut();
        // The viewport's scale applies already: no zoom on top of it.
        renderer
            .render_to_vec(|scene| blitz_paint::paint_scene(scene, &mut doc, 1.0, width, height, 0, 0), &mut pixels);
        pixels
    }

    pub fn save_png(&mut self, path: &Path) -> Result<()> {
        let pixels = self.paint();
        let file = std::fs::File::create(path).with_context(|| format!("creating {}", path.display()))?;
        let mut encoder = png::Encoder::new(BufWriter::new(file), self.width, self.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(&pixels))
            .with_context(|| format!("writing {}", path.display()))
    }
}

/// The mouse at (`x`, `y`) in the window, its main button pressed or not.
fn pointer(x: f32, y: f32, pressed: bool) -> BlitzPointerEvent {
    BlitzPointerEvent {
        id: BlitzPointerId::MOUSE,
        is_primary: true,
        coords: PointerCoords { page_x: x, page_y: y, screen_x: x, screen_y: y, client_x: x, client_y: y },
        button: MouseEventButton::Main,
        buttons: if pressed { MouseEventButtons::Primary } else { MouseEventButtons::None },
        mods: Default::default(),
        details: PointerDetails { pressure: if pressed { 0.5 } else { 0.0 }, ..Default::default() },
        element: Default::default(),
        active_pointers: Arc::new(AtomicRefCell::new(Vec::new())),
    }
}
