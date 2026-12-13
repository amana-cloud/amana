//! Text: the fonts the app ships, the look of a piece of text, and how much
//! room it takes once wrapped.

use glyphon::{Attrs, Buffer, Family, FontSystem, Metrics, Shaping, Weight};
use taffy::{AvailableSpace, Size};

/// Onest, the web client's typeface, shipped with the app so that text
/// looks and measures the same on every system.
pub const FAMILY: &str = "Onest";
const ONEST: &[u8] = include_bytes!("../../assets/fonts/Onest-Variable.ttf");

/// The fonts to draw with: Onest first, the system's for what it lacks
/// (emoji, other scripts).
pub fn font_system() -> FontSystem {
    let mut fonts = FontSystem::new();
    fonts.db_mut().load_font_data(ONEST.to_vec());
    fonts
}

/// Onest alone: text measures the same on every machine, as tests need.
#[cfg(test)]
pub fn shipped_fonts() -> FontSystem {
    let mut db = glyphon::cosmic_text::fontdb::Database::new();
    db.load_font_data(ONEST.to_vec());
    FontSystem::new_with_locale_and_db("en-US".into(), db)
}

/// How a piece of text looks, in logical pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextStyle {
    pub size: f32,
    pub line_height: f32,
    pub weight: Weight,
}

impl TextStyle {
    /// The web client's body text: 14 px on 1.5 lines.
    pub const BODY: Self = Self { size: 14.0, line_height: 21.0, weight: Weight::NORMAL };

    fn metrics(self) -> Metrics {
        Metrics::new(self.size, self.line_height)
    }

    fn attrs(&self) -> Attrs<'static> {
        Attrs::new().family(Family::Name(FAMILY)).weight(self.weight)
    }
}

/// A piece of text, shaped once, laid out again for each width it is given.
pub struct Text {
    buffer: Buffer,
    style: TextStyle,
    /// The width it was last laid out within, and the room it took then:
    /// asked again for that width, it answers without laying out.
    wrapped: Option<(Option<f32>, (f32, f32))>,
    /// How many times it was laid out, to check that layout is incremental.
    #[cfg(test)]
    pub(crate) layouts: u32,
}

impl Text {
    pub fn new(fonts: &mut FontSystem, content: &str, style: TextStyle) -> Self {
        let mut buffer = Buffer::new(fonts, style.metrics());
        buffer.set_text(content, &style.attrs(), Shaping::Advanced, None);
        Self {
            buffer,
            style,
            wrapped: None,
            #[cfg(test)]
            layouts: 0,
        }
    }

    pub fn set(&mut self, content: &str, style: TextStyle) {
        if style != self.style {
            self.buffer.set_metrics(style.metrics());
            self.style = style;
        }
        self.buffer.set_text(content, &style.attrs(), Shaping::Advanced, None);
        self.wrapped = None;
    }

    /// The text laid out at its last width, to draw.
    pub fn buffer(&self) -> &Buffer {
        &self.buffer
    }

    /// The room the text takes: wrapped to the known width, else to the
    /// width available (to its longest word for the smallest it can be,
    /// not at all for the largest).
    pub fn measure(
        &mut self,
        fonts: &mut FontSystem,
        known: Size<Option<f32>>,
        available: Size<AvailableSpace>,
    ) -> Size<f32> {
        let width = known.width.or(match available.width {
            AvailableSpace::Definite(width) => Some(width),
            AvailableSpace::MinContent => Some(0.0),
            AvailableSpace::MaxContent => None,
        });
        let (used_width, height) = self.wrap(fonts, width);
        Size { width: known.width.unwrap_or(used_width), height: known.height.unwrap_or(height) }
    }

    /// Lays the text out within `width`, or on unbroken lines without one;
    /// returns the width its widest line takes and the height of its lines.
    pub fn wrap(&mut self, fonts: &mut FontSystem, width: Option<f32>) -> (f32, f32) {
        if let Some((at, taken)) = self.wrapped
            && at == width
        {
            return taken;
        }
        #[cfg(test)]
        {
            self.layouts += 1;
        }
        self.buffer.set_size(width, None);
        self.buffer.shape_until_scroll(fonts, false);
        let (widest, bottom) = self
            .buffer
            .layout_runs()
            .fold((0.0_f32, 0.0_f32), |(widest, _), run| (widest.max(run.line_w), run.line_top + run.line_height));
        // An empty text still takes a line, as a field's caret needs one.
        let taken = (widest.ceil(), bottom.max(self.style.line_height).ceil());
        self.wrapped = Some((width, taken));
        taken
    }
}

#[cfg(test)]
mod tests {
    use super::{Text, TextStyle, shipped_fonts};

    #[test]
    fn ships_onest() {
        let fonts = shipped_fonts();
        assert!(fonts.db().faces().any(|face| face.families.iter().any(|(name, _)| name == super::FAMILY)));
    }

    #[test]
    fn takes_one_line_unwrapped_and_several_once_narrow() {
        let mut fonts = shipped_fonts();
        let mut text = Text::new(&mut fonts, "Le compte rendu de la réunion de chantier", TextStyle::BODY);
        let (wide, one_line) = text.wrap(&mut fonts, None);
        assert_eq!(one_line, 21.0);
        let (narrow, lines) = text.wrap(&mut fonts, Some(wide / 2.0));
        assert!(narrow <= (wide / 2.0).ceil(), "{narrow} within {}", wide / 2.0);
        assert!(lines >= 42.0, "{lines}");
        assert_eq!(lines % 21.0, 0.0, "whole lines: {lines}");
    }

    #[test]
    fn an_empty_text_takes_a_line() {
        let mut fonts = shipped_fonts();
        let mut text = Text::new(&mut fonts, "", TextStyle::BODY);
        assert_eq!(text.wrap(&mut fonts, None), (0.0, 21.0));
    }
}
