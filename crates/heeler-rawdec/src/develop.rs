//! A Bayer DNG from its bytes to 16-bit linear RGB in sRGB primaries:
//! the tiles decoded across the cores, the black level subtracted, the
//! white level settled, the camera's white balance scaled in, the
//! demosaic (or, at half size, each 2 by 2 block as one pixel), the
//! highlights clipped or blended, the color matrix, and the camera's
//! orientation, written straight into the output.
//!
//! The numbers follow LibRaw's develop of the same file, which is what
//! Heeler developed these files with before: its integer black level,
//! its white level lowered to the frame's brightest sample when that is
//! within a quarter of it, its scaling and clipping. The color is the DNG
//! specification's model for the shot's white (or, for the comparisons,
//! LibRaw's daylight matrix).

use std::sync::atomic::AtomicBool;

use heeler_engine::memory;
use rayon::prelude::*;

use crate::ahd::{self, Mosaic, Out};
use crate::dng::{Coding, Dng, Format};
use crate::gain_map::{self, PixelGains};
use crate::{stopped, Error, Opts};

/// LibRaw's default threshold for lowering the white level to the
/// frame's brightest sample.
const ADJUST_MAXIMUM: f32 = 0.75;

/// Everything about a file the develop needs, settled before a pixel is
/// decoded, or why the file is not this crate's.
#[derive(Clone, Debug)]
pub struct Plan {
    pub dng: Dng,
    /// The active area: top, left, width, height.
    pub top: usize,
    pub left: usize,
    pub width: usize,
    pub height: usize,
    /// Colors at the active area's first two rows and columns.
    pub pattern: [[u8; 2]; 2],
    /// An X-Trans sensor's colors from the active area's top left, for
    /// its 6 by 6 pattern (`pattern` then holds its first 2 by 2).
    pub xtrans: Option<[[u8; 6]; 6]>,
    /// Black per (row % rows, col % cols) of the active area.
    pub black: Vec<u32>,
    pub black_rows: usize,
    pub black_cols: usize,
    pub white: u32,
    /// The camera's white balance, red, green, blue, green.
    pub cam_mul: [f32; 4],
    pub rgb_cam: [[f32; 3]; 3],
    /// A widened plan's sRGB matrix (Plan::widen_gamut), which the
    /// demosaic still judges edges by while `rgb_cam` writes Rec. 2020;
    /// None for the plan as made, whose `rgb_cam` is that matrix.
    pub srgb_cam: Option<[[f32; 3]; 3]>,
    pub flip: u8,
    /// OpcodeList2's GainMaps, applied to the mosaic (or a monochrome
    /// frame) before the black is taken off and to a linear DNG's planes
    /// after, and OpcodeList3's GainMaps and FixVignetteRadials,
    /// applied to each pixel between the highlights and the color matrix:
    /// the lens shading phones, drones and some cameras write.
    pub gains2: Vec<gain_map::GainMap>,
    pub stage3: Vec<gain_map::Stage3>,
    /// How many readings the parallel lossless JPEG decode makes of each
    /// piece of its stream (ljpeg::table_period): 1 for one Huffman table.
    pub table_period: usize,
    /// A mosaic of four colors (four_color.rs): its 8 by 2 pattern and 3
    /// by 4 matrix; `pattern` then holds its first 2 by 2, `rgb_cam` the
    /// matrix's first three columns, `cam_mul` the balance in LibRaw's
    /// color order.
    pub four: Option<Box<crate::four_color::Four>>,
}

impl Plan {
    /// The plan for `bytes`, or Unsupported with the reason this crate
    /// leaves the file to LibRaw.
    pub fn new(bytes: &[u8], opts: &Opts) -> Result<Plan, Error> {
        let dng = Dng::open(bytes)?;
        if dng.four_colors() {
            return Plan::four_colors(dng, opts);
        }
        if matches!(dng.coding, Coding::Sraw(_) | Coding::SonyYcc(_) | Coding::Coolscan(_) | Coding::SonyArq(_) | Coding::NefSmall(_)) || matches!(dng.coding, Coding::KodakSmall(k, _) if k.three()) {
            return Plan::three_colors(dng, opts);
        }
        if dng.photometric == 34892 && dng.samples == 1 {
            return Plan::monochrome(dng, opts);
        }
        // A linear DNG of three samples a pixel, uncompressed or in lossless
        // JPEG.
        // Or in tiles of baseline JPEG (lossy_dng.rs).
        if dng.is_dng() && dng.photometric == 34892 && dng.samples == 3 && matches!(dng.compression, 1 | 7 | 34892) && dng.coding == Coding::Tiff && dng.sample_format == 1 {
            return Plan::three_colors(dng, opts);
        }
        if dng.photometric != 32803 {
            return Err(Error::Unsupported("not a CFA image"));
        }
        // Integers uncompressed or in lossless JPEG; floats (HDR merges)
        // uncompressed or Deflated with the floating-point predictor.
        match (dng.sample_format, dng.compression, dng.predictor) {
            (1, 1 | 7, _) if (8..=16).contains(&dng.bits) => {}
            (1, 32767, _) if matches!(dng.coding, Coding::SonyBlocks | Coding::Arw1) => {}
            (1, 0, _) if matches!(&dng.coding, Coding::Crx(_)) && (8..=16).contains(&dng.bits) => {}
            (1, 0, _) if matches!(&dng.coding, Coding::CrxWavelet(_)) && (8..=16).contains(&dng.bits) => {}
            (1, 34713, _) if matches!(&dng.coding, Coding::NikonHuffman(_)) && (12..=14).contains(&dng.bits) => {}
            (1, 34713, _) if dng.coding == Coding::NikonHe && dng.bits == 14 => {}
            (1, 34316, _) if matches!(&dng.coding, Coding::Panasonic(_)) && (12..=16).contains(&dng.bits) => {}
            (1, 65000, _) if matches!(&dng.coding, Coding::Kodak65000(_)) => {}
            (1, 65535, _) if matches!(&dng.coding, Coding::Pentax(_)) && (12..=14).contains(&dng.bits) => {}
            // GoPro's VC-5 (vc5.rs): one tile the image's size.
            (1, 9, _) if dng.coding == Coding::Tiff && dng.bits == 16 && dng.pieces.spans.len() == 1 && (dng.pieces.width, dng.pieces.height) == (dng.width, dng.height) => {}
            (3, 1, 1) | (3, 8, 3 | 34894 | 34895) if matches!(dng.bits, 16 | 24 | 32) && dng.linearization.is_none() => {}
            _ => return Err(Error::Unsupported("a sample format, depth or compression not read here")),
        }
        let x_trans = matches!(dng.format, Format::Raf | Format::Dng) && dng.cfa_dim == (6, 6);
        if dng.samples != 1 || dng.cfa_layout != 1 || !(dng.cfa_dim == (2, 2) || x_trans) {
            return Err(Error::Unsupported("not a one-sample 2 by 2 Bayer mosaic"));
        }
        // An odd top or left edge of a DNG's active area moves in a row or
        // a column, as LibRaw moves it, so the area starts on a whole 2 by
        // 2. Another format's area is LibRaw's own already (geometry.rs).
        let (t, l, b, r) = dng.active;
        let (t, l) = if dng.is_dng() { (t + (t & 1), l + (l & 1)) } else { (t, l) };
        if t >= b || l >= r {
            return Err(Error::Corrupt("ActiveArea"));
        }
        let mut pattern = [[0u8; 2]; 2];
        let mut count = [0; 3];
        for (i, row) in pattern.iter_mut().enumerate() {
            for (j, v) in row.iter_mut().enumerate() {
                *v = dng.color_at(t + i, l + j);
                if *v > 2 {
                    return Err(Error::Unsupported("a CFA color other than red, green or blue"));
                }
                count[*v as usize] += 1;
            }
        }
        let xtrans: Option<[[u8; 6]; 6]> = x_trans.then(|| std::array::from_fn(|i| std::array::from_fn(|j| dng.color_at(t + i, l + j))));
        if let Some(x) = &xtrans {
            // Eight reds, twenty greens and eight blues.
            let mut n = [0; 3];
            x.iter().flatten().for_each(|&c| n[c.min(2) as usize] += 1);
            if x.iter().flatten().any(|&c| c > 2) || n != [8, 20, 8] || !crate::xtrans::pattern_reads(x) {
                return Err(Error::Unsupported("not an X-Trans arrangement"));
            }
        } else if count != [1, 2, 1] || pattern[0][0] == pattern[0][1] || pattern[0][0] == pattern[1][0] {
            return Err(Error::Unsupported("not a Bayer arrangement"));
        }
        // Pixels twice as wide as tall (the D1X's) develop with each row
        // twice, as LibRaw stretches them, and the DC120's narrow ones with
        // columns repeated (widen); any other shape is declined.
        if matches!(dng.coding, Coding::SuperCcd(_)) && opts.half_size {
            return Err(Error::Unsupported("a SuperCCD half-size develop"));
        }
        if dng.default_scale != (1.0, 1.0) && (dng.is_dng() || (dng.default_scale != (1.0, 2.0) && dng.default_scale != crate::kodak::DC120_SCALE)) {
            return Err(Error::Unsupported("non-square pixels"));
        }
        if dng.black_delta_h.iter().chain(&dng.black_delta_v).any(|&d| d != 0.0) {
            return Err(Error::Unsupported("black level deltas"));
        }
        // With LibRaw's color, a diagonal camera calibration or analog
        // balance scales the matrix's rows, which the develop matrix
        // normalizes away; any other calibration is declined. The DNG
        // model takes any.
        let diagonal = |m: &Option<Vec<f64>>| m.as_deref().is_none_or(|m| m.len() == 9 && (0..9).all(|k| k % 4 == 0 || m[k] == 0.0));
        if opts.libraw_color && !dng.camera_calibration.iter().all(diagonal) {
            return Err(Error::Unsupported("a camera calibration that mixes colors"));
        }
        let mut table_period = 1;
        if dng.format == Format::DngDct {
            // Tiles of DCT JPEG (dct_dng.rs), each as the files seen show.
            for &(at, len) in &dng.pieces.spans {
                crate::dct_dng::check(bytes.get(at..at + len).ok_or(Error::Corrupt("a tile past the end of the file"))?, (dng.pieces.width, dng.pieces.height))?;
            }
        } else if dng.compression == 7 && !matches!(dng.coding, Coding::Hasselblad(_)) {
            // LibRaw reads a tile whose JPEG line, times its components,
            // spans the raw image's width as two tile rows a line, for one
            // writer's layout; such files stay LibRaw's.
            let (at, len) = dng.pieces.spans[0];
            let f = crate::ljpeg::frame(&bytes[at..at + len])?;
            if f.width * f.components * f.height != dng.pieces.width * dng.pieces.height {
                return Err(Error::Unsupported("a tile's JPEG frame is not the tile's size"));
            }
            table_period = crate::ljpeg::table_period(&f);
            // A DNG before 1.1 whose codes give a difference 16 bits: LibRaw
            // reads its 16 bits (found against a file of one), not read so
            // here.
            if dng.is_dng() && dng.version < [1, 1, 0, 0] {
                for &(at, len) in &dng.pieces.spans {
                    if crate::ljpeg::has_sixteen(&bytes[at..at + len]).unwrap_or(true) {
                        return Err(Error::Unsupported("a DNG 1.0 lossless JPEG with 16-bit differences"));
                    }
                }
            }
            if dng.coding == Coding::Tiff && f.components > 1 && f.components * f.components * f.width == dng.width {
                return Err(Error::Unsupported("a tile layout LibRaw reads its own way"));
            }
        }
        if !opts.camera_matrix {
            return Err(Error::Unsupported("a develop without the camera's matrix"));
        }
        if !matches!(opts.highlight, 0 | 2) {
            return Err(Error::Unsupported("a highlight rebuild"));
        }
        if !opts.half_size && opts.demosaic != -1 {
            return Err(Error::Unsupported("a demosaic other than the default"));
        }
        // A file that states no balance develops in daylight, as LibRaw
        // falls back to it: the neutral of the camera's D65 calibration.
        // Or, for a camera without a matrix, 1 for each channel.
        // Without the camera's balance (the Source section's As-shot white
        // balance off), daylight too, from the start: a neutral decode for
        // the Color section to balance.
        let daylight = if !opts.camera_wb {
            Some(matrix_neutral(&dng).unwrap_or_else(|| vec![1.0; 3]))
        } else if dng.as_shot_neutral.is_none() && dng.cam_mul.is_none() {
            daylight_neutral(&dng).or_else(|| (!dng.is_dng() && dng.color_matrix.iter().all(|m| m.is_none())).then(|| vec![1.0; 3]))
        } else {
            None
        };
        let stated = if opts.camera_wb { dng.as_shot_neutral.as_deref() } else { None };
        let neutral = stated.or(daylight.as_deref()).filter(|n| n.len() == 3 && n.iter().all(|&v| v > 0.0)).ok_or(Error::Unsupported("no AsShotNeutral"))?;
        // A DNG's: the reciprocal in single precision, as LibRaw takes it;
        // another format's as the file states it.
        let inv = |v: f64| 1.0f32 / v as f32;
        let cam_mul = dng.cam_mul.filter(|_| opts.camera_wb).unwrap_or([inv(neutral[0]), inv(neutral[1]), inv(neutral[2]), inv(neutral[1])]);
        let rgb_cam = develop_matrix(&dng, [neutral[0], neutral[1], neutral[2]], opts.libraw_color)?.map(|row| row.map(|v| v as f32));
        let (br, bc) = dng.black_dim;
        // The black pattern over its own period and the CFA's, so one
        // lookup serves both.
        let n = if x_trans { 6 } else { 2 };
        let (rows, cols) = (lcm(br, n), lcm(bc, n));
        if rows * cols > 4096 {
            return Err(Error::Unsupported("a black level pattern this large"));
        }
        // A float frame's levels on its samples' scale (float_scale).
        let scale = float_scale(&dng);
        let black = (0..rows).flat_map(|i| (0..cols).map(move |j| (i, j))).map(|(i, j)| (dng.black_level(i, j) * scale).min(65535.0) as u32).collect();
        let white = if scale == 1.0 { white_level(&dng)? } else { 65535 };
        // Other opcodes are left alone, as heeler-raw leaves them around
        // LibRaw's develop.
        let gains2 = gain_map::parse_list(&dng.opcodes[1]);
        let stage3 = gain_map::parse_list3(&dng.opcodes[2]);
        Ok(Plan { top: t, left: l, width: r - l, height: b - t, pattern, xtrans, black, black_rows: rows, black_cols: cols, white, cam_mul, rgb_cam, srgb_cam: None, flip: dng.flip(), gains2, stage3, table_period, four: None, dng })
    }

