//! The fonts the app draws with.

use std::sync::Arc;

use blitz_dom::FontContext;
use parley::fontique::Blob;

/// Onest, the web client's typeface, shipped with the app so that text
/// looks the same on every system (SIL Open Font License 1.1).
pub const ONEST: &[u8] = include_bytes!("../../assets/fonts/Onest-Variable.ttf");

/// The system's fonts, and Onest: the stylesheet asks for Onest first, the
/// system's fonts draw what it lacks (emoji, other scripts).
pub fn system_and_shipped() -> FontContext {
    let mut fonts = FontContext::default();
    fonts.collection.register_fonts(Blob::new(Arc::new(ONEST.to_vec())), None);
    fonts
}

/// Onest alone, standing for every family: text renders the same on every
/// machine, as tests need.
pub fn shipped_only() -> FontContext {
    blitz_dom::build_single_font_ctx(ONEST)
}
