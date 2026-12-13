//! Saving a frame as a PNG picture, to look at what the app drew without
//! looking at the screen: in tests, and when reviewing a change.

use std::io::BufWriter;
use std::path::Path;

use anyhow::{Context, Result};

/// A frame read back from the GPU, as the copy lays it out: each row padded
/// to `row_bytes`, four bytes a pixel, blue first when `bgra`.
pub struct Readback<'a> {
    pub data: &'a [u8],
    pub row_bytes: usize,
    pub width: u32,
    pub height: u32,
    pub bgra: bool,
}

impl Readback<'_> {
    /// The pixels as tightly packed RGB, alpha dropped: a window is opaque.
    pub fn rgb(&self) -> Vec<u8> {
        let (width, height) = (self.width as usize, self.height as usize);
        let mut rgb = Vec::with_capacity(width * height * 3);
        for row in self.data.chunks(self.row_bytes).take(height) {
            for &[r, g, b, _] in row[..width * 4].as_chunks::<4>().0 {
                rgb.extend_from_slice(&if self.bgra { [b, g, r] } else { [r, g, b] });
            }
        }
        rgb
    }

    pub fn write_png(&self, path: &Path) -> Result<()> {
        let file = std::fs::File::create(path).with_context(|| format!("creating {}", path.display()))?;
        let mut encoder = png::Encoder::new(BufWriter::new(file), self.width, self.height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(&self.rgb()))
            .with_context(|| format!("writing {}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::Readback;

    /// Two pixels a row, rows padded to 12 bytes, two rows.
    const DATA: [u8; 24] = [
        1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, //
        7, 8, 9, 255, 10, 11, 12, 255, 0, 0, 0, 0,
    ];

    #[test]
    fn drops_the_padding_and_the_alpha() {
        let frame = Readback { data: &DATA, row_bytes: 12, width: 2, height: 2, bgra: false };
        assert_eq!(frame.rgb(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    }

    #[test]
    fn puts_red_first_when_the_surface_is_blue_first() {
        let frame = Readback { data: &DATA, row_bytes: 12, width: 2, height: 2, bgra: true };
        assert_eq!(frame.rgb(), [3, 2, 1, 6, 5, 4, 9, 8, 7, 12, 11, 10]);
    }

    #[test]
    fn writes_a_png_of_the_frame() {
        let frame = Readback { data: &DATA, row_bytes: 12, width: 2, height: 2, bgra: false };
        let path = std::env::temp_dir().join(format!("amana-desktop-capture-{}.png", std::process::id()));
        frame.write_png(&path).unwrap();
        let decoder = png::Decoder::new(std::io::BufReader::new(std::fs::File::open(&path).unwrap()));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut pixels).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!((info.width, info.height), (2, 2));
        assert_eq!(&pixels[..info.buffer_size()], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    }
}