    /// The plan for an image of three samples a pixel (a Canon sRAW): no
    /// CFA and no black level, the camera's balance and matrix as for its
    /// raw frames. LibRaw develops it whole at either size.
    fn three_colors(dng: Dng, opts: &Opts) -> Result<Plan, Error> {
        if !opts.camera_matrix {
            return Err(Error::Unsupported("a develop without the camera's matrix"));
        }
        if !matches!(opts.highlight, 0 | 2) {
            return Err(Error::Unsupported("a highlight rebuild"));
        }
        // A linear DNG's black level, one for every sample or one each
        // (BlackLevel over a 1 by 1 repeat): subtracted from each channel
        // before the scale, as from a mosaic's sites. Any other black is
        // declined.
        let linear = matches!(dng.coding, Coding::Tiff) && dng.photometric == 34892 && dng.samples == 3;
        let black: Vec<u32> = match dng.black.len() {
            _ if dng.black.iter().chain(&dng.black_delta_h).chain(&dng.black_delta_v).all(|&b| b == 0.0) => vec![0; 3],
            1 | 3 if linear && dng.black_dim == (1, 1) && dng.black_delta_h.iter().chain(&dng.black_delta_v).all(|&d| d == 0.0) => {
                (0..3).map(|k| dng.black[k % dng.black.len()].clamp(0.0, 65535.0) as u32).collect()
            }
            _ => return Err(Error::Unsupported("a three-color image with a black level")),
        };
        // A lossy DNG's black goes into its curves, before their
        // polynomials (lossy_levels), and none is left to take off.
        let black = if dng.compression == 34892 { vec![0; 3] } else { black };
        let (t, l, b, r) = dng.active;
        // A DNG stating its white as a chromaticity (AsShotWhiteXY) instead
        // (a scanner's): the neutral its color matrix gives that white.
        // Without the camera's balance, a DNG's from daylight; the other
        // three-color codings (a Canon sRAW, Sony's M and S sizes, Nikon's
        // small raws) keep theirs, which their samples carry already.
        let daylight = (!opts.camera_wb && dng.is_dng()).then(|| matrix_neutral(&dng).unwrap_or_else(|| vec![1.0; 3]));
        let neutral = daylight.clone().or_else(|| dng.as_shot_neutral.clone()).or_else(|| xy_neutral(&dng)).filter(|n| n.len() == 3 && n.iter().all(|&v| v > 0.0)).ok_or(Error::Unsupported("no AsShotNeutral"))?;
        // A DNG's: the reciprocal in single precision, as LibRaw takes it.
        let inv = |v: f64| 1.0f32 / v as f32;
        let cam_mul = dng.cam_mul.filter(|_| daylight.is_none()).or_else(|| dng.is_dng().then(|| [inv(neutral[0]), inv(neutral[1]), inv(neutral[2]), inv(neutral[1])])).ok_or(Error::Unsupported("no stated white balance"))?;
        let rgb_cam = develop_matrix(&dng, [neutral[0], neutral[1], neutral[2]], opts.libraw_color)?.map(|row| row.map(|v| v as f32));
        // A lossy DNG's samples come through its curves to 16 bits, whatever
        // its WhiteLevel (LibRaw's maximum is 65535).
        let white = if dng.compression == 34892 { 65535 } else { white_level(&dng)? };
        // A DNG's OpcodeList3 (lens shading), applied between the
        // highlights and the matrix as on a mosaic's develop.
        let stage3 = if dng.is_dng() { gain_map::parse_list3(&dng.opcodes[2]) } else { Vec::new() };
        // A linear DNG's OpcodeList2 GainMaps, applied to each plane once
        // the black is off, before the brightest sample is found, where a
        // mosaic's are applied. Left out, a gain the file requires is
        // lost. A lossy DNG's list holds its curves (lossy_dng.rs), which
        // decline any GainMap.
        let gains2 = if linear && dng.is_dng() { gain_map::parse_list(&dng.opcodes[1]) } else { Vec::new() };
        // The black, one a channel, in `black` (black_cols 3).
        Ok(Plan { top: t, left: l, width: r - l, height: b - t, pattern: [[0, 1], [1, 2]], xtrans: None, black, black_rows: 1, black_cols: 3, white, cam_mul, rgb_cam, srgb_cam: None, flip: dng.flip(), gains2, stage3, table_period: 1, four: None, dng })
    }

    /// A mosaic of four colors (Dng::four_colors): LibRaw's pattern, its
    /// black table and white level as for a Bayer mosaic, the balance as
    /// the file states it in LibRaw's color order, else daylight (the
    /// balance the matrix implies), and the 3 by 4 matrix from the camera's
    /// four rows of three (color::srgb_from_camera4, the values in single
    /// precision, as LibRaw holds its table's). LibRaw's color whatever
    /// `libraw_color` says: no DNG profile describes these cameras.
    fn four_colors(dng: Dng, opts: &Opts) -> Result<Plan, Error> {
        if !opts.camera_matrix {
            return Err(Error::Unsupported("a develop without the camera's matrix"));
        }
        if !matches!(opts.highlight, 0 | 2) {
            return Err(Error::Unsupported("a highlight rebuild"));
        }
        if !opts.half_size && opts.demosaic != -1 {
            return Err(Error::Unsupported("a demosaic other than the default"));
        }
        if dng.cfa.len() != 16 || dng.cfa.iter().any(|&c| c > 3) || (0..4).any(|c| !dng.cfa.contains(&c)) {
            return Err(Error::Unsupported("not a pattern of four colors"));
        }
        let (t, l, b, r) = dng.active;
        if t >= b || l >= r {
            return Err(Error::Corrupt("ActiveArea"));
        }
        let pattern8: [[u8; 2]; 8] = std::array::from_fn(|i| std::array::from_fn(|j| dng.color_at(t + i, l + j)));
        let m = dng.color_matrix[0].as_deref().filter(|m| m.len() == 12).ok_or(Error::Unsupported("no color matrix"))?;
        let cam_xyz: [[f64; 3]; 4] = std::array::from_fn(|i| std::array::from_fn(|j| m[i * 3 + j] as f32 as f64));
        let (rgb_cam4, implied) = crate::color::srgb_from_camera4(&cam_xyz).ok_or(Error::Unsupported("a singular color matrix"))?;
        let rgb_cam4 = rgb_cam4.map(|row| row.map(|v| v as f32));
        // Without the camera's balance, daylight's (the matrix's own).
        let cam_mul = dng.cam_mul.filter(|_| opts.camera_wb).unwrap_or(implied.map(|v| v as f32));
        let (br, bc) = dng.black_dim;
        let (rows, cols) = (lcm(br, 8), lcm(bc, 2));
        if rows * cols > 4096 {
            return Err(Error::Unsupported("a black level pattern this large"));
        }
        let black = (0..rows).flat_map(|i| (0..cols).map(move |j| (i, j))).map(|(i, j)| dng.black_at(i, j)).collect();
        let white = white_level(&dng)?;
        let pattern = [[pattern8[0][0], pattern8[0][1]], [pattern8[1][0], pattern8[1][1]]];
        let rgb_cam = rgb_cam4.map(|row| [row[0], row[1], row[2]]);
        let four = Some(Box::new(crate::four_color::Four { pattern: pattern8, rgb_cam: rgb_cam4 }));
        Ok(Plan { top: t, left: l, width: r - l, height: b - t, pattern, xtrans: None, black, black_rows: rows, black_cols: cols, white, cam_mul, rgb_cam, srgb_cam: None, flip: dng.flip(), gains2: Vec::new(), stage3: Vec::new(), table_period: 1, four, dng })
    }

