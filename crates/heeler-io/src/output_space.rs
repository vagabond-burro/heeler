//! The color space an export's pixels are written in.
//!
//! The pipeline works in linear Rec. 709, where a color outside that
//! triangle is a sample below zero, and writing sRGB cuts it off. A
//! wider output space is one matrix ahead of the encoder's own
//! transfer: the same light, named by primaries that reach it, with the
//! profile that says so embedded. sRGB is the matrix left out, so its
//! files are the bytes they always were.
//!
//! What reaches the encoder is the graph's business. A photograph read
//! through a wider profile brings such colors in (input_color.rs) and
//! the Tone Profile carries them through its curve; raw development
//! clips to Rec. 709 at sixteen bits, and the nodes that composite for
//! a display clamp at zero, after which there is nothing left to keep.
//!
//! All three are written under the sRGB transfer, which their profiles
//! declare (icc.rs).

use std::sync::OnceLock;

use crate::input_color::{invert, matrix, Primaries, DISPLAY_P3, REC2020, REC709};

/// Where an export's colors are written.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OutputSpace {
    #[default]
    Srgb,
    DisplayP3,
    Rec2020,
}

/// Linear Rec. 709 to an output space's linear RGB, row by row.
pub type OutputMatrix = [[f32; 3]; 3];

impl OutputSpace {
    pub const ALL: [OutputSpace; 3] = [OutputSpace::Srgb, OutputSpace::DisplayP3, OutputSpace::Rec2020];

