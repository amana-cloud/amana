//! Colors as the design writes them, and as the GPU wants them.

/// An opaque sRGB color, as in CSS: `Rgb(0xf3, 0xf4, 0xf6)` is `#f3f4f6`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rgb(pub u8, pub u8, pub u8);

impl Rgb {
    /// The channels between 0 and 1, decoded to linear light when the
    /// surface encodes to sRGB itself, as it is then given linear values.
    pub fn to_gpu(self, srgb_surface: bool) -> [f64; 3] {
        let channel = |c: u8| {
            let c = f64::from(c) / 255.0;
            if !srgb_surface {
                c
            } else if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        [channel(self.0), channel(self.1), channel(self.2)]
    }
}

#[cfg(test)]
mod tests {
    use super::Rgb;

    #[test]
    fn keeps_the_values_for_a_surface_that_does_not_encode() {
        assert_eq!(Rgb(0, 51, 255).to_gpu(false), [0.0, 0.2, 1.0]);
    }

    #[test]
    fn decodes_to_linear_light_for_an_srgb_surface() {
        let [black, middle, white] = Rgb(0, 188, 255).to_gpu(true);
        assert_eq!((black, white), (0.0, 1.0));
        // sRGB 188 is about half the light.
        assert!((middle - 0.5).abs() < 0.01, "{middle}");
    }
}