    /// A monochrome sensor's plan (LinearRaw, one sample a pixel): its
    /// black level and white level, no white balance and no matrix, as
    /// LibRaw develops it (each sample's value in all three channels).
    fn monochrome(dng: Dng, opts: &Opts) -> Result<Plan, Error> {
        if !opts.camera_matrix {
            return Err(Error::Unsupported("a develop without the camera's matrix"));
        }
        if !matches!(opts.highlight, 0 | 2) {
            return Err(Error::Unsupported("a highlight rebuild"));
        }
        match (dng.sample_format, dng.compression, dng.predictor) {
            (1, 1 | 7, _) if (8..=16).contains(&dng.bits) => {}
            (1, 65535, _) if matches!(dng.coding, Coding::Pentax(_)) && (12..=14).contains(&dng.bits) => {}
            (3, 1, 1) | (3, 8, 3 | 34894 | 34895) if matches!(dng.bits, 16 | 24 | 32) && dng.linearization.is_none() => {}
            _ => return Err(Error::Unsupported("a monochrome frame's sample format, depth or compression not read here")),
        }
        if dng.black_delta_h.iter().chain(&dng.black_delta_v).any(|&d| d != 0.0) || dng.linearization.is_some() {
            return Err(Error::Unsupported("black level deltas"));
        }
        let (t, l, b, r) = dng.active;
        if t >= b || l >= r {
            return Err(Error::Corrupt("ActiveArea"));
        }
        let (br, bc) = dng.black_dim;
        if br == 0 || bc == 0 || dng.black.len() != br * bc {
            return Err(Error::Unsupported("a black level pattern not read here"));
        }
        // The pattern from the image area's top left, on the samples' scale
        // (float_scale for a float frame, 1 for integer).
        let scale = float_scale(&dng);
        let black: Vec<u32> = (0..br * bc).map(|k| (dng.black[((k / bc + t) % br) * bc + (k % bc + l) % bc] * scale).round().clamp(0.0, 65535.0) as u32).collect();
        let white = if scale == 1.0 { white_level(&dng)? } else { 65535 };
        let identity = [[1.0f32, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
        // OpcodeList3 on the one plane, as on a mosaic's three, and
        // OpcodeList2's GainMaps before the black comes off, as on a
        // mosaic's sites.
        let stage3 = gain_map::parse_list3(&dng.opcodes[2]);
        let gains2 = gain_map::parse_list(&dng.opcodes[1]);
        Ok(Plan { top: t, left: l, width: r - l, height: b - t, pattern: [[0, 0], [0, 0]], xtrans: None, black, black_rows: br, black_cols: bc, white, cam_mul: [1.0; 4], rgb_cam: identity, srgb_cam: None, flip: dng.flip(), gains2, stage3, table_period: 1, four: None, dng })
    }

    /// The plan writing Rec. 2020 primaries rather than sRGB's, so a
    /// color sRGB cannot hold keeps its saturation instead of meeting the
    /// develop's floor at zero: the color matrix taken on to Rec. 2020,
    /// the demosaic left judging by the sRGB one, so the detail is the
    /// same. False, the plan unchanged, for a monochrome frame (its gray
    /// is the same in both) or one widened already.
    pub fn widen_gamut(&mut self) -> bool {
        if self.mono() || self.srgb_cam.is_some() {
            return false;
        }
        let m = crate::color::mul3(&heeler_engine::Space::Rec2020.from_xyz(), &heeler_engine::Space::Rec709.to_xyz());
        let three = self.rgb_cam;
        self.rgb_cam = std::array::from_fn(|i| std::array::from_fn(|j| (0..3).map(|k| m[i][k] * three[k][j] as f64).sum::<f64>() as f32));
        if let Some(f) = self.four.as_mut() {
            let four = f.rgb_cam;
            f.rgb_cam = std::array::from_fn(|i| std::array::from_fn(|j| (0..3).map(|k| m[i][k] * four[k][j] as f64).sum::<f64>() as f32));
        }
        self.srgb_cam = Some(three);
        true
    }

    /// The matrix the demosaic judges edges by: always sRGB's.
    pub fn demosaic_cam(&self) -> &[[f32; 3]; 3] {
        self.srgb_cam.as_ref().unwrap_or(&self.rgb_cam)
    }

    /// Whether the image is one sample a pixel (monochrome).
    pub fn mono(&self) -> bool {
        self.dng.photometric == 34892 && self.dng.samples == 1
    }

    /// Whether the image is three samples a pixel (three_colors).
    pub fn three(&self) -> bool {
        matches!(self.dng.coding, Coding::Sraw(_) | Coding::SonyYcc(_) | Coding::Coolscan(_) | Coding::SonyArq(_) | Coding::NefSmall(_)) || matches!(self.dng.coding, Coding::KodakSmall(k, _) if k.three()) || (self.dng.photometric == 34892 && self.dng.samples == 3)
    }

    /// The output's size (turned when the file says so), non-square
    /// pixels made square as the develop's last step makes them.
    pub fn output_size(&self, half: bool) -> (usize, usize) {
        let (w, h) = self.demosaiced_size(half);
        if self.dng.default_scale == (1.0, 2.0) {
            if self.flip & 4 != 0 { (w * 2, h) } else { (w, h * 2) }
        } else if self.dng.default_scale == crate::kodak::DC120_SCALE {
            let (num, den) = crate::kodak::DC120_WIDEN;
            if self.flip & 4 != 0 { (w, (h * num + den / 2) / den) } else { ((w * num + den / 2) / den, h) }
        } else {
            (w, h)
        }
    }

    /// The demosaic's image (turned when the file says so), before any
    /// non-square pixels are made square.
    fn demosaiced_size(&self, half: bool) -> (usize, usize) {
        let (w, h) = if let Coding::SuperCcd(sc) = &self.dng.coding { crate::superccd::turned_size(&sc.layout) } else if half { self.half_size() } else { (self.width, self.height) };
        if self.flip & 4 != 0 { (h, w) } else { (w, h) }
    }

    /// The bytes a develop holds at its peak beyond the file: the mosaic,
    /// the output, the demosaic's workers and the tables.
    pub fn bytes(&self, half: bool) -> Result<usize, memory::MemoryError> {
        let (ow, oh) = self.demosaiced_size(half);
        // The unpack's buffers are gone before the demosaic's arrive.
        // The four-color demosaic holds nothing beyond the mosaic and output.
        let unpack = memory::sum([self.parallel_bytes()?, self.unpack_bytes()?])?;
        let working = unpack.max(if half || self.four.is_some() { 0 } else { self.demosaic_extra() });
        // A black measured on the border holds the whole frame a while.
        let frame = if self.dng.border_black || matches!(self.dng.coding, Coding::PhaseOne(_)) { memory::bytes(self.dng.width, self.dng.height, 1, 2)? } else { 0 };
        // A SuperCCD frame: its frame while it is placed, then the
        // demosaiced diagonal image while it is turned.
        let unturned = if let Coding::SuperCcd(sc) = &self.dng.coding { memory::bytes(self.width, self.height, 3, 2)? + memory::bytes(sc.frame.0, sc.frame.1, 1, 2)? } else { 0 };
        // Non-square pixels: the stretched image beside the one before it.
        let unstretched = if self.dng.default_scale == (1.0, 2.0) || self.dng.default_scale == crate::kodak::DC120_SCALE {
            let (sw, sh) = self.output_size(half);
            memory::bytes(sw, sh, 3, 2)?
        } else {
            0
        };
        // A pixel shift file holds four samples a pixel to blend (three
        // to clip), beyond the one counted.
        let shifted = if matches!(self.dng.coding, Coding::SonyArq(_)) { memory::bytes(self.width, self.height, 3, 2)? } else { 0 };
        memory::sum([memory::bytes(self.width, self.height, 1, 2)?, memory::bytes(ow, oh, 3, 2)?, working, TABLES, self.pixel_gains_bytes(half), frame, unstretched, unturned, shifted])
    }

    /// The image the stage 3 opcodes see: the active area, or at half size
    /// its whole 2 by 2 blocks (the half-size image's own size).
    fn stage3_size(&self, half: bool) -> (usize, usize) {
        if half { self.half_size() } else { (self.width, self.height) }
    }

    /// The half-size image's size, unturned. A Bayer area's odd last row
    /// or column has no block of its own and is left out, as LibRaw leaves
    /// it; an X-Trans area's makes blocks of its own, as LibRaw's does.
    fn half_size(&self) -> (usize, usize) {
        if self.three() || self.mono() {
            return (self.width, self.height);
        }
        if self.xtrans.is_some() { (self.width.div_ceil(2), self.height.div_ceil(2)) } else { (self.width / 2, self.height / 2) }
    }

    /// OpcodeList3 worked out for the develop's image: one plane for a
    /// monochrome frame, three for the rest. At half size each pixel is a
    /// 2 by 2 block of the active area, the maps' areas and pitches in the
    /// active area's rows and columns.
    pub fn pixel_gains(&self, half: bool) -> PixelGains {
        let (w, h) = self.stage3_size(half);
        let (full, scale) = ((self.width as u32, self.height as u32), if half && (w, h) != (self.width, self.height) { 2 } else { 1 });
        PixelGains::scaled(&self.stage3, w as u32, h as u32, if self.mono() { 1 } else { 3 }, scale, full)
    }

    /// What pixel_gains holds, without building it, and beside it a
    /// linear DNG's OpcodeList2 tables (gain_map::apply_planes).
    fn pixel_gains_bytes(&self, half: bool) -> usize {
        let (w, h) = self.stage3_size(half);
        let stage2 = if self.three() { gain_map::planes_bytes(&self.gains2, self.width as u32, self.height as u32, 3) } else { 0 };
        PixelGains::bytes(&self.stage3, w as u32, h as u32, if self.mono() { 1 } else { 3 }).saturating_add(stage2)
    }

    /// Whether the unpack reads each piece's code stream across the cores
    /// (lossless JPEG in fewer pieces than there are cores) rather than
    /// the pieces side by side.
    pub fn parallel_pieces(&self) -> bool {
        self.dng.compression == 7 && self.dng.pieces.spans.len() < rayon::current_num_threads()
    }

    /// Whether the samples are floats.
    pub fn float(&self) -> bool {
        self.dng.sample_format == 3
    }

    /// What reading one piece across the cores holds: its samples, the
    /// differences each worker reads (a piece's worth for each place in the
    /// Huffman tables' cycle, and a little more where pieces are read
    /// again), and the code stream unstuffed.
    fn parallel_bytes(&self) -> Result<usize, memory::MemoryError> {
        if self.float() {
            // A piece at a time a worker: its floats and its inflated bytes.
            let d = &self.dng;
            let piece = memory::bytes(d.pieces.width, d.pieces.height, 1, 4 + d.bits as usize / 8)?;
            return memory::bytes(rayon::current_num_threads().min(d.pieces.spans.len()), 1, 1, piece);
        }
        if !self.parallel_pieces() {
            return Ok(0);
        }
        let d = &self.dng;
        let largest = d.pieces.spans.iter().map(|&(_, n)| n).max().unwrap_or(0);
        let samples = memory::bytes(d.pieces.width, d.pieces.height, 1, 2)?;
        // The differences, read once for each place in the tables' cycle,
        // and a little more where pieces are read again.
        let diffs = memory::bytes(samples, self.table_period, 1, 1)?;
        memory::sum([samples, diffs + samples / 2, largest, rayon::current_num_threads() * 64 * 4096 + 65536])
    }

    /// What the unpack holds at its peak beyond the mosaic, for the codings
    /// whose decoders keep more than the frame's samples: bytes a pixel of
    /// the frame, measured as the most any file of the two corpora held
    /// (a counting allocator around each develop, every camera at both
    /// sizes) and a quarter more. A Huffman stream read across the cores
    /// keeps each piece's differences once for each of its codes, beside
    /// the differences in order (Nikon's in 16 bits, Pentax's in 32);
    /// C-RAW's wavelet keeps its bands in 32 bits; Nikon's High Efficiency
    /// coding keeps every precinct's rows and the four planes they make
    /// in 32 bits, 8 bytes a pixel (by count, not yet by measure);
    /// a three-color image is read whole, then copied to its area.
    fn unpack_bytes(&self) -> Result<usize, memory::MemoryError> {
        let per_pixel = match &self.dng.coding {
            Coding::NikonHuffman(_) => 13,
            Coding::NikonHe => 10,
            Coding::Pentax(_) => 13,
            Coding::CrxWavelet(_) => 20,
            Coding::KodakSmall(..) => 12,
            Coding::CanonCrw(_) => 9,
            Coding::Tiff if self.dng.samples == 3 => 6,
            Coding::Tiff if self.dng.compression == 7 => 6,
            Coding::Tiff if self.dng.compression == 9 => 5,
            Coding::Coolscan(_) | Coding::NefSmall(_) | Coding::SonyYcc(_) => 5,
            Coding::Fuji(_) | Coding::Samsung(_) | Coding::Slices(_) => 4,
            Coding::Arw1 | Coding::Kodak65000(_) | Coding::Dc120 { .. } => 1,
            _ => 0,
        };
        memory::bytes(self.dng.width, self.dng.height, 1, per_pixel)
    }

    /// The demosaic's buffers beyond the mosaic and output: one set a
    /// worker, and the list of tiles they take.
    pub fn demosaic_extra(&self) -> usize {
        let workers = rayon::current_num_threads() * if self.xtrans.is_some() { crate::xtrans::worker_bytes() } else { ahd::worker_bytes() };
        workers + ahd::tile_list_bytes(self.width, self.height)
    }
}

/// How far (mean CIEDE2000 over the Classic chart's patches) a profile's
/// ForwardMatrix may develop colors from its own ColorMatrix before the
/// ForwardMatrix is taken for a placeholder. Profiles made with care agree
/// within about 3; some hand-made and phone profiles carry a ForwardMatrix
/// that does not describe the camera.
const FORWARD_AGREEMENT: f64 = 5.0;

/// The develop matrix by the DNG specification's color model for the
/// shot's white: the profile's two calibrations weighted by that white's
/// color temperature, through the ForwardMatrix where the profile has one
/// that agrees with its ColorMatrix (FORWARD_AGREEMENT), else through the
/// ColorMatrix. A profile that also has hue and saturation or look tables
/// is taken through its ColorMatrix too, since such a profile's
/// ForwardMatrix can leave most of the color to the tables, which this
/// develop does not apply.
fn dng_color(dng: &Dng, neutral: [f64; 3]) -> Result<[[f64; 3]; 3], Error> {
    let profile = dng.profile();
    let by_color = crate::color::Profile { forward_matrix: [None, None], ..profile.clone() };
    let color = crate::color::camera_to_xyz_d50(&by_color, neutral).ok_or(Error::Unsupported("no usable color matrix"))?;
    let forward = (profile.forward_matrix[0].is_some() && !dng.profile_tables)
        .then(|| crate::color::camera_to_xyz_d50(&profile, neutral))
        .flatten()
        .filter(|f| crate::color::disagreement(&color, f).is_some_and(|d| d <= FORWARD_AGREEMENT));
    crate::color::srgb_from_balanced(&forward.unwrap_or(color), neutral).ok_or(Error::Unsupported("a color matrix that loses the white"))
}

/// The camera (white-balanced) to linear sRGB matrix a develop of `dng`
/// multiplies by, for the camera white `neutral`: the DNG model's, or with
/// `libraw_color` LibRaw's (the daylight ColorMatrix alone; where the file
/// has more than one, its values in single precision, as LibRaw then
/// holds them, which the corpus bears out on every file but one).
pub fn develop_matrix(dng: &Dng, neutral: [f64; 3], libraw_color: bool) -> Result<[[f64; 3]; 3], Error> {
    // A camera LibRaw develops without a matrix (cameras.rs's rows without
    // one): its own colors, as they are.
    if !dng.is_dng() && dng.color_matrix.iter().all(|m| m.is_none()) {
        return Ok([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]);
    }
    if libraw_color {
        let single = dng.color_matrix.iter().filter(|m| m.is_some()).count() > 1;
        let cm = dng.color_matrix().ok_or(Error::Unsupported("no color matrix"))?.map(|r| r.map(|v| if single { v as f32 as f64 } else { v }));
        Ok(crate::color::srgb_from_camera(&cm).ok_or(Error::Unsupported("a singular color matrix"))?.0)
    } else {
        dng_color(dng, neutral)
    }
}

/// The linearization table and Lab table, at most.
const TABLES: usize = 65536 * 2 + 65536 * 4 + 4096;

fn lcm(a: usize, b: usize) -> usize {
    let (mut x, mut y) = (a, b);
    while y != 0 {
        (x, y) = (y, x % y);
    }
    a / x * b
}

/// Where a develop's time went.
#[derive(Clone, Copy, Debug, Default)]
pub struct Times {
    pub open: f64,
    pub unpack: f64,
    pub develop: f64,
}

/// The develop's output: what heeler-raw hands its callers.
pub struct Image {
    pub width: usize,
    pub height: usize,
    pub rgb: Vec<u16>,
    pub headroom: f32,
}


/// Writes `samples`, which start at raw image row `r` and column `c`, into
/// the active area's mosaic: the part inside it, through the
/// linearization table when there is one.
#[inline]
fn put_run(out: Out, p: &Plan, r: usize, c: usize, samples: &[u16], lin: Option<&[u16]>) {
    if r < p.top || r >= p.top + p.height {
        return;
    }
    let from = p.left.saturating_sub(c);
    let to = samples.len().min((p.left + p.width).saturating_sub(c));
    if from >= to {
        return;
    }
    let at = (r - p.top) * p.width + (c + from - p.left);
    // SAFETY: the run lies inside the active area's row r, and each pixel
    // belongs to exactly one tile or strip.
    let dst = unsafe { std::slice::from_raw_parts_mut(out.at(at), to - from) };
    match lin {
        Some(t) => {
            let last = t.len() - 1;
            for (d, &v) in dst.iter_mut().zip(&samples[from..to]) {
                *d = t[(v as usize).min(last)];
            }
        }
        None => dst.copy_from_slice(&samples[from..to]),
    }
}

/// put_run for samples two columns apart: samples[i] at row r, column
/// c + 2i, those inside the active area.
fn put_sites(out: Out, p: &Plan, r: usize, c: usize, samples: &[u16]) {
    if r < p.top || r >= p.top + p.height {
        return;
    }
    let row = (r - p.top) * p.width;
    for (i, &v) in samples.iter().enumerate() {
        let col = c + 2 * i;
        if col < p.left {
            continue;
        }
        if col >= p.left + p.width {
            break;
        }
        // SAFETY: inside the active area's row r; each site belongs to
        // exactly one plane.
        unsafe { *out.at(row + col - p.left) = v };
    }
}

/// The active area's samples through the linearization table, the tiles
/// or strips decoded side by side.
pub fn unpack(bytes: &[u8], p: &Plan, stop: Option<&AtomicBool>) -> Result<Vec<u16>, Error> {
    let d = &p.dng;
    let mut cfa = memory::vector(p.width * p.height, 0u16, "RAW mosaic")?;
    let out = Out(cfa.as_mut_ptr());
    let (pw, ph) = (d.pieces.width, d.pieces.height);
    let across = d.width.div_ceil(pw);
    let lin = d.linearization.as_deref().filter(|t| !t.is_empty());
    let origin = |i: usize| ((i / across) * ph, (i % across) * pw);
    if p.float() {
        // Floats, a piece a worker, each sample's whole part taken once it
        // is brought to the integers' range (float_scale). A sample under
        // 0 (noise below the black) is 0.
        let scale = float_scale(d) as f32;
        let little = bytes.starts_with(b"II");
        d.pieces.spans.par_iter().enumerate().try_for_each(|(i, &(at, len))| -> Result<(), Error> {
            stopped(stop)?;
            let data = &bytes[at..at + len];
            let v = if d.compression == 8 { crate::deflate::floats(data, pw, ph, d.bits, d.predictor)? } else { crate::deflate::uncompressed_floats(data, pw, ph, d.bits, little)? };
            let (r0, c0) = origin(i);
            let (rows, cols) = ((v.len() / pw).min(d.height.saturating_sub(r0)), pw.min(d.width - c0));
            if r0 + v.len() / pw < (r0 + ph).min(d.height) {
                return Err(Error::Corrupt("a piece shorter than its rows"));
            }
            let mut line = vec![0u16; pw];
            for tr in 0..rows {
                for (dst, &x) in line.iter_mut().zip(&v[tr * pw..tr * pw + cols]) {
                    // Past either end, or not a number (0): the cast's own
                    // limits.
                    *dst = (x * scale) as u16;
                }
                put_run(out, p, r0 + tr, c0, &line[..cols], None);
            }
            Ok(())
        })?;
        return Ok(cfa);
    }
    if d.compression == 9 {
        // GoPro's VC-5 tile, decoded whole: 14-bit for an RGGB sensor, 12
        // for any other, as GoPro's reader asks.
        let (at, len) = d.pieces.spans[0];
        let tile = bytes.get(at..at + len).ok_or(Error::Corrupt("a tile past the end of the file"))?;
        stopped(stop)?;
        let samples = crate::vc5::decode_until(tile, d.width, d.height, d.cfa == [0, 1, 1, 2], stop)?;
        stopped(stop)?;
        (0..d.height).into_par_iter().for_each(|r| put_run(out, p, r, 0, &samples[r * d.width..(r + 1) * d.width], lin));
        return Ok(cfa);
    }
    if d.compression == 1 && matches!(d.coding, Coding::Tiff | Coding::PackedLow | Coding::BigWords | Coding::LittleWords | Coding::Epson | Coding::TwoFields | Coding::SwappedWords) {
        // Uncompressed: every row of every piece found by arithmetic, so
        // the rows go side by side even when the file is one strip.
        let bits = d.bits as usize;
        let row_bytes = if d.coding == Coding::Epson { crate::plain::epson_row_bytes(pw) } else { (pw * bits).div_ceil(8) };
        let little = (bytes.starts_with(b"II") && d.coding != Coding::BigWords) || d.coding == Coding::LittleWords;
        let rows: Vec<(usize, usize)> = (0..d.pieces.spans.len()).flat_map(|i| (0..ph).map(move |r| (i, r))).collect();
        rows.par_chunks(64).try_for_each(|chunk| -> Result<(), Error> {
            stopped(stop)?;
            let mut line = vec![0u16; pw];
            let mut swapped = Vec::new();
            for &(i, tr) in chunk {
                let (r0, c0) = origin(i);
                if d.coding != Coding::TwoFields && (r0 + tr < p.top || r0 + tr >= p.top + p.height) {
                    continue;
                }
                let (at, len) = d.pieces.spans[i];
                let Some(row) = bytes[at..at + len].get(tr * row_bytes..(tr + 1) * row_bytes) else {
                    // A last strip shorter than its rows per strip ends here.
                    if r0 + tr < d.height {
                        return Err(Error::Corrupt("a strip shorter than its rows"));
                    }
                    continue;
                };
                if d.coding == Coding::PackedLow {
                    unpack_row_low(row, bits, &mut line);
                } else if d.coding == Coding::Epson {
                    crate::plain::unpack_epson_row(row, &mut line);
                } else if d.coding == Coding::SwappedWords {
                    // Each pair of bytes swapped, then one stream.
                    swapped.clear();
                    swapped.extend(row.chunks(2).flat_map(|p| p.iter().rev().copied()));
                    unpack_row(&swapped, bits, false, &mut line);
                } else {
                    unpack_row(row, bits, little, &mut line);
                }
                // Two fields: the stored row's frame row.
                let fr = if d.coding == Coding::TwoFields {
                    let half = d.height.div_ceil(2);
                    if tr < half { 2 * tr } else { 2 * (tr - half) + 1 }
                } else {
                    r0 + tr
                };
                put_run(out, p, fr, c0, &line, lin);
            }
            Ok(())
        })?;
        return Ok(cfa);
    }
    if d.format == Format::DngDct {
        // Tiles of DCT JPEG (dct_dng.rs), a tile a worker.
        d.pieces.spans.par_iter().enumerate().try_for_each(|(i, &(at, len))| -> Result<(), Error> {
            stopped(stop)?;
            let tile = crate::dct_dng::decode(bytes.get(at..at + len).ok_or(Error::Corrupt("a tile past the end of the file"))?, (pw, ph))?;
            let (r0, c0) = origin(i);
            let cols = pw.min(d.width.saturating_sub(c0));
            for (tr, row) in tile.chunks_exact(pw).enumerate() {
                put_run(out, p, r0 + tr, c0, &row[..cols], lin);
            }
            Ok(())
        })?;
        return Ok(cfa);
    }
    let decode_piece = |i: usize, data: &[u8]| -> Result<(), Error> {
        let (r0, c0) = origin(i);
        // The samples run on across the piece's rows, a JPEG line covering
        // one row, two, or half of one.
        let (mut tr, mut tc) = (0usize, 0usize);
        crate::ljpeg::decode_until(data, stop, |_, line| {
            let mut rest = line;
            while !rest.is_empty() {
                let n = rest.len().min(pw - tc);
                put_run(out, p, r0 + tr, c0 + tc, &rest[..n], lin);
                rest = &rest[n..];
                tc += n;
                if tc == pw {
                    tc = 0;
                    tr += 1;
                }
            }
        })?;
        Ok(())
    };
    if d.coding == Coding::SonyTiles {
        // Each tile's JPEG line is two rows of the tile: components 0 and 1
        // side by side, then 2 and 3.
        d.pieces.spans.par_iter().enumerate().try_for_each(|(i, &(at, len))| -> Result<(), Error> {
            stopped(stop)?;
            let (r0, c0) = origin(i);
            let (mut top, mut bottom) = (vec![0u16; pw], vec![0u16; pw]);
            crate::ljpeg::decode(&bytes[at..at + len], |y, line| {
                for (x, px) in line.chunks_exact(4).enumerate().take(pw / 2) {
                    top[2 * x] = px[0];
                    top[2 * x + 1] = px[1];
                    bottom[2 * x] = px[2];
                    bottom[2 * x + 1] = px[3];
                }
                put_run(out, p, r0 + 2 * y, c0, &top, lin);
                put_run(out, p, r0 + 2 * y + 1, c0, &bottom, lin);
            })?;
            Ok(())
        })?;
        return Ok(cfa);
    }
    if let Coding::Crx(planes) = &d.coding {
        // The planes side by side, each line's samples to every second
        // column of every second row of its tile.
        planes.par_iter().try_for_each(|pl| -> Result<(), Error> {
            stopped(stop)?;
            crate::crx::decode_plane(&bytes[pl.at..pl.at + pl.len], pl.width, pl.height, d.bits, stop, |y, line| {
                put_sites(out, p, pl.y0 + 2 * y + pl.site.0, pl.x0 + pl.site.1, line);
            })
        })?;
        return Ok(cfa);
    }
    if let Coding::CrxWavelet(w) = &d.coding {
        let bands_of = |site: usize| -> Result<Vec<[crate::crx::Band; 10]>, Error> {
            w.sites[site]
                .iter()
                .map(|bands| -> Result<[crate::crx::Band; 10], Error> {
                    let v: Vec<_> = bands.iter().map(|b| crate::crx::Band { data: &bytes[b.at..b.at + b.len], q: b.q }).collect();
                    v.try_into().map_err(|_| Error::Corrupt("a C-RAW tile's plane without ten subbands"))
                })
                .collect()
        };
        let quants = |site: usize| -> [crate::crx_more::BandQuant; 10] { std::array::from_fn(|i| crate::crx_more::BandQuant { field: w.sites[site][0][i].q, offset: w.sites[site][0][i].offset }) };
        if w.encoding == 3 {
            // Luma, color differences and the greens' difference, each
            // plane rebuilt whole, then turned to the four sites.
            let map = w.map.as_ref().ok_or(Error::Corrupt("an encoding-3 C-RAW frame without its map"))?;
            let planes: Vec<Vec<i32>> = (0..4)
                .into_par_iter()
                .map(|plane| -> Result<Vec<i32>, Error> {
                    stopped(stop)?;
                    let tiles = bands_of(plane)?;
                    let bands = tiles.first().ok_or(Error::Corrupt("an encoding-3 C-RAW frame without a tile"))?;
                    crate::crx_more::rebuild_plane(bands, w.width, w.height, d.bits, w.low_lossless[plane], &crate::crx_more::map_steps(map, quants(plane)), stop)
                })
                .collect::<Result<_, _>>()?;
            let sites = crate::crx_more::ycc_sites([&planes[0], &planes[1], &planes[2], &planes[3]], d.bits);
            for (site, plane) in sites.iter().enumerate() {
                let (dy, dx) = (site >> 1, site & 1);
                for y in 0..w.height {
                    put_sites(out, p, 2 * y + dy, dx, &plane[y * w.width..(y + 1) * w.width]);
                }
            }
            return Ok(cfa);
        }
        // The four planes side by side, each rebuilt whole, then its rows
        // to every second column of every second row.
        (0..4).into_par_iter().try_for_each(|site| -> Result<(), Error> {
            stopped(stop)?;
            let tiles = bands_of(site)?;
            let plane = match &w.map {
                // The second version: each coefficient's step from the
                // tile's map of quantizers and its band's record.
                Some(map) => crate::crx::reconstruct_plane_with(&tiles, w.width, w.height, w.tile, d.bits, &crate::crx_more::map_steps(map, quants(site)), stop)?,
                None => crate::crx::reconstruct_plane(&tiles, w.width, w.height, w.tile, d.bits, stop)?,
            };
            let (dy, dx) = (site >> 1, site & 1);
            for y in 0..w.height {
                put_sites(out, p, 2 * y + dy, dx, &plane[y * w.width..(y + 1) * w.width]);
            }
            Ok(())
        })?;
        return Ok(cfa);
    }
    if let Coding::NikonHuffman(h) = &d.coding {
        // One stream, row after row.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        // Rows below the image area are not decoded: some files' streams
        // stop at its last row.
        crate::nef::decode(&bytes[at..at + len], d.width, d.height.min(p.top + p.height), h, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if d.coding == Coding::NikonHe {
        // One codestream, its slices across the cores; rows below the
        // image area are not handed over.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        crate::nef_he::decode(&bytes[at..at + len], d.width, d.height, d.height.min(p.top + p.height), stop, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::CanonCrw(c) = &d.coding {
        // One stream, row after row; rows below the image area are not
        // decoded.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        crate::crw::decode(&bytes[at..at + len], d.width, d.height.min(p.top + p.height), c, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::Fuji(f) = &d.coding {
        // Blocks of columns across the cores; rows below the image area
        // are not decoded.
        stopped(stop)?;
        crate::fuji::decode(bytes, f, d.height.min(p.top + p.height), stop, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::Headerless(layout) = &d.coding {
        // Rows found by arithmetic, across the cores; rows below the image
        // area are not decoded.
        stopped(stop)?;
        crate::headerless::decode(bytes, d.width, d.height, d.height.min(p.top + p.height), layout, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::PhaseOne(p1) = &d.coding {
        // Rows each at their own offset, across the cores; rows below the
        // image area are not decoded.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        crate::iiq::decode(&bytes[at..at + len], d.width, d.height.min(p.top + p.height), p1, stop, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::Pentax(code) = &d.coding {
        // One stream, row after row; rows below the image area are not
        // decoded.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        crate::pef::decode(&bytes[at..at + len], d.width, d.height.min(p.top + p.height), code, |r, line| put_run(out, p, r, 0, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::Olympus(layout) = d.coding {
        // One span (the fields: whole strips); rows below the image area
        // are not decoded.
        let (at, len) = d.pieces.spans[0];
        let data = bytes.get(at..at + len).unwrap_or(&[]);
        stopped(stop)?;
        let rows = d.height.min(p.top + p.height);
        let put = |r: usize, line: &[u16]| put_run(out, p, r, 0, line, lin);
        match layout {
            crate::orf::Olympus::Compressed(header) => crate::orf::decode(data, header, d.width, rows, stop, put)?,
            crate::orf::Olympus::Padded => crate::orf::decode_padded(data, d.width, rows, put)?,
            crate::orf::Olympus::Words => crate::orf::decode_words(data, d.width, rows, put)?,
            crate::orf::Olympus::Fields(per_strip) => crate::orf::decode_fields(bytes, &d.pieces.spans, d.width, d.height, rows, per_strip, put)?,
        }
        return Ok(cfa);
    }
    if let Coding::Panasonic(coding) = &d.coding {
        // Packets in one span, or tiles side by side; rows below the image
        // area are not decoded.
        stopped(stop)?;
        let rows = if coding.rows > 0 { coding.rows } else { d.height };
        crate::rw2::decode(bytes, &d.pieces.spans, d.width, rows.min(p.top + p.height), coding, stop, |r, c, line| put_run(out, p, r, c, line, lin))?;
        return Ok(cfa);
    }
    if let Coding::Hasselblad(h) = &d.coding {
        let (at, len) = d.pieces.spans[0];
        let data = &bytes[at..at + len];
        stopped(stop)?;
        if h.compressed {
            crate::hasselblad::decode(data, d.width, d.height.min(p.top + p.height), h.offset, stop, |r, line| put_run(out, p, r, 0, line, lin))?;
        } else {
            if len < d.width * d.height * 2 {
                return Err(Error::Corrupt("a Hasselblad strip shorter than its frame"));
            }
            (0..d.height.min(p.top + p.height)).into_par_iter().for_each(|r| {
                let mut line = vec![0u16; d.width];
                unpack_row(&data[r * d.width * 2..(r + 1) * d.width * 2], 16, h.little, &mut line);
                put_run(out, p, r, 0, &line, lin);
            });
        }
        return Ok(cfa);
    }
    if let Coding::Leaf { both_ends } = d.coding {
        // One tile, decoded whole (across the cores where the stream
        // allows), then each JPEG line to its frame row.
        let (at, len) = d.pieces.spans[0];
        let data = &bytes[at..at + len];
        stopped(stop)?;
        let mut samples = memory::vector(d.width * d.height, 0u16, "RAW lossless JPEG samples")?;
        if crate::ljpeg::decode_intervals_until(data, &mut samples, stop)?.is_none() && crate::ljpeg::decode_parallel_until(data, &mut samples, stop)?.is_none() {
            let mut k = 0;
            crate::ljpeg::decode_until(data, stop, |_, line| {
                let end = (k + line.len()).min(samples.len());
                samples[k..end].copy_from_slice(&line[..end - k]);
                k = end;
            })?;
        }
        stopped(stop)?;
        (0..d.height).into_par_iter().for_each(|y| put_run(out, p, crate::leaf::row_of(y, d.height, both_ends), 0, &samples[y * d.width..(y + 1) * d.width], lin));
        return Ok(cfa);
    }
    if let Coding::SuperCcd(sc) = &d.coding {
        // The frame, then its samples placed on the diagonal mosaic.
        let (fw, fh) = sc.frame;
        stopped(stop)?;
        let frame = std::sync::Mutex::new(memory::vector(fw * fh, 0u16, "RAW frame")?);
        crate::headerless::decode(bytes, fw, fh, fh, &sc.samples, |r, line| frame.lock().unwrap()[r * fw..(r + 1) * fw].copy_from_slice(&line[..fw]))?;
        let (diag, dw, _) = crate::superccd::place(&frame.into_inner().unwrap(), fw, fh, &sc.layout);
        diag.par_chunks(dw).enumerate().for_each(|(r, row)| put_run(out, p, r, 0, row, lin));
        return Ok(cfa);
    }
    if let Coding::Raw10 { stride } = d.coding {
        let (at, len) = d.pieces.spans[0];
        let data = &bytes[at..at + len];
        if data.len() < stride * d.height {
            return Err(Error::Corrupt("a raw frame past the end of the file"));
        }
        stopped(stop)?;
        (0..d.height).into_par_iter().for_each(|r| {
            let mut line = vec![0u16; d.width];
            crate::rpi::unpack_row(&data[r * stride..(r + 1) * stride], &mut line);
            put_run(out, p, r, 0, &line, lin);
        });
        return Ok(cfa);
    }
    if let Coding::Dc120 { jpeg } = d.coding {
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        let strip = &bytes[at..at + len];
        let all = if jpeg { crate::kodak_codec::decode_dc120_jpeg(strip) } else { crate::kodak_codec::decode_dc120(strip) }.map_err(|_| Error::Corrupt("a DC120 frame that does not decode"))?;
        stopped(stop)?;
        all.par_chunks(d.width).enumerate().for_each(|(r, row)| put_run(out, p, r, 0, row, lin));
        return Ok(cfa);
    }
    if let Coding::KodakSmall(k, frame) = d.coding {
        // Decoded whole (kodak_codec.rs), then each row.
        stopped(stop)?;
        let all = crate::headerless::decode_kodak(bytes, k, frame, (d.width, d.height))?;
        stopped(stop)?;
        all.par_chunks(frame.0).enumerate().for_each(|(r, row)| put_run(out, p, r, 0, row, lin));
        return Ok(cfa);
    }
    if let Coding::Kodak65000(k) = &d.coding {
        // Decoded whole (kodak_codec.rs), then each row.
        stopped(stop)?;
        let frame = crate::kodak_codec::decode_65000(bytes, k.start, &k.offsets, k.segment, d.width, d.height, Some(&k.curve)).map_err(|_| Error::Corrupt("a Kodak frame that does not decode"))?;
        stopped(stop)?;
        frame.par_chunks(d.width).enumerate().for_each(|(r, row)| put_run(out, p, r, 0, row, lin));
        return Ok(cfa);
    }
    if let Coding::Samsung(sc) = &d.coding {
        // Decoded whole (srw_codec.rs), then each row.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        let frame = crate::srw_codec::decode(bytes, &bytes[at..at + len], sc, d.width, d.height, stop).map_err(|_| stopped(stop).err().unwrap_or(Error::Corrupt("a Samsung frame that does not decode")))?;
        stopped(stop)?;
        frame.par_chunks(d.width).enumerate().for_each(|(r, row)| put_run(out, p, r, 0, row, lin));
        return Ok(cfa);
    }
    if d.coding == Coding::Arw1 {
        // Decoded whole (arw1.rs), then each row; rows below the image
        // area are left 0, as in LibRaw's frame.
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        let frame = crate::arw1::decode(&bytes[at..at + len], d.width, d.height, d.active.2).map_err(|_| Error::Corrupt("an ARW frame that does not decode"))?;
        stopped(stop)?;
        frame.par_chunks(d.width).enumerate().for_each(|(r, row)| put_run(out, p, r, 0, row, lin));
        return Ok(cfa);
    }
    if d.coding == Coding::SonyBlocks {
        let (at, len) = d.pieces.spans[0];
        stopped(stop)?;
        crate::sony::decode(&bytes[at..at + len], d.width, d.height, &|r, line| put_run(out, p, r, 0, line, lin));
        return Ok(cfa);
    }
    if let Coding::Slices([n, w, last]) = d.coding {
        // One strip, its samples in slices: decoded whole (across the cores
        // where the stream allows), then each frame row gathered from them.
        let (at, len) = d.pieces.spans[0];
        let data = &bytes[at..at + len];
        stopped(stop)?;
        let mut samples = memory::vector(d.width * d.height, 0u16, "RAW lossless JPEG samples")?;
        if crate::ljpeg::decode_intervals_until(data, &mut samples, stop)?.is_none() && crate::ljpeg::decode_parallel_until(data, &mut samples, stop)?.is_none() {
            let mut k = 0;
            crate::ljpeg::decode_until(data, stop, |_, line| {
                let end = (k + line.len()).min(samples.len());
                samples[k..end].copy_from_slice(&line[..end - k]);
                k = end;
            })?;
        }
        stopped(stop)?;
        let h = d.height;
        // A 3984-wide CR2 frame (the EOS-1D Mark III's) is laid out by
        // LibRaw two samples on: its first two samples dropped, every other
        // two places earlier (found against LibRaw's frame).
        if d.format == Format::Cr2 && d.width == 3984 {
            let mut frame = memory::vector(d.width * h + 2, 0u16, "RAW lossless JPEG samples")?;
            let mut base = 0;
            for s in 0..=n {
                let ws = if s < n { w } else { last };
                for r in 0..h {
                    frame[r * d.width + s * w..][..ws].copy_from_slice(&samples[base + r * ws..base + (r + 1) * ws]);
                }
                base += ws * h;
            }
            (0..h).into_par_iter().for_each(|r| put_run(out, p, r, 0, &frame[r * d.width + 2..(r + 1) * d.width + 2], lin));
            return Ok(cfa);
        }
        (0..h).into_par_iter().for_each(|r| {
            let mut base = 0;
            for s in 0..=n {
                let ws = if s < n { w } else { last };
                put_run(out, p, r, s * w, &samples[base + r * ws..base + (r + 1) * ws], lin);
                base += ws * h;
            }
        });
        return Ok(cfa);
    }
    if p.parallel_pieces() {
        // Fewer pieces than cores (often one strip): each piece's code
        // stream read across the cores (each restart interval from its own
        // marker, or pieces that fall into step), then its rows placed side
        // by side.
        let mut samples = memory::vector(pw * ph, 0u16, "RAW lossless JPEG samples")?;
        for (i, &(at, len)) in d.pieces.spans.iter().enumerate() {
            stopped(stop)?;
            let data = &bytes[at..at + len];
            if crate::ljpeg::decode_intervals_until(data, &mut samples, stop)?.is_none() && crate::ljpeg::decode_parallel_until(data, &mut samples, stop)?.is_none() {
                decode_piece(i, data)?;
                continue;
            }
            let (r0, c0) = origin(i);
            samples.par_chunks(pw).enumerate().for_each(|(tr, row)| put_run(out, p, r0 + tr, c0, row, lin));
        }
        return Ok(cfa);
    }
    d.pieces.spans.par_iter().enumerate().try_for_each(|(i, &(at, len))| -> Result<(), Error> {
        stopped(stop)?;
        decode_piece(i, &bytes[at..at + len])
    })?;
    Ok(cfa)
}

/// The masked border's columns a black level is measured over: those
/// left of the image area, two in from either side (the outermost and
/// those next to the image can carry light).
const BORDER_MARGIN: usize = 2;

/// The frame's black level from its masked border: for each site of the
/// 2 by 2 pattern (counted from the image area's top left), the rounded
/// mean of the masked columns left of the area, over the area's rows.
/// A headerless file's border takes in light in places (the firmware's
/// frames differ from camera to camera, and LibRaw names some by another
/// camera's size): its black is measured over the masked columns on
/// either side of the area that read darkest, within 6 of the darkest
/// (columns below 16 are dead, not dark), each site's mean rounded down.
pub fn border_black(frame: &[u16], frame_width: usize, p: &Plan) -> Result<[u32; 4], Error> {
    // A Hasselblad frame's masked areas, as it states them.
    if let Coding::Hasselblad(h) = &p.dng.coding {
        return crate::hasselblad::masked_black(frame, frame_width, &h.masked, p.top, p.left).ok_or(Error::Corrupt("empty masked areas"));
    }
    let left: Vec<usize> = (BORDER_MARGIN..p.left.saturating_sub(BORDER_MARGIN)).collect();
    // Where the left border is too narrow to measure (a CRW of the Pro1 or
    // S30), the darkest columns of both, as a headerless file's.
    // A four-color CRW (the G1's, left border 4 columns): the first run of
    // live columns right of the area, up to the first dead one,
    // two in from either end (found on its one file: LibRaw's 31 at every
    // site).
    let cols = if p.four.is_some() && left.len() < 4 {
        right_band(frame, frame_width, p)
    } else if p.dng.format == Format::Headerless || left.len() < 4 {
        darkest_columns(frame, frame_width, p)
    } else {
        left
    };
    if cols.len() < 4 {
        return Err(Error::Unsupported("no masked border to measure black on"));
    }
    let (sum, n) = (p.top..p.top + p.height)
        .into_par_iter()
        .map(|r| {
            let mut sum = [0u64; 4];
            let mut n = [0u64; 4];
            for &c in &cols {
                // The site counted from the area's top left (c - left has
                // the parity of c + left).
                let k = ((r - p.top) & 1) << 1 | ((c + p.left) & 1);
                sum[k] += frame[r * frame_width + c] as u64;
                n[k] += 1;
            }
            (sum, n)
        })
        .reduce(|| ([0; 4], [0; 4]), |a, b| ([0, 1, 2, 3].map(|i| a.0[i] + b.0[i]), [0, 1, 2, 3].map(|i| a.1[i] + b.1[i])));
    // The mean rounded (a CRW's, as LibRaw takes it, and a headerless
    // file's rounded down).
    let half = if matches!(p.dng.format, Format::Crw | Format::Headerless) { 0 } else { 1 };
    Ok([0, 1, 2, 3].map(|i| ((sum[i] + half * n[i] / 2) / n[i].max(1)) as u32))
}

/// The live masked columns right of the image area up to the first dead
/// one (reading under three quarters of the column two in, over the
/// area's rows), two in from either end (border_black).
fn right_band(frame: &[u16], frame_width: usize, p: &Plan) -> Vec<usize> {
    let start = p.left + p.width;
    let mean = |c: usize| (p.top..p.top + p.height).map(|r| frame[r * frame_width + c] as u64).sum::<u64>() as f64 / p.height.max(1) as f64;
    let live = mean(start + BORDER_MARGIN) * 0.75;
    let end = (start..frame_width).find(|&c| mean(c) < live).unwrap_or(frame_width);
    (start + BORDER_MARGIN..end.saturating_sub(BORDER_MARGIN)).collect()
}

/// The masked columns left and right of the image area that read darkest
/// over its rows (border_black).
fn darkest_columns(frame: &[u16], frame_width: usize, p: &Plan) -> Vec<usize> {
    let border: Vec<usize> = (0..p.left).chain(p.left + p.width..frame_width).collect();
    let mean = |c: usize| (p.top..p.top + p.height).map(|r| frame[r * frame_width + c] as u64).sum::<u64>() as f64 / p.height.max(1) as f64;
    let means: Vec<(usize, f64)> = border.par_iter().map(|&c| (c, mean(c))).filter(|&(_, m)| m >= 16.0).collect();
    let darkest = means.iter().map(|&(_, m)| m).fold(f64::MAX, f64::min);
    means.into_iter().filter(|&(_, m)| m <= darkest + 6.0).map(|(c, _)| c).collect()
}

/// LibRaw takes a Panasonic file's samples of 0 as bad ones: each becomes
/// the mean, rounded down, of the samples of its color two rows or columns
/// away (and diagonally) inside the image area that are not 0, in the
/// order the rows run, as found against LibRaw's mosaic before its
/// demosaic; so a headerless file whose layout says so (headerless.rs).
/// Another format's mosaic is left as it is.
pub fn fill_zeros(cfa: &mut [u16], p: &Plan) {
    let bad = p.dng.format == Format::Rw2 || matches!(p.dng.coding, Coding::Headerless(l) if l.zeros_bad);
    if !bad {
        return;
    }
    let (w, h) = (p.width, p.height);
    let zeros: Vec<usize> = cfa.par_iter().enumerate().filter(|(_, &v)| v == 0).map(|(i, _)| i).collect();
    for i in zeros {
        let (r, c) = (i / w, i % w);
        let (mut sum, mut n) = (0u32, 0u32);
        for rr in [r.wrapping_sub(2), r, r + 2] {
            for cc in [c.wrapping_sub(2), c, c + 2] {
                if (rr, cc) == (r, c) || rr >= h || cc >= w {
                    continue;
                }
                let v = cfa[rr * w + cc];
                if v > 0 {
                    sum += v as u32;
                    n += 1;
                }
            }
        }
        if n > 0 {
            cfa[i] = (sum / n) as u16;
        }
    }
}

/// The image area's samples, as unpack gives them, and the black level
/// measured on the masked border (border_black), from the whole frame
/// decoded.
pub fn unpack_measuring_black(bytes: &[u8], p: &Plan, stop: Option<&AtomicBool>) -> Result<(Vec<u16>, [u32; 4]), Error> {
    let (fw, fh) = (p.dng.width, p.dng.height);
    let whole = Plan { top: 0, left: 0, width: fw, height: fh, ..p.clone() };
    let frame = unpack(bytes, &whole, stop)?;
    let black = border_black(&frame, fw, p)?;
    let mut cfa = memory::vector(p.width * p.height, 0u16, "RAW mosaic")?;
    cfa.par_chunks_mut(p.width).enumerate().for_each(|(r, row)| {
        let at = (p.top + r) * fw + p.left;
        row.copy_from_slice(&frame[at..at + p.width]);
    });
    Ok((cfa, black))
}

/// A Phase One frame unpacked whole, corrected by its sensor calibration
/// (iiq_cal.rs), then its image area.
pub fn unpack_calibrated(bytes: &[u8], p: &Plan, cal: &crate::iiq_cal::Calibration, stop: Option<&AtomicBool>) -> Result<Vec<u16>, Error> {
    let (fw, fh) = (p.dng.width, p.dng.height);
    let whole = Plan { top: 0, left: 0, width: fw, height: fh, ..p.clone() };
    let mut frame = unpack(bytes, &whole, stop)?;
    stopped(stop)?;
    // The CFA's colors at the frame's top left.
    let colors: [u8; 4] = std::array::from_fn(|k| p.pattern[((k >> 1) + p.top) & 1][((k & 1) + p.left) & 1] as u8);
    crate::iiq_cal::apply(cal, &mut frame, fw, fh, colors, stop)?;
    let mut cfa = memory::vector(p.width * p.height, 0u16, "RAW mosaic")?;
    cfa.par_chunks_mut(p.width).enumerate().for_each(|(r, row)| {
        let at = (p.top + r) * fw + p.left;
        row.copy_from_slice(&frame[at..at + p.width]);
    });
    Ok(cfa)
}

/// One row of uncompressed samples: 8 bits a byte, 16 in the file's byte
/// order, any other depth packed most significant bit first.
pub fn unpack_row(row: &[u8], bits: usize, little: bool, line: &mut [u16]) {
    match bits {
        8 => line.iter_mut().zip(row).for_each(|(v, &b)| *v = b as u16),
        16 => {
            for (v, b) in line.iter_mut().zip(row.chunks_exact(2)) {
                *v = if little { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) };
            }
        }
        _ => {
            let (mut acc, mut have, mut at) = (0u64, 0usize, 0usize);
            let mask = (1u64 << bits) - 1;
            for v in line.iter_mut() {
                while have < bits {
                    acc = acc << 8 | *row.get(at).unwrap_or(&0) as u64;
                    at += 1;
                    have += 8;
                }
                have -= bits;
                *v = ((acc >> have) & mask) as u16;
            }
        }
    }
}

/// One row of samples packed least significant bits first: each sample's
/// low bits in the lower bits of the byte it starts in.
pub fn unpack_row_low(row: &[u8], bits: usize, line: &mut [u16]) {
    let (mut acc, mut have, mut at) = (0u64, 0usize, 0usize);
    let mask = (1u64 << bits) - 1;
    for v in line.iter_mut() {
        while have < bits {
            acc |= (*row.get(at).unwrap_or(&0) as u64) << have;
            at += 1;
            have += 8;
        }
        *v = (acc & mask) as u16;
        acc >>= bits;
        have -= bits;
    }
}

/// The numbers the develop applies to every sample.
#[derive(Clone, Copy, Debug)]
pub struct Numbers {
    /// The white level after the black and the frame's brightest sample.
    pub maximum: u32,
    pub scale_mul: [f32; 4],
    pub pre_mul: [f32; 4],
    pub clip: i32,
    pub highlight: i32,
}

/// Subtracts the black level in place and returns the brightest sample.
pub fn subtract_black(cfa: &mut [u16], p: &Plan) -> u16 {
    let w = p.width;
    cfa.par_chunks_mut(w)
        .enumerate()
        .map(|(r, row)| {
            let br = &p.black[(r % p.black_rows) * p.black_cols..][..p.black_cols];
            let mut max = 0u16;
            if br.iter().all(|&b| b == 0) {
                return row.iter().copied().max().unwrap_or(0);
            }
            for (c, v) in row.iter_mut().enumerate() {
                let b = br[c % p.black_cols];
                let x = (*v as u32).saturating_sub(b) as u16;
                *v = x;
                max = max.max(x);
            }
            max
        })
        .max()
        .unwrap_or(0)
}

/// The camera's neutral under D65 (EXIF light source 21): its D65 color
/// matrix (else its D75, D55 or D50 one, nearest first; else its one
/// matrix, which serves every light as the DNG specification has it)
/// applied to D65's white (x 0.3127, y 0.3290), green 1.
fn daylight_neutral(dng: &Dng) -> Option<Vec<f64>> {
    let only = (dng.color_matrix[0].is_some() && dng.color_matrix[1].is_none()).then_some(0);
    let k = [21, 22, 20, 23].iter().find_map(|&d| dng.illuminant.iter().position(|&i| i == d)).or(only)?;
    let m = dng.color_matrix[k].as_ref().filter(|m| m.len() == 9)?;
    let xyz = [0.3127 / 0.3290, 1.0, (1.0 - 0.3127 - 0.3290) / 0.3290];
    let n: Vec<f64> = (0..3).map(|r| (0..3).map(|c| m[r * 3 + c] * xyz[c]).sum()).collect();
    (n[1] > 0.0).then(|| n.iter().map(|v| v / n[1]).collect())
}

/// The white level the file states (65535 when it states none). One
/// below 1 (a reader's table leaving it to a file that does not state it)
/// is turned away: clamped to 1, every sample read as white.
fn white_level(dng: &Dng) -> Result<u32, Error> {
    match dng.white.first().copied() {
        Some(w) if !(w >= 1.0) => Err(Error::Unsupported("no white level")),
        w => Ok(w.unwrap_or(65535.0).min(65535.0) as u32),
    }
}

/// What a float mosaic's samples and black levels are multiplied by to
/// develop as 16-bit ones. A white level of 4096 to 65535 leaves them as
/// they are (HDRMerge's files, 15488, which LibRaw takes as they are too).
/// Any other white (the DNG specification's usual 1.0 among them) is
/// brought to 65535. Some writers store the white as a float's bits in
/// the tag's integer (1065353216 for 1.0, seen in a merge of a Pentax
/// K-5's frames): no sensor's level is that high, so it is read as the float.
/// 1 for an integer frame.
fn float_scale(dng: &Dng) -> f64 {
    if dng.sample_format != 3 {
        return 1.0;
    }
    let stated = dng.white.first().copied().unwrap_or(1.0);
    let bits = f32::from_bits(stated.clamp(0.0, u32::MAX as f64) as u32) as f64;
    let white = if stated >= 16_777_216.0 && bits.is_finite() && bits >= 1.0 / 65536.0 { bits } else { stated };
    if !(white > 0.0) || (4096.0..=65535.0).contains(&white) { 1.0 } else { 65535.0 / white }
}

/// The neutral the camera's matrix implies for sRGB's white, green 1:
/// the balance a develop without the camera's takes, as LibRaw's does
/// (its multipliers, found against LibRaw's develop of a DNG with the
/// camera's balance off, are the reciprocals). The matrix as
/// develop_matrix takes it for LibRaw's color.
fn matrix_neutral(dng: &Dng) -> Option<Vec<f64>> {
    let single = dng.color_matrix.iter().filter(|m| m.is_some()).count() > 1;
    let cm = dng.color_matrix()?.map(|r| r.map(|v| if single { v as f32 as f64 } else { v }));
    let (_, implied) = crate::color::srgb_from_camera(&cm)?;
    let n = implied.map(|w| 1.0 / w);
    (n[1] > 0.0 && n.iter().all(|&v| v > 0.0)).then(|| n.iter().map(|v| v / n[1]).collect())
}

/// The camera's neutral for a DNG's AsShotWhiteXY: its one color matrix
/// (a file with two is left to state AsShotNeutral) applied to that white,
/// green 1.
fn xy_neutral(dng: &Dng) -> Option<Vec<f64>> {
    let (x, y) = dng.as_shot_white_xy.filter(|&(_, y)| y > 0.0)?;
    if dng.color_matrix[1].is_some() {
        return None;
    }
    let m = dng.color_matrix[0].as_ref().filter(|m| m.len() == 9)?;
    let xyz = [x / y, 1.0, (1.0 - x - y) / y];
    let n: Vec<f64> = (0..3).map(|r| (0..3).map(|c| m[r * 3 + c] * xyz[c]).sum()).collect();
    (n[1] > 0.0).then(|| n.iter().map(|v| v / n[1]).collect())
}

/// The brightest sample of the whole 2 by 2 blocks (the half-size
/// develop's).
fn blocks_max(cfa: &[u16], p: &Plan) -> u16 {
    let (w, h) = (p.width, p.height);
    cfa[..(h / 2 * 2) * w].par_chunks(w).map(|row| row[..w / 2 * 2].iter().copied().max().unwrap_or(0)).max().unwrap_or(0)
}

/// The white level, white balance multipliers and clip level for the
/// develop, from the brightest sample after the black.
pub fn numbers(p: &Plan, opts: &Opts, data_max: u16) -> Numbers {
    let common = p.black.iter().copied().min().unwrap_or(0);
    let mut maximum = p.white.saturating_sub(common);
    if !opts.fixed_white {
        let real = data_max as u32;
        if real > 0 && real < maximum && real as f32 > maximum as f32 * ADJUST_MAXIMUM {
            maximum = real;
        }
    }
    let mut pre_mul = p.cam_mul;
    let (mut dmin, mut dmax) = (f64::MAX, 0.0f64);
    for &v in &pre_mul {
        dmin = dmin.min(v as f64);
        dmax = dmax.max(v as f64);
    }
    if opts.highlight == 0 {
        dmax = dmin;
    }
    let mut scale_mul = [1.0f32; 4];
    for c in 0..4 {
        // In single precision, as LibRaw's build computes it.
        pre_mul[c] /= dmax as f32;
        scale_mul[c] = pre_mul[c] * 65535.0f32 / maximum.max(1) as f32;
    }
    let clip = pre_mul[..3].iter().map(|&m| (65535.0f32 * m) as i32).min().unwrap_or(i32::MAX);
    Numbers { maximum, scale_mul, pre_mul, clip, highlight: opts.highlight }
}

/// One sample scaled by its color's multiplier, clipped to 16 bits.
#[inline(always)]
fn scale(v: u16, mul: f32) -> u16 {
    ((v as f32 * mul) as i32).clamp(0, 65535) as u16
}

/// Scales the mosaic in place by each site's white balance multiplier.
pub fn scale_mosaic(cfa: &mut [u16], p: &Plan, n: &Numbers) {
    let w = p.width;
    // The green on blue's row takes the fourth multiplier, the second
    // green's (a DNG's is the first green's; a CR2's can differ).
    if let Some(x) = &p.xtrans {
        cfa.par_chunks_mut(w).enumerate().for_each(|(r, row)| {
            let m: [f32; 6] = std::array::from_fn(|j| n.scale_mul[x[r % 6][j] as usize]);
            for (c, v) in row.iter_mut().enumerate() {
                *v = scale(*v, m[c % 6]);
            }
        });
        return;
    }
    let mul = |i: usize, j: usize| {
        let c = p.pattern[i][j] as usize;
        n.scale_mul[if c == 1 && p.pattern[i].contains(&2) { 3 } else { c }]
    };
    cfa.par_chunks_mut(w).enumerate().for_each(|(r, row)| {
        let m = [mul(r & 1, 0), mul(r & 1, 1)];
        for (c, v) in row.iter_mut().enumerate() {
            *v = scale(*v, m[c & 1]);
        }
    });
}

/// The highlights blended for one pixel of three colors: where any
/// channel passed the clip level, the pixel's chroma rescaled to the
/// clipped pixel's, its lightness kept.
#[inline]
pub fn blend(px: [u16; 3], clip: i32) -> [u16; 3] {
    const TRANS: [[f32; 3]; 3] = [[1.0, 1.0, 1.0], [1.7320508, -1.7320508, 0.0], [-1.0, -1.0, 2.0]];
    const ITRANS: [[f32; 3]; 3] = [[1.0, 0.8660254, -0.5], [1.0, -0.8660254, -0.5], [1.0, 0.0, 1.0]];
    if px.iter().all(|&v| v as i32 <= clip) {
        return px;
    }
    let mut cam = [[0.0f32; 3]; 2];
    for c in 0..3 {
        cam[0][c] = px[c] as f32;
        cam[1][c] = cam[0][c].min(clip as f32);
    }
    let mut lab = [[0.0f32; 3]; 2];
    let mut sum = [0.0f32; 2];
    for i in 0..2 {
        for c in 0..3 {
            let mut acc = 0.0f32;
            for j in 0..3 {
                acc += ((TRANS[c][j] * cam[i][j]) as i32) as f32;
            }
            lab[i][c] = acc;
        }
        for c in 1..3 {
            sum[i] = crate::fmadd(lab[i][c], lab[i][c], sum[i]);
        }
    }
    let chratio = (sum[1] / sum[0]).sqrt();
    for c in 1..3 {
        lab[0][c] *= chratio;
    }
    let mut out = [0u16; 3];
    for c in 0..3 {
        let mut acc = 0.0f32;
        for j in 0..3 {
            acc = crate::fmadd(ITRANS[c][j], lab[0][j], acc);
        }
        out[c] = ((acc / 3.0) as u32) as u16;
    }
    out
}

/// Camera RGB to sRGB primaries for one pixel, clipped to 16 bits.
#[inline(always)]
pub fn convert(px: [u16; 3], m: &[[f32; 3]; 3]) -> [u16; 3] {
    let (a, b, c) = (px[0] as f32, px[1] as f32, px[2] as f32);
    let mut out = [0u16; 3];
    for i in 0..3 {
        let v = crate::fmadd(m[i][2], c, crate::fmadd(m[i][0], a, m[i][1] * b));
        out[i] = (v as i32).clamp(0, 65535) as u16;
    }
    out
}

/// Where pixel (row, col) of a `w` by `h` image lands in the output.
#[inline(always)]
pub(crate) fn to_output(flip: u8, w: usize, h: usize, row: usize, col: usize) -> (usize, usize) {
    let r = if flip & 2 != 0 { h - 1 - row } else { row };
    let c = if flip & 1 != 0 { w - 1 - col } else { col };
    if flip & 4 != 0 { (c, r) } else { (r, c) }
}

/// The whole develop.
pub fn develop(bytes: &[u8], opts: &Opts, stop: Option<&AtomicBool>) -> Result<(Image, Times), Error> {
    let t0 = std::time::Instant::now();
    stopped(stop)?;
    let p = Plan::new(bytes, opts)?;
    develop_plan(bytes, &p, opts, stop, t0)
}

/// The develop of `bytes` by a plan made for it (Plan::new with `opts`),
/// which the comparisons with LibRaw may give LibRaw's own matrix.
#[doc(hidden)]
pub fn develop_with(bytes: &[u8], p: &Plan, opts: &Opts, stop: Option<&AtomicBool>) -> Result<(Image, Times), Error> {
    develop_plan(bytes, p, opts, stop, std::time::Instant::now())
}

/// The image with each row twice (pixels twice as wide as tall), or each
/// column twice where the develop turned it a quarter.
fn twice(img: Image, turned: bool) -> Result<Image, Error> {
    let row = img.width * 3;
    if turned {
        let mut rgb = memory::vector(row * img.height * 2, 0u16, "RAW stretched image")?;
        rgb.par_chunks_mut(2 * row).zip(img.rgb.par_chunks(row)).for_each(|(two, one)| {
            for (d, px) in two.chunks_exact_mut(6).zip(one.chunks_exact(3)) {
                d[..3].copy_from_slice(px);
                d[3..].copy_from_slice(px);
            }
        });
        return Ok(Image { width: img.width * 2, rgb, ..img });
    }
    let mut rgb = memory::vector(row * img.height * 2, 0u16, "RAW stretched image")?;
    rgb.par_chunks_mut(2 * row).zip(img.rgb.par_chunks(row)).for_each(|(two, one)| {
        two[..row].copy_from_slice(one);
        two[row..].copy_from_slice(one);
    });
    Ok(Image { height: img.height * 2, rgb, ..img })
}

/// An image of pixels narrower than tall, `num` to `den`, made square as
/// LibRaw makes the DC120's (found against its output): the width times
/// num over den, to the nearest whole number, each column a source
/// column, no blending: den over num (in double precision) summed once a
/// column from 0, the sum's whole part (the running sum's rounding, not
/// the product's, decides the columns where the ratio lands on a whole
/// number). Where the develop turned the image a quarter, the pixels'
/// narrow side runs down it, and the rows are widened that way instead.
fn widen(img: Image, (num, den): (usize, usize), turned: bool) -> Result<Image, Error> {
    let along = |n: usize| -> Vec<usize> {
        let out = (n * num + den / 2) / den;
        let step = den as f64 / num as f64;
        let mut sum = 0.0f64;
        (0..out)
            .map(|_| {
                let s = (sum as usize).min(n - 1);
                sum += step;
                s
            })
            .collect()
    };
    if turned {
        let rows = along(img.height);
        let row = img.width * 3;
        let mut rgb = memory::vector(row * rows.len(), 0u16, "RAW stretched image")?;
        rgb.par_chunks_mut(row).zip(rows.par_iter()).for_each(|(out, &s)| out.copy_from_slice(&img.rgb[s * row..s * row + row]));
        return Ok(Image { height: rows.len(), rgb, ..img });
    }
    let columns = along(img.width);
    let width = columns.len();
    let mut rgb = memory::vector(width * img.height * 3, 0u16, "RAW stretched image")?;
    rgb.par_chunks_mut(width * 3).zip(img.rgb.par_chunks(img.width * 3)).for_each(|(out, row)| {
        for (px, &s) in out.chunks_exact_mut(3).zip(&columns) {
            px.copy_from_slice(&row[s * 3..s * 3 + 3]);
        }
    });
    Ok(Image { width, rgb, ..img })
}

fn develop_plan(bytes: &[u8], p: &Plan, opts: &Opts, stop: Option<&AtomicBool>, t0: std::time::Instant) -> Result<(Image, Times), Error> {
    stopped(stop)?;
    let _job = memory::Job::admit(p.bytes(opts.half_size)?, "RAW develop")?;
    let open = t0.elapsed().as_secs_f64();
    if p.three() {
        return develop_three(bytes, p, opts, stop, t0, open);
    }
    if p.mono() {
        return develop_mono(bytes, p, opts, stop, t0, open);
    }
    let measured;
    let (mut cfa, p) = if let Coding::PhaseOne(p1) = &p.dng.coding {
        (unpack_calibrated(bytes, p, &p1.cal, stop)?, p)
    } else if p.dng.border_black {
        let (cfa, black) = unpack_measuring_black(bytes, p, stop)?;
        measured = Plan { black: black.to_vec(), black_rows: 2, black_cols: 2, ..p.clone() };
        (cfa, &measured)
    } else {
        (unpack(bytes, p, stop)?, p)
    };
    fill_zeros(&mut cfa, p);
    let unpacked = t0.elapsed().as_secs_f64();
    stopped(stop)?;
    if let Some(four) = &p.four {
        let img = crate::four_color::develop(cfa, p, four, opts, stop)?;
        let done = t0.elapsed().as_secs_f64();
        return Ok((img, Times { open, unpack: unpacked - open, develop: done - unpacked }));
    }
    if !p.gains2.is_empty() {
        let mut img = gain_map::Cfa { data: &mut cfa, pitch: p.width, top: 0, left: 0, height: p.height as u32, width: p.width as u32 };
        gain_map::apply_cfa(&p.gains2, &mut img, |r, c| p.black[(r as usize % p.black_rows) * p.black_cols + c as usize % p.black_cols]);
    }
    let data_max = subtract_black(&mut cfa, &p);
    // At half size the odd last row and column make no block, and LibRaw
    // leaves them out of the brightest sample too.
    let data_max = if opts.half_size && (p.width % 2 == 1 || p.height % 2 == 1) && p.xtrans.is_none() { blocks_max(&cfa, p) } else { data_max };
    let n = numbers(&p, opts, data_max);
    scale_mosaic(&mut cfa, &p, &n);
    stopped(stop)?;
    let img = if opts.half_size { half(&cfa, &p, &n)? } else { full(&cfa, &p, &n, stop)? };
    let img = if p.dng.default_scale == (1.0, 2.0) {
        twice(img, p.flip & 4 != 0)?
    } else if p.dng.default_scale == crate::kodak::DC120_SCALE {
        widen(img, crate::kodak::DC120_WIDEN, p.flip & 4 != 0)?
    } else {
        img
    };
    let headroom = if opts.highlight >= 2 { headroom(&n) } else { 1.0 };
    let done = t0.elapsed().as_secs_f64();
    Ok((Image { headroom, ..img }, Times { open, unpack: unpacked - open, develop: done - unpacked }))
}

/// The levels of a lossy DNG's three planes, for its curves: its
/// LinearizationTable, BlackLevel and WhiteLevel, one for all or one each.
fn lossy_levels(d: &Dng) -> [crate::lossy_dng::Levels<'_>; 3] {
    let of = |v: &[f64], k: usize, none: f64| v.get(k).or(v.first()).copied().unwrap_or(none);
    std::array::from_fn(|k| crate::lossy_dng::Levels { table: d.linearization.as_deref(), black: of(&d.black, k, 0.0), white: of(&d.white, k, 255.0) })
}

/// An image of three samples a pixel (Plan::three_colors): its area's
/// samples, the brightest of them for the white level, each channel
/// scaled by its multiplier, then each pixel finished, at full size
/// whatever the size asked for (LibRaw shrinks a CFA only).
fn develop_three(bytes: &[u8], p: &Plan, opts: &Opts, stop: Option<&AtomicBool>, t0: std::time::Instant, open: f64) -> Result<(Image, Times), Error> {
    stopped(stop)?;
    if let (Coding::SonyArq(a), 2) = (&p.dng.coding, opts.highlight) {
        return develop_arq_blend(bytes, p, a, opts, stop, t0, open);
    }
    // The brightest sample LibRaw lowers a pixel shift file's white to,
    // its fourth sample's too (arq.rs).
    let mut arq_max = None;
    // The decode is LibRaw's image already (sraw.rs, sony_ycc.rs), the
    // area within it.
    let (all, image) = match &p.dng.coding {
        Coding::Sraw(s) => {
            let (at, len) = p.dng.pieces.spans[0];
            (crate::sraw::decode(&bytes[at..at + len], s)?, s.image)
        }
        Coding::SonyYcc(s) => (crate::sony_ycc::decode(bytes, s)?, s.image),
        Coding::Coolscan(s) => (crate::coolscan::decode(bytes, s)?, (s.width, s.height)),
        Coding::NefSmall(s) => (crate::nef_small::decode(bytes, s)?, (s.width, s.height)),
        Coding::SonyArq(a) => {
            let (rgb, max) = crate::arq::decode_three(bytes, a)?;
            arq_max = Some(max);
            (rgb, (a.width, a.height))
        }
        Coding::KodakSmall(k, frame) => (crate::headerless::decode_kodak(bytes, *k, *frame, (p.dng.width, p.dng.height))?, (p.dng.width, p.dng.height)),
        Coding::Tiff if p.dng.compression == 34892 => {
            let d = &p.dng;
            let curves = crate::lossy_dng::curves(&d.opcodes[1], d.width, d.height, &lossy_levels(d))?;
            (crate::lossy_dng::decode(bytes, &d.pieces.spans, (d.pieces.width, d.pieces.height), (d.width, d.height), 3, &curves)?, (d.width, d.height))
        }
        Coding::Tiff => (linear_image(bytes, &p.dng)?, (p.dng.width, p.dng.height)),
        _ => return Err(Error::Unsupported("a three-color coding not read here")),
    };
    let fw = image.0;
    if p.left + p.width > image.0 || p.top + p.height > image.1 {
        return Err(Error::Corrupt("an image area outside the sRAW's image"));
    }
    let mut rgb = memory::vector(p.width * p.height * 3, 0u16, "RAW samples")?;
    rgb.par_chunks_mut(p.width * 3).enumerate().for_each(|(r, row)| row.copy_from_slice(&all[((p.top + r) * fw + p.left) * 3..][..p.width * 3]));
    drop(all);
    // A linear DNG's black, one a channel (Plan::three_colors). The other
    // three-color codings decode with the black already off, so a black
    // in their plan (LibRaw's, handed in by a comparison) is not taken
    // off again.
    let linear = matches!(p.dng.coding, Coding::Tiff) && p.dng.photometric == 34892 && p.dng.samples == 3;
    if linear && p.black.iter().take(3).any(|&b| b != 0) {
        rgb.par_chunks_mut(3).for_each(|px| {
            for (v, &b) in px.iter_mut().zip(&p.black) {
                *v = (*v as u32).saturating_sub(b) as u16;
            }
        });
    }
    // Its OpcodeList2 GainMaps (Plan::three_colors), on the black-free
    // samples.
    if !p.gains2.is_empty() {
        gain_map::apply_planes(&p.gains2, &mut rgb, p.width as u32, p.height as u32, 3);
    }
    let unpacked = t0.elapsed().as_secs_f64();
    stopped(stop)?;
    let data_max = arq_max.unwrap_or_else(|| rgb.par_iter().copied().max().unwrap_or(0));
    // A scan: LibRaw's balance from the picture, its white never lowered
    // (coolscan.rs).
    let scan;
    let (p, data_max) = if let Coding::Coolscan(_) = &p.dng.coding {
        let mut q = p.clone();
        q.cam_mul = crate::coolscan::balance(&rgb, p.width, p.height, p.white);
        scan = q;
        (&scan, 0)
    } else if let Coding::NefSmall(_) = &p.dng.coding {
        // A Nikon small raw's white is never lowered (nef_small.rs).
        (p, 0)
    } else {
        (p, data_max)
    };
    let n = numbers(p, opts, data_max);
    let (ow, oh) = p.demosaiced_size(false);
    let mut out = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let o = Out(out.as_mut_ptr());
    let g = p.pixel_gains(false);
    let (w, h) = (p.width, p.height);
    rgb.par_chunks(w * 3).enumerate().for_each(|(r, row)| {
        let o = o;
        for c in 0..w {
            let px: [u16; 3] = std::array::from_fn(|k| scale(row[c * 3 + k], n.scale_mul[k]));
            let px = finish(px, r, c, p, &n, &g);
            let (oy, ox) = to_output(p.flip, w, h, r, c);
            // SAFETY: each output pixel is written by its own source pixel.
            unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), o.at((oy * ow + ox) * 3), 3) };
        }
    });
    let headroom = if opts.highlight >= 2 { headroom(&n) } else { 1.0 };
    let done = t0.elapsed().as_secs_f64();
    Ok((Image { width: ow, height: oh, rgb: out, headroom }, Times { open, unpack: unpacked - open, develop: done - unpacked }))
}

/// A pixel shift file's develop with highlights blended (arq.rs): its four
/// samples a pixel, black off, each scaled by its multiplier, blended as a
/// four-color pixel (four_color.rs's blend, at the least of the four
/// colors' clip levels), and the first three through the matrix; whole at
/// either size.
fn develop_arq_blend(bytes: &[u8], p: &Plan, a: &crate::arq::Arq, opts: &Opts, stop: Option<&AtomicBool>, t0: std::time::Instant, open: f64) -> Result<(Image, Times), Error> {
    let (four, data_max) = crate::arq::decode_four(bytes, a)?;
    if (a.width, a.height) != (p.width, p.height) || p.top != 0 || p.left != 0 {
        return Err(Error::Corrupt("an image area outside the pixel shift image"));
    }
    let unpacked = t0.elapsed().as_secs_f64();
    stopped(stop)?;
    let n = numbers(p, opts, data_max);
    let clip = n.pre_mul.iter().map(|&m| (65535.0f32 * m) as i32).min().unwrap_or(i32::MAX);
    let (ow, oh) = p.demosaiced_size(false);
    let mut out = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let o = Out(out.as_mut_ptr());
    let g = p.pixel_gains(false);
    let (w, h) = (p.width, p.height);
    four.par_chunks(w * 4).enumerate().for_each(|(r, row)| {
        let o = o;
        for c in 0..w {
            let px: [u16; 4] = std::array::from_fn(|k| scale(row[c * 4 + k], n.scale_mul[k]));
            let b = crate::four_color::blend(px, clip);
            let mut px = [b[0], b[1], b[2]];
            if !g.is_empty() {
                g.apply(r, c, &mut px);
            }
            let px = convert(px, &p.rgb_cam);
            let (oy, ox) = to_output(p.flip, w, h, r, c);
            // SAFETY: each output pixel is written by its own source pixel.
            unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), o.at((oy * ow + ox) * 3), 3) };
        }
    });
    let done = t0.elapsed().as_secs_f64();
    Ok((Image { width: ow, height: oh, rgb: out, headroom: headroom(&n) }, Times { open, unpack: unpacked - open, develop: done - unpacked }))
}

/// A monochrome frame's develop: the black off, each sample scaled to the
/// white level (LibRaw keeps a monochrome frame whole at either size),
/// through the stage 3 opcodes and written to all three channels.
fn develop_mono(bytes: &[u8], p: &Plan, opts: &Opts, stop: Option<&AtomicBool>, t0: std::time::Instant, open: f64) -> Result<(Image, Times), Error> {
    let mut v = unpack(bytes, p, stop)?;
    let unpacked = t0.elapsed().as_secs_f64();
    stopped(stop)?;
    if !p.gains2.is_empty() {
        let mut img = gain_map::Cfa { data: &mut v, pitch: p.width, top: 0, left: 0, height: p.height as u32, width: p.width as u32 };
        gain_map::apply_cfa(&p.gains2, &mut img, |r, c| p.black[(r as usize % p.black_rows) * p.black_cols + c as usize % p.black_cols]);
    }
    let data_max = subtract_black(&mut v, p);
    let n = numbers(p, opts, data_max);
    let (w, h) = (p.width, p.height);
    let (ow, oh) = if p.flip & 4 != 0 { (h, w) } else { (w, h) };
    let mut out = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let o = Out(out.as_mut_ptr());
    let g = p.pixel_gains(false);
    v.par_chunks(w).enumerate().for_each(|(r, row)| {
        let o = o;
        for (c, &x) in row.iter().enumerate() {
            let mut y = [scale(x, n.scale_mul[0])];
            if !g.is_empty() {
                g.apply(r, c, &mut y);
            }
            let [y] = y;
            let (oy, ox) = to_output(p.flip, w, h, r, c);
            // SAFETY: each output pixel is written by its own source pixel.
            unsafe { std::ptr::copy_nonoverlapping([y; 3].as_ptr(), o.at((oy * ow + ox) * 3), 3) };
        }
    });
    let done = t0.elapsed().as_secs_f64();
    Ok((Image { width: ow, height: oh, rgb: out, headroom: 1.0 }, Times { open, unpack: unpacked - open, develop: done - unpacked }))
}

/// A linear DNG's frame, three samples a pixel, from its pieces
/// (uncompressed, or lossless JPEG whose lines run on across a piece's
/// rows), through its linearization table.
fn linear_image(bytes: &[u8], d: &Dng) -> Result<Vec<u16>, Error> {
    let (w, h) = (d.width, d.height);
    let (pw, ph) = (d.pieces.width, d.pieces.height);
    let across = w.div_ceil(pw);
    let mut out = memory::vector(w * h * 3, 0u16, "RAW samples")?;
    let lin = d.linearization.as_deref().filter(|t| !t.is_empty());
    let o = Out(out.as_mut_ptr());
    d.pieces.spans.par_iter().enumerate().try_for_each(|(i, &(at, len))| -> Result<(), Error> {
        let o = o;
        let (r0, c0) = ((i / across) * ph, (i % across) * pw);
        let data = bytes.get(at..at + len).ok_or(Error::Corrupt("a piece past the end of the file"))?;
        let row_len = pw * 3;
        let put = |r: usize, row: &[u16]| {
            if r0 + r >= h {
                return;
            }
            let n = row.len().min(w.saturating_sub(c0) * 3);
            for (k, &v) in row[..n].iter().enumerate() {
                let v = lin.map_or(v, |t| t[(v as usize).min(t.len() - 1)]);
                // SAFETY: each piece writes its own rows and columns.
                unsafe { *o.at(((r0 + r) * w + c0) * 3 + k) = v };
            }
        };
        if d.compression == 1 {
            let bits = d.bits as usize;
            let rb = (row_len * bits).div_ceil(8);
            let little = bytes.starts_with(b"II");
            let mut line = vec![0u16; row_len];
            for r in 0..ph {
                let Some(row) = data.get(r * rb..(r + 1) * rb) else {
                    // A piece may end with the image, but not before it.
                    if r0 + r < h {
                        return Err(Error::Corrupt("a piece shorter than its rows"));
                    }
                    break;
                };
                unpack_row(row, bits, little, &mut line);
                put(r, &line);
            }
        } else {
            // The samples run on across the piece's rows.
            let mut stream: Vec<u16> = Vec::with_capacity(row_len * ph);
            crate::ljpeg::decode(data, |_, l| stream.extend_from_slice(l))?;
            if stream.len() / row_len < ph.min(h.saturating_sub(r0)) {
                return Err(Error::Corrupt("a piece shorter than its rows"));
            }
            for (r, row) in stream.chunks_exact(row_len).enumerate().take(ph) {
                put(r, row);
            }
        }
        Ok(())
    })?;
    Ok(out)
}

/// A SuperCCD file's demosaiced diagonal image before the turn (camera
/// colors, black off, balanced and scaled, three channels), and its
/// width and height: for the harness that holds it to LibRaw's.
#[doc(hidden)]
pub fn superccd_diagonal(bytes: &[u8], p: &Plan, opts: &Opts) -> Result<(Vec<u16>, usize, usize), Error> {
    let mut cfa = unpack(bytes, p, None)?;
    fill_zeros(&mut cfa, p);
    let data_max = subtract_black(&mut cfa, p);
    let n = numbers(p, opts, data_max);
    scale_mosaic(&mut cfa, p, &n);
    let (w, h) = (p.width, p.height);
    let mut diag = vec![0u16; w * h * 3];
    let d = Out(diag.as_mut_ptr());
    let lab = ahd::Lab::new(p.demosaic_cam());
    ahd::demosaic(&Mosaic { data: &cfa, width: w, height: h, pattern: p.pattern }, &lab, None, &|r: usize, c: usize, px: [u16; 3]| {
        let d = d;
        // SAFETY: the demosaic hands each pixel over exactly once.
        unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), d.at((r * w + c) * 3), 3) };
    })?;
    Ok((diag, w, h))
}