    /// The name a setting is saved under.
    pub fn id(self) -> &'static str {
        match self {
            OutputSpace::Srgb => "srgb",
            OutputSpace::DisplayP3 => "p3",
            OutputSpace::Rec2020 => "rec2020",
        }
    }

    /// The space saved as `id`; sRGB for a name not known, so a setting
    /// from a later version still exports.
    pub fn from_id(id: &str) -> OutputSpace {
        OutputSpace::ALL.into_iter().find(|s| s.id() == id).unwrap_or_default()
    }

    /// The name a person reads.
    pub fn label(self) -> &'static str {
        match self {
            OutputSpace::Srgb => "sRGB",
            OutputSpace::DisplayP3 => "Display P3",
            OutputSpace::Rec2020 => "Rec. 2020",
        }
    }

    fn primaries(self) -> Primaries {
        match self {
            OutputSpace::Srgb => REC709,
            OutputSpace::DisplayP3 => DISPLAY_P3,
            OutputSpace::Rec2020 => REC2020,
        }
    }

    /// The ICC profile a file in this space carries.
    pub fn profile(self) -> &'static [u8] {
        static P3: OnceLock<Vec<u8>> = OnceLock::new();
        static REC: OnceLock<Vec<u8>> = OnceLock::new();
        // The primaries are constants with a determinant far from zero,
        // so the construction cannot fail.
        let made = |desc: &str, p: Primaries| crate::icc::build_for(desc, p).expect("fixed primaries make a profile");
        match self {
            OutputSpace::Srgb => crate::icc::srgb_profile(),
            OutputSpace::DisplayP3 => P3.get_or_init(|| made("Heeler Display P3", DISPLAY_P3)),
            OutputSpace::Rec2020 => REC.get_or_init(|| made("Heeler Rec. 2020 (sRGB transfer)", REC2020)),
        }
    }

    /// The matrix from the working space into this one; None for sRGB,
    /// whose primaries are the working space's own.
    pub fn from_working(self) -> Option<&'static OutputMatrix> {
        static P3: OnceLock<OutputMatrix> = OnceLock::new();
        static REC: OnceLock<OutputMatrix> = OnceLock::new();
        let made = |p: Primaries| -> OutputMatrix {
            let to = invert(p.rgb_to_xyz().expect("fixed primaries")).expect("fixed primaries");
            let m = matrix(to, REC709.rgb_to_xyz().expect("fixed primaries"));
            m.map(|r| r.map(|v| v as f32))
        };
        match self {
            OutputSpace::Srgb => None,
            OutputSpace::DisplayP3 => Some(P3.get_or_init(|| made(self.primaries()))),
            OutputSpace::Rec2020 => Some(REC.get_or_init(|| made(self.primaries()))),
        }
    }

    /// One pixel's linear color through `m`: the samples as they are
    /// when there is none.
    #[inline]
    pub fn rgb(m: Option<&OutputMatrix>, s: &[f32]) -> [f32; 3] {
        match m {
            None => [s[0], s[1], s[2]],
            Some(m) => [
                m[0][0] * s[0] + m[0][1] * s[1] + m[0][2] * s[2],
                m[1][0] * s[0] + m[1][1] * s[1] + m[1][2] * s[2],
                m[2][0] * s[0] + m[2][1] * s[1] + m[2][2] * s[2],
            ],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use heeler_engine::ImageBuf;

    fn close(a: [f32; 3], b: [f32; 3], eps: f32) -> bool {
        (0..3).all(|i| (a[i] - b[i]).abs() < eps)
    }

    #[test]
    fn the_ids_round_trip_and_an_unknown_one_is_srgb() {
        for s in OutputSpace::ALL {
            assert_eq!(OutputSpace::from_id(s.id()), s);
        }
        assert_eq!(OutputSpace::from_id("prophoto"), OutputSpace::Srgb);
        assert_eq!(OutputSpace::from_id(""), OutputSpace::Srgb);
    }

    /// The published Rec. 709 to Rec. 2020 matrix (ITU-R BT.2087) and
    /// the Rec. 709 to P3-D65 one, to four places.
    #[test]
    fn the_matrices_are_the_reference_conversions() {
        let rec = OutputSpace::Rec2020.from_working().unwrap();
        let want = [[0.6274, 0.3293, 0.0433], [0.0691, 0.9195, 0.0114], [0.0164, 0.0880, 0.8956]];
        for r in 0..3 {
            assert!(close(rec[r], want[r], 2e-4), "rec2020 row {r}: {:?}", rec[r]);
        }
        let p3 = OutputSpace::DisplayP3.from_working().unwrap();
        let want = [[0.8225, 0.1774, 0.0], [0.0332, 0.9669, 0.0], [0.0171, 0.0724, 0.9105]];
        for r in 0..3 {
            assert!(close(p3[r], want[r], 2e-4), "p3 row {r}: {:?}", p3[r]);
        }
        assert!(OutputSpace::Srgb.from_working().is_none());
    }

    #[test]
    fn white_and_gray_stay_neutral() {
        for s in [OutputSpace::DisplayP3, OutputSpace::Rec2020] {
            let m = s.from_working();
            for v in [0.0f32, 0.18, 1.0, 4.0] {
                assert!(close(OutputSpace::rgb(m, &[v, v, v, 1.0]), [v, v, v], 1e-5 * v.max(1.0)), "{s:?} at {v}");
            }
        }
    }

    /// A color the working space can only name with a negative sample
    /// is inside the wider space: nothing left to clip.
    #[test]
    fn a_color_outside_rec709_lands_inside_rec2020() {
        let m = OutputSpace::Rec2020.from_working();
        // The Rec. 2020 green primary, written in Rec. 709.
        let back = invert(OutputSpace::Rec2020.from_working().unwrap().map(|r| r.map(|v| v as f64))).unwrap();
        let green = [back[0][1] as f32, back[1][1] as f32, back[2][1] as f32, 1.0];
        assert!(green[0] < -0.1 && green[2] < 0.0, "outside Rec. 709: {green:?}");
        assert!(close(OutputSpace::rgb(m, &green), [0.0, 1.0, 0.0], 1e-4));
    }

    fn xyz(p: &[u8], sig: &[u8; 4]) -> [f64; 3] {
        let count = u32::from_be_bytes(p[128..132].try_into().unwrap()) as usize;
        let e = (0..count).map(|i| 132 + i * 12).find(|e| &p[*e..*e + 4] == sig).expect("tag");
        let off = u32::from_be_bytes(p[e + 4..e + 8].try_into().unwrap()) as usize;
        [0, 1, 2].map(|i| i32::from_be_bytes(p[off + 8 + i * 4..off + 12 + i * 4].try_into().unwrap()) as f64 / 65536.0)
    }

    /// The D50-adapted primaries every published profile of these
    /// spaces carries, and columns that sum to the white.
    #[test]
    fn the_wide_profiles_carry_their_primaries() {
        let cases = [
            (OutputSpace::DisplayP3, [[0.5151, 0.2412, -0.0011], [0.2920, 0.6922, 0.0419], [0.1571, 0.0666, 0.7841]]),
            (OutputSpace::Rec2020, [[0.6734, 0.2790, -0.0019], [0.1656, 0.6753, 0.0300], [0.1251, 0.0456, 0.7968]]),
        ];
        for (space, want) in cases {
            let p = space.profile();
            assert_eq!(u32::from_be_bytes(p[0..4].try_into().unwrap()) as usize, p.len());
            assert_eq!(&p[36..40], b"acsp");
            let got = [xyz(p, b"rXYZ"), xyz(p, b"gXYZ"), xyz(p, b"bXYZ")];
            for c in 0..3 {
                for i in 0..3 {
                    assert!((got[c][i] - want[c][i]).abs() < 6e-4, "{space:?} column {c}: {:?}", got[c]);
                }
            }
            for i in 0..3 {
                let sum = got[0][i] + got[1][i] + got[2][i];
                assert!((sum - crate::icc::D50[i]).abs() < 1e-3, "{space:?} white {i}: {sum}");
            }
            assert_ne!(p, OutputSpace::Srgb.profile());
        }
        assert_eq!(OutputSpace::Srgb.profile(), crate::icc::srgb_profile());
    }

    fn patches() -> ImageBuf {
        // Colors inside Rec. 709 and outside it, all inside Rec. 2020.
        let colors: [[f32; 3]; 8] = [
            [0.18, 0.18, 0.18],
            [0.9, 0.1, 0.05],
            [0.05, 0.6, 0.1],
            [0.1, 0.1, 0.8],
            [-0.08, 0.7, -0.01],
            [0.9, -0.03, 0.02],
            [0.02, 0.3, 0.5],
            [1.0, 1.0, 1.0],
        ];
        let mut img = ImageBuf::new(8, 4);
        for (i, px) in img.data.chunks_exact_mut(4).enumerate() {
            let c = colors[i % 8];
            px.copy_from_slice(&[c[0], c[1], c[2], 1.0]);
        }
        img
    }

    /// Every lossless container, in every space: read back through the
    /// profile the file carries, the picture is the one written. A
    /// color sRGB has to clip comes back whole from the wider spaces.
    #[test]
    fn a_wide_export_reads_back_as_the_colors_written() {
        let img = patches();
        for space in OutputSpace::ALL {
            let files = [
                ("png16", crate::encode_png16_in(&img, space).unwrap(), 2e-3),
                ("png", crate::encode_png_in(&img, space).unwrap(), 2e-2),
                ("tiff16", crate::encode_tiff16_export_in(&img, Default::default(), space).unwrap(), 2e-3),
            ];
            for (name, bytes, eps) in files {
                let back = crate::decode_bytes(&bytes).unwrap();
                assert_eq!((back.width, back.height), (img.width, img.height));
                for (i, (got, want)) in back.data.chunks_exact(4).zip(img.data.chunks_exact(4)).enumerate() {
                    // What the space can hold of the color written.
                    let m = space.from_working();
                    let held = OutputSpace::rgb(m, want).map(|v| v.clamp(0.0, 1.0));
                    let inside = OutputSpace::rgb(m, want).iter().all(|v| (-1e-4..=1.0001).contains(v));
                    if inside {
                        assert!(close([got[0], got[1], got[2]], [want[0], want[1], want[2]], eps), "{space:?} {name} pixel {i}: {got:?} vs {want:?}");
                    } else {
                        assert_ne!(space, OutputSpace::Rec2020, "every patch is inside Rec. 2020 ({held:?})");
                    }
                }
            }
        }
    }

    #[test]
    fn each_container_carries_the_profile_of_its_space() {
        use image::ImageDecoder;
        let img = patches();
        for space in OutputSpace::ALL {
            let png = crate::encode_png_in(&img, space).unwrap();
            let mut dec = image::codecs::png::PngDecoder::new(std::io::Cursor::new(&png)).unwrap();
            assert_eq!(dec.icc_profile().unwrap().as_deref(), Some(space.profile()), "{space:?} png");
            let jpeg = crate::encode_jpeg_in(&img, 95, space).unwrap();
            let mut dec = image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(&jpeg)).unwrap();
            assert_eq!(dec.icc_profile().unwrap().as_deref(), Some(space.profile()), "{space:?} jpeg");
            let tiff = crate::encode_tiff16_export_in(&img, Default::default(), space).unwrap();
            assert!(tiff.windows(space.profile().len()).any(|w| w == space.profile()), "{space:?} tiff");
        }
    }

    #[test]
    fn srgb_is_the_file_it_always_was() {
        let img = patches();
        assert_eq!(crate::encode_png_in(&img, OutputSpace::Srgb).unwrap(), crate::encode_png(&img).unwrap());
        assert_eq!(crate::encode_png16_in(&img, OutputSpace::Srgb).unwrap(), crate::encode_png16(&img).unwrap());
        assert_eq!(crate::encode_jpeg_in(&img, 90, OutputSpace::Srgb).unwrap(), crate::encode_jpeg(&img, 90).unwrap());
        assert_eq!(crate::encode_webp_in(&img, 90, OutputSpace::Srgb).unwrap(), crate::encode_webp(&img, 90).unwrap());
        assert_eq!(
            crate::encode_tiff16_export_in(&img, Default::default(), OutputSpace::Srgb).unwrap(),
            crate::encode_tiff16_export(&img, Default::default()).unwrap()
        );
    }

    /// A viewer frame: the fast encoder in a space carries that space's
    /// profile and, read back through it, a color sRGB would have cut.
    /// In sRGB it is the frame it always was.
    #[test]
    fn a_viewer_frame_in_a_wider_space_keeps_a_color_srgb_cuts() {
        use image::ImageDecoder;
        let want = [-0.08f32, 0.7, -0.01];
        let img = ImageBuf::filled(16, 16, [want[0], want[1], want[2], 1.0]);
        assert_eq!(crate::encode_jpeg_fast_in(&img, 94, OutputSpace::Srgb).unwrap(), crate::encode_jpeg_fast(&img, 94).unwrap());
        for space in OutputSpace::ALL {
            let jpeg = crate::encode_jpeg_fast_in(&img, 94, space).unwrap();
            let mut dec = image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(&jpeg)).unwrap();
            assert_eq!(dec.icc_profile().unwrap().as_deref(), Some(space.profile()), "{space:?}");
            let back = crate::decode_bytes(&jpeg).unwrap();
            let got = [back.data[0], back.data[1], back.data[2]];
            if space == OutputSpace::Srgb {
                assert!(got[0] > -1e-3 && got[2] > -1e-3, "sRGB cuts it: {got:?}");
            } else {
                assert!(close(got, want, 2e-2), "{space:?}: {got:?} vs {want:?}");
            }
        }
    }

    /// A WebP has no profile until it is wide: then the container is
    /// the extended one, the profile ahead of the picture.
    #[test]
    fn a_wide_webp_carries_its_profile_and_srgb_carries_none() {
        let img = patches();
        let plain = crate::encode_webp_in(&img, 90, OutputSpace::Srgb).unwrap();
        assert!(!plain.windows(4).any(|w| w == b"ICCP"));
        for space in [OutputSpace::DisplayP3, OutputSpace::Rec2020] {
            let mut file = crate::encode_webp_in(&img, 90, space).unwrap();
            assert_eq!(&file[12..16], b"VP8X");
            assert_ne!(file[20] & 0x20, 0, "the profile flag");
            assert_eq!(&file[30..34], b"ICCP", "the profile is the first chunk after the header");
            let len = u32::from_le_bytes(file[34..38].try_into().unwrap()) as usize;
            assert_eq!(&file[38..38 + len], space.profile());
            assert_eq!(u32::from_le_bytes(file[4..8].try_into().unwrap()) as usize + 8, file.len());
            let back = image::load_from_memory_with_format(&file, image::ImageFormat::WebP).unwrap();
            assert_eq!((back.width(), back.height()), (8, 4));
            // The print resolution goes on after, and keeps the profile.
            crate::set_webp_dpi(&mut file, 240, 8, 4);
            assert_eq!(&file[30..34], b"ICCP");
            assert_eq!(file[20] & 0x28, 0x28);
            assert!(file.windows(4).any(|w| w == b"EXIF"));
        }
    }
}