/// A SuperCCD frame's full-size develop: the diagonal mosaic demosaiced
/// whole, turned upright (superccd.rs), then each pixel finished.
fn full_turned(cfa: &[u16], p: &Plan, n: &Numbers, layout: &crate::superccd::Layout, stop: Option<&AtomicBool>) -> Result<Image, Error> {
    let (w, h) = (p.width, p.height);
    let mut diag = memory::vector(w * h * 3, 0u16, "RAW samples")?;
    let d = Out(diag.as_mut_ptr());
    let lab = ahd::Lab::new(p.demosaic_cam());
    ahd::demosaic(&Mosaic { data: cfa, width: w, height: h, pattern: p.pattern }, &lab, stop, &|r: usize, c: usize, px: [u16; 3]| {
        let d = d;
        // LibRaw blends the highlights on the diagonal image, before the
        // turn.
        let px = if n.highlight == 2 { blend(px, n.clip) } else { px };
        // SAFETY: the demosaic hands each pixel over exactly once.
        unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), d.at((r * w + c) * 3), 3) };
    })?;
    stopped(stop)?;
    let (up, uw, uh) = crate::superccd::turn(&diag, w, h, layout);
    // The blend is done: the rest of the finish without it.
    let n = &Numbers { highlight: 0, ..*n };
    drop(diag);
    let (ow, oh) = p.demosaiced_size(false);
    let mut rgb = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let out = Out(rgb.as_mut_ptr());
    let g = p.pixel_gains(false);
    up.par_chunks(uw * 3).enumerate().for_each(|(r, row)| {
        let out = out;
        for c in 0..uw {
            let px = finish([row[c * 3], row[c * 3 + 1], row[c * 3 + 2]], r, c, p, n, &g);
            let (oy, ox) = to_output(p.flip, uw, uh, r, c);
            // SAFETY: each output pixel is written by its own upright pixel.
            unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), out.at((oy * ow + ox) * 3), 3) };
        }
    });
    Ok(Image { width: ow, height: oh, rgb, headroom: 1.0 })
}

/// The white balance's headroom: the largest multiplier over the smallest.
pub(crate) fn headroom(n: &Numbers) -> f32 {
    let (mut mn, mut mx) = (0.0f32, 0.0f32);
    for &v in &n.pre_mul {
        if v <= 0.0 {
            continue;
        }
        if mn == 0.0 || v < mn {
            mn = v;
        }
        mx = mx.max(v);
    }
    if mn <= 0.0 || mx <= 0.0 { 1.0 } else { mx / mn }
}

/// The pixel a develop writes for demosaiced camera pixel (row, col):
/// the highlights, the stage 3 opcodes, the color matrix.
#[inline(always)]
fn finish(px: [u16; 3], row: usize, col: usize, p: &Plan, n: &Numbers, g: &PixelGains) -> [u16; 3] {
    let mut px = if n.highlight == 2 { blend(px, n.clip) } else { px };
    if !g.is_empty() {
        g.apply(row, col, &mut px);
    }
    convert(px, &p.rgb_cam)
}

/// Half size: each 2 by 2 block one pixel, its two greens averaged.
fn half(cfa: &[u16], p: &Plan, n: &Numbers) -> Result<Image, Error> {
    if let Some(x) = &p.xtrans {
        return half_xtrans(cfa, p, n, x);
    }
    let (w, h) = (p.width, p.height);
    let (hw, hh) = (w / 2, h / 2);
    let (ow, oh) = p.demosaiced_size(true);
    let mut rgb = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let out = Out(rgb.as_mut_ptr());
    let g = p.pixel_gains(true);
    (0..hh).into_par_iter().for_each(|y| {
        let out = out;
        for x in 0..hw {
            let mut v = [0u32; 4];
            for dy in 0..2 {
                for dx in 0..2 {
                    // The block's second green, on its other row, is kept
                    // apart as a fourth color.
                    let k = p.pattern[dy][dx] as usize;
                    let k = if k == 1 && dy == 1 { 3 } else { k };
                    v[k] = cfa[(2 * y + dy) * w + 2 * x + dx] as u32;
                }
            }
            let px = [v[0] as u16, ((v[1] + v[3]) >> 1) as u16, v[2] as u16];
            let px = finish(px, y, x, p, n, &g);
            let (oy, ox) = to_output(p.flip, hw, hh, y, x);
            // SAFETY: each output pixel is written by its own block only.
            unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), out.at((oy * ow + ox) * 3), 3) };
        }
    });
    Ok(Image { width: ow, height: oh, rgb, headroom: 1.0 })
}

/// Half size of an X-Trans mosaic (an odd last row or column making
/// blocks of its own): each 2 by 2 block one pixel of the
/// last sample of each color it holds; a block of greens alone (every
/// third block across and down) takes its red and blue as the mean of its
/// left and right neighbors' (none at the first and last columns).
fn half_xtrans(cfa: &[u16], p: &Plan, n: &Numbers, x: &[[u8; 6]; 6]) -> Result<Image, Error> {
    let (w, h) = (p.width, p.height);
    let (hw, hh) = p.half_size();
    let (ow, oh) = p.demosaiced_size(true);
    let mut rgb = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let out = Out(rgb.as_mut_ptr());
    let g = p.pixel_gains(true);
    // A block's three colors; 0 for one it lacks.
    let block = |y: usize, bx: usize| {
        let mut v = [0u16; 3];
        for d in 0..4 {
            let (r, c) = (2 * y + d / 2, 2 * bx + d % 2);
            if r >= h || c >= w {
                continue;
            }
            v[x[r % 6][c % 6] as usize] = cfa[r * w + c];
        }
        v
    };
    (0..hh).into_par_iter().for_each(|y| {
        let out = out;
        let mut prev = [0u16; 3];
        let mut here = block(y, 0);
        for bx in 0..hw {
            let next = if bx + 1 < hw { block(y, bx + 1) } else { [0; 3] };
            let mut px = here;
            let greens = (0..4).all(|d| x[(2 * y + d / 2) % 6][(2 * bx + d % 2) % 6] == 1);
            if greens && bx > 0 && bx + 1 < hw {
                px[0] = ((prev[0] as u32 + next[0] as u32) >> 1) as u16;
                px[2] = ((prev[2] as u32 + next[2] as u32) >> 1) as u16;
            }
            let fin = finish(px, y, bx, p, n, &g);
            let (oy, ox) = to_output(p.flip, hw, hh, y, bx);
            // SAFETY: each output pixel is written by its own block only.
            unsafe { std::ptr::copy_nonoverlapping(fin.as_ptr(), out.at((oy * ow + ox) * 3), 3) };
            prev = here;
            here = next;
        }
    });
    Ok(Image { width: ow, height: oh, rgb, headroom: 1.0 })
}

/// Full size: the demosaic, each pixel finished and written as it comes.
fn full(cfa: &[u16], p: &Plan, n: &Numbers, stop: Option<&AtomicBool>) -> Result<Image, Error> {
    if let Coding::SuperCcd(sc) = &p.dng.coding {
        return full_turned(cfa, p, n, &sc.layout, stop);
    }
    let (w, h) = (p.width, p.height);
    let (ow, oh) = p.demosaiced_size(false);
    let mut rgb = memory::vector(ow * oh * 3, 0u16, "RAW samples")?;
    let out = Out(rgb.as_mut_ptr());
    let lab = ahd::Lab::new(p.demosaic_cam());
    let flip = p.flip;
    let g = p.pixel_gains(false);
    let put = |r: usize, c: usize, px: [u16; 3]| {
        let px = finish(px, r, c, p, n, &g);
        let (oy, ox) = to_output(flip, w, h, r, c);
        // SAFETY: the demosaic hands each pixel over exactly once.
        unsafe { std::ptr::copy_nonoverlapping(px.as_ptr(), out.at((oy * ow + ox) * 3), 3) };
    };
    if let Some(x) = p.xtrans {
        crate::xtrans::demosaic(&crate::xtrans::Mosaic { data: cfa, width: w, height: h, pattern: x }, &lab, stop, &put)?;
    } else {
        ahd::demosaic(&Mosaic { data: cfa, width: w, height: h, pattern: p.pattern }, &lab, stop, &put)?;
    }
    Ok(Image { width: ow, height: oh, rgb, headroom: 1.0 })
}

#[cfg(test)]
mod tests {
    use super::{widen, Image, Plan};

    fn opts() -> crate::Opts {
        crate::Opts { half_size: false, fixed_white: false, camera_wb: true, camera_matrix: true, highlight: 0, demosaic: -1, libraw_color: false }
    }

    /// A plan widened to Rec. 2020 writes each camera color as the same
    /// color in Rec. 2020's primaries, demosaics by the sRGB matrix as
    /// before, and is widened once; a monochrome frame is left alone.
    #[test]
    fn a_plan_widened_to_rec2020_writes_the_same_colors_and_demosaics_as_before() {
        use crate::synthetic::{cfa_dng, Spec};
        let bytes = cfa_dng(&Spec { tile: None, pixel: &|_, _| 3000, ..Spec::default() });
        let mut p = Plan::new(&bytes, &opts()).unwrap();
        let srgb = p.rgb_cam;
        assert!(p.srgb_cam.is_none() && p.demosaic_cam() == &srgb);
        assert!(p.widen_gamut());
        assert_eq!(p.demosaic_cam(), &srgb, "the demosaic judges by the sRGB matrix");
        for cam in [[1.0f32, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [0.4, 0.9, 0.2]] {
            let apply = |m: &[[f32; 3]; 3]| -> [f32; 3] { std::array::from_fn(|i| (0..3).map(|j| m[i][j] * cam[j]).sum()) };
            let back = heeler_engine::Space::Rec2020.to_rec709(apply(&p.rgb_cam));
            let want = apply(&srgb);
            for c in 0..3 {
                assert!((back[c] - want[c]).abs() < 1e-5, "{cam:?}: {back:?} against {want:?}");
            }
        }
        let wide = p.rgb_cam;
        assert!(!p.widen_gamut(), "widened once");
        assert_eq!(p.rgb_cam, wide);
        let gray = cfa_dng(&Spec { tile: None, linear: 1, pixel: &|_, _| 3000, ..Spec::default() });
        let mut mono = Plan::new(&gray, &opts()).unwrap();
        assert!(mono.mono());
        let before = mono.rgb_cam;
        assert!(!mono.widen_gamut(), "a gray frame is the same in both");
        assert_eq!((mono.rgb_cam, mono.srgb_cam), (before, None));
    }

    /// A linear DNG's OpcodeList2 GainMap is applied, on three samples a
    /// pixel and on one: a gain of two over the left half doubles what the
    /// left half develops to and leaves the right half as it was. Without
    /// it the gain the file requires was dropped.
    #[test]
    fn a_linear_dngs_opcodelist2_gain_map_is_applied() {
        use crate::synthetic::{cfa_dng, gain_map, opcode_list, Spec};
        let (w, h) = (40usize, 24usize);
        let o = crate::Opts { fixed_white: true, ..opts() };
        for samples in [3u16, 1] {
            let px = move |y: usize, x: usize| 600 + ((x / samples as usize) * 7 + y * 13) as u16 % 500 + (x % samples as usize) as u16 * 100;
            let gains = vec![2.0f32; 2 * 2 * samples as usize];
            let list2 = opcode_list(&[gain_map([0, 0, h as u32, w as u32 / 2], [0, samples as u32], [1, 1], [2, 2], samples as u32, &gains)]);
            let plain = cfa_dng(&Spec { width: w, height: h, tile: None, linear: samples, pixel: &px, ..Spec::default() });
            let mapped = cfa_dng(&Spec { width: w, height: h, tile: None, linear: samples, opcodes2: Some(list2), pixel: &px, ..Spec::default() });
            assert_eq!(Plan::new(&mapped, &o).unwrap().gains2.len(), 1, "{samples} samples: the map is read");
            let (plain, _) = super::develop(&plain, &o, None).unwrap();
            let (mapped, _) = super::develop(&mapped, &o, None).unwrap();
            assert_eq!((plain.width, plain.height), (mapped.width, mapped.height));
            for y in 0..h {
                for x in 0..w {
                    for k in 0..3 {
                        let (a, b) = (plain.rgb[(y * w + x) * 3 + k] as f32, mapped.rgb[(y * w + x) * 3 + k] as f32);
                        let want = if x < w / 2 { 2.0 * a } else { a };
                        assert!((b - want).abs() <= 4.0, "{samples} samples at ({x}, {y}) channel {k}: {b} against {want}");
                    }
                }
            }
        }
    }

    /// A float mosaic whose white is 1.0, as the DNG specification has it
    /// and as some writers store it (the float's bits in the tag's
    /// integer), develops as the same picture in 16-bit integers. It was
    /// refused.
    #[test]
    fn a_float_mosaic_from_0_to_1_develops_as_its_integers_do() {
        use crate::synthetic::{cfa_dng, Spec};
        let px = |y: usize, x: usize| (crate::synthetic::scene(y, x) as u32 * 4).min(65535) as u16;
        let spec = || Spec { tile: None, black: ((1, 1), vec![0]), white: 65535, pixel: &px, ..Spec::default() };
        let (whole, _) = super::develop(&cfa_dng(&spec()), &opts(), None).unwrap();
        for white in [1, 1.0f32.to_bits()] {
            let bytes = cfa_dng(&Spec { bits: 32, float: Some(65535.0), white, ..spec() });
            assert_eq!(Plan::new(&bytes, &opts()).unwrap().white, 65535);
            let (float, _) = super::develop(&bytes, &opts(), None).unwrap();
            assert_eq!((float.width, float.height), (whole.width, whole.height));
            let far = float.rgb.iter().zip(&whole.rgb).map(|(&a, &b)| a.abs_diff(b)).max().unwrap();
            assert!(far <= 8, "white tag {white}: a sample {far} away");
        }
        // Floats on an integer scale are left on it, black and white too.
        let merged = cfa_dng(&Spec { bits: 32, float: Some(1.0), tile: None, white: 15488, pixel: &|_, _| 9000, ..Spec::default() });
        let p = Plan::new(&merged, &opts()).unwrap();
        assert_eq!((p.black[0], p.white), (256, 15488));
        assert!(super::unpack(&merged, &p, None).unwrap().iter().all(|&v| v == 9000));
        // A sample under the black or past 16 bits is held, not refused.
        let odd = cfa_dng(&Spec { bits: 32, float: Some(-1.0), tile: None, white: 15488, pixel: &|_, _| 9000, ..Spec::default() });
        let p = Plan::new(&odd, &opts()).unwrap();
        assert!(super::unpack(&odd, &p, None).unwrap().iter().all(|&v| v == 0));
    }

    /// So does a monochrome frame in floats, its black level brought to
    /// the samples' scale with them: left as the file states it, it was
    /// nothing, and the black stayed in the picture.
    #[test]
    fn a_monochrome_float_frame_develops_as_its_integers_do() {
        use crate::synthetic::{cfa_dng, Spec};
        let px = |y: usize, x: usize| 1024 + (x * 700 + y * 311) as u16 % 60000;
        let spec = || Spec { tile: None, linear: 1, black: ((1, 1), vec![1024 * 256]), white: 65535, pixel: &px, ..Spec::default() };
        let (whole, _) = super::develop(&cfa_dng(&spec()), &opts(), None).unwrap();
        // BlackLevel is over 256 in the file: 4 is 1024 in 65536.
        let float = Spec { bits: 32, float: Some(65535.0), black: ((1, 1), vec![4]), white: 1, ..spec() };
        let bytes = cfa_dng(&float);
        let p = Plan::new(&bytes, &opts()).unwrap();
        assert!(p.mono());
        assert_eq!((p.black[0], p.white), (1024, 65535));
        let (got, _) = super::develop(&bytes, &opts(), None).unwrap();
        assert_eq!((got.width, got.height), (whole.width, whole.height));
        let far = got.rgb.iter().zip(&whole.rgb).map(|(&a, &b)| a.abs_diff(b)).max().unwrap();
        assert!(far <= 8, "a sample {far} away");
    }

    /// A monochrome frame stored as this develop does not read it is
    /// declined when it is planned, before any memory is asked for.
    #[test]
    fn a_monochrome_frame_not_read_here_is_declined() {
        use crate::synthetic::{cfa_dng, Spec};
        let bytes = cfa_dng(&Spec { tile: None, linear: 1, pixel: &|_, _| 3000, ..Spec::default() });
        let with = |change: &dyn Fn(&mut crate::dng::Dng)| {
            let mut dng = crate::dng::Dng::parse(&bytes).unwrap();
            change(&mut dng);
            Plan::monochrome(dng, &opts()).err().map(|e| e.to_string())
        };
        assert_eq!(with(&|_| ()), None);
        for refused in [
            with(&|d| d.sample_format = 2),
            with(&|d| d.bits = 32),
            with(&|d| (d.sample_format, d.bits, d.compression) = (3, 32, 7)),
            with(&|d| (d.sample_format, d.bits, d.predictor) = (3, 32, 3)),
        ] {
            assert!(refused.as_deref().is_some_and(|e| e.contains("sample format, depth or compression")), "{refused:?}");
        }
        // An area with nothing in it is damage.
        assert!(with(&|d| d.active = (10, 0, 10, 64)).is_some_and(|e| e.contains("ActiveArea")));
    }

    /// A linear DNG whose piece holds fewer rows than its place is
    /// damaged: the rows it lacks were left black without a word.
    #[test]
    fn a_linear_dng_piece_short_of_its_rows_is_damaged() {
        use crate::synthetic::{cfa_dng, Spec};
        let (w, h) = (40usize, 24usize);
        let bytes = cfa_dng(&Spec { width: w, height: h, tile: None, linear: 3, pixel: &|_, _| 3000, ..Spec::default() });
        let mut p = Plan::new(&bytes, &opts()).unwrap();
        assert!(super::develop_with(&bytes, &p, &opts(), None).is_ok());
        // The last strip holds the image's last 8 rows; one row less.
        p.dng.pieces.spans.last_mut().unwrap().1 -= w * 6;
        assert!(matches!(super::develop_with(&bytes, &p, &opts(), None), Err(crate::Error::Corrupt(_))));
    }

    /// The DC120's narrow pixels are widened across the picture as it
    /// stands; turned a quarter, their narrow side runs down it, and the
    /// rows are what grow.
    #[test]
    fn a_turned_dc120_frame_is_widened_down_its_rows() {
        let img = |w: usize, h: usize| Image { width: w, height: h, rgb: (0..w * h * 3).map(|v| v as u16).collect(), headroom: 1.0 };
        let flat = widen(img(159, 4), crate::kodak::DC120_WIDEN, false).unwrap();
        assert_eq!((flat.width, flat.height), (244, 4));
        let turned = widen(img(4, 159), crate::kodak::DC120_WIDEN, true).unwrap();
        assert_eq!((turned.width, turned.height), (4, 244));
        // Each row of the turned image is a whole source row.
        let row = 4 * 3;
        for out in turned.rgb.chunks(row) {
            assert_eq!(out[0] as usize % row, 0);
        }
    }
}
